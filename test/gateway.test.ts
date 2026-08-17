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

import { extractUsage } from '../src/gateway/proxy.ts';

test('extractUsage: parses a streamed SSE transcript', () => {
  const sse = [
    'event: message_start',
    'data: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_read_input_tokens":300,"cache_creation_input_tokens":50,"output_tokens":1}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"output_tokens":8}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","usage":{"output_tokens":256}}',
    '',
    'data: [DONE]',
  ].join('\n');
  const usage = extractUsage(sse, 'text/event-stream; charset=utf-8');
  assert.deepEqual(usage, { inputTokens: 1200, outputTokens: 256, cacheReadTokens: 300, cacheWriteTokens: 50 });
});

test('extractUsage: parses a non-streaming JSON body', () => {
  const json = JSON.stringify({ id: 'msg_1', usage: { input_tokens: 500, output_tokens: 120 } });
  assert.deepEqual(extractUsage(json, 'application/json'), { inputTokens: 500, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

test('extractUsage: returns null when no usage present', () => {
  assert.equal(extractUsage('event: ping\ndata: {}', 'text/event-stream'), null);
  assert.equal(extractUsage('not json', 'application/json'), null);
});

test('gateway store: lookup resolves token state', async () => {
  const { MemoryGatewayTokenStore } = await import('../src/adapters/memory/store.ts');
  const { sha256: sh } = await import('../src/shared/crypto.ts');
  const store = new MemoryGatewayTokenStore(clock());
  const { token } = await store.mint('run_lookup', 50, new Date('2026-08-17T13:00:00Z'));
  const state = await store.lookup(sh(token));
  assert.equal(state?.runId, 'run_lookup');
  assert.equal(state?.budgetCents, 50);
  assert.equal(await store.lookup(sh('nope')), null);
});

import { meteredEnforcement, subscriptionEnforcement, enforcementFor } from '../src/gateway/policy.ts';

test('policy: metered stops at the cents ceiling', () => {
  assert.deepEqual(meteredEnforcement.afterCall({ spentCents: 100, callCount: 3, budgetCents: 100, maxCalls: 100 }), { stop: true, reason: 'budget_exceeded' });
  assert.deepEqual(meteredEnforcement.afterCall({ spentCents: 40, callCount: 3, budgetCents: 100, maxCalls: 100 }), { stop: false });
});

test('policy: subscription NEVER stops on cents, only on call-count runaway', () => {
  // Huge notional spend, tiny budget: subscription ignores it entirely.
  assert.deepEqual(subscriptionEnforcement.afterCall({ spentCents: 99999, callCount: 3, budgetCents: 100, maxCalls: 100 }), { stop: false });
  // But a runaway loop is stopped.
  assert.deepEqual(subscriptionEnforcement.afterCall({ spentCents: 1, callCount: 100, budgetCents: 100, maxCalls: 100 }), { stop: true, reason: 'runaway_stopped' });
});

test('policy: enforcementFor maps cost model', () => {
  assert.equal(enforcementFor('metered'), meteredEnforcement);
  assert.equal(enforcementFor('subscription'), subscriptionEnforcement);
});

test('gateway store: record accumulates spend and call count', async () => {
  const { MemoryGatewayTokenStore } = await import('../src/adapters/memory/store.ts');
  const { sha256: sh } = await import('../src/shared/crypto.ts');
  const store = new MemoryGatewayTokenStore(clock());
  const { token } = await store.mint('run_rec', 100, new Date('2026-08-17T13:00:00Z'));
  const a = await store.record(sh(token), 10);
  const b = await store.record(sh(token), 5);
  assert.deepEqual(a, { spentCents: 10, callCount: 1, budgetCents: 100 });
  assert.deepEqual(b, { spentCents: 15, callCount: 2, budgetCents: 100 });
});
