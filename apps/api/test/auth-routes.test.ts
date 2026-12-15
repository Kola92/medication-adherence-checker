import './helpers/env';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { authRoutes, refreshCookieOptions, AUTH_LIMITS } from '../src/routes/auth';
import { authenticatePlugin } from '../src/plugins/authenticate';
import { AttemptLimiter } from '../src/services/attempt-limiter';
import { AuthError, RefreshResult } from '../src/services/auth';

const USER = { id: 'u1', email: 'kola@example.test', name: 'Kola', timezone: 'Africa/Lagos' };
const GOOD_PASSWORD = 'correct horse battery';

// In-memory stand-in for services/auth.ts, so these tests need no database.
function fakeService() {
  const calls = { login: 0, register: 0, rotate: [] as string[], revoke: [] as string[] };
  let nextRefresh: RefreshResult | AuthError = { accessToken: 'access-2', refreshToken: 'refresh-2' };
  return {
    calls,
    setRefreshResult(result: RefreshResult | AuthError) {
      nextRefresh = result;
    },
    service: {
      async loginUser(email: string, password: string) {
        calls.login++;
        if (email.toLowerCase() !== USER.email || password !== GOOD_PASSWORD) {
          throw new AuthError('Invalid email or password');
        }
        return { user: USER, accessToken: 'access-1', refreshToken: 'refresh-1' };
      },
      async registerUser() {
        calls.register++;
        return { user: USER, accessToken: 'access-1', refreshToken: 'refresh-1' };
      },
      async rotateRefreshToken(token: string) {
        calls.rotate.push(token);
        if (nextRefresh instanceof AuthError) throw nextRefresh;
        return nextRefresh;
      },
      async revokeRefreshToken(token: string) {
        calls.revoke.push(token);
      }
    }
  };
}

let app: FastifyInstance;
let fake: ReturnType<typeof fakeService>;

beforeEach(async () => {
  fake = fakeService();
  app = Fastify();
  await app.register(cookie);
  await app.register(authenticatePlugin);
  await app.register(authRoutes, {
    prefix: '/api/v1',
    ipLimiter: new AttemptLimiter(AUTH_LIMITS.perIp),
    emailLimiter: new AttemptLimiter(AUTH_LIMITS.failedLoginsPerEmail),
    registerLimiter: new AttemptLimiter(AUTH_LIMITS.registrationsPerIp),
    service: fake.service
  });
});

function login(email: string, password: string, ip = '203.0.113.10') {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { email, password },
    remoteAddress: ip
  });
}

function cookieHeader(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  const found = list.find((c) => c.startsWith('refreshToken='));
  assert.ok(found, 'expected a refreshToken Set-Cookie header');
  return found;
}

// Cookie attributes other than value, Max-Age and Expires.
function attributes(setCookie: string): string[] {
  return setCookie
    .split(';')
    .slice(1)
    .map((p) => p.trim())
    .filter((p) => !/^(max-age|expires)=/i.test(p))
    .sort();
}

test('login: the 6th wrong password for one email in 15 minutes gets 429', async () => {
  for (let i = 0; i < AUTH_LIMITS.failedLoginsPerEmail.limit; i++) {
    const res = await login(USER.email, 'wrong password');
    assert.equal(res.statusCode, 401);
  }
  const blocked = await login(USER.email, GOOD_PASSWORD);
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 0);
  // the password was never checked once blocked
  assert.equal(fake.calls.login, AUTH_LIMITS.failedLoginsPerEmail.limit);
});

test('login: the email limit ignores letter case and holds across IPs', async () => {
  for (let i = 0; i < AUTH_LIMITS.failedLoginsPerEmail.limit; i++) {
    await login(i % 2 ? 'KOLA@example.test' : 'kola@EXAMPLE.test', 'wrong', `198.51.100.${i}`);
  }
  const blocked = await login(USER.email, GOOD_PASSWORD, '192.0.2.99');
  assert.equal(blocked.statusCode, 429);
});

test('login: a successful sign-in clears earlier failures for that email', async () => {
  for (let i = 0; i < AUTH_LIMITS.failedLoginsPerEmail.limit - 1; i++) {
    await login(USER.email, 'wrong');
  }
  assert.equal((await login(USER.email, GOOD_PASSWORD)).statusCode, 200);
  for (let i = 0; i < AUTH_LIMITS.failedLoginsPerEmail.limit - 1; i++) {
    assert.equal((await login(USER.email, 'wrong')).statusCode, 401);
  }
});

