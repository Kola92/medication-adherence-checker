import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AttemptLimiter } from '../src/services/attempt-limiter';

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    }
  };
}

test('allows attempts up to the limit, then asks the caller to wait', () => {
  const c = clock();
  const limiter = new AttemptLimiter({ limit: 3, windowMs: 60_000 }, c.now);

  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.retryAfterSeconds('k'), 0);
    limiter.hit('k');
  }
  assert.equal(limiter.retryAfterSeconds('k'), 60);

  c.advance(45_000);
  assert.equal(limiter.retryAfterSeconds('k'), 15);
});

test('a new window starts once the old one ends', () => {
  const c = clock();
  const limiter = new AttemptLimiter({ limit: 1, windowMs: 1_000 }, c.now);
  limiter.hit('k');
  assert.ok(limiter.retryAfterSeconds('k') > 0);

  c.advance(1_000);
  assert.equal(limiter.retryAfterSeconds('k'), 0);
});

test('keys are counted separately and reset clears one key', () => {
  const limiter = new AttemptLimiter({ limit: 1, windowMs: 60_000 });
  limiter.hit('a');
  limiter.hit('b');
  assert.ok(limiter.retryAfterSeconds('a') > 0);

  limiter.reset('a');
  assert.equal(limiter.retryAfterSeconds('a'), 0);
  assert.ok(limiter.retryAfterSeconds('b') > 0);
});

test('never reports less than one second while blocked', () => {
  const c = clock();
  const limiter = new AttemptLimiter({ limit: 1, windowMs: 1_000 }, c.now);
  limiter.hit('k');
  c.advance(999);
  assert.equal(limiter.retryAfterSeconds('k'), 1);
});

test('memory stays bounded when many keys are sprayed', () => {
  const c = clock();
  const limiter = new AttemptLimiter({ limit: 5, windowMs: 60_000 }, c.now, 100);
  for (let i = 0; i < 1_000; i++) {
    limiter.hit(`ip-${i}`);
  }
  assert.ok(limiter.size <= 100, `size was ${limiter.size}`);
  // the newest keys are kept
  limiter.hit('ip-999');
  limiter.hit('ip-999');
  assert.equal(limiter.retryAfterSeconds('ip-999'), 0);
});
