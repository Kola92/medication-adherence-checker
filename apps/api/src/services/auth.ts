import { pool } from '../db';
import { hashPassword, verifyPassword } from './password';
import crypto from 'crypto';
import { signAccessToken, generateRefreshToken, hashRefreshToken } from './tokens';
import { config } from '../config';

export type AuthErrorCode = 'REFRESH_TOKEN_REUSE';

export class AuthError extends Error {
  constructor(
    message: string,
    public statusCode: number = 401,
    public code?: AuthErrorCode
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

// How long an already-rotated refresh token is still accepted. Two tabs can
// refresh at the same moment with the same cookie: the first one rotates it,
// the second arrives with the old token a moment later. Inside this window the
// second gets an access token (the browser already holds the new cookie from
// the first). Outside it, the old token showing up again means a copy of it
// is in someone else's hands.
export const REFRESH_REUSE_GRACE_SECONDS = 30;

interface AuthResult {
  user: { id: string; email: string; name: string; timezone: string };
  accessToken: string;
  refreshToken: string;
}

// Emails are stored lowercased (a CHECK constraint enforces it, see migration
// 1797361200000_lowercase-user-emails), so "Kola@x.com" and "kola@x.com" are
// one account. Strictly, the part before the @ may be case-sensitive, but no
// mainstream provider treats it that way, and two accounts that differ only
// in case are a support problem, not a feature.
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

// Login must cost the same whether or not the email exists, or the response
// time tells an attacker which emails have accounts. An unknown email is
// checked against this hash, made once with the same cost as real ones.
let dummyPasswordHash: Promise<string> | undefined;
function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= hashPassword(crypto.randomBytes(32).toString('hex'));
  return dummyPasswordHash;
}

const VALID_TIMEZONES = new Set(Intl.supportedValuesOf('timeZone'));
const DEFAULT_TIMEZONE = 'Africa/Lagos';

function resolveTimezone(timezone?: string): string {
  if (timezone === undefined) {
    return DEFAULT_TIMEZONE;
  }
  if (VALID_TIMEZONES.has(timezone)) {
    return timezone;
  }
  throw new AuthError(`Invalid timezone: ${timezone}`, 400);
}

async function issueTokens(userId: string, email: string): Promise<{ accessToken: string; refreshToken: string }> {
  const accessToken = signAccessToken({ userId, email });
  const refreshToken = generateRefreshToken();
  const refreshTokenHash = hashRefreshToken(refreshToken);

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + config.jwtRefreshExpiresInDays);

  await pool.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [userId, refreshTokenHash, expiresAt]
  );

  return { accessToken, refreshToken };
}

export async function registerUser(
  email: string,
  password: string,
  name: string,
  timezone?: string
): Promise<AuthResult> {
  if (password.length < 8) {
    throw new AuthError('Password must be at least 8 characters', 400);
  }

  const resolvedTimezone = resolveTimezone(timezone);
  const passwordHash = await hashPassword(password);

  const result = await pool.query(
    `INSERT INTO users (email, password_hash, name, timezone)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO NOTHING
     RETURNING id, email, name, timezone`,
    [normaliseEmail(email), passwordHash, name, resolvedTimezone]
  );

  if (result.rows.length === 0) {
    throw new AuthError('An account with this email already exists', 409);
  }

  const user = result.rows[0];
  const tokens = await issueTokens(user.id, user.email);

  return { user, ...tokens };
}

export async function loginUser(email: string, password: string): Promise<AuthResult> {
  const result = await pool.query(
    'SELECT id, email, name, password_hash, timezone FROM users WHERE email = $1',
    [normaliseEmail(email)]
  );

  if (result.rows.length === 0) {
    await verifyPassword(password, await getDummyPasswordHash());
    throw new AuthError('Invalid email or password');
  }

  const user = result.rows[0];
  const valid = await verifyPassword(password, user.password_hash);

  if (!valid) {
    throw new AuthError('Invalid email or password');
  }

  const tokens = await issueTokens(user.id, user.email);

  return {
    user: { id: user.id, email: user.email, name: user.name, timezone: user.timezone },
    ...tokens
  };
}

