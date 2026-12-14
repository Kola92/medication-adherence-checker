// Integration test for refresh token rotation against a real Postgres.
//
// Runs only when TEST_DATABASE_URL is set; otherwise every test is skipped.
// It applies the migrations to that database and creates and deletes its
// own users (emails ending in @rotation.test). Point it at a throwaway
// database, never production.
import './helpers/env';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import crypto from 'crypto';
import { runner } from 'node-pg-migrate';
// Importing db creates the pool but opens no connection until a query runs,
// so a skipped run never touches a database.
import * as db from '../src/db';
import * as auth from '../src/services/auth';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'set TEST_DATABASE_URL to run';

before(async () => {
  if (skip) return;
  await runner({
    databaseUrl: databaseUrl!,
    dir: path.resolve(__dirname, '../migrations'),
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {}
  });
});

after(async () => {
  if (skip) return;
  await db.pool.query(`DELETE FROM users WHERE email LIKE '%@rotation.test'`);
  await db.pool.end();
});

async function newSession() {
  const email = `${crypto.randomUUID()}@rotation.test`;
  const result = await auth.registerUser(email, 'a long test password', 'Rotation Test');
  return { userId: result.user.id, refreshToken: result.refreshToken };
}

async function rowFor(token: string) {
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const { rows } = await db.pool.query(
    'SELECT id, revoked_at, replaced_by, expires_at FROM refresh_tokens WHERE token_hash = $1',
    [hash]
  );
  return rows[0];
}

async function ageRotation(token: string, seconds: number) {
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await db.pool.query(
    `UPDATE refresh_tokens SET revoked_at = revoked_at - make_interval(secs => $2) WHERE token_hash = $1`,
    [hash, seconds]
  );
}

test('refresh swaps the token: old one revoked and linked, new one keeps the old expiry', { skip }, async () => {
  const { refreshToken } = await newSession();
  const before = await rowFor(refreshToken);

  const result = await auth.rotateRefreshToken(refreshToken);
  assert.ok(result.accessToken);
  assert.ok(result.refreshToken);
  assert.notEqual(result.refreshToken, refreshToken);

  const oldRow = await rowFor(refreshToken);
  const newRow = await rowFor(result.refreshToken!);
  assert.ok(oldRow.revoked_at);
  assert.equal(oldRow.replaced_by, newRow.id);
  assert.equal(newRow.revoked_at, null);
  assert.equal(newRow.expires_at.getTime(), before.expires_at.getTime());
});

test('the new token can be rotated again', { skip }, async () => {
  const { refreshToken } = await newSession();
  const first = await auth.rotateRefreshToken(refreshToken);
  const second = await auth.rotateRefreshToken(first.refreshToken!);
  assert.ok(second.refreshToken);
});

test('the old token within the grace window gets an access token but no new refresh token', { skip }, async () => {
  const { refreshToken } = await newSession();
  await auth.rotateRefreshToken(refreshToken);

  const again = await auth.rotateRefreshToken(refreshToken);
  assert.ok(again.accessToken);
  assert.equal(again.refreshToken, undefined);
});

test('the old token within the grace window is refused once the user has signed out', { skip }, async () => {
  const { userId, refreshToken } = await newSession();
  const rotated = await auth.rotateRefreshToken(refreshToken);
  await auth.revokeRefreshToken(rotated.refreshToken!);

  await assert.rejects(auth.rotateRefreshToken(refreshToken), (err: unknown) => {
    assert.ok(err instanceof auth.AuthError);
    assert.equal(err.message, 'Refresh token has been revoked');
    // a sign-out racing a second tab is not treated as theft
    assert.equal(err.code, undefined);
    return true;
  });
  const { rows } = await db.pool.query(
    'SELECT count(*)::int AS live FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
  assert.equal(rows[0].live, 0);
});

test('the old token after the grace window ends every session for that user', { skip }, async () => {
  const { userId, refreshToken } = await newSession();
  const rotated = await auth.rotateRefreshToken(refreshToken);
  const otherDevice = await auth.loginUser(
    (await db.pool.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0].email,
    'a long test password'
  );
  await ageRotation(refreshToken, auth.REFRESH_REUSE_GRACE_SECONDS + 5);

  await assert.rejects(auth.rotateRefreshToken(refreshToken), (err: unknown) => {
    assert.ok(err instanceof auth.AuthError);
    assert.equal(err.code, 'REFRESH_TOKEN_REUSE');
    return true;
  });

  // the current token from the rotation and the other device are both dead now
  await assert.rejects(auth.rotateRefreshToken(rotated.refreshToken!), /revoked/);
  await assert.rejects(auth.rotateRefreshToken(otherDevice.refreshToken), /revoked/);
  const { rows } = await db.pool.query(
    'SELECT count(*)::int AS live FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
  assert.equal(rows[0].live, 0);
});

test('a token revoked by logout is refused and ends no other session', { skip }, async () => {
  const { userId, refreshToken } = await newSession();
  const email = (await db.pool.query('SELECT email FROM users WHERE id = $1', [userId])).rows[0].email;
  const otherDevice = await auth.loginUser(email, 'a long test password');

  await auth.revokeRefreshToken(refreshToken);
  await assert.rejects(auth.rotateRefreshToken(refreshToken), (err: unknown) => {
    assert.ok(err instanceof auth.AuthError);
    assert.equal(err.message, 'Refresh token has been revoked');
    assert.equal(err.code, undefined);
    return true;
  });
  assert.ok((await auth.rotateRefreshToken(otherDevice.refreshToken)).refreshToken);
});

test('an expired token is refused', { skip }, async () => {
  const { refreshToken } = await newSession();
  const hash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  await db.pool.query(
    `UPDATE refresh_tokens SET expires_at = NOW() - interval '1 minute' WHERE token_hash = $1`,
    [hash]
  );
  await assert.rejects(auth.rotateRefreshToken(refreshToken), /expired/);
});

test('an unknown token is refused', { skip }, async () => {
  await assert.rejects(auth.rotateRefreshToken('not-a-real-token'), /Invalid refresh token/);
});

test('two refreshes racing with the same token: exactly one rotates it', { skip }, async () => {
  const { userId, refreshToken } = await newSession();
  const results = await Promise.all(
    Array.from({ length: 5 }, () => auth.rotateRefreshToken(refreshToken))
  );
  const rotated = results.filter((r) => r.refreshToken);
  assert.equal(rotated.length, 1);
  assert.ok(results.every((r) => r.accessToken));
  const { rows } = await db.pool.query(
    'SELECT count(*)::int AS live FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
  assert.equal(rows[0].live, 1);
});
