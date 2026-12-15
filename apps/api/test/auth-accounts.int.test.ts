// Integration tests for the account-level auth fixes: lowercase emails,
// equal-cost logins for unknown emails, and the expired refresh token sweep.
//
// Runs only when TEST_DATABASE_URL is set; otherwise every test is skipped.
// It applies the migrations to that database and creates and deletes its own
// users (emails ending in @accounts.test). The migration test also creates
// and drops a scratch database next to it, so the role needs CREATEDB.
// Point it at a throwaway database, never production.
import './helpers/env';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import crypto from 'crypto';
import { Client } from 'pg';
import { runner } from 'node-pg-migrate';
import * as db from '../src/db';
import * as auth from '../src/services/auth';

const databaseUrl = process.env.TEST_DATABASE_URL;
const skip = databaseUrl ? false : 'set TEST_DATABASE_URL to run';
const migrationsDir = path.resolve(__dirname, '../migrations');
const PASSWORD = 'a long test password';

before(async () => {
  if (skip) return;
  await runner({
    databaseUrl: databaseUrl!,
    dir: migrationsDir,
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {}
  });
});

after(async () => {
  if (skip) return;
  await db.pool.query(`DELETE FROM users WHERE email LIKE '%@accounts.test'`);
  await db.pool.end();
});

function uniqueEmail(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}@Accounts.Test`;
}

test('sign-up stores the email lowercased', { skip }, async () => {
  const typed = uniqueEmail('Mixed.Case');
  const { user } = await auth.registerUser(typed, PASSWORD, 'Case Test');
  assert.equal(user.email, typed.toLowerCase());
  const { rows } = await db.pool.query('SELECT email FROM users WHERE id = $1', [user.id]);
  assert.equal(rows[0].email, typed.toLowerCase());
});

test('sign-in works whatever letter case the email is typed in', { skip }, async () => {
  const typed = uniqueEmail('Login');
  const { user } = await auth.registerUser(typed, PASSWORD, 'Case Test');
  const upper = await auth.loginUser(`  ${typed.toUpperCase()} `, PASSWORD);
  assert.equal(upper.user.id, user.id);
  const lower = await auth.loginUser(typed.toLowerCase(), PASSWORD);
  assert.equal(lower.user.id, user.id);
});

test('the same email in another letter case is the same account (409)', { skip }, async () => {
  const typed = uniqueEmail('Dupe');
  await auth.registerUser(typed, PASSWORD, 'Case Test');
  await assert.rejects(
    auth.registerUser(typed.toUpperCase(), PASSWORD, 'Case Test'),
    (err: unknown) => err instanceof auth.AuthError && err.statusCode === 409
  );
});

test('the database refuses a mixed-case email written around the API', { skip }, async () => {
  await assert.rejects(
    db.pool.query(
      `INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Direct')`,
      [uniqueEmail('Direct')]
    ),
    (err: { code?: string; constraint?: string }) =>
      err.code === '23514' && err.constraint === 'users_email_lowercase'
  );
});

async function timeLogin(email: string, password: string): Promise<number> {
  const started = process.hrtime.bigint();
  await assert.rejects(auth.loginUser(email, password));
  return Number(process.hrtime.bigint() - started) / 1e6;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

test('an unknown email takes about as long to refuse as a wrong password', { skip }, async () => {
  const typed = uniqueEmail('Timing');
  await auth.registerUser(typed, PASSWORD, 'Timing Test');
  await timeLogin(uniqueEmail('warm-up'), 'wrong password'); // builds the dummy hash once

  const known: number[] = [];
  const unknown: number[] = [];
  for (let i = 0; i < 3; i++) {
    known.push(await timeLogin(typed, 'wrong password'));
    unknown.push(await timeLogin(uniqueEmail('nobody'), 'wrong password'));
  }
  // bcrypt at cost 12 is hundreds of milliseconds; the old early return for
  // an unknown email took a few. Half is a wide margin either way.
  assert.ok(
    median(unknown) > median(known) * 0.5,
    `unknown email ${median(unknown).toFixed(0)} ms vs wrong password ${median(known).toFixed(0)} ms`
  );
});

test('the sweep deletes expired refresh tokens and keeps live ones', { skip }, async () => {
  const { user, refreshToken } = await auth.registerUser(uniqueEmail('Sweep'), PASSWORD, 'Sweep Test');
  const liveHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const expiredHash = crypto.createHash('sha256').update(crypto.randomUUID()).digest('hex');
  await db.pool.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, NOW() - interval '1 day')`,
    [user.id, expiredHash]
  );

  const deleted = await auth.deleteExpiredRefreshTokens();
  assert.ok(deleted >= 1);

  const { rows } = await db.pool.query(
    'SELECT token_hash FROM refresh_tokens WHERE user_id = $1',
    [user.id]
  );
  assert.deepEqual(rows.map((r) => r.token_hash), [liveHash]);
});

// The lowercase migration runs on a scratch copy of the schema so it can be
// tested against rows written the old way, without touching the test data.
async function withScratchDatabase(fn: (url: string) => Promise<void>) {
  const name = `medtrack_migration_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(databaseUrl!);
  url.pathname = `/${name}`;
  try {
    await fn(url.toString());
  } finally {
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
}

async function migrate(url: string, direction: 'up' | 'down', count?: number) {
  await runner({
    databaseUrl: url,
    dir: migrationsDir,
    direction,
    count,
    migrationsTable: 'pgmigrations',
    log: () => {}
  });
}

test('the lowercase migration fixes old rows and stops on accounts that clash', { skip }, async () => {
  await withScratchDatabase(async (url) => {
    await migrate(url, 'up');
    await migrate(url, 'down', 1); // back to the schema before this change
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(
        `INSERT INTO users (email, password_hash, name)
         VALUES ('Old.User@Example.Test', 'x', 'Old'), ('Clash@Example.Test', 'x', 'A'),
                ('clash@example.test', 'x', 'B')`
      );
      await assert.rejects(migrate(url, 'up'), /1 email\(s\) belong to more than one account/);

      await client.query(`DELETE FROM users WHERE email = 'Clash@Example.Test'`);
      await migrate(url, 'up');
      const { rows } = await client.query('SELECT email FROM users ORDER BY email');
      assert.deepEqual(
        rows.map((r) => r.email),
        ['clash@example.test', 'old.user@example.test']
      );
    } finally {
      await client.end();
    }
  });
});
