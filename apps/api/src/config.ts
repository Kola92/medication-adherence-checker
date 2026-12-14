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

// Render puts a proxy in front of the API, so without this every request
// looks like it comes from the proxy's IP and the per-IP login limit would
// be shared by every user. TRUST_PROXY overrides the default: "true",
// "false", or a hop count like "1".
function parseTrustProxy(value: string | undefined): boolean | number {
  if (value === undefined || value === '') {
    return isProduction;
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  const hops = Number(value);
  if (Number.isInteger(hops) && hops >= 0) return hops;
  throw new Error(`TRUST_PROXY must be true, false or a hop count, got: ${value}`);
}

export const config = {
  port: Number(process.env.PORT) || 4000,
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  databaseUrl: requireEnv('DATABASE_URL'),
  jwtAccessSecret: requireEnv('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: requireEnv('JWT_REFRESH_SECRET'),
  jwtAccessExpiresIn: '15m' as const,
  jwtRefreshExpiresInDays: 7,
  redisUrl: requireEnv('REDIS_URL'),
  bullPrefix: isProduction ? 'bull' : 'bull-dev',
  nodeEnv,
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  // Local dev: frontend (localhost:3000) and backend (localhost:4000) are
  // different ports but the same registrable site, so SameSite=Lax works
  // over plain http. Deployed: Vercel + Render are genuinely different
  // sites, which requires SameSite=None - and browsers refuse SameSite=None
  // without Secure, so Secure must be true there. Not a free choice; this
  // pairing is a browser requirement, not a preference.
  cookieSecure: isProduction,
  cookieSameSite: (isProduction ? 'none' : 'lax') as 'none' | 'lax'
};
