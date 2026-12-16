import './helpers/env';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSameSite, parseTrustProxy } from '../src/config';

test('refresh cookie is SameSite=Lax by default, in production too', () => {
  assert.equal(parseSameSite(undefined, true), 'lax');
  assert.equal(parseSameSite(undefined, false), 'lax');
  assert.equal(parseSameSite('', true), 'lax');
});

test('COOKIE_SAMESITE=none is allowed only in production, and typos fail at boot', () => {
  assert.equal(parseSameSite('none', true), 'none');
  assert.throws(() => parseSameSite('none', false), /only use it with NODE_ENV=production/);
  assert.throws(() => parseSameSite('Lax ', true), /must be lax or none/);
});

test('trustProxy follows NODE_ENV unless TRUST_PROXY says otherwise', () => {
  assert.equal(parseTrustProxy(undefined, true), true);
  assert.equal(parseTrustProxy(undefined, false), false);
  assert.equal(parseTrustProxy('false', true), false);
  assert.equal(parseTrustProxy('true', false), true);
  assert.throws(() => parseTrustProxy('2', true), /true or false/);
  assert.throws(() => parseTrustProxy('yes', true), /TRUST_PROXY/);
});
