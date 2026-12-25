import crypto from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('hex'), key.toString('hex')].join('$');
}

export async function verifyPassword(password, stored) {
  const [alg, N, r, p, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(keyHex, 'hex');
  const key = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(key, expected);
}

// Used to burn the same CPU time when an email doesn't exist, so response timing
// doesn't reveal which emails are registered.
export const DUMMY_HASH = await hashPassword('dummy-password-for-timing');

export function signToken(user, config) {
  return jwt.sign({ sub: String(user.id), name: user.display_name }, config.jwtSecret, {
    algorithm: 'HS256',
    expiresIn: config.tokenTtl,
  });
}

/** Returns { id, name } or null. Pins the algorithm so tokens can't be forged via `alg` tricks. */
export function verifyToken(token, config) {
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
    return { id: Number(payload.sub), name: String(payload.name ?? '') };
  } catch {
    return null;
  }
}

export function requireAuth(config) {
  return (req, res, next) => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer (.+)$/.exec(header);
    const user = match ? verifyToken(match[1], config) : null;
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  };
}
