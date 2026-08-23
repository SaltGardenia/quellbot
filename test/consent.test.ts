/**
 * Feature 007: the Terms/Privacy consent gate (issue #15).
 *
 * The behaviour that matters legally is "who gets prompted": nobody must reach
 * the app without a recorded acceptance of the CURRENT version, and nobody who
 * has one should be nagged again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsConsent, CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import { sameOrigin } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';

test('consent: a brand-new account is prompted, and is not prompted again after accepting', () => {
  const tenant = new TenantStore('test-enc-key');
  tenant.ensureAccount('newbie', 'oauth');
  assert.equal(needsConsent(tenant.acceptedTermsVersion('newbie')), true);

  tenant.recordTermsAcceptance('newbie', CURRENT_TERMS_VERSION);
  assert.equal(needsConsent(tenant.acceptedTermsVersion('newbie')), false);
});

test('consent: an account that predates the gate is prompted, never grandfathered', () => {
  const tenant = new TenantStore('test-enc-key');
  tenant.ensureAccount('oldtimer', 'oauth'); // no acceptance ever recorded
  assert.equal(needsConsent(tenant.acceptedTermsVersion('oldtimer')), true);
});

test('consent: bumping the version re-prompts, including a "newer-looking" old value', () => {
  const tenant = new TenantStore('test-enc-key');
  tenant.recordTermsAcceptance('user', '2026-01-01');
  assert.equal(needsConsent(tenant.acceptedTermsVersion('user'), '2026-06-01'), true);
  // Equality, not ordering: "10" sorts before "9" lexicographically, so a `<`
  // compare would wrongly let this through as already-current.
  tenant.recordTermsAcceptance('user', '10');
  assert.equal(needsConsent(tenant.acceptedTermsVersion('user'), '9'), true);
});

test('consent: re-accepting the same version is idempotent, so two tabs cannot disagree', () => {
  const tenant = new TenantStore('test-enc-key');
  const first = new Date('2026-08-23T10:00:00Z');
  const second = new Date('2026-08-23T10:00:05Z');
  tenant.recordTermsAcceptance('user', CURRENT_TERMS_VERSION, first);
  tenant.recordTermsAcceptance('user', CURRENT_TERMS_VERSION, second);
  assert.equal(needsConsent(tenant.acceptedTermsVersion('user')), false);
  assert.equal(tenant.getAccount('user')?.termsAcceptedAt?.toISOString(), second.toISOString());
});

test('consent: acceptance is recorded per account and case-insensitively', () => {
  const tenant = new TenantStore('test-enc-key');
  tenant.recordTermsAcceptance('Alice', CURRENT_TERMS_VERSION);
  assert.equal(needsConsent(tenant.acceptedTermsVersion('alice')), false);
  assert.equal(needsConsent(tenant.acceptedTermsVersion('bob')), true); // not contagious
});

test('csrf: a state-changing POST is only accepted from our own origin', () => {
  const url = 'https://console.quellbot.dev';
  assert.equal(sameOrigin({ origin: 'https://console.quellbot.dev' }, url), true);
  assert.equal(sameOrigin({ referer: 'https://console.quellbot.dev/app/consent' }, url), true);
  assert.equal(sameOrigin({ origin: 'https://evil.example' }, url), false);
  // A lookalike host must not pass on a prefix/suffix match.
  assert.equal(sameOrigin({ origin: 'https://console.quellbot.dev.evil.example' }, url), false);
  assert.equal(sameOrigin({ origin: 'http://console.quellbot.dev' }, url), false); // scheme differs
  assert.equal(sameOrigin({ origin: 'null' }, url), false); // sandboxed iframe / unparseable
  // With no Origin and no Referer the answer depends on the surface, and both
  // are deliberate. Browser surfaces REFUSE: every browser sends Origin on a
  // cross-site POST, so absence is not a real browser request and trusting it
  // would let anything that strips the header through the gate.
  assert.equal(sameOrigin({}, url, true), false, '/app refuses a request with no provenance');
  // Non-browser callers (the connect CLI) send neither and cannot be induced to
  // carry a victim's cookie, which is the whole premise of CSRF.
  assert.equal(sameOrigin({}, url, false), true);
});
