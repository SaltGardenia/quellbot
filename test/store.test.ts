import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryActivityStore } from '../src/adapters/memory/store.ts';
import { monthRangeUtc } from '../src/adapters/postgres/stores.ts';
import { RunnerTaskRegistry, flyPromptEngineRun } from '../src/adapters/runner/prompt-runner.ts';
import { FixedClock } from './helpers.ts';
import type { ActivityKind } from '../src/ports/index.ts';

const PAYLOAD = { lane: 'claude' as const, model: 'claude-sonnet-5', systemPrompt: 'sys', userPrompt: 'usr' };

test('RunnerTaskRegistry: fetch + submit round-trip resolves the waiter', async () => {
  const reg = new RunnerTaskRegistry();
  const { id, token, wait } = reg.create(PAYLOAD, 10_000);
  // The machine fetches its prompt with the token.
  assert.deepEqual(reg.fetch(id, token), PAYLOAD);
  // Then posts its result; the waiter resolves with it.
  assert.equal(reg.submit(id, token, { text: 'the review', costUsd: 0.02 }), true);
  assert.deepEqual(await wait, { text: 'the review', costUsd: 0.02 });
  assert.equal(reg.size, 0); // settled tasks are removed
});

test('RunnerTaskRegistry: a wrong token is rejected on both fetch and submit', () => {
  const reg = new RunnerTaskRegistry();
  const { id, token } = reg.create(PAYLOAD, 10_000);
  assert.equal(reg.fetch(id, 'wrong'), null);
  assert.equal(reg.submit(id, 'wrong', { text: 'x' }), false);
  assert.equal(reg.fetch('nope', token), null);
  assert.equal(reg.size, 1); // still in-flight, not settled by the bad calls
});

test('RunnerTaskRegistry: timeout settles the waiter with null', async () => {
  const reg = new RunnerTaskRegistry();
  const { wait } = reg.create(PAYLOAD, 5); // 5ms
  assert.equal(await wait, null);
  assert.equal(reg.size, 0);
});

const FLY = { flyApiToken: 't', app: 'a', image: 'i', publicUrl: 'https://ctrl.example' };
const CRED = { kind: 'claude_oauth_token', secret: 's' };

test('flyPromptEngineRun: machine-create failure returns null and cancels the task', async () => {
  const reg = new RunnerTaskRegistry();
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response('boom', { status: 500 })) as typeof fetch;
  try {
    const run = flyPromptEngineRun(reg, FLY, 'claude');
    const r = await run(CRED, 'claude-sonnet-5', 'sys', 'usr', { timeoutMs: 1000 });
    assert.equal(r, null);
    assert.equal(reg.size, 0); // cancelled, not left dangling
  } finally { globalThis.fetch = orig; }
});

test('flyPromptEngineRun: carries the machine result (text + costUsd) back', async () => {
  const reg = new RunnerTaskRegistry();
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, opts?: { method?: string; body?: string }) => {
    const u = String(url);
    const method = opts?.method ?? 'GET';
    if (u.endsWith('/machines') && method === 'POST') {
      // Learn the task id+token from the env we hand the machine, then simulate
      // the machine posting its result a moment later.
      const env = JSON.parse(String(opts?.body)).config.env as { TASK_URL: string };
      const m = /\/runner\/task\/([^?]+)\?token=(.+)$/.exec(env.TASK_URL)!;
      setTimeout(() => reg.submit(m[1]!, m[2]!, { text: 'the review', costUsd: 0.05 }), 5);
      return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
    }
    if (u.includes('/machines/m1') && method === 'GET') return new Response(JSON.stringify({ state: 'started' }), { status: 200 });
    return new Response('{}', { status: 200 }); // DELETE cleanup
  }) as typeof fetch;
  try {
    const run = flyPromptEngineRun(reg, FLY, 'claude');
    const r = await run(CRED, 'claude-sonnet-5', 'sys', 'usr', { timeoutMs: 2000 });
    assert.equal(r?.text, 'the review');
    assert.equal(r?.costUsd, 0.05);
    assert.equal(reg.size, 0);
  } finally { globalThis.fetch = orig; }
});

