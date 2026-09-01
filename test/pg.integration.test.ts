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

/**
 * The account-scoped console queries against real SQL. The memory adapter's
 * behaviour is covered in runs-pagination.test.ts; what only a database can
 * check is that the keyset row comparison, the ILIKE narrowing and the grouped
 * aggregates say the same thing the memory adapter does.
 */
test('postgres: account-scoped feed pages, counts and aggregates', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgRunStore, PgActivityStore } = await import('../src/adapters/postgres/stores.ts');
  const sql = postgres(URL!);

  try {
    const store = new PgRunStore(sql);
    const activity = new PgActivityStore(sql);
    const uniq = Number(process.hrtime.bigint() % 1_000_000_000n);
    const mine = BigInt(uniq);
    const theirs = BigInt(uniq + 1);
    const repoA = BigInt(uniq + 10);
    const repoB = BigInt(uniq + 11);
    const account = `acct-${uniq}`;
    const other = `other-${uniq}`;
    await store.rememberRepoName(repoA, `${account}/api`);
    await store.rememberRepoName(repoB, `${account}/web`);
    const scope = { account, installationIds: [mine] };

    // 12 runs on api, all opening a pull request; 1 blocked run on web.
    for (let i = 1; i <= 12; i += 1) {
      const c = await store.insertRunIfNoActive({ installationId: mine, repoId: repoA, issueNumber: i, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
      const id = c.kind === 'created' ? c.run.id : '';
      await store.addCost(id, i);
      await store.transitionRun(id, 'preparing');
      await store.transitionRun(id, 'running');
      await store.transitionRun(id, 'policy_check');
      await store.transitionRun(id, 'publishing');
      await store.transitionRun(id, 'pr_opened', { prNumber: i, report: { summary: `fix number ${i}` } });
    }
    const blocked = await store.insertRunIfNoActive({ installationId: mine, repoId: repoB, issueNumber: 99, triggerEventId: '', baseBranch: 'main', model: 'gpt-5-codex', budgetCents: 100, timeoutS: 900 });
    const blockedId = blocked.kind === 'created' ? blocked.run.id : '';
    await store.transitionRun(blockedId, 'preparing');
    await store.transitionRun(blockedId, 'running');
    await store.transitionRun(blockedId, 'policy_check');
    await store.transitionRun(blockedId, 'policy_blocked', { report: { summary: 'gate said no' } });
    // Another tenant's run, which must never appear in any of the answers below.
    const alien = await store.insertRunIfNoActive({ installationId: theirs, repoId: repoA, issueNumber: 500, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
    const alienId = alien.kind === 'created' ? alien.run.id : '';
    await store.addCost(alienId, 9999);

    await activity.record({ account, repo: `${account}/api`, kind: 'review', ref: '1', costCents: 3, model: 'claude-sonnet-5', note: 'reviewed the fix' });
    await activity.record({ account, repo: `${account}/web`, kind: 'ci_triage', ref: '2', costCents: 4, model: 'claude-sonnet-5', note: 'triaged the build' });
    await activity.record({ account: other, repo: 'other/repo', kind: 'review', ref: '3', costCents: 500, model: 'claude-sonnet-5', note: 'not yours' });

    // Keyset paging: every row exactly once, newest first, no OFFSET.
    const seen: string[] = [];
    let before: { createdAt: Date; id: string } | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await store.listRunsPage(scope, { limit: 5, filter: 'all', ...(before ? { before } : {}) });
      seen.push(...page.rows.map((r) => r.id));
      if (!page.nextCursor) break;
      before = page.nextCursor;
    }
    assert.equal(seen.length, 13);
    assert.equal(new Set(seen).size, 13, 'no row is paged twice');
    assert.equal(seen.includes(alienId), false, 'and never another installation\'s row');

    // An empty scope owns nothing rather than everything.
    assert.deepEqual((await store.listRunsPage({ account, installationIds: [] }, { limit: 5 })).rows, []);

    const counts = await store.countRuns(scope);
    assert.equal(counts.all, 13);
    assert.equal(counts.blocked, 1);
    assert.equal(counts.active, 0);
    const actCounts = await activity.countActivity(scope, {});
    assert.deepEqual([actCounts.all, actCounts.reviews, actCounts.ci], [2, 1, 1]);

    // Narrowing: repository, then free text over the title and the repo name.
    assert.equal((await store.countRuns(scope, { repo: `${account}/web` })).all, 1);
    assert.equal((await store.listRunsPage(scope, { limit: 50, repo: `${ACCOUNT_UPPER(account)}/API` })).rows.length, 12, 'repo match is case-insensitive');
    assert.equal((await store.listRunsPage(scope, { limit: 50, q: 'NUMBER 7' })).rows.length, 1, 'search is case-insensitive over the title');
    assert.equal((await store.listRunsPage(scope, { limit: 50, q: '/web' })).rows.length, 1, 'search reaches the repository name');
    assert.equal((await store.listRunsPage(scope, { limit: 50, q: '%' })).rows.length, 0, 'a wildcard is a literal, not "everything"');
    assert.equal((await activity.listActivityPage(scope, { limit: 50, q: 'triaged' })).rows.length, 1);

    // The Overview's "waiting on you" list: an explicit status, runs only.
    const waiting = await store.listRunsPage(scope, { limit: 5, filter: 'all', statuses: ['pr_opened'] });
    assert.equal(waiting.rows.length, 5);
    assert.equal(waiting.rows.every((r) => r.status === 'pr_opened'), true);
    assert.deepEqual((await activity.listActivityPage(scope, { limit: 5, statuses: ['pr_opened'] })).rows, []);

    // Aggregates: 1+2+...+12 = 78 cents of runs, one codex run, two repos.
    const month = new Date().toISOString().slice(0, 7);
    const usage = await store.runUsage(scope, { month, days: 30 });
    assert.equal(usage.runs, 13);
    assert.equal(usage.prs, 12);
    assert.equal(usage.blocked, 1);
    assert.equal(usage.codex, 1, 'the non-claude model counts as the codex lane');
    assert.equal(usage.costCents, 78);
    assert.equal(usage.monthCostCents, 78, 'un-truncated, and never the other tenant\'s 9999');
    assert.equal(usage.daily.length, 30);
    assert.equal(usage.daily.reduce((a, b) => a + b, 0), 13);
    assert.deepEqual(usage.byRepo.map((r) => [r.repo, r.runs, r.prs, r.costCents]), [
      [`${account}/api`, 12, 12, 78],
      [`${account}/web`, 1, 0, 0],
    ]);
    const actUsage = await activity.activityUsage(scope, { month, days: 30 });
    assert.equal(actUsage.costCents, 7);
    assert.equal(actUsage.monthCostCents, 7);
  } finally {
    await sql.end();
  }
});

/** Upper-case an "owner" segment, to prove the repo predicate ignores case. */
function ACCOUNT_UPPER(s: string): string {
  return s.toUpperCase();
}

/**
 * The review follow-ups, in real SQL: the keyset with a shared timestamp, a
 * cursor meant for the other ledger, and month spend attributed by finished_at.
 */
test('postgres: keyset ties, foreign cursors, and month spend at a boundary', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgRunStore, PgActivityStore } = await import('../src/adapters/postgres/stores.ts');
  const sql = postgres(URL!);

  try {
    const store = new PgRunStore(sql);
    const activity = new PgActivityStore(sql);
    const uniq = Number(process.hrtime.bigint() % 1_000_000_000n);
    const mine = BigInt(uniq);
    const repo = BigInt(uniq + 10);
    const account = `acct-${uniq}`;
    const scope = { account, installationIds: [mine] };
    await store.rememberRepoName(repo, `${account}/api`);

    const ids: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const c = await store.insertRunIfNoActive({ installationId: mine, repoId: repo, issueNumber: i, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
      const id = c.kind === 'created' ? c.run.id : '';
      ids.push(id);
      await store.transitionRun(id, 'preparing');
      await store.transitionRun(id, 'running');
      await store.transitionRun(id, 'no_fix');
    }
    // Force every row onto ONE instant, so ordering rests entirely on the id
    // half of the (created_at, id) row comparison.
    // One shared instant, taken from the clock so the rows are always inside the
    // trailing window whenever this test runs. finished_at is pinned to the same
    // value, so these rows contribute no machine seconds and the month
    // aggregate below is about the one run that spans a boundary.
    await sql`update runs set created_at = date_trunc('second', now()), finished_at = date_trunc('second', now()) where id in ${sql(ids)}`;

    const seen: string[] = [];
    let before: { createdAt: Date; id: string } | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await store.listRunsPage(scope, { limit: 5, ...(before ? { before } : {}) });
      seen.push(...page.rows.map((r) => r.id));
      if (!page.nextCursor) break;
      before = page.nextCursor;
    }
    assert.equal(seen.length, 12, 'rows sharing an instant are all reachable');
    assert.equal(new Set(seen).size, 12, 'and each exactly once');
    assert.deepEqual(seen, [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)), 'in id-descending order');

    // A cursor from the other ledger names no position here, so it matches no
    // rows rather than degrading into "newest page" and repeating itself.
    await activity.record({ account, repo: `${account}/api`, kind: 'review', ref: '1', costCents: 5, model: 'claude-sonnet-5', note: 'a review' });
    const actRow = (await activity.listActivityPage(scope, { limit: 5 })).rows[0]!;
    assert.deepEqual((await store.listRunsPage(scope, { limit: 5, before: { createdAt: actRow.createdAt, id: actRow.id } })).rows, []);
    assert.deepEqual((await activity.listActivityPage(scope, { limit: 5, before: { createdAt: new Date(), id: ids[0]! } })).rows, []);

    // A run that started in March and finished in April belongs to April,
    // because that is the month monthlySpend charges against the budget cap.
    // Far enough back that no trailing window can reach it.
    const spanning = ids[0]!;
    await sql`update runs set cost_cents = 40, created_at = '2026-03-31T23:30:00Z', finished_at = '2026-04-01T00:30:00Z' where id = ${spanning}`;
    const march = await store.runUsage(scope, { month: '2026-03', days: 30 });
    const april = await store.runUsage(scope, { month: '2026-04', days: 30 });
    assert.equal(march.monthCostCents, 0, 'not the month it started in');
    assert.equal(april.monthCostCents, 40, 'the month it finished in');
    assert.equal(april.monthCostCents, await store.monthlySpend(mine, '2026-04'), 'exactly what the cap counts');
    assert.equal(april.monthInfraSeconds, 60 * 60, 'machine seconds land in the same month');

    // The month aggregate reached a run the trailing window cannot see, which
    // is exactly why month spend is a query of its own rather than a filter
    // over the window's scan.
    assert.equal(april.runs, 11, 'the spanning run is outside the trailing window');
    assert.equal(march.runs, april.runs, 'the window does not move with the month asked for');
  } finally {
    await sql.end();
  }
});

