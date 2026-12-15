import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as authService from '../services/auth';
import { AuthError, normaliseEmail } from '../services/auth';
import { AttemptLimiter } from '../services/attempt-limiter';
import { config } from '../config';
import { pool } from '../db';

const emailPasswordNameSchema = {
  body: {
    type: 'object',
    required: ['email', 'password', 'name'],
    properties: {
      email: { type: 'string', format: 'email' },
      password: { type: 'string', minLength: 8 },
      name: { type: 'string', minLength: 1, maxLength: 255 },
      timezone: { type: 'string', minLength: 1, maxLength: 50 }
    }
  }
};

const emailPasswordSchema = {
  body: {
    type: 'object',
    required: ['email', 'password'],
    properties: {
      email: { type: 'string', format: 'email' },
      password: { type: 'string' }
    }
  }
};

const REFRESH_COOKIE_NAME = 'refreshToken';
const REFRESH_COOKIE_PATH = '/api/v1/auth';

// Setting and clearing must use the same attributes. In production the
// cookie is SameSite=None; Secure, and a browser ignores a cross-site
// Set-Cookie that clears it with the default SameSite=Lax and no Secure,
// so the old logout left the cookie in place.
export function refreshCookieOptions(
  settings: { secure: boolean; sameSite: 'none' | 'lax' } = {
    secure: config.cookieSecure,
    sameSite: config.cookieSameSite
  }
) {
  return {
    httpOnly: true,
    secure: settings.secure,
    sameSite: settings.sameSite,
    path: REFRESH_COOKIE_PATH
  };
}

function setRefreshCookie(reply: FastifyReply, refreshToken: string) {
  reply.setCookie(REFRESH_COOKIE_NAME, refreshToken, {
    ...refreshCookieOptions(),
    maxAge: config.jwtRefreshExpiresInDays * 24 * 60 * 60
  });
}

function clearRefreshCookie(reply: FastifyReply) {
  reply.clearCookie(REFRESH_COOKIE_NAME, refreshCookieOptions());
}

// Login and register both cost a bcrypt hash (about a quarter of a second of
// CPU at cost 12), so both count against the per-IP limit. Wrong passwords
// also count against the email, which still holds if the IP is faked.
//
// Sign-up answers 409 for an email that already has an account, so it tells
// anyone whether an email is registered. Hiding that needs a "check your
// inbox" sign-up, which needs email to real users, and the worker can only
// send from Resend's test address (it delivers to the account owner only).
// Until a sending domain exists, sign-ups get their own, tighter per-IP
// limit so the 409 can't be used to check emails in bulk.
export const AUTH_LIMITS = {
  perIp: { limit: 20, windowMs: 15 * 60 * 1000 },
  failedLoginsPerEmail: { limit: 5, windowMs: 15 * 60 * 1000 },
  registrationsPerIp: { limit: 5, windowMs: 60 * 60 * 1000 }
};

type AuthService = Pick<
  typeof authService,
  'registerUser' | 'loginUser' | 'rotateRefreshToken' | 'revokeRefreshToken'
>;

// Everything is optional; tests pass their own limiters and a fake service
// so they can run without a database.
export interface AuthRoutesOptions {
  ipLimiter?: AttemptLimiter;
  emailLimiter?: AttemptLimiter;
  registerLimiter?: AttemptLimiter;
  service?: AuthService;
}

function tooManyAttempts(reply: FastifyReply, retryAfterSeconds: number) {
  return reply
    .status(429)
    .header('Retry-After', String(retryAfterSeconds))
    .send({ error: 'Too many attempts. Please wait and try again.' });
}

