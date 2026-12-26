import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { boot, signup } from './helpers.js';

test('registration validates input and rejects duplicates (case-insensitive)', async (t) => {
  const { srv, api } = await boot();
  t.after(() => srv.close());
  const good = { email: 'Ana@Example.com', password: 'longenough1', displayName: 'Ana' };

  assert.equal((await api('POST', '/api/auth/register', { body: { ...good, email: 'nope' } })).status, 400);
  assert.equal((await api('POST', '/api/auth/register', { body: { ...good, password: 'short' } })).status, 400);
  assert.equal((await api('POST', '/api/auth/register', { body: { ...good, displayName: '   ' } })).status, 400);
  assert.equal((await api('POST', '/api/auth/register', { body: { ...good, password: 'x'.repeat(129) } })).status, 400);

  const ok = await api('POST', '/api/auth/register', { body: good });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.user.email, 'ana@example.com');
  assert.ok(ok.json.token);
  assert.equal(ok.json.user.password_hash, undefined, 'never expose the hash');
  assert.equal(JSON.stringify(ok.json).includes('scrypt'), false);

  assert.equal((await api('POST', '/api/auth/register', { body: { ...good, email: 'ANA@example.COM' } })).status, 409);
});

test('login: right password works; wrong password and unknown email look identical', async (t) => {
  const { srv, api } = await boot();
  t.after(() => srv.close());
  await signup(api, 'ana');

  const ok = await api('POST', '/api/auth/login', { body: { email: 'ANA@example.com', password: 'correct horse battery' } });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.token);

  const wrongPw = await api('POST', '/api/auth/login', { body: { email: 'ana@example.com', password: 'wrong password!' } });
  const noUser = await api('POST', '/api/auth/login', { body: { email: 'ghost@example.com', password: 'wrong password!' } });
  assert.equal(wrongPw.status, 401);
  assert.equal(noUser.status, 401);
  assert.deepEqual(wrongPw.json, noUser.json, 'must not reveal which emails exist');

  assert.equal((await api('POST', '/api/auth/login', { body: {} })).status, 401);
  assert.equal((await api('POST', '/api/auth/login', { body: { email: 'ana@example.com', password: { $ne: 1 } } })).status, 401);
});

test('tokens: /me needs a valid token; tampered and unsigned tokens are refused', async (t) => {
  const { srv, api } = await boot();
  t.after(() => srv.close());
  const ana = await signup(api, 'ana');

  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('GET', '/api/me', { token: 'garbage' })).status, 401);
  const me = await api('GET', '/api/me', { token: ana.token });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.displayName, 'ana');

  const [h, p, s] = ana.token.split('.');
  const flipped = `${h}.${p}.${s.slice(0, -2)}${s.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal((await api('GET', '/api/me', { token: flipped })).status, 401);

  // classic attack: claim to be user 1 with the signature algorithm set to "none"
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: '1', exp: 9999999999 })}.`;
  assert.equal((await api('GET', '/api/me', { token: unsigned })).status, 401);

  // a token signed with a different secret
  const forged = `${h}.${p}.${crypto.createHmac('sha256', 'not-the-secret').update(`${h}.${p}`).digest('base64url')}`;
  assert.equal((await api('GET', '/api/me', { token: forged })).status, 401);
});