test('login and register share a per-IP limit', async () => {
  const ip = '203.0.113.77';
  for (let i = 0; i < AUTH_LIMITS.perIp.limit; i++) {
    // a different email each time, so only the IP limit can trip
    const res = await login(`user${i}@example.test`, 'wrong', ip);
    assert.equal(res.statusCode, 401);
  }
  const register = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'new@example.test', password: 'long enough pw', name: 'New' },
    remoteAddress: ip
  });
  assert.equal(register.statusCode, 429);
  assert.equal(fake.calls.register, 0);

  // another IP is unaffected
  assert.equal((await login(USER.email, GOOD_PASSWORD, '203.0.113.78')).statusCode, 200);
});

function register(email: string, ip: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email, password: 'long enough pw', name: 'New' },
    remoteAddress: ip
  });
}

test('register: the 6th sign-up from one IP in an hour gets 429', async () => {
  const ip = '203.0.113.50';
  for (let i = 0; i < AUTH_LIMITS.registrationsPerIp.limit; i++) {
    assert.equal((await register(`new${i}@example.test`, ip)).statusCode, 201);
  }
  const blocked = await register('one-more@example.test', ip);
  assert.equal(blocked.statusCode, 429);
  assert.ok(Number(blocked.headers['retry-after']) > 15 * 60, 'waits out the hour, not 15 minutes');
  assert.equal(fake.calls.register, AUTH_LIMITS.registrationsPerIp.limit);

  // sign-in from that IP and sign-up from another IP are unaffected
  assert.equal((await login(USER.email, GOOD_PASSWORD, ip)).statusCode, 200);
  assert.equal((await register('elsewhere@example.test', '203.0.113.51')).statusCode, 201);
});

test('refresh: sends the rotated token back as the cookie', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    cookies: { refreshToken: 'refresh-1' }
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { accessToken: 'access-2' });
  assert.match(cookieHeader(res), /^refreshToken=refresh-2;/);
  assert.deepEqual(fake.calls.rotate, ['refresh-1']);
});

test('refresh: grace path returns an access token and leaves the cookie alone', async () => {
  fake.setRefreshResult({ accessToken: 'access-grace' });
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    cookies: { refreshToken: 'refresh-1' }
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { accessToken: 'access-grace' });
  assert.equal(res.headers['set-cookie'], undefined);
});

test('refresh: a dead token gets 401 and its cookie cleared', async () => {
  fake.setRefreshResult(new AuthError('Refresh token has been revoked', 401, 'REFRESH_TOKEN_REUSE'));
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/refresh',
    cookies: { refreshToken: 'stolen' }
  });
  assert.equal(res.statusCode, 401);
  assert.match(cookieHeader(res), /^refreshToken=;/);
  assert.match(cookieHeader(res), /Max-Age=0/);
});

test('logout: revokes the token and clears the cookie with the attributes it was set with', async () => {
  const loggedIn = await login(USER.email, GOOD_PASSWORD);
  const set = cookieHeader(loggedIn);

  // what the fixed web client sends: no Content-Type, no body
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    cookies: { refreshToken: 'refresh-1' }
  });
  assert.equal(res.statusCode, 204);
  assert.deepEqual(fake.calls.revoke, ['refresh-1']);

  const cleared = cookieHeader(res);
  assert.match(cleared, /^refreshToken=;/);
  assert.deepEqual(attributes(cleared), attributes(set));
});

test('production cookie settings: the clearing cookie is also Secure and SameSite=None', async () => {
  const prod = refreshCookieOptions({ secure: true, sameSite: 'none' });
  const probe = Fastify();
  await probe.register(cookie);
  probe.get('/set', async (_req, reply) => reply.setCookie('refreshToken', 'x', prod).send());
  probe.get('/clear', async (_req, reply) => reply.clearCookie('refreshToken', prod).send());

  const set = cookieHeader(await probe.inject({ url: '/set' }));
  const cleared = cookieHeader(await probe.inject({ url: '/clear' }));
  assert.match(cleared, /Secure/);
  assert.match(cleared, /SameSite=None/);
  assert.deepEqual(attributes(cleared), attributes(set));
});

test('why the web client fix matters: a JSON Content-Type with no body never reaches logout', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/logout',
    headers: { 'content-type': 'application/json', 'content-length': '0' },
    cookies: { refreshToken: 'refresh-1' }
  });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(fake.calls.revoke, []);
});