test('flyPromptEngineRun: a machine that dies without posting fails fast (404 watchdog)', async () => {
  const reg = new RunnerTaskRegistry();
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, opts?: { method?: string }) => {
    const u = String(url);
    const method = opts?.method ?? 'GET';
    if (u.endsWith('/machines') && method === 'POST') return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
    if (u.includes('/machines/m1') && method === 'GET') return new Response('not found', { status: 404 }); // auto_destroyed, gone
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    // Fast poll so two consecutive 404s (the cancel threshold) happen quickly,
    // well before the 60s model timeout. No result is ever submitted.
    const run = flyPromptEngineRun(reg, { ...FLY, pollIntervalMs: 10 }, 'claude');
    const started = Date.now();
    const r = await run(CRED, 'claude-sonnet-5', 'sys', 'usr', { timeoutMs: 60_000 });
    assert.equal(r, null);
    assert.ok(Date.now() - started < 5_000, 'watchdog should cancel well before the model timeout');
    assert.equal(reg.size, 0);
  } finally { globalThis.fetch = orig; }
});

test('flyPromptEngineRun: a single (replication-lag) 404 does not cancel a healthy machine', async () => {
  const reg = new RunnerTaskRegistry();
  const orig = globalThis.fetch;
  let gets = 0;
  globalThis.fetch = (async (url: string | URL, opts?: { method?: string; body?: string }) => {
    const u = String(url);
    const method = opts?.method ?? 'GET';
    if (u.endsWith('/machines') && method === 'POST') {
      const env = JSON.parse(String(opts?.body)).config.env as { TASK_URL: string };
      const m = /\/runner\/task\/([^?]+)\?token=(.+)$/.exec(env.TASK_URL)!;
      setTimeout(() => reg.submit(m[1]!, m[2]!, { text: 'ok', costUsd: 0.01 }), 60); // after a couple polls
      return new Response(JSON.stringify({ id: 'm1' }), { status: 200 });
    }
    if (u.includes('/machines/m1') && method === 'GET') {
      // First GET 404s (post-create lag); subsequent GETs are healthy.
      return ++gets === 1 ? new Response('nf', { status: 404 }) : new Response(JSON.stringify({ state: 'started' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const run = flyPromptEngineRun(reg, { ...FLY, pollIntervalMs: 10 }, 'claude');
    const r = await run(CRED, 'claude-sonnet-5', 'sys', 'usr', { timeoutMs: 60_000 });
    assert.equal(r?.text, 'ok'); // a lone 404 must not cancel; the later submit still lands
  } finally { globalThis.fetch = orig; }
});

function act(account: string, cents: number, kind: ActivityKind = 'review') {
  return { account, repo: 'acme/api', kind, ref: '1', costCents: cents, model: 'claude-sonnet-5', note: 'n' };
}

test('activity monthlySpend: un-truncated sum over the whole month (no recent-N window)', async () => {
  const clock = new FixedClock(new Date('2026-08-01T00:00:00Z'));
  const store = new MemoryActivityStore(clock);
  // Far more than any list() page size, to prove the aggregate is not windowed.
  for (let i = 0; i < 250; i++) await store.record(act('acme', 1));
  assert.equal(await store.monthlySpend('acme', '2026-08'), 250);
  // list() truncates at its limit; monthlySpend must not.
  assert.equal((await store.list('acme', 100)).length, 100);
});

test('monthRangeUtc: half-open UTC range with correct year rollover', () => {
  assert.deepEqual(monthRangeUtc('2026-08'), {
    start: '2026-08-01T00:00:00.000Z',
    end: '2026-09-01T00:00:00.000Z',
  });
  // December rolls into next January, not month 13.
  assert.deepEqual(monthRangeUtc('2026-12'), {
    start: '2026-12-01T00:00:00.000Z',
    end: '2027-01-01T00:00:00.000Z',
  });
  // Malformed keys fail legibly instead of a RangeError or a 1926 legacy year.
  assert.throws(() => monthRangeUtc('2026'), /YYYY-MM/);
  assert.throws(() => monthRangeUtc('bogus'), /YYYY-MM/);
  assert.throws(() => monthRangeUtc('2026-13'), /out of range/);
});

test('activity monthlySpend: scoped to the account and the calendar month', async () => {
  const clock = new FixedClock(new Date('2026-08-15T00:00:00Z'));
  const store = new MemoryActivityStore(clock);
  await store.record(act('acme', 500));
  await store.record(act('other', 900)); // different account, must not count
  clock.advance(40 * 24 * 60 * 60 * 1000); // into a later month
  await store.record(act('acme', 700)); // different month, must not count
  assert.equal(await store.monthlySpend('acme', '2026-08'), 500);
  assert.equal(await store.monthlySpend('ACME', '2026-08'), 500); // case-insensitive
  assert.equal(await store.monthlySpend('nobody', '2026-08'), 0);
});