test('games: create, list, join by invite code, role-based visibility', async (t) => {
  const { srv, api } = await boot();
  t.after(() => srv.close());
  const gm = await signup(api, 'gm');
  const pia = await signup(api, 'pia');
  const eve = await signup(api, 'eve');

  assert.equal((await api('POST', '/api/games', { token: gm.token, body: { name: '', system: 'x' } })).status, 400);
  assert.equal((await api('POST', '/api/games')).status, 401);

  const created = await api('POST', '/api/games', { token: gm.token, body: { name: '  Spire  ', system: 'D&D 5e' } });
  assert.equal(created.status, 201);
  const game = created.json.game;
  assert.equal(game.name, 'Spire');
  assert.equal(game.role, 'gm');
  assert.match(game.inviteCode, /^[A-HJ-NP-Z2-9]{8}$/);

  assert.equal((await api('POST', '/api/games/join', { token: pia.token, body: { inviteCode: 'ZZZZZZZZ' } })).status, 404);
  assert.equal((await api('POST', '/api/games/join', { token: pia.token, body: { inviteCode: "' OR 1=1 --" } })).status, 404);
  const joined = await api('POST', '/api/games/join', { token: pia.token, body: { inviteCode: game.inviteCode.toLowerCase() } });
  assert.equal(joined.status, 200);
  assert.equal(joined.json.game.role, 'player');
  assert.equal(joined.json.game.inviteCode, undefined, 'players must not see the invite code');

  // joining twice does not downgrade or duplicate
  assert.equal((await api('POST', '/api/games/join', { token: gm.token, body: { inviteCode: game.inviteCode } })).json.game.role, 'gm');

  const list = await api('GET', '/api/games', { token: pia.token });
  assert.equal(list.json.games.length, 1);
  assert.equal(list.json.games[0].memberCount, 2);
  assert.equal((await api('GET', '/api/games', { token: eve.token })).json.games.length, 0);

  const detail = await api('GET', `/api/games/${game.id}`, { token: pia.token });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json.members.map((m) => m.displayName), ['gm', 'pia']);
  assert.equal((await api('GET', `/api/games/${game.id}`, { token: eve.token })).status, 404, 'outsiders get 404, not 403');
});

test('games: only the GM can regenerate the invite or delete', async (t) => {
  const { srv, api } = await boot();
  t.after(() => srv.close());
  const gm = await signup(api, 'gm');
  const pia = await signup(api, 'pia');
  const eve = await signup(api, 'eve');
  const game = (await api('POST', '/api/games', { token: gm.token, body: { name: 'G', system: 'S' } })).json.game;
  await api('POST', '/api/games/join', { token: pia.token, body: { inviteCode: game.inviteCode } });

  assert.equal((await api('POST', `/api/games/${game.id}/invite/regenerate`, { token: pia.token })).status, 403);
  assert.equal((await api('DELETE', `/api/games/${game.id}`, { token: pia.token })).status, 403);
  assert.equal((await api('DELETE', `/api/games/${game.id}`, { token: eve.token })).status, 404);

  const regen = await api('POST', `/api/games/${game.id}/invite/regenerate`, { token: gm.token });
  assert.notEqual(regen.json.game.inviteCode, game.inviteCode);
  assert.equal((await api('POST', '/api/games/join', { token: eve.token, body: { inviteCode: game.inviteCode } })).status, 404, 'old code is dead');

  assert.equal((await api('DELETE', `/api/games/${game.id}`, { token: gm.token })).status, 204);
  assert.equal((await api('GET', '/api/games', { token: gm.token })).json.games.length, 0);
  assert.equal((await api('GET', `/api/games/${game.id}`, { token: pia.token })).status, 404);
});

test('hardening: bad JSON, unknown routes, oversized bodies, security headers', async (t) => {
  const { srv, api, base } = await boot();
  t.after(() => srv.close());
  assert.equal((await api('POST', '/api/auth/login', { body: '{not json' })).status, 400);
  assert.equal((await api('GET', '/api/nope')).status, 404);
  const big = await api('POST', '/api/auth/login', { body: JSON.stringify({ email: 'a'.repeat(200_000) }) });
  assert.equal(big.status, 413);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.headers.get('x-powered-by'), null);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
});

test('CORS only allows configured origins', async (t) => {
  const { srv, base } = await boot({ allowedOrigins: 'https://gblx1.github.io' });
  t.after(() => srv.close());
  const allowed = await fetch(`${base}/api/health`, { headers: { origin: 'https://gblx1.github.io' } });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://gblx1.github.io');
  const denied = await fetch(`${base}/api/health`, { headers: { origin: 'https://evil.example' } });
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('login attempts are rate limited', async (t) => {
  const { srv, api } = await boot({ authRateLimit: 3 });
  t.after(() => srv.close());
  const attempt = () => api('POST', '/api/auth/login', { body: { email: 'a@b.co', password: 'whatever123' } });
  assert.equal((await attempt()).status, 401);
  assert.equal((await attempt()).status, 401);
  assert.equal((await attempt()).status, 401);
  assert.equal((await attempt()).status, 429);
});
