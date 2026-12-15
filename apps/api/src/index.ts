import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import { config } from './config';
import { bull } from './bull';
import { authenticatePlugin } from './plugins/authenticate';
import { authRoutes } from './routes/auth';
import { medicationRoutes } from './routes/medications';
import { interactionRoutes } from './routes/interactions';
import { userMedicationRoutes } from './routes/user-medications';
import { doseLogRoutes } from './routes/dose-logs';
import { adherenceRoutes } from './routes/adherence';
import { redisConnection } from './queue';
import { deleteExpiredRefreshTokens } from './services/auth';

const app = Fastify({
  logger: true,
  trustProxy: config.trustProxy
});

function pingWithTimeout(ms: number): Promise<string> {
  return Promise.race([
    redisConnection.ping(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Redis PING timed out after ${ms}ms`)), ms)
    )
  ]);
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Removes expired refresh_tokens rows. Runs once at start-up (the free Render
// instance restarts after every idle spin-down, so this alone keeps the table
// small) and every 24 hours while the process stays up. A failure is logged
// and never stops the API: the rows are harmless, only wasted space.
async function sweepExpiredRefreshTokens() {
  try {
    const deleted = await deleteExpiredRefreshTokens();
    app.log.info(`Deleted ${deleted} expired refresh token row(s)`);
  } catch (err) {
    app.log.error({ err }, 'Could not delete expired refresh tokens');
  }
}

const start = async () => {
  // First statement, before any await. The queue is constructed when its route
  // module is imported, so it is already registered by the time start() runs.
  try {
    const checked = bull.assertPrefixConsistency();
    app.log.info(
      `BullMQ prefix "${bull.prefix}" verified on ${checked.queues} queue(s) and ${checked.workers} worker(s)`
    );
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  await app.register(cors, {
    origin: config.corsOrigin,
    // Required for the browser to send/receive the httpOnly refreshToken
    // cookie on cross-origin requests (localhost:3000 -> localhost:4000
    // locally, Vercel -> Render once deployed). Without this, the browser
    // silently drops Set-Cookie on the response and never attaches the
    // cookie on subsequent requests - no error, it just quietly doesn't work.
    credentials: true
  });

  await app.register(cookie);

  await app.register(authenticatePlugin);

  // Pings Redis rather than only proving the process is alive. The old
  // version returned 200 for weeks while every queue call was failing with
  // ENOTFOUND, so Render kept reporting a healthy service. The timeout
  // matters: with maxRetriesPerRequest: null, ioredis queues commands while
  // disconnected, so an unguarded PING would hang the health check instead
  // of failing it.
  app.get('/health', async (_req, reply) => {
    const timestamp = new Date().toISOString();
    try {
      await pingWithTimeout(2000);
      return { status: 'ok', redis: 'ok', timestamp };
    } catch (err) {
      app.log.error({ err }, 'Health check: Redis ping failed');
      return reply.code(503).send({ status: 'degraded', redis: 'unreachable', timestamp });
    }
  });

  await app.register(authRoutes, { prefix: '/api/v1' });
  await app.register(medicationRoutes, { prefix: '/api/v1' });
  await app.register(interactionRoutes, { prefix: '/api/v1' });
  await app.register(userMedicationRoutes, { prefix: '/api/v1' });
  await app.register(doseLogRoutes, { prefix: '/api/v1' });
  await app.register(adherenceRoutes, { prefix: '/api/v1' });

  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  void sweepExpiredRefreshTokens();
  // unref: the timer alone must not keep the process alive at shutdown.
  setInterval(() => void sweepExpiredRefreshTokens(), ONE_DAY_MS).unref();
};

start();
