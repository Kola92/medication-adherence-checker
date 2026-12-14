// Run with: npm test --workspace=web
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Client = typeof import('./api-client');

interface Captured {
  url: string;
  init: RequestInit;
}

async function captureRequest(call: (client: Client) => Promise<unknown>): Promise<Captured> {
  const client: Client = await import('./api-client');
  let captured: Captured | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    captured = { url, init };
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    await call(client);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(captured, 'no request was sent');
  return captured;
}

test('sign out sends no Content-Type, so the API does not reject it as an empty JSON body', async () => {
  const { url, init } = await captureRequest((c) => c.apiClient.logout());
  // same-origin: Vercel forwards /api/v1/* to the API (next.config.ts)
  assert.equal(url, '/api/v1/auth/logout');
  assert.equal(init.method, 'POST');
  assert.equal(init.body, undefined);
  assert.equal(init.credentials, 'include');
  assert.equal((init.headers as Record<string, string>)['Content-Type'], undefined);
});

test('requests with a body still say they are JSON', async () => {
  const { init } = await captureRequest((c) => c.apiClient.login('a@example.test', 'pw'));
  assert.equal((init.headers as Record<string, string>)['Content-Type'], 'application/json');
  assert.equal(init.body, JSON.stringify({ email: 'a@example.test', password: 'pw' }));
});

test('DELETE with no body sends no Content-Type either', async () => {
  const { init } = await captureRequest((c) => c.apiClient.deleteUserMedication('m1'));
  assert.equal(init.method, 'DELETE');
  assert.equal((init.headers as Record<string, string>)['Content-Type'], undefined);
});

test('buildHeaders adds the bearer token only on authenticated calls', async () => {
  const { buildHeaders } = await import('./api-client');
  assert.deepEqual(buildHeaders({ authenticated: true }, 't'), { Authorization: 'Bearer t' });
  assert.deepEqual(buildHeaders({}, 't'), {});
});

test('URLs are relative to this site, with query values encoded and undefined ones dropped', async () => {
  const { buildUrl } = await import('./api-client');
  assert.equal(buildUrl('/medications'), '/api/v1/medications');
  assert.equal(
    buildUrl('/medications', { search: 'a b&c', page: 2, skip: undefined }),
    '/api/v1/medications?search=a+b%26c&page=2'
  );
});
