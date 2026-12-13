import http from 'http';
import { config } from './config';
import { connection as redis } from './reminderQueue';

async function pingRedis(ms: number): Promise<void> {
  await Promise.race([
    redis.ping(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Redis PING timed out after ${ms}ms`)), ms)
    )
  ]);
}

// Render's free tier only offers a Background Worker service type on paid
// plans - the free tier only has Web Service, Postgres, Redis, and static
// sites. This bare http server exists solely so Render has an HTTP surface
// to health-check; it carries no application logic of its own. Deliberately
// plain node:http rather than Express/Fastify - a single route doesn't
// justify a new dependency in a process that otherwise has none.
export function startHealthServer(): void {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      const timestamp = new Date().toISOString();
      // Same reasoning as the API's /health: prove Redis answers, and fail
      // fast instead of hanging while ioredis queues commands offline.
      pingRedis(2000)
        .then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', redis: 'ok', timestamp }));
        })
        .catch((err) => {
          console.error('Health check: Redis ping failed', err);
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'degraded', redis: 'unreachable', timestamp }));
        });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.listen(config.port, '0.0.0.0', () => {
    console.log(`Health check server listening on 0.0.0.0:${config.port}`);
  });
}