test('postgres: pull-request state narrows the waiting list, per tenant', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgRunStore } = await import('../src/adapters/postgres/stores.ts');
  const sql = postgres(URL!);

  try {
    const store = new PgRunStore(sql);
    const uniq = Number(process.hrtime.bigint() % 1_000_000_000n);
    const mine = BigInt(uniq);
    const theirs = BigInt(uniq + 1);
    const repo = BigInt(uniq + 10);
    const scope = { account: `acct-${uniq}`, installationIds: [mine] };
    const theirScope = { account: `other-${uniq}`, installationIds: [theirs] };
    const waiting = { statuses: ['pr_opened'], prStates: ['open'] as const };

    /** A run walked all the way to a pull request. */
    const openPr = async (installationId: bigint, issue: number, prNumber: number): Promise<string> => {
      const c = await store.insertRunIfNoActive({ installationId, repoId: repo, issueNumber: issue, triggerEventId: '', baseBranch: 'main', model: 'claude-sonnet-5', budgetCents: 100, timeoutS: 900 });
      const id = c.kind === 'created' ? c.run.id : '';
      for (const to of ['preparing', 'running', 'policy_check', 'publishing'] as const) await store.transitionRun(id, to);
      await store.transitionRun(id, 'pr_opened', { prNumber, report: { summary: `fix ${issue}` } });
      return id;
    };

    const kept = await openPr(mine, 1, 101);
    const merged = await openPr(mine, 2, 102);
    // Same repo id and PR number as ours, on another tenant's installation.
    await openPr(theirs, 3, 102);

    // A row nothing has said anything about reads as open, which is what keeps
    // every pre-existing run visible rather than silently dropping it.
    assert.equal((await store.getRun(kept))?.prState, 'open');
    assert.equal((await store.getRun(kept))?.prStateAt, null);
    assert.equal((await store.countRuns(scope, waiting)).all, 2);

    const at = new Date();
    assert.equal(await store.setPrState({ installationId: mine, repoId: repo, prNumber: 102, state: 'merged', at }), 1);

    assert.equal((await store.getRun(merged))?.prState, 'merged');
    assert.equal((await store.getRun(merged))?.prStateAt?.getTime(), at.getTime());
    const page = await store.listRunsPage(scope, { limit: 5, filter: 'all', ...waiting });
    assert.deepEqual(page.rows.map((r) => r.id), [kept], 'only the still-open pull request is waiting');
    assert.equal((await store.countRuns(scope, waiting)).all, 1, 'and the count agrees with the page');
    // The merged run is still history: it just is not a review request.
    assert.equal((await store.countRuns(scope, { statuses: ['pr_opened'] })).all, 2);

    // The other tenant's identical repo/PR pair was not touched by our update.
    assert.equal((await store.countRuns(theirScope, waiting)).all, 1);
  } finally {
    await sql.end();
  }
});

