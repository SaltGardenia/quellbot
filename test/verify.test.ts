import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCodexCredential } from '../src/shared/verify.ts';

// Build a fake JWT (header.payload.signature) with the given payload; only the
// payload segment is read by the verifier, so header/signature are placeholders.
function jwt(payload: Record<string, unknown>): string {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `x.${b64}.y`;
}

test('verifyCodexCredential: rejects an empty secret', async () => {
  const r = await verifyCodexCredential('openai_api_key', '');
  assert.equal(r.ok, false);
});

test('verifyCodexCredential: chatgpt_token that is not a JWT is rejected', async () => {
  const r = await verifyCodexCredential('chatgpt_token', 'not-a-jwt');
  assert.equal(r.ok, false);
  assert.match(r.detail, /ChatGPT access token/i);
});

test('verifyCodexCredential: expired chatgpt_token is rejected', async () => {
  const r = await verifyCodexCredential('chatgpt_token', jwt({ exp: 1_000_000 })); // long past
  assert.equal(r.ok, false);
  assert.match(r.detail, /expired/i);
});

test('verifyCodexCredential: chatgpt_token with a far-future expiry is accepted', async () => {
  const r = await verifyCodexCredential('chatgpt_token', jwt({ exp: 4_000_000_000 })); // year 2096
  assert.equal(r.ok, true);
});
