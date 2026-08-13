import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  sha256Hex,
  generateToken,
  timingSafeEqualStr,
  verifyWebhookSignature,
  signCookie,
  verifyCookie,
} from '../src/shared/crypto.ts';
import { redactString, redactDeep } from '../src/shared/redact.ts';
import { computeCostCents, priceFor, isPriced, resolveModel } from '../src/shared/cost.ts';

test('crypto: sha256Hex is stable and 64 chars', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('crypto: generateToken is unique and url-safe', () => {
  const a = generateToken();
  const b = generateToken();
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test('crypto: timing-safe compare handles equal and unequal lengths', () => {
  assert.ok(timingSafeEqualStr('secret', 'secret'));
  assert.ok(!timingSafeEqualStr('secret', 'Secret'));
  assert.ok(!timingSafeEqualStr('short', 'longer-value'));
});

test('crypto: webhook signature verification', () => {
  const secret = 'whsec';
  const body = '{"hello":"world"}';
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  assert.ok(verifyWebhookSignature(secret, body, sig));
  assert.ok(!verifyWebhookSignature(secret, body + 'tamper', sig));
  assert.ok(!verifyWebhookSignature(secret, body, undefined));
  assert.ok(!verifyWebhookSignature(secret, body, 'sha1=deadbeef'));
});

test('crypto: signed cookie round-trips and rejects tampering', () => {
  const secret = 'sk';
  const cookie = signCookie('user-42', secret);
  assert.equal(verifyCookie(cookie, secret), 'user-42');
  assert.equal(verifyCookie(cookie + 'x', secret), null);
  assert.equal(verifyCookie('nodot', secret), null);
});

test('redact: secret-shaped strings are scrubbed', () => {
  assert.ok(!redactString('token sk-ant-oat01-ABCDEFGHIJKLMNOP123').includes('oat01'));
  assert.ok(!redactString('Authorization: Bearer abcdef0123456789abcd').includes('abcdef0123456789'));
  assert.ok(redactString('ghp_' + 'a'.repeat(36)).includes('[REDACTED]'));
});

test('redact: deep redaction drops secret-named keys', () => {
  const out = redactDeep({ ok: 'yes', apiKey: 'sk-ant-api01-secret', nested: { authorization: 'Bearer xyz' } }) as Record<string, unknown>;
  assert.equal(out['ok'], 'yes');
  assert.equal(out['apiKey'], '[REDACTED]');
  assert.equal((out['nested'] as Record<string, unknown>)['authorization'], '[REDACTED]');
});

test('cost: tiers resolve and price table is present', () => {
  assert.equal(resolveModel('sonnet'), 'claude-sonnet-5');
  assert.equal(resolveModel('opus'), 'claude-opus-5');
  assert.ok(isPriced('sonnet'));
  assert.ok(!isPriced('gpt-4'));
  assert.ok(priceFor('claude-sonnet-5').outputPerMTokCents > 0);
});

test('cost: computeCostCents rounds up and never returns 0 for usage', () => {
  const cents = computeCostCents({ inputTokens: 1_000_000, outputTokens: 0 }, 'claude-sonnet-5');
  assert.equal(cents, 300); // 1M input * 300c/M
  const tiny = computeCostCents({ inputTokens: 1, outputTokens: 0 }, 'claude-sonnet-5');
  assert.equal(tiny, 1); // rounds up
});

test('cost: unknown model throws (never silently free)', () => {
  assert.throws(() => priceFor('mystery-model'));
});