export async function authRoutes(app: FastifyInstance, opts: AuthRoutesOptions = {}) {
  const ipLimiter = opts.ipLimiter ?? new AttemptLimiter(AUTH_LIMITS.perIp);
  const emailLimiter = opts.emailLimiter ?? new AttemptLimiter(AUTH_LIMITS.failedLoginsPerEmail);
  const registerLimiter =
    opts.registerLimiter ?? new AttemptLimiter(AUTH_LIMITS.registrationsPerIp);
  const { registerUser, loginUser, rotateRefreshToken, revokeRefreshToken } =
    opts.service ?? authService;

  // Returns true if the request was turned away.
  function rejectIfIpLimited(request: FastifyRequest, reply: FastifyReply): boolean {
    const wait = ipLimiter.retryAfterSeconds(request.ip);
    if (wait > 0) {
      request.log.warn({ ip: request.ip, url: request.url }, 'Auth rate limit hit (IP)');
      tooManyAttempts(reply, wait);
      return true;
    }
    ipLimiter.hit(request.ip);
    return false;
  }

  app.post('/auth/register', { schema: emailPasswordNameSchema }, async (request, reply) => {
    const { email, password, name, timezone } = request.body as {
      email: string;
      password: string;
      name: string;
      timezone?: string;
    };

    if (rejectIfIpLimited(request, reply)) {
      return reply;
    }

    const registerWait = registerLimiter.retryAfterSeconds(request.ip);
    if (registerWait > 0) {
      request.log.warn({ ip: request.ip }, 'Auth rate limit hit (sign-up)');
      return tooManyAttempts(reply, registerWait);
    }
    registerLimiter.hit(request.ip);

    try {
      const result = await registerUser(email, password, name, timezone);
      setRefreshCookie(reply, result.refreshToken);
      return reply.status(201).send({ user: result.user, accessToken: result.accessToken });
    } catch (err) {
      if (err instanceof AuthError) {
        return reply.status(err.statusCode).send({ error: err.message });
      }
      request.log.error(err);
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  app.post('/auth/login', { schema: emailPasswordSchema }, async (request, reply) => {
    const { email, password } = request.body as { email: string; password: string };

    if (rejectIfIpLimited(request, reply)) {
      return reply;
    }

    const key = normaliseEmail(email);
    const emailWait = emailLimiter.retryAfterSeconds(key);
    if (emailWait > 0) {
      request.log.warn({ ip: request.ip }, 'Auth rate limit hit (email)');
      return tooManyAttempts(reply, emailWait);
    }

    try {
      const result = await loginUser(email, password);
      emailLimiter.reset(key);
      setRefreshCookie(reply, result.refreshToken);
      return reply.status(200).send({ user: result.user, accessToken: result.accessToken });
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.statusCode === 401) {
          emailLimiter.hit(key);
        }
        return reply.status(err.statusCode).send({ error: err.message });
      }
      request.log.error(err);
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  app.post('/auth/refresh', async (request, reply) => {
    const refreshToken = request.cookies[REFRESH_COOKIE_NAME];

    if (!refreshToken) {
      return reply.status(401).send({ error: 'No refresh token cookie present' });
    }

    try {
      const result = await rotateRefreshToken(refreshToken);
      if (result.refreshToken) {
        setRefreshCookie(reply, result.refreshToken);
      }
      return reply.status(200).send({ accessToken: result.accessToken });
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.code === 'REFRESH_TOKEN_REUSE') {
          request.log.warn({ ip: request.ip }, 'Rotated refresh token reused; revoked all sessions for its user');
        }
        clearRefreshCookie(reply);
        return reply.status(err.statusCode).send({ error: err.message });
      }
      request.log.error(err);
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  app.post('/auth/logout', async (request, reply) => {
    const refreshToken = request.cookies[REFRESH_COOKIE_NAME];

    if (refreshToken) {
      await revokeRefreshToken(refreshToken);
    }

    clearRefreshCookie(reply);
    return reply.status(204).send();
  });

  // Used by the frontend to hydrate full user state (name, timezone) after
  // a silent /auth/refresh on page load — the access token JWT payload
  // only carries { userId, email }, not enough to render the UI correctly.
  app.get('/auth/me', { onRequest: [app.authenticate] }, async (request, reply) => {
    const userId = request.user!.userId;

    const result = await pool.query(
      'SELECT id, email, name, timezone FROM users WHERE id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return reply.status(404).send({ error: 'User not found' });
    }

    return reply.send({ user: result.rows[0] });
  });
}
