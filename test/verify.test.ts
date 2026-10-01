import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCodexCredential } from '../src/adapters/providers/verify.ts';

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

// ChatGPT auth is a codex auth.json chain (what the connect CLI mints), NOT a raw
// token: the CLI's --with-access-token wants an "agent identity JWT" and rejects
// a session token. codex hard-requires tokens.id_token and parses it as a JWT.
const authJson = (idToken: string): string =>
  JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: idToken, access_token: 'acc', refresh_token: 'r', account_id: 'acct_1' },
    last_refresh: '2026-01-01T00:00:00Z',
  });

test('verifyCodexCredential: a raw token (not auth.json) is rejected, pointing at the connect command', async () => {
  const r = await verifyCodexCredential('chatgpt_token', jwt({ exp: 4_000_000_000 }));
  assert.equal(r.ok, false);
  assert.match(r.detail, /auth\.json/i);
  assert.match(r.detail, /connect command/);
  assert.doesNotMatch(r.detail, /codex login|paste/i, 'no longer sends people to copy their own chain');
});

test('verifyCodexCredential: junk is rejected', async () => {
  const r = await verifyCodexCredential('chatgpt_token', 'not-json');
  assert.equal(r.ok, false);
  assert.match(r.detail, /auth\.json/i);
});

test('verifyCodexCredential: a lapsed id_token is not "expired" while a refresh token can renew it', async () => {
  // The id_token lasts hours; the refresh token keeps the chain alive, and the
  // chain is refreshed before use. Reading the id_token alone called healthy
  // connections dead.
  const r = await verifyCodexCredential('chatgpt_token', authJson(jwt({ exp: 1_000_000 }))); // long past
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.detail, /expired/i);
});

test('verifyCodexCredential: auth.json with a live session is accepted', async () => {
  const r = await verifyCodexCredential('chatgpt_token', authJson(jwt({ exp: 4_000_000_000 }))); // year 2096
  assert.equal(r.ok, true);
});

test('verifyCodexCredential: a bare tokens object with id_token is wrapped and accepted', async () => {
  const r = await verifyCodexCredential(
    'chatgpt_token',
    JSON.stringify({ id_token: jwt({ exp: 4_000_000_000 }), access_token: 'acc', refresh_token: 'r', account_id: 'a' }),
  );
  assert.equal(r.ok, true);
});

test('verifyCodexCredential: an incomplete token set is rejected (codex needs id/access/refresh)', async () => {
  const r = await verifyCodexCredential('chatgpt_token', JSON.stringify({ tokens: { access_token: 'acc', account_id: 'a' } }));
  assert.equal(r.ok, false);
  assert.match(r.detail, /auth\.json/i);
});
