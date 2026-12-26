import { WebSocket } from 'ws';
import { startServer } from '../src/index.js';

export async function boot(overrides = {}) {
  const srv = await startServer({
    port: 0, dbPath: ':memory:', jwtSecret: 'test-secret-'.repeat(4), authRateLimit: 1000, ...overrides,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const api = async (method, path, { token, body, headers } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    return { status: res.status, json, headers: res.headers };
  };
  return { srv, base, api };
}

export async function signup(api, name) {
  const r = await api('POST', '/api/auth/register', {
    body: { email: `${name}@example.com`, password: 'correct horse battery', displayName: name },
  });
  if (r.status !== 201) throw new Error(`signup failed: ${JSON.stringify(r.json)}`);
  return { token: r.json.token, id: r.json.user.id, name };
}

/** A WebSocket client that records every message and lets tests wait for "the next message matching X". */
export function wsClient(port, { origin } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { headers: { origin } } : undefined);
  const all = [];
  const waiters = [];
  let cursor = 0;

  function tryResolve() {
    for (let w = 0; w < waiters.length; w++) {
      for (let i = cursor; i < all.length; i++) {
        if (waiters[w].pred(all[i])) {
          const [waiter] = waiters.splice(w, 1);
          cursor = i + 1;
          waiter.resolve(all[i]);
          return tryResolve();
        }
      }
    }
  }

  ws.on('message', (d) => { all.push(JSON.parse(d.toString())); tryResolve(); });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));

  const client = {
    ws, all, opened, closed,
    send: (obj) => ws.send(JSON.stringify(obj)),
    next(pred, ms = 2000) {
      return new Promise((resolve, reject) => {
        const waiter = { pred, resolve: (m) => { clearTimeout(timer); resolve(m); } };
        const timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`timed out waiting for a message; unread so far: ${JSON.stringify(all.slice(cursor)).slice(0, 600)}`));
        }, ms);
        waiters.push(waiter);
        tryResolve();
      });
    },
    async join(token, gameId) {
      await opened;
      client.send({ type: 'join', token, gameId });
      return client.next((m) => m.type === 'joined' || m.type === 'error');
    },
    event: (event) => client.send({ type: 'event', event }),
    close: () => ws.close(),
  };
  return client;
}

/** A GM, a player who joined by invite code, both connected to the game's room. */
export async function setupGame(t, opts) {
  const { srv, api } = await boot(opts);
  t.after(() => srv.close());
  const gm = await signup(api, 'gm');
  const pia = await signup(api, 'pia');
  const created = await api('POST', '/api/games', { token: gm.token, body: { name: 'The Sunken Spire', system: 'D&D 5e' } });
  const game = created.json.game;
  await api('POST', '/api/games/join', { token: pia.token, body: { inviteCode: game.inviteCode } });

  const gmWs = wsClient(srv.port);
  const plWs = wsClient(srv.port);
  t.after(() => { gmWs.close(); plWs.close(); });
  const gmJoined = await gmWs.join(gm.token, game.id);
  const plJoined = await plWs.join(pia.token, game.id);
  return { srv, api, gm, pia, game, gmWs, plWs, gmJoined, plJoined };
}

/** Wait until every message sent before this point has been delivered to `ws` (messages arrive in order). */
export async function barrier(sender, receiver, label = 'barrier') {
  sender.send({ type: 'chat', text: label });
  await receiver.next((m) => m.type === 'message' && m.message.text === label);
}
