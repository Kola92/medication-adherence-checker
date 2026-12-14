// Run with: npm test --workspace=web
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nextConfig, { apiProxyTarget } from './next.config';

test('forwards /api/v1/* to the API, keeping the path', async () => {
  const saved = process.env.API_PROXY_TARGET;
  process.env.API_PROXY_TARGET = 'https://medtrack-api.example.test/';
  try {
    const rewrites = await nextConfig.rewrites!();
    assert.deepEqual(rewrites, [
      {
        source: '/api/v1/:path*',
        destination: 'https://medtrack-api.example.test/api/v1/:path*'
      }
    ]);
  } finally {
    if (saved === undefined) delete process.env.API_PROXY_TARGET;
    else process.env.API_PROXY_TARGET = saved;
  }
});

test('defaults to the local API outside Vercel', () => {
  assert.equal(apiProxyTarget({}), 'http://localhost:4000');
});

test('fails the Vercel build when the target is missing', () => {
  assert.throws(() => apiProxyTarget({ VERCEL: '1' }), /API_PROXY_TARGET is not set/);
});

test('rejects a target with a path, like the old doubled /api/v1 mistake', () => {
  assert.throws(
    () => apiProxyTarget({ API_PROXY_TARGET: 'https://medtrack-api-wuad.onrender.com/api/v1' }),
    /bare origin/
  );
  assert.throws(() => apiProxyTarget({ API_PROXY_TARGET: 'medtrack-api-wuad.onrender.com' }), /bare origin/);
});
