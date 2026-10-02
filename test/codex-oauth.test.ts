import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jwtExpiryMs, needsRefresh, isRefreshable, refreshCodexAuth, parseCodexAuth } from '../src/adapters/providers/codex-oauth.ts';
import { resolveFreshCodexCredential, _resetInFlight } from '../src/tenant/codex-refresh.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { handleDashboard } from '../src/console/router.ts';
import { fakeReq, fakeRes, makeDeps, withAccount } from './dashboard-harness.ts';

const jwt = (payload: Record<string, unknown>): string => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`;

const NOW = 1_800_000_000_000; // fixed wall clock for expiry math
const authWith = (expSec: number | null, refresh: string | null = 'r1'): string =>
  JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({ sub: 'u' }),
      access_token: expSec === null ? 'opaque-not-a-jwt' : jwt({ exp: expSec }),
      ...(refresh ? { refresh_token: refresh } : {}),
      account_id: 'acct_1',
    },
    last_refresh: '2026-08-01T00:00:00Z',
  });

/** A fetch stub that records calls and returns a scripted response. */
function stubFetch(handler: (body: string) => { status: number; body: string }) {
  const calls: string[] = [];
  const impl = (async (_url: string | URL, init?: { body?: string }) => {
    calls.push(String(init?.body ?? ''));
    const { status, body } = handler(String(init?.body ?? ''));
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

test('codex-oauth: jwtExpiryMs reads exp, or null when unreadable', () => {
  assert.equal(jwtExpiryMs(jwt({ exp: 1700 })), 1_700_000);
  assert.equal(jwtExpiryMs('not-a-jwt'), null);
  assert.equal(jwtExpiryMs(undefined), null);
});

test('codex-oauth: refresh is due near expiry, and when expiry is unknown', () => {
  const soon = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 60))!; // 1 min left
  const later = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 3600))!; // 1 hour left
  const opaque = parseCodexAuth(authWith(null))!;
  assert.equal(needsRefresh(soon, NOW), true); // inside the 5-minute skew
  assert.equal(needsRefresh(later, NOW), false);
  // Unknown expiry refreshes: guessing "still valid" is what strands a run.
  assert.equal(needsRefresh(opaque, NOW), true);
});

test('codex-oauth: a chain without a refresh_token is not refreshable', async () => {
  const auth = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 60, null))!;
  assert.equal(isRefreshable(auth), false);
  const out = await refreshCodexAuth(auth, { now: NOW });
  assert.equal(out.status, 'not_refreshable');
});

test('codex-oauth: a successful refresh rotates the chain and keeps unrelated fields', async () => {
  const auth = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 60))!;
  const { impl, calls } = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ access_token: 'new-access', refresh_token: 'r2', id_token: 'new-id' }),
  }));
  const out = await refreshCodexAuth(auth, { now: NOW, fetchImpl: impl });
  assert.equal(out.status, 'refreshed');
  if (out.status !== 'refreshed') return;
  assert.equal(out.auth.tokens?.access_token, 'new-access');
  assert.equal(out.auth.tokens?.refresh_token, 'r2'); // rotated
  assert.equal(out.auth.tokens?.account_id, 'acct_1'); // preserved
  assert.match(calls[0]!, /grant_type=refresh_token/);
  assert.match(calls[0]!, /refresh_token=r1/);
});

test('codex-oauth: a response with no new refresh_token keeps the old one', async () => {
  const auth = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 60))!;
  const { impl } = stubFetch(() => ({ status: 200, body: JSON.stringify({ access_token: 'a2' }) }));
  const out = await refreshCodexAuth(auth, { now: NOW, fetchImpl: impl });
  assert.equal(out.status, 'refreshed');
  if (out.status !== 'refreshed') return;
  // Blanking it would destroy the chain.
  assert.equal(out.auth.tokens?.refresh_token, 'r1');
});

test('codex-oauth: invalid_grant is permanent, 5xx and timeouts are not', async () => {
  const auth = parseCodexAuth(authWith(Math.floor(NOW / 1000) + 60))!;

  const bad = stubFetch(() => ({ status: 400, body: '{"error":"invalid_grant"}' }));
  const r1 = await refreshCodexAuth(auth, { now: NOW, fetchImpl: bad.impl });
  assert.equal(r1.status, 'rejected');

  const down = stubFetch(() => ({ status: 503, body: 'upstream down' }));
  const r2 = await refreshCodexAuth(auth, { now: NOW, fetchImpl: down.impl });
  assert.equal(r2.status, 'unavailable'); // must NOT burn the stored chain

  const hang = (async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  }) as unknown as typeof fetch;
  const r3 = await refreshCodexAuth(auth, { now: NOW, fetchImpl: hang });
  assert.equal(r3.status, 'unavailable');
});

// --- the orchestration layer (store + mutex + CAS + latch) ---

async function storeWith(secret: string, kind = 'chatgpt_token'): Promise<TenantStore> {
  const t = new TenantStore('test-key');
  await t.setCodexCredential('acme', kind, secret);
  return t;
}

test('codex-refresh: an API key passes straight through (never rotates)', async () => {
  _resetInFlight();
  const t = await storeWith('sk-openai-key', 'openai_api_key');
  const called = stubFetch(() => ({ status: 200, body: '{}' }));
  const r = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: called.impl, now: () => NOW, log: () => {} });
  assert.equal(r.status, 'ok');
  assert.equal(called.calls.length, 0); // no provider round trip for a static key
});

test('codex-refresh: a refreshed chain is persisted for the NEXT run (the core bug)', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const { impl } = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ access_token: jwt({ exp: Math.floor(NOW / 1000) + 3600 }), refresh_token: 'r2' }),
  }));
  const r = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: impl, now: () => NOW, log: () => {} });
  assert.equal(r.status, 'ok');
  // The rotated chain must be in the STORE, not just handed to this run.
  const stored = parseCodexAuth(t.resolveCodexCredential('acme')!.secret)!;
  assert.equal(stored.tokens?.refresh_token, 'r2');
});

test('codex-refresh: concurrent dispatches spend exactly one refresh', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const { impl, calls } = stubFetch(() => ({ status: 200, body: JSON.stringify({ access_token: 'a2', refresh_token: 'r2' }) }));
  const results = await Promise.all([
    resolveFreshCodexCredential(t, 'acme', { fetchImpl: impl, now: () => NOW, log: () => {} }),
    resolveFreshCodexCredential(t, 'acme', { fetchImpl: impl, now: () => NOW, log: () => {} }),
    resolveFreshCodexCredential(t, 'acme', { fetchImpl: impl, now: () => NOW, log: () => {} }),
  ]);
  assert.equal(calls.length, 1, 'a rotating refresh token must never be spent twice');
  for (const r of results) assert.equal(r.status, 'ok');
});

test('codex-refresh: invalid_grant latches, and later runs make no provider calls', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const first = stubFetch(() => ({ status: 400, body: '{"error":"invalid_grant"}' }));
  const r1 = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: first.impl, now: () => NOW, log: () => {} });
  assert.equal(r1.status, 'rejected');
  assert.equal(first.calls.length, 1);

  _resetInFlight();
  const second = stubFetch(() => ({ status: 200, body: '{}' }));
  const r2 = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: second.impl, now: () => NOW, log: () => {} });
  assert.equal(r2.status, 'rejected');
  assert.equal(second.calls.length, 0, 'a latched chain must not be retried');
});

test('codex-refresh: reconnecting clears the rejection latch', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const bad = stubFetch(() => ({ status: 400, body: '{"error":"invalid_grant"}' }));
  await resolveFreshCodexCredential(t, 'acme', { fetchImpl: bad.impl, now: () => NOW, log: () => {} });
  assert.ok(t.codexRejectedAt('acme'));

  await t.setCodexCredential('acme', 'chatgpt_token', authWith(Math.floor(NOW / 1000) + 3600));
  assert.equal(t.codexRejectedAt('acme'), null);
  _resetInFlight();
  const ok = await resolveFreshCodexCredential(t, 'acme', { now: () => NOW, log: () => {} });
  assert.equal(ok.status, 'ok');
});

test('codex-refresh: a provider outage keeps the run alive on the current chain', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const { impl } = stubFetch(() => ({ status: 500, body: 'boom' }));
  const r = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: impl, now: () => NOW, log: () => {} });
  assert.equal(r.status, 'ok'); // degraded, not blocked
  assert.equal(t.codexRejectedAt('acme'), null); // and never latched
});

test('codex-refresh: CAS refuses to clobber a chain that changed underneath', async () => {
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60));
  const original = t.resolveCodexCredential('acme')!.secret;
  await t.setCodexCredential('acme', 'chatgpt_token', authWith(Math.floor(NOW / 1000) + 7200, 'r-newer'));
  // A late writer holding the ORIGINAL secret must lose.
  assert.equal(await t.updateCodexSecretIfUnchanged('acme', original, authWith(1, 'r-stale')), false);
  assert.equal(parseCodexAuth(t.resolveCodexCredential('acme')!.secret)!.tokens?.refresh_token, 'r-newer');
});

test('codex-refresh: an unusable stored chain fails once with guidance, not N doomed logins', async () => {
  _resetInFlight();
  // What a user actually ends up with after pasting a raw token instead of the
  // whole auth.json. Previously this passed through and every review batch
  // retried the same doomed login, surfacing as "model unreachable".
  const t = await storeWith('sk-ant-oat01-not-an-auth-json');
  const called = stubFetch(() => ({ status: 200, body: '{}' }));
  const r = await resolveFreshCodexCredential(t, 'acme', { fetchImpl: called.impl, now: () => NOW, log: () => {} });
  assert.equal(r.status, 'rejected');
  if (r.status !== 'rejected') return;
  assert.match(r.detail, /auth\.json/i);
  assert.equal(called.calls.length, 0); // and no pointless provider round trip
});

test('codex-refresh: a chain missing refresh_token is rejected rather than half-used', async () => {
  _resetInFlight();
  const t = await storeWith(authWith(Math.floor(NOW / 1000) + 60, null)); // no refresh_token
  const r = await resolveFreshCodexCredential(t, 'acme', { now: () => NOW, log: () => {} });
  // codex itself refuses to load a chain without the full token set, so we must
  // not hand it one and call it success.
  assert.equal(r.status, 'rejected');
});

/**
 * The console's Test connection on a stored ChatGPT chain. It goes through the
 * same refresh path a run uses (lock plus compare-and-swap writeback) rather
 * than reading the id_token's expiry, which lapses within hours and used to
 * report healthy connections as expired.
 */
async function testConnection(tenant: TenantStore, reply: { status: number; body: string }) {
  _resetInFlight();
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_u: string | URL, init?: { body?: string }) => {
    calls.push(String(init?.body ?? ''));
    return new Response(reply.body, { status: reply.status });
  }) as unknown as typeof fetch;
  try {
    const res = fakeRes();
    await handleDashboard(fakeReq('GET', '/app/api/test/codex', { login: 'acme' }), res, makeDeps(tenant));
    return { result: JSON.parse(res.body) as { ok: boolean; detail: string }, calls };
  } finally {
    globalThis.fetch = real;
  }
}

const nowSec = (): number => Math.floor(Date.now() / 1000);
const chain = (accessExp: number): string =>
  JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { id_token: jwt({ exp: 1_000_000 }), access_token: jwt({ exp: accessExp }), refresh_token: 'r1', account_id: 'acct_1' },
  });

test('test connection: a chain due for refresh is refreshed with OpenAI and the rotation is stored', async () => {
  const t = await withAccount('acme');
  await t.setCodexCredential('acme', 'chatgpt_token', chain(nowSec() - 60));
  const { result, calls } = await testConnection(t, {
    status: 200,
    body: JSON.stringify({ access_token: jwt({ exp: nowSec() + 3600 }), refresh_token: 'r2' }),
  });
  assert.equal(calls.length, 1, 'OpenAI was actually asked');
  assert.equal(result.ok, true);
  assert.match(result.detail, /accepted a refresh/);
  assert.equal(parseCodexAuth(t.resolveCodexCredential('acme')!.secret)!.tokens?.refresh_token, 'r2', 'the rotated chain is written back');
});

test('test connection: a lapsed id_token with a live access token is current, not expired', async () => {
  const t = await withAccount('acme');
  await t.setCodexCredential('acme', 'chatgpt_token', chain(nowSec() + 3600));
  const { result, calls } = await testConnection(t, { status: 500, body: '' });
  assert.equal(calls.length, 0, 'no refresh is spent while the access token is valid');
  assert.equal(result.ok, true);
  assert.doesNotMatch(result.detail, /expired/i);
});

test('test connection: a refresh token OpenAI rejects says to run the connect command again', async () => {
  const t = await withAccount('acme');
  await t.setCodexCredential('acme', 'chatgpt_token', chain(nowSec() - 60));
  const { result } = await testConnection(t, { status: 400, body: '{"error":"invalid_grant"}' });
  assert.equal(result.ok, false);
  assert.match(result.detail, /connect command/);
  assert.ok(t.codexRejectedAt('acme'), 'the rejection is latched like a run would latch it');
});
