import path from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../.env'), quiet: true });

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required env var: ${key} — check apps/api/.env`);
  }
  return value;
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';

// Browser requests reach the API through Vercel's /api/v1 proxy and then
// Render's own proxy, so without this every request looks like it comes
// from a proxy IP and the per-IP login limit would be shared by every user.
// With true, the client IP is the leftmost X-Forwarded-For entry. That
// entry can be faked by the caller, which is why failed logins are also
// limited per email. TRUST_PROXY overrides the default: "true" or "false".
// Hop counts like "2" are refused: Fastify 5.12 stopped supporting them
// (a number now trusts no proxy at all, see GHSA-3m5p-2c4r-xxw2), so a
// number here would silently turn the per-IP limit into one shared limit.
export function parseTrustProxy(value: string | undefined, isProduction: boolean): boolean {
  if (value === undefined || value === '') {
    return isProduction;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`TRUST_PROXY must be true or false, got: ${value}`);
}

export function parseSameSite(value: string | undefined, isProduction: boolean): 'lax' | 'none' {
  if (value === undefined || value === '' || value === 'lax') return 'lax';
  if (value === 'none') {
    if (!isProduction) {
      throw new Error('COOKIE_SAMESITE=none needs HTTPS (Secure cookies); only use it with NODE_ENV=production');
    }
    return 'none';
  }
  throw new Error(`COOKIE_SAMESITE must be lax or none, got: ${value}`);
}

export const config = {
  port: Number(process.env.PORT) || 4000,
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  databaseUrl: requireEnv('DATABASE_URL'),
  jwtAccessSecret: requireEnv('JWT_ACCESS_SECRET'),
  // Refresh tokens are random strings stored as SHA-256 hashes, not JWTs, so
  // there is no refresh secret. JWT_REFRESH_SECRET used to be required here
  // and was never read; a leftover value in .env or on Render is ignored.
  jwtAccessExpiresIn: '15m' as const,
  jwtRefreshExpiresInDays: 7,
  redisUrl: requireEnv('REDIS_URL'),
  bullPrefix: isProduction ? 'bull' : 'bull-dev',
  nodeEnv,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY, isProduction),
  // The browser reaches the API through the web app's own origin: Next
  // (locally) and Vercel (deployed) forward /api/v1/* here, see
  // apps/web/next.config.ts. So the refresh cookie is first-party and
  // SameSite=Lax works everywhere; Lax also keeps other sites from
  // triggering /auth/refresh or /auth/logout with the user's cookie.
  // COOKIE_SAMESITE=none is the way back if the frontend ever has to call
  // the API cross-site again (browsers then require Secure, and Safari
  // blocks it as a third-party cookie anyway).
  cookieSecure: isProduction,
  cookieSameSite: parseSameSite(process.env.COOKIE_SAMESITE, isProduction)
};
