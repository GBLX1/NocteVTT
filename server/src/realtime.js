import { WebSocketServer } from 'ws';
import { verifyToken } from './auth.js';
import { DiceError, rollExpression } from './dice.js';
import { applyEvent, defaultState, viewFor } from './state.js';

const MAX_CHAT_LENGTH = 2000;
const HISTORY_LIMIT = 50;
const PERSIST_DELAY_MS = 750;
const MAX_MESSAGES_PER_SECOND = 40;

/**
 * Real-time rooms over WebSocket at /ws.
 *
 * Protocol (JSON text frames):
 *   client -> server
 *     { type:'join',  token, gameId }            must be the FIRST message (5s to send it)
 *     { type:'chat',  text }
 *     { type:'roll',  expr }                     rolled on the server
 *     { type:'event', event:{ type:'token.move', ... }, ref? }
 *   server -> client
 *     { type:'joined', you, game, members, online, state, messages }
 *     { type:'state', state }                    sent to each person, filtered to what they may see
 *     { type:'message', message }                chat + roll results
 *     { type:'presence', online:[userId] }  { type:'members', members:[...] }
 *     { type:'error', code, message, ref? }
 */
export function attachRealtime(httpServer, { db, config, bus }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  const rooms = new Map(); // gameId -> room

  httpServer.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const origin = req.headers.origin;
    if (pathname !== '/ws') return socket.destroy();
    if (origin && !config.allowedOrigins.includes(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  // ---------- helpers ----------

  const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
  const broadcast = (room, obj) => { for (const c of room.conns) send(c.ws, obj); };
  const broadcastState = (room) => {
    for (const c of room.conns) send(c.ws, { type: 'state', state: viewFor(room.state, c.member) });
  };
  const onlineIds = (room) => [...new Set([...room.conns].map((c) => c.member.userId))];
  const broadcastPresence = (room) => broadcast(room, { type: 'presence', online: onlineIds(room) });

  const listMembers = (gameId) => db.prepare(`
    SELECT u.id, u.display_name AS displayName, gm.role
    FROM game_members gm JOIN users u ON u.id = gm.user_id
    WHERE gm.game_id = ? ORDER BY gm.joined_at`).all(gameId).map((m) => ({ id: m.id, displayName: m.displayName, role: m.role }));

  const isMember = (gameId) => {
    const stmt = db.prepare('SELECT 1 FROM game_members WHERE game_id = ? AND user_id = ?');
    return (userId) => Boolean(stmt.get(gameId, userId));
  };

  function storeMessage(gameId, userId, kind, body) {
    const at = Date.now();
    const id = Number(db.prepare('INSERT INTO messages (game_id, user_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(gameId, userId, kind, JSON.stringify(body), at).lastInsertRowid);
    return { id, at };
  }

  function history(gameId) {
    return db.prepare(`
      SELECT m.id, m.kind, m.user_id, m.body, m.created_at, u.display_name
      FROM messages m JOIN users u ON u.id = m.user_id
      WHERE m.game_id = ? ORDER BY m.id DESC LIMIT ?`).all(gameId, HISTORY_LIMIT).reverse()
      .map((r) => ({ id: r.id, kind: r.kind, userId: r.user_id, name: r.display_name, at: r.created_at, ...JSON.parse(r.body) }));
  }

  // ---------- rooms ----------

  function getRoom(gameId) {
    let room = rooms.get(gameId);
    if (room) return room;
    const row = db.prepare('SELECT state FROM games WHERE id = ?').get(gameId);
    if (!row) return null;
    let state;
    try { state = JSON.parse(row.state); } catch { state = defaultState(); }
    room = { id: gameId, state, conns: new Set(), timer: null, dirty: false };
    rooms.set(gameId, room);
    return room;
  }

  function persist(room) {
    if (room.timer) { clearTimeout(room.timer); room.timer = null; }
    if (!room.dirty) return;
    room.dirty = false;
    db.prepare('UPDATE games SET state = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(room.state), Date.now(), room.id);
  }

  function schedulePersist(room) {
    room.dirty = true;
    if (room.timer) return;
    room.timer = setTimeout(() => { room.timer = null; persist(room); }, PERSIST_DELAY_MS);
    room.timer.unref?.();
  }

  function leave(conn) {
    const room = conn.room;
    if (!room) return;
    room.conns.delete(conn);
    conn.room = null;
    if (room.conns.size === 0) {
      persist(room);
      if (rooms.get(room.id) === room) rooms.delete(room.id);
    } else broadcastPresence(room);
  }

  bus.on('game.deleted', (gameId) => {
    const room = rooms.get(gameId);
    if (!room) return;
    if (room.timer) clearTimeout(room.timer);
    room.dirty = false;
    rooms.delete(gameId);
    for (const c of [...room.conns]) c.ws.close(4004, 'game deleted');
  });

  bus.on('members.changed', (gameId) => {
    const room = rooms.get(gameId);
    if (room) broadcast(room, { type: 'members', members: listMembers(gameId) });
  });

  // ---------- connections ----------

  wss.on('connection', (ws) => {
    const conn = { ws, room: null, member: null, windowStart: Date.now(), count: 0, warned: false };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    const authTimer = setTimeout(() => { if (!conn.room) ws.close(4001, 'auth timeout'); }, 5000);
    authTimer.unref?.();

    const reject = (message) => {
      send(ws, { type: 'error', code: 'auth', message });
      ws.close(4003, 'unauthorized');
    };

    ws.on('message', (data) => {
      const now = Date.now();
      if (now - conn.windowStart >= 1000) { conn.windowStart = now; conn.count = 0; conn.warned = false; }
      conn.count++;
      if (conn.count > MAX_MESSAGES_PER_SECOND * 4) return ws.close(4008, 'rate limit');
      if (conn.count > MAX_MESSAGES_PER_SECOND) {
        if (!conn.warned) { conn.warned = true; send(ws, { type: 'error', code: 'rate', message: 'Slow down a little.' }); }
        return;
      }

      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return send(ws, { type: 'error', code: 'invalid', message: 'Messages must be JSON.' }); }
      if (msg === null || typeof msg !== 'object') return send(ws, { type: 'error', code: 'invalid', message: 'Malformed message.' });

      try {
        if (!conn.room) handleJoin(conn, msg, reject);
        else handleMessage(conn, msg);
      } catch (err) {
        console.error('[realtime] handler failed:', err);
        send(ws, { type: 'error', code: 'server', message: 'Something went wrong.' });
      }
    });

    ws.on('close', () => { clearTimeout(authTimer); leave(conn); });
    ws.on('error', () => {});
  });

  function handleJoin(conn, msg, reject) {
    if (msg.type !== 'join' || typeof msg.token !== 'string' || typeof msg.gameId !== 'string') {
      return reject('Send a join message first.');
    }
    const auth = verifyToken(msg.token, config);
    if (!auth) return reject('Invalid or expired token.');
    const user = db.prepare('SELECT id, display_name FROM users WHERE id = ?').get(auth.id);
    const membership = user && db.prepare('SELECT role FROM game_members WHERE game_id = ? AND user_id = ?').get(msg.gameId, user.id);
    const game = membership && db.prepare('SELECT id, name, system FROM games WHERE id = ?').get(msg.gameId);
    if (!game) return reject('Game not found.');

    const room = getRoom(game.id);
    conn.member = { userId: user.id, name: user.display_name, role: membership.role };
    conn.room = room;
    room.conns.add(conn);
    send(conn.ws, {
      type: 'joined',
      you: { userId: user.id, name: user.display_name, role: membership.role },
      game: { id: game.id, name: game.name, system: game.system },
      members: listMembers(game.id),
      online: onlineIds(room),
      state: viewFor(room.state, conn.member),
      messages: history(game.id),
    });
    broadcastPresence(room);
  }

  function handleMessage(conn, msg) {
    const { room, member, ws } = conn;
    const ref = typeof msg.ref === 'string' || typeof msg.ref === 'number' ? { ref: msg.ref } : {};
    const err = (code, message) => send(ws, { type: 'error', code, message, ...ref });

    switch (msg.type) {
      case 'chat': {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        if (!text) return err('invalid', 'Message is empty.');
        if (text.length > MAX_CHAT_LENGTH) return err('invalid', `Messages are limited to ${MAX_CHAT_LENGTH} characters.`);
        const { id, at } = storeMessage(room.id, member.userId, 'chat', { text });
        return broadcast(room, { type: 'message', message: { id, kind: 'chat', userId: member.userId, name: member.name, at, text } });
      }

      case 'roll': {
        let result;
        try {
          result = rollExpression(msg.expr, { tokens: viewFor(room.state, member).tokens });
        } catch (e) {
          if (e instanceof DiceError) return err('roll', e.message);
          throw e;
        }
        const body = { expr: msg.expr.trim(), total: result.total, breakdown: result.breakdown };
        const { id, at } = storeMessage(room.id, member.userId, 'roll', body);
        return broadcast(room, { type: 'message', message: { id, kind: 'roll', userId: member.userId, name: member.name, at, ...body } });
      }

      case 'event': {
        const result = applyEvent(room.state, msg.event, { role: member.role, userId: member.userId, isMember: isMember(room.id) });
        if (!result.ok) {
          err(result.code, result.error);
          // Re-send the real state so a client that moved things optimistically snaps back.
          return send(ws, { type: 'state', state: viewFor(room.state, member) });
        }
        schedulePersist(room);
        return broadcastState(room);
      }

      default:
        return err('invalid', `Unknown message type "${String(msg.type).slice(0, 30)}".`);
    }
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref?.();

  return {
    /** Save everything and drop all connections (used on shutdown). */
    close() {
      clearInterval(heartbeat);
      for (const room of rooms.values()) persist(room);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
