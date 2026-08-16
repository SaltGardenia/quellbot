import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryGatewayTokenStore } from '../src/adapters/memory/store.ts';
import { precheckRequest, accountUsage } from '../src/gateway/meter.ts';
import { FixedClock } from './helpers.ts';
import { sha256 } from '../src/shared/crypto.ts';

const clock = () => new FixedClock(new Date('2026-08-17T12:00:00Z'));

test('gateway: precheck rejects a model not permitted for the run', async () => {
  const store = new MemoryGatewayTokenStore(clock());
  const r = await precheckRequest(store, {
    token: 'x',
    requestedModel: 'opus',
    allowedModel: 'sonnet',
    maxTokens: 1000,
    remainingCents: 100,
  });
  assert.ok(!r.ok && r.status === 400);
});

test('gateway: precheck rejects an oversized single request', async () => {
  const store = new MemoryGatewayTokenStore(clock());
  const r = await precheckRequest(store, {
    token: 'x',
    requestedModel: 'sonnet',
    allowedModel: 'sonnet',
    maxTokens: 10_000_000, // worst-case output cost dwarfs remaining budget
    remainingCents: 5,
  });
  assert.ok(!r.ok && r.status === 402);
});

test('gateway: usage is metered and debited atomically until the ceiling', async () => {
  const store = new MemoryGatewayTokenStore(clock());
  const { token } = await store.mint('run_1', 10, new Date('2026-08-17T13:00:00Z'));
  // 1M input tokens on sonnet = 300c, exceeds the 10c budget -> blocked.
  const over = await accountUsage(store, { token, usage: { inputTokens: 1_000_000, outputTokens: 0 }, model: 'sonnet' });
  assert.ok(!over.ok && over.status === 402);

  // A small usage fits.
  const ok = await accountUsage(store, { token, usage: { inputTokens: 10_000, outputTokens: 0 }, model: 'sonnet' });
  assert.ok(ok.ok);
  assert.ok(ok.spentCents <= 10);
});

test('gateway: revoked token cannot spend one more cent (cancel lever)', async () => {
  const store = new MemoryGatewayTokenStore(clock());
  const { token } = await store.mint('run_2', 1000, new Date('2026-08-17T13:00:00Z'));
  await store.revoke('run_2');
  const debit = await store.debit(sha256(token), 1);
  assert.deepEqual(debit, { ok: false, reason: 'revoked' });
});

test('gateway: expired token is rejected', async () => {
  const c = clock();
  const store = new MemoryGatewayTokenStore(c);
  const { token } = await store.mint('run_3', 1000, new Date('2026-08-17T11:59:00Z')); // already past
  const debit = await store.debit(sha256(token), 1);
  assert.deepEqual(debit, { ok: false, reason: 'expired' });
});

test('gateway: unknown token is rejected', async () => {
  const store = new MemoryGatewayTokenStore(clock());
  const debit = await store.debit(sha256('nope'), 1);
  assert.deepEqual(debit, { ok: false, reason: 'missing' });
});
