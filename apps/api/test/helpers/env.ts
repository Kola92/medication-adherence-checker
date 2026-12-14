// Import this first in every test file. src/config.ts reads the environment
// the moment it is imported, and it loads apps/api/.env without overriding
// values that are already set, so setting them here keeps tests away from
// the real database, Redis and secrets in .env.
//
// DATABASE_URL points at a port nothing listens on unless TEST_DATABASE_URL
// is set, so a unit test that touches the database by mistake fails loudly.
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL || 'postgres://unused:unused@127.0.0.1:1/unused';
process.env.JWT_ACCESS_SECRET = 'test-access-secret-not-used-anywhere-real';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-not-used-anywhere-real';
process.env.REDIS_URL = 'redis://127.0.0.1:1';
delete process.env.NODE_ENV;
delete process.env.TRUST_PROXY;
