/**
 * Integration test for the Postgres adapters against a real database.
 * Skipped unless DATABASE_URL is set, so the default suite needs no DB:
 *   docker compose up -d postgres
 *   DATABASE_URL=postgres://quellbot:quellbot@localhost:5433/quellbot pnpm migrate
 *   DATABASE_URL=postgres://quellbot:quellbot@localhost:5433/quellbot node --test test/pg.integration.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InvalidTransitionError } from '../src/shared/errors.ts';

const URL = process.env['DATABASE_URL'];
const opts = { skip: URL ? false : 'set DATABASE_URL to run Postgres integration tests' };

test('postgres: run lifecycle + gateway + tenant persistence', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgRunStore, PgGatewayTokenStore } = await import('../src/adapters/postgres/stores.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { sha256 } = await import('../src/shared/crypto.ts');
  const sql = postgres(URL!);

  try {
    const store = new PgRunStore(sql);
    const uniq = Number(process.hrtime.bigint() % 1_000_000_000n);
    const repoId = BigInt(uniq);

    // delivery dedup
    const guid = `g-${uniq}`;
    assert.equal(await store.claimDelivery(guid), true);
    assert.equal(await store.claimDelivery(guid), false);

    await store.recordTriggerEvent({
      deliveryGuid: guid, repoId, issueNumber: 1, source: 'label', actorId: 9n, actorLogin: 'u', verdict: 'accepted',
    });

    // active-run uniqueness
    const created = await store.insertRunIfNoActive({ installationId: 1n, repoId, issueNumber: 1, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
    assert.equal(created.kind, 'created');
    const runId = created.kind === 'created' ? created.run.id : '';
    const dup = await store.insertRunIfNoActive({ installationId: 1n, repoId, issueNumber: 1, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
    assert.equal(dup.kind, 'coalesced');

    // state machine guard + patch + cost
    await store.transitionRun(runId, 'preparing');
    await assert.rejects(() => store.transitionRun(runId, 'pr_opened'), InvalidTransitionError);
    await store.addCost(runId, 42);
    const running = await store.transitionRun(runId, 'running', { subPhase: 'analyzing' });
    assert.equal(running.status, 'running');
    assert.equal(running.subPhase, 'analyzing');
    assert.equal(running.costCents, 42);
    const done = await store.transitionRun(runId, 'no_fix');
    assert.ok(done.finishedAt);

    // gateway atomic budget
    const gw = new PgGatewayTokenStore(sql);
    const { token } = await gw.mint(runId, 50, new Date(Date.now() + 60_000));
    const state = await gw.lookup(sha256(token));
    assert.equal(state?.runId, runId);
    const rec = await gw.record(sha256(token), 10);
    assert.deepEqual(rec, { spentCents: 10, callCount: 1, budgetCents: 50 });
    const over = await gw.debit(sha256(token), 100);
    assert.deepEqual(over, { ok: false, reason: 'budget' });
    await gw.revoke(runId);
    assert.equal((await gw.lookup(sha256(token)))?.revoked, true);

    // listRuns + counters
    await store.bumpCounter('policy_blocks');
    const counters = await store.counterSnapshot();
    assert.ok((counters['policy_blocks'] ?? 0) >= 1);
    assert.ok((await store.listRuns(200)).some((r) => r.id === runId));

    // tenant persistence: write-through then hydrate a fresh store
    const acct = `acct-${uniq}`;
    const t1 = new TenantStore('enc-key', sql);
    t1.setAccountCredential(acct, 'claude_oauth_token', 'sk-ant-oat01-SECRETVALUE');
    // wait for the fire-and-forget write-through to land
    for (let i = 0; i < 50; i++) {
      const rows = await sql`select 1 from account_credentials where account_login = ${acct}`;
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const t2 = new TenantStore('enc-key', sql);
    await t2.load();
    assert.equal(t2.accountCredentialInfo(acct)?.lastFour, '…ALUE');
    assert.equal(t2.resolveCredential(acct, 'x/y')?.secret, 'sk-ant-oat01-SECRETVALUE');
  } finally {
    await sql.end();
  }
});
