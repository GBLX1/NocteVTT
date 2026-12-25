import crypto from 'node:crypto';

/**
 * Central configuration. Everything comes from environment variables so the same
 * code runs locally and on a host. `overrides` exists for tests.
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const isProd = (overrides.nodeEnv ?? env.NODE_ENV) === 'production';

  let jwtSecret = overrides.jwtSecret ?? env.JWT_SECRET;
  if (!jwtSecret) {
    if (isProd) throw new Error('JWT_SECRET must be set when NODE_ENV=production');
    jwtSecret = crypto.randomBytes(32).toString('hex');
    console.warn('[config] JWT_SECRET not set: using a random dev secret (everyone is logged out on restart).');
  } else if (isProd && jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters in production');
  }

  const defaultOrigins = 'https://gblx1.github.io,http://localhost:8080,http://127.0.0.1:8080';
  return {
    isProd,
    port: Number(overrides.port ?? env.PORT ?? 3000),
    dbPath: overrides.dbPath ?? env.DB_PATH ?? './data/nocte.db',
    jwtSecret,
    tokenTtl: '7d',
    allowedOrigins: String(overrides.allowedOrigins ?? env.ALLOWED_ORIGINS ?? defaultOrigins)
      .split(',').map((s) => s.trim()).filter(Boolean),
    // Number of reverse-proxy hops in front of the server (hosts like Render/Fly use 1).
    // Needed so rate limiting sees the real client IP instead of the proxy's.
    trustProxy: Number(overrides.trustProxy ?? env.TRUST_PROXY ?? 0),
    authRateLimit: Number(overrides.authRateLimit ?? env.AUTH_RATE_LIMIT ?? 20),
  };
}
