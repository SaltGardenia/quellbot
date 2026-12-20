/**
 * Connections must not say "Connected" about a credential the provider
 * refuses. These drive the page with the alerts and runs a refused credential
 * leaves behind, and check what clears the state again.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/console/router.ts';
import { connectCredential } from '../src/tenant/connect-credential.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { MemoryAlertStore } from '../src/adapters/memory/store.ts';
import { MemoryTenantRepository } from '../src/adapters/memory/tenant.ts';
import type { RunRow } from '../src/console/types.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';
import { FixedClock } from './helpers.ts';

const at = (hour: number): Date => new Date(Date.UTC(2026, 11, 20, hour));

async function setup(rows: RunRow[] = []) {
  const clock = new FixedClock(at(1));
  const repo = new MemoryTenantRepository();
  const tenant = new TenantStore('test-session-secret', repo, () => clock.now());
  await tenant.ensureAccount('alice');
  await tenant.setAccountCredential('alice', 'anthropic_api_key', 'first-key');
  await tenant.setCodexCredential('alice', 'openai_api_key', 'first-openai-key');
  const alerts = new MemoryAlertStore(clock);
  const deps = makeDeps(tenant, { runs: rows });
  deps.alerts = alerts;
  /** Raise the alert a stopped run raises, at an hour. */
  const refuse = (hour: number, extra: { repo?: string; runId?: string } = { repo: 'alice/api' }) => {
    clock.set(at(hour));
    return alerts.raise({ account: 'alice', type: 'credential_invalid', message: 'stopped', ...extra });
  };
  const html = async (): Promise<string> => {
    const res = fakeRes();
    await handleDashboard(fakeReq('GET', '/app/connections', { login: 'alice' }), res, deps);
    return res.body;
  };
  const pill = async (lane: 'claude' | 'codex'): Promise<string> =>
    new RegExp(`id="${lane}-pill"><span class="dot"></span>([^<]*)<`).exec(await html())?.[1] ?? '(no pill)';
  return { clock, repo, tenant, alerts, refuse, html, pill };
}

const row = (over: Partial<RunRow>): RunRow => ({
  id: 'r1',
  repo: 'alice/api',
  issue: 1,
  title: 't',
  status: 'credential_invalid',
  model: 'claude-opus-5-5',
  costCents: 0,
  createdAt: at(2).toISOString(),
  finishedAt: null,
  prNumber: null,
  ...over,
});

test('connections: a run stopped for a rejected credential turns Connected into Rejected, reconnect', async () => {
  const w = await setup();
  assert.equal(await w.pill('claude'), 'Connected');
  const alert = await w.refuse(3);
  assert.equal(await w.pill('claude'), 'Rejected, reconnect');
  assert.equal(await w.pill('codex'), 'Connected', 'the other lane is not blamed');
  assert.match(await w.html(), /Anthropic rejected this credential on 2026-12-20/);
  // Reading the alert does not fix the credential.
  await w.alerts.dismiss('alice', alert.id);
  assert.equal(await w.pill('claude'), 'Rejected, reconnect');
});

test('connections: verifying a new credential clears it, also after a restart', async () => {
  const w = await setup();
  await w.refuse(3);
  w.clock.set(at(4));
  const real = globalThis.fetch;
  let status = 401;
  globalThis.fetch = (async () => new Response('{}', { status })) as typeof fetch;
  try {
    assert.equal((await connectCredential(w.tenant, 'alice', 'claude_api_key', 'still-bad')).ok, false);
    assert.equal(await w.pill('claude'), 'Rejected, reconnect', 'a key that failed the check changes nothing');
    status = 200;
    assert.equal((await connectCredential(w.tenant, 'alice', 'claude_api_key', 'good-key')).ok, true);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(await w.pill('claude'), 'Connected');
  const stored = (await w.repo.load()).credentials[0]!.credential;
  assert.deepEqual(stored.updatedAt, at(4), 'the time is stored, not only kept in memory');
  await w.refuse(5);
  assert.equal(await w.pill('claude'), 'Rejected, reconnect', 'and a later refusal shows again');
});

test('connections: a later run the model answered clears it', async () => {
  const review = row({ id: 'a1', kind: 'review', status: 'review', createdAt: at(4).toISOString() });
  const w = await setup([review]);
  await w.refuse(3);
  assert.equal(await w.pill('claude'), 'Connected');
  const other = await setup([row({ ...review, model: 'gpt-6.2-sol' })]);
  await other.refuse(3);
  assert.equal(await other.pill('claude'), 'Rejected, reconnect', 'an answer on the other lane says nothing');
});

test('connections: the refusal lands on the lane and the credential the run used', async () => {
  const codexRun = await setup([row({ model: 'gpt-6.2-sol' })]);
  await codexRun.refuse(3, { repo: 'alice/api', runId: 'r1' });
  assert.equal(await codexRun.pill('codex'), 'Rejected, reconnect');
  assert.equal(await codexRun.pill('claude'), 'Connected');

  const codexRepo = await setup();
  await codexRepo.tenant.setRepoSettings('alice/api', { lane: 'codex' });
  await codexRepo.refuse(3);
  assert.equal(await codexRepo.pill('codex'), 'Rejected, reconnect', 'a review has no run, so its repository decides');

  const ownToken = await setup();
  await ownToken.tenant.setRepoCredential('alice/api', 'anthropic_api_key', 'repo-key');
  await ownToken.refuse(3);
  assert.equal(await ownToken.pill('claude'), 'Connected', "a repository's own credential is not the account's");
});

test('connections: a run that began on the old credential does not condemn the new one', async () => {
  const w = await setup([row({ createdAt: at(2).toISOString() })]);
  w.clock.set(at(3));
  await w.tenant.setAccountCredential('alice', 'anthropic_api_key', 'second-key');
  await w.refuse(4, { repo: 'alice/api', runId: 'r1' });
  assert.equal(await w.pill('claude'), 'Connected');
});

test('connections: a latched ChatGPT rejection says so on the pill too', async () => {
  const w = await setup();
  await w.tenant.setCodexCredential('alice', 'chatgpt_token', '{}');
  await w.tenant.markCodexRejected('alice');
  assert.equal(await w.pill('codex'), 'Rejected, reconnect');
});
