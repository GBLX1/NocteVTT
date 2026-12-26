import crypto from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { tx } from './db.js';
import { DUMMY_HASH, hashPassword, requireAuth, signToken, verifyPassword } from './auth.js';
import { defaultState } from './state.js';

const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid mix-ups
const newInviteCode = () => Array.from({ length: 8 }, () => INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)]).join('');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const str = (v, min, max) => (typeof v === 'string' && v.trim().length >= min && v.trim().length <= max ? v.trim() : null);

export function createRouter({ db, config, bus }) {
  const router = express.Router();
  const auth = requireAuth(config);
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: config.authRateLimit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
  });

  const publicUser = (u) => ({ id: u.id, email: u.email, displayName: u.display_name });

  // ---------- accounts ----------

  router.post('/auth/register', authLimiter, async (req, res) => {
    const email = str(req.body?.email, 3, 254)?.toLowerCase();
    const displayName = str(req.body?.displayName, 1, 32);
    const password = req.body?.password;
    if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (!displayName) return res.status(400).json({ error: 'Display name must be 1-32 characters.' });
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be 8-128 characters.' });
    }
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
      return res.status(409).json({ error: 'That email is already registered.' });
    }
    const hash = await hashPassword(password);
    let id;
    try {
      id = Number(db.prepare('INSERT INTO users (email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(email, displayName, hash, Date.now()).lastInsertRowid);
    } catch {
      return res.status(409).json({ error: 'That email is already registered.' }); // lost a race with another signup
    }
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    res.status(201).json({ token: signToken(user, config), user: publicUser(user) });
  });

  router.post('/auth/login', authLimiter, async (req, res) => {
    const email = str(req.body?.email, 3, 254)?.toLowerCase();
    const password = req.body?.password;
    const user = email ? db.prepare('SELECT * FROM users WHERE email = ?').get(email) : undefined;
    const valid = typeof password === 'string' && password.length <= 128
      && (await verifyPassword(password, user ? user.password_hash : DUMMY_HASH)) && Boolean(user);
    if (!valid) return res.status(401).json({ error: 'Invalid email or password.' });
    res.json({ token: signToken(user, config), user: publicUser(user) });
  });

  router.get('/me', auth, (req, res) => {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    res.json({ user: publicUser(user) });
  });

  // ---------- games ----------

  const membership = (gameId, userId) =>
    db.prepare('SELECT role FROM game_members WHERE game_id = ? AND user_id = ?').get(gameId, userId);

  const summary = (row, role) => ({
    id: row.id,
    name: row.name,
    system: row.system,
    role,
    updatedAt: row.updated_at,
    ...(role === 'gm' ? { inviteCode: row.invite_code } : {}),
  });

  router.get('/games', auth, (req, res) => {
    const rows = db.prepare(`
      SELECT g.*, m.role,
             (SELECT COUNT(*) FROM game_members WHERE game_id = g.id) AS member_count
      FROM games g JOIN game_members m ON m.game_id = g.id
      WHERE m.user_id = ? ORDER BY g.updated_at DESC`).all(req.user.id);
    res.json({ games: rows.map((r) => ({ ...summary(r, r.role), memberCount: r.member_count })) });
  });

  router.post('/games', auth, (req, res) => {
    const name = str(req.body?.name, 1, 60);
    const system = str(req.body?.system, 1, 40);
    if (!name || !system) return res.status(400).json({ error: 'Game name (1-60) and system (1-40) are required.' });
    const id = crypto.randomUUID();
    const now = Date.now();
    tx(db, () => {
      db.prepare('INSERT INTO games (id, name, system, owner_id, invite_code, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, name, system, req.user.id, newInviteCode(), JSON.stringify(defaultState()), now, now);
      db.prepare('INSERT INTO game_members (game_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(id, req.user.id, 'gm', now);
    });
    res.status(201).json({ game: summary(db.prepare('SELECT * FROM games WHERE id = ?').get(id), 'gm') });
  });

  router.post('/games/join', auth, (req, res) => {
    const code = typeof req.body?.inviteCode === 'string' ? req.body.inviteCode.trim().toUpperCase() : '';
    const game = /^[A-Z0-9]{8}$/.test(code) ? db.prepare('SELECT * FROM games WHERE invite_code = ?').get(code) : undefined;
    if (!game) return res.status(404).json({ error: 'No game found for that invite code.' });
    db.prepare('INSERT OR IGNORE INTO game_members (game_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
      .run(game.id, req.user.id, 'player', Date.now());
    bus.emit('members.changed', game.id);
    res.json({ game: summary(game, membership(game.id, req.user.id).role) });
  });

  router.get('/games/:id', auth, (req, res) => {
    const m = membership(req.params.id, req.user.id);
    if (!m) return res.status(404).json({ error: 'Game not found.' }); // 404, not 403: don't reveal which games exist
    const game = db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id);
    const members = db.prepare(`
      SELECT u.id, u.display_name AS displayName, gm.role
      FROM game_members gm JOIN users u ON u.id = gm.user_id WHERE gm.game_id = ? ORDER BY gm.joined_at`).all(game.id);
    res.json({ game: summary(game, m.role), members: members.map((x) => ({ ...x })) });
  });

  router.post('/games/:id/invite/regenerate', auth, (req, res) => {
    const m = membership(req.params.id, req.user.id);
    if (!m) return res.status(404).json({ error: 'Game not found.' });
    if (m.role !== 'gm') return res.status(403).json({ error: 'Only the GM can do that.' });
    db.prepare('UPDATE games SET invite_code = ? WHERE id = ?').run(newInviteCode(), req.params.id);
    res.json({ game: summary(db.prepare('SELECT * FROM games WHERE id = ?').get(req.params.id), 'gm') });
  });

  router.delete('/games/:id', auth, (req, res) => {
    const m = membership(req.params.id, req.user.id);
    if (!m) return res.status(404).json({ error: 'Game not found.' });
    if (m.role !== 'gm') return res.status(403).json({ error: 'Only the GM can delete a game.' });
    bus.emit('game.deleted', req.params.id); // closes live rooms first so nothing re-saves the game
    db.prepare('DELETE FROM games WHERE id = ?').run(req.params.id);
    res.status(204).end();
  });

  return router;
}