test('postgres: the admin store counts one active account whatever case its rows carry', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgAdminStore } = await import('../src/adapters/postgres/admin-stores.ts');
  const sql = postgres(URL!);

  try {
    // Written raw, deliberately. Every write path in the app lowercases on the
    // way in, so seeding through the stores would prove nothing about the SQL:
    // the point is that a row from before those paths normalised, or from a
    // hand-edit, must not turn one person into two.
    const uniq = Number(process.hrtime.bigint() % 1_000_000_000n);
    const login = `Case-${uniq}`;
    const installationId = BigInt(uniq);
    const repoId = BigInt(uniq);

    const before = (await new PgAdminStore(sql).pulse(30)).activeAccounts;

    await sql`insert into accounts (login, invited_by) values (${login.toLowerCase()}, 'test')
              on conflict (login) do nothing`;
    await sql`insert into installations_map (installation_id, account_login) values (${String(installationId)}, ${login})
              on conflict (installation_id) do update set account_login = excluded.account_login`;
    await sql`insert into runs (installation_id, repo_id, issue_number, trigger_event_id, status, base_branch, model, budget_cents, timeout_s)
              values (${String(installationId)}, ${String(repoId)}, 1, ${`te-${uniq}`}, 'pr_opened', 'main', 'claude-sonnet-5', 100, 600)`;
    // The same person, spelled differently again, on the other ledger.
    await sql`insert into activity (account, repo, kind, ref, cost_cents, model, note)
              values (${login.toUpperCase()}, 'a/b', 'review', '1', 0, 'claude-sonnet-5', 'reviewed')`;

    const after = (await new PgAdminStore(sql).pulse(30)).activeAccounts;
    assert.equal(after - before, 1, 'one account, not one per spelling');
  } finally {
    await sql.end();
  }
});