export interface RefreshResult {
  accessToken: string;
  // Present when the refresh token was rotated. Absent only on the grace
  // path, where the caller's cookie has already been replaced.
  refreshToken?: string;
}

// Swaps a valid refresh token for a new one and returns a fresh access token.
//
// The swap is one SQL statement: revoking the old row and inserting its
// successor happen together, and the old row's lock makes concurrent calls
// with the same token queue up, so only one of them can rotate it. The new
// token keeps the old token's expiry, so a session still ends 7 days after
// login, as it did before rotation existed.
export async function rotateRefreshToken(refreshToken: string): Promise<RefreshResult> {
  const tokenHash = hashRefreshToken(refreshToken);
  const newRefreshToken = generateRefreshToken();
  const newTokenId = crypto.randomUUID();

  const rotated = await pool.query(
    `WITH old AS (
       UPDATE refresh_tokens
          SET revoked_at = NOW(), replaced_by = $2
        WHERE token_hash = $1
          AND revoked_at IS NULL
          AND expires_at > NOW()
        RETURNING user_id, expires_at
     ), fresh AS (
       INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at)
       SELECT $2, user_id, $3, expires_at FROM old
     )
     SELECT old.user_id, u.email
       FROM old
       JOIN users u ON u.id = old.user_id`,
    [tokenHash, newTokenId, hashRefreshToken(newRefreshToken)]
  );

  if (rotated.rows.length > 0) {
    const { user_id: userId, email } = rotated.rows[0];
    return {
      accessToken: signAccessToken({ userId, email }),
      refreshToken: newRefreshToken
    };
  }

  // Not rotated: work out why. Only failures pay for this second query.
  const result = await pool.query(
    `SELECT rt.user_id,
            u.email,
            rt.replaced_by IS NOT NULL AS rotated,
            rt.revoked_at > NOW() - make_interval(secs => $2) AS in_grace,
            successor.revoked_at IS NULL AS successor_live,
            rt.expires_at <= NOW() AS expired
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
       LEFT JOIN refresh_tokens successor ON successor.id = rt.replaced_by
      WHERE rt.token_hash = $1`,
    [tokenHash, REFRESH_REUSE_GRACE_SECONDS]
  );

  if (result.rows.length === 0) {
    throw new AuthError('Invalid refresh token');
  }

  const row = result.rows[0];

  if (row.expired) {
    throw new AuthError('Refresh token has expired');
  }

  if (row.rotated && row.in_grace) {
    // The grace window only covers a token whose successor is still live.
    // If the user signed out right after the rotation, the old token must
    // not bring the session back.
    if (!row.successor_live) {
      throw new AuthError('Refresh token has been revoked');
    }
    return { accessToken: signAccessToken({ userId: row.user_id, email: row.email }) };
  }

  if (row.rotated) {
    // Replay of a token that was already swapped out. Either the real user
    // or an attacker holds a copy; there is no way to tell which, so end
    // every session this user has and make them sign in again.
    await revokeAllRefreshTokens(row.user_id);
    throw new AuthError('Refresh token has been revoked', 401, 'REFRESH_TOKEN_REUSE');
  }

  // revoked by logout (the UPDATE above only skips a live token if it is
  // revoked or expired, and expired was handled first)
  throw new AuthError('Refresh token has been revoked');
}

export async function revokeAllRefreshTokens(userId: string): Promise<void> {
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  );
}

export async function revokeRefreshToken(refreshToken: string): Promise<void> {
  const tokenHash = hashRefreshToken(refreshToken);
  await pool.query(
    `UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL`,
    [tokenHash]
  );
}

// Expired rows are dead weight: an expired token is refused before anything
// looks at its row's other columns, and a rotation chain shares one
// expires_at, so a whole chain expires (and goes) together. Called by the API
// at start-up and once a day after that.
export async function deleteExpiredRefreshTokens(): Promise<number> {
  const result = await pool.query('DELETE FROM refresh_tokens WHERE expires_at <= NOW()');
  return result.rowCount ?? 0;
}
