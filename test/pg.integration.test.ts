/**
 * Integration test for the Postgres adapters against a real database.
 * Skipped unless DATABASE_URL is set, so the default suite needs no DB:
 *   docker compose up -d postgres
 *   pnpm migrate
 *   node --test test/pg.integration.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InvalidTransitionError } from '../src/shared/errors.ts';

const URL = process.env['DATABASE_URL'];
const opts = { skip: URL ? false : 'set DATABASE_URL to run Postgres integration tests' };

test('postgres: run lifecycle + tenant persistence', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { PgRunStore } = await import('../src/adapters/postgres/stores.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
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
      deliveryGuid: guid,
      repoId,
      issueNumber: 1,
      source: 'label',
      actorId: 9n,
      actorLogin: 'u',
      verdict: 'accepted',
    });

    // active-run uniqueness
    const created = await store.insertRunIfNoActive({
      installationId: 1n,
      repoId,
      issueNumber: 1,
      triggerEventId: '',
      baseBranch: 'main',
      model: 'claude-sonnet-5',
      budgetCents: 100,
      timeoutS: 900,
    });
    assert.equal(created.kind, 'created');
    const runId = created.kind === 'created' ? created.run.id : '';
    const dup = await store.insertRunIfNoActive({
      installationId: 1n,
      repoId,
      issueNumber: 1,
      triggerEventId: '',
      baseBranch: 'main',
      model: 'claude-sonnet-5',
      budgetCents: 100,
      timeoutS: 900,
    });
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

    // listRuns + counters
    await store.bumpCounter('policy_blocks');
    const counters = await store.counterSnapshot();
    assert.ok((counters['policy_blocks'] ?? 0) >= 1);
    assert.ok((await store.listRuns(200)).some((r) => r.id === runId));

    // tenant persistence: a write is stored by the time it resolves, so a
    // fresh store reads it straight back
    const acct = `acct-${uniq}`;
    const t1 = new TenantStore('enc-key', new PgTenantRepository(sql));
    await t1.setAccountCredential(acct, 'claude_oauth_token', 'sk-ant-oat01-SECRETVALUE');
    const t2 = new TenantStore('enc-key', new PgTenantRepository(sql));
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
      const c = await store.insertRunIfNoActive({
        installationId: mine,
        repoId: repoA,
        issueNumber: i,
        triggerEventId: '',
        baseBranch: 'main',
        model: 'claude-sonnet-5',
        budgetCents: 100,
        timeoutS: 900,
      });
      const id = c.kind === 'created' ? c.run.id : '';
      await store.addCost(id, i);
      await store.transitionRun(id, 'preparing');
      await store.transitionRun(id, 'running');
      await store.transitionRun(id, 'policy_check');
      await store.transitionRun(id, 'publishing');
      await store.transitionRun(id, 'pr_opened', { prNumber: i, report: { summary: `fix number ${i}` } });
    }
    const blocked = await store.insertRunIfNoActive({
      installationId: mine,
      repoId: repoB,
      issueNumber: 99,
      triggerEventId: '',
      baseBranch: 'main',
      model: 'gpt-5-codex',
      budgetCents: 100,
      timeoutS: 900,
    });
    const blockedId = blocked.kind === 'created' ? blocked.run.id : '';
    await store.transitionRun(blockedId, 'preparing');
    await store.transitionRun(blockedId, 'running');
    await store.transitionRun(blockedId, 'policy_check');
    await store.transitionRun(blockedId, 'policy_blocked', { report: { summary: 'gate said no' } });
    // Another tenant's run, which must never appear in any of the answers below.
    const alien = await store.insertRunIfNoActive({
      installationId: theirs,
      repoId: repoA,
      issueNumber: 500,
      triggerEventId: '',
      baseBranch: 'main',
      model: 'claude-sonnet-5',
      budgetCents: 100,
      timeoutS: 900,
    });
    const alienId = alien.kind === 'created' ? alien.run.id : '';
    await store.addCost(alienId, 9999);

    await activity.record({
      account,
      repo: `${account}/api`,
      kind: 'review',
      ref: '1',
      costCents: 3,
      model: 'claude-sonnet-5',
      note: 'reviewed the fix',
    });
    await activity.record({
      account,
      repo: `${account}/web`,
      kind: 'ci_triage',
      ref: '2',
      costCents: 4,
      model: 'claude-sonnet-5',
      note: 'triaged the build',
    });
    await activity.record({
      account: other,
      repo: 'other/repo',
      kind: 'review',
      ref: '3',
      costCents: 500,
      model: 'claude-sonnet-5',
      note: 'not yours',
    });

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
    assert.equal(seen.includes(alienId), false, "and never another installation's row");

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
    assert.equal(
      (await store.listRunsPage(scope, { limit: 50, repo: `${ACCOUNT_UPPER(account)}/API` })).rows.length,
      12,
      'repo match is case-insensitive',
    );
    assert.equal(
      (await store.listRunsPage(scope, { limit: 50, q: 'NUMBER 7' })).rows.length,
      1,
      'search is case-insensitive over the title',
    );
    assert.equal((await store.listRunsPage(scope, { limit: 50, q: '/web' })).rows.length, 1, 'search reaches the repository name');
    assert.equal((await store.listRunsPage(scope, { limit: 50, q: '%' })).rows.length, 0, 'a wildcard is a literal, not "everything"');
    assert.equal((await activity.listActivityPage(scope, { limit: 50, q: 'triaged' })).rows.length, 1);

    // The Overview's "waiting on you" list: an explicit status, runs only.
    const waiting = await store.listRunsPage(scope, { limit: 5, filter: 'all', statuses: ['pr_opened'] });
    assert.equal(waiting.rows.length, 5);
    assert.equal(
      waiting.rows.every((r) => r.status === 'pr_opened'),
      true,
    );
    assert.deepEqual((await activity.listActivityPage(scope, { limit: 5, statuses: ['pr_opened'] })).rows, []);

    // Aggregates: 1+2+...+12 = 78 cents of runs, one codex run, two repos.
    const month = new Date().toISOString().slice(0, 7);
    const usage = await store.runUsage(scope, { month, days: 30 });
    assert.equal(usage.runs, 13);
    assert.equal(usage.prs, 12);
    assert.equal(usage.blocked, 1);
    assert.equal(usage.codex, 1, 'the non-claude model counts as the codex lane');
    assert.equal(usage.costCents, 78);
    assert.equal(usage.monthCostCents, 78, "un-truncated, and never the other tenant's 9999");
    assert.equal(usage.daily.length, 30);
    assert.equal(
      usage.daily.reduce((a, b) => a + b, 0),
      13,
    );
    assert.deepEqual(
      usage.byRepo.map((r) => [r.repo, r.runs, r.prs, r.costCents]),
      [
        [`${account}/api`, 12, 12, 78],
        [`${account}/web`, 1, 0, 0],
      ],
    );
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
      const c = await store.insertRunIfNoActive({
        installationId: mine,
        repoId: repo,
        issueNumber: i,
        triggerEventId: '',
        baseBranch: 'main',
        model: 'claude-sonnet-5',
        budgetCents: 100,
        timeoutS: 900,
      });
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
    assert.deepEqual(
      seen,
      [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)),
      'in id-descending order',
    );

    // A cursor from the other ledger names no position here, so it matches no
    // rows rather than degrading into "newest page" and repeating itself.
    await activity.record({
      account,
      repo: `${account}/api`,
      kind: 'review',
      ref: '1',
      costCents: 5,
      model: 'claude-sonnet-5',
      note: 'a review',
    });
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
      const c = await store.insertRunIfNoActive({
        installationId,
        repoId: repo,
        issueNumber: issue,
        triggerEventId: '',
        baseBranch: 'main',
        model: 'claude-sonnet-5',
        budgetCents: 100,
        timeoutS: 900,
      });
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
    assert.deepEqual(
      page.rows.map((r) => r.id),
      [kept],
      'only the still-open pull request is waiting',
    );
    assert.equal((await store.countRuns(scope, waiting)).all, 1, 'and the count agrees with the page');
    // The merged run is still history: it just is not a review request.
    assert.equal((await store.countRuns(scope, { statuses: ['pr_opened'] })).all, 2);

    // The other tenant's identical repo/PR pair was not touched by our update.
    assert.equal((await store.countRuns(theirScope, waiting)).all, 1);
  } finally {
    await sql.end();
  }
});

// ---------- migrations ----------
// Each case runs in its own throwaway schema (via search_path), so it never
// touches the tables the tests above use and needs no CREATE DATABASE right.

type Sql = import('postgres').Sql;

async function inScratchSchema(tag: string, fn: (sql: Sql, schema: string) => Promise<void>): Promise<void> {
  const postgres = (await import('postgres')).default;
  const schema = `mig_${tag}_${Number(process.hrtime.bigint() % 1_000_000_000n)}`;
  const admin = postgres(URL!, { onnotice: () => {} });
  await admin.unsafe(`create schema ${schema}`);
  const sql = postgres(URL!, { onnotice: () => {}, connection: { search_path: schema } });
  try {
    await fn(sql, schema);
  } finally {
    await sql.end();
    await admin.unsafe(`drop schema ${schema} cascade`);
    await admin.end();
  }
}

/**
 * The old boot-time runner, same behaviour: strip comment lines, split on `;`,
 * run each statement and skip any that fails. One call is one boot.
 */
async function oldBoot(sql: Sql): Promise<void> {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new globalThis.URL('./fixtures/legacy-schema.sql', import.meta.url), 'utf8');
  const stmts = text
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((c) => c.trim())
    .filter(Boolean);
  for (const stmt of stmts) await sql.unsafe(stmt).catch(() => {});
}

/** Tables, columns, indexes and constraints of one schema, comparable across schemas. */
async function shape(sql: Sql, schema: string): Promise<string[]> {
  const strip = (s: unknown) => String(s).split(`${schema}.`).join('');
  const cols = await sql`select table_name, column_name, data_type, is_nullable, column_default
    from information_schema.columns where table_schema = ${schema}`;
  const idx = await sql`select indexname, indexdef from pg_indexes where schemaname = ${schema}`;
  const cons = await sql`select c.conrelid::regclass::text as tbl, c.conname, pg_get_constraintdef(c.oid) as def
    from pg_constraint c join pg_namespace n on n.oid = c.connamespace where n.nspname = ${schema}`;
  return [
    ...cols.map(
      (r) => `col ${r['table_name']}.${r['column_name']} ${r['data_type']} null=${r['is_nullable']} default=${strip(r['column_default'])}`,
    ),
    ...idx.map((r) => `idx ${r['indexname']} ${strip(r['indexdef'])}`),
    ...cons.map((r) => `con ${strip(r['tbl'])}.${r['conname']} ${strip(r['def'])}`),
  ].sort();
}

async function recorded(sql: Sql): Promise<number[]> {
  return (await sql`select version from schema_migrations order by version`).map((r) => Number(r['version']));
}

test('postgres migrations: a fresh database gets the whole schema in one boot', opts, async () => {
  const { migrate } = await import('../src/db/migrate.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  await inScratchSchema('fresh', async (sql, schema) => {
    assert.deepEqual(await migrate(sql), {
      applied: [
        '0001_initial',
        '0002_drop_hosted_account_state',
        '0003_drop_lifecycle_email_columns',
        '0004_installation_accounts',
        '0005_drop_gateway_leftovers',
        '0006_prompt_stamp',
      ],
      fromLegacy: false,
    });
    assert.deepEqual(await recorded(sql), [1, 2, 3, 4, 5, 6]);

    const s = await shape(sql, schema);
    // The first-boot bug: repo_settings.lane/effort were altered in before the
    // table existed, so a fresh database lacked them until its second boot.
    assert.ok(s.some((l) => l.startsWith('col repo_settings.lane ')));
    assert.ok(s.some((l) => l.startsWith('col repo_settings.effort ')));
    assert.ok(s.some((l) => l.startsWith('col runs.pr_state ')));
    assert.ok(
      s.some((l) => l.startsWith('col runs.prompt text null=YES')),
      'runs record their prompt',
    );
    assert.ok(
      s.some((l) => l.startsWith('col activity.prompt text null=YES')),
      'and so does activity',
    );
    assert.ok(!s.some((l) => /^col (invites|email_invites)\./.test(l)));
    assert.ok(!s.some((l) => l.startsWith('col repo_settings.budget_cents ')));
    assert.ok(
      !s.some((l) => /^col accounts\.(role|invited_by|plan_id|dodo_customer_id|deleted_at|terms_version|terms_accepted_at) /.test(l)),
    );
    assert.ok(!s.some((l) => /^col accounts\.(welcome_email_at|first_result_email_at) /.test(l)), 'the lifecycle email stamps are dropped');
    assert.ok(!s.some((l) => l.startsWith('col gateway_tokens.')), 'the gateway token table is gone');
    assert.ok(!s.some((l) => l.startsWith('col runs.abort_reason ')), 'and so is the abort reason');
    assert.ok(
      s.some((l) => l.startsWith('col accounts.email ')),
      'the alert address stays',
    );
    assert.ok(
      s.some((l) => l.startsWith('col alerts.email_sent_at ')),
      'and so does the alert mail throttle',
    );

    // The app's stores work against it straight away.
    const t = new TenantStore('enc-key', new PgTenantRepository(sql));
    await t.load();
    await t.setRepoSettings('o/r', { lane: 'codex', effort: 'high' });
    const t2 = new TenantStore('enc-key', new PgTenantRepository(sql));
    await t2.load();
    assert.equal(t2.getRepoSettings('o/r').lane, 'codex');

    assert.deepEqual((await migrate(sql)).applied, [], 'a second boot is a no-op');
  });
});

test('postgres migrations: two instances booting at once apply each migration exactly once', opts, async () => {
  const { migrate } = await import('../src/db/migrate.ts');
  await inScratchSchema('race', async (sql) => {
    const [a, b] = await Promise.all([migrate(sql), migrate(sql)]);
    assert.deepEqual([...a.applied, ...b.applied].sort(), [
      '0001_initial',
      '0002_drop_hosted_account_state',
      '0003_drop_lifecycle_email_columns',
      '0004_installation_accounts',
      '0005_drop_gateway_leftovers',
      '0006_prompt_stamp',
    ]);
    assert.deepEqual(await recorded(sql), [1, 2, 3, 4, 5, 6]);
  });
});

test('postgres migrations: an instance already at 0002 drops the lifecycle email stamps and keeps its alert address', opts, async () => {
  const { migrate, runMigrations, loadMigrations, loadLegacyBaseline, pgMigrationClient } = await import('../src/db/migrate.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  await inScratchSchema('at0002', async (sql, schema) => {
    // The release before this one: 0001 and 0002 applied, with the stamps set.
    const upTo2 = loadMigrations().filter((m) => m.version <= 2);
    await runMigrations(pgMigrationClient(sql), upTo2, loadLegacyBaseline());
    await sql`insert into accounts (login, email, monthly_cap_cents, welcome_email_at, first_result_email_at) values ('alice', 'a@example.com', 4000, now(), now())`;
    await sql`insert into alerts (account, type, message, email_sent_at) values ('alice', 'budget_cap_reached', 'm', now())`;

    assert.deepEqual(await migrate(sql), {
      applied: ['0003_drop_lifecycle_email_columns', '0004_installation_accounts', '0005_drop_gateway_leftovers', '0006_prompt_stamp'],
      fromLegacy: false,
    });
    const s = await shape(sql, schema);
    assert.ok(!s.some((l) => /^col accounts\.(welcome_email_at|first_result_email_at) /.test(l)));

    const [alice] = await sql`select * from accounts where login = 'alice'`;
    assert.equal(alice!['email'], 'a@example.com', 'the alert address is kept');
    assert.equal(alice!['monthly_cap_cents'], 4000);
    assert.equal(
      (await sql`select count(*)::int as n from alerts where account = 'alice' and email_sent_at is not null`)[0]!['n'],
      1,
      'the alert mail throttle keeps its history',
    );

    const t = new TenantStore('enc-key', new PgTenantRepository(sql));
    await t.load();
    assert.equal(t.getAccount('alice')?.email, 'a@example.com', 'the store loads against the new shape');
  });
});

test('postgres migrations: a database from the old schema.sql converges to the fresh shape and keeps its data', opts, async () => {
  const { migrate } = await import('../src/db/migrate.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  let fresh: string[] = [];
  await inScratchSchema('ref', async (sql, schema) => {
    await migrate(sql);
    fresh = await shape(sql, schema);
  });

  for (const boots of [1, 2]) {
    await inScratchSchema(`legacy${boots}`, async (sql, schema) => {
      // One boot of the old runner leaves repo_settings without lane/effort
      // (the first-boot bug); two boots is what a long-lived instance has.
      for (let i = 0; i < boots; i++) await oldBoot(sql);
      await sql`insert into accounts (login, invited_by, role, email, default_model, monthly_cap_cents, terms_version, terms_accepted_at, dodo_customer_id, plan_id, per_run_cap_cents, welcome_email_at, first_result_email_at)
                values ('alice', 'admin-seed', 'admin', 'a@example.com', 'claude-opus-5', 5000, 'v1', now(), 'cus_1', 'pro', 300, now(), now())`;
      await sql`insert into account_triggers (account_login, slug) values ('alice', 'quell:')`;
      await sql`insert into account_triggers (account_login, slug, slugs) values ('bob', 'fix:', '["build:"]')`;
      await sql`insert into repo_settings (repo_full_name, budget_cents, trigger_slug, trigger_label, account_login, model)
                values ('alice/one', 200, 'go:', 'fix-me', 'alice', 'claude-sonnet-5')`;
      await sql`insert into repo_settings (repo_full_name, trigger_slug, trigger_slugs) values ('alice/two', 'old:', '["new:"]')`;
      const [run] = await sql`insert into runs (installation_id, repo_id, issue_number, base_branch, model, budget_cents, timeout_s, status)
                values (1, 2, 3, 'main', 'claude-sonnet-5', 100, 600, 'pr_opened') returning id`;
      await sql`insert into run_events (run_id, kind) values (${run!['id']}, 'state_change')`;
      await sql`insert into invites (login) values ('carol')`;

      // An account that asked to be deleted before this release: a row with
      // deleted_at set, waiting for a purge that no longer exists. Everything
      // it owns has to go with it; alice, who shares no rows with it, keeps hers.
      await sql`insert into installations_map (installation_id, account_login) values (1, 'alice'), (77, 'dora')`;
      await sql`insert into accounts (login, email, deleted_at, terms_version) values ('dora', null, now(), 'v1')`;
      await sql`insert into account_credentials (account_login, kind, ciphertext, last_four) values ('alice', 'anthropic_api_key', 'c', '1234'), ('dora', 'anthropic_api_key', 'c', '9999')`;
      await sql`insert into account_codex_credentials (account_login, kind, ciphertext) values ('dora', 'openai_api_key', 'c')`;
      await sql`insert into account_fly (account_login, api_token_ciphertext, app, image, last_four) values ('dora', 'c', 'a', 'i', '0000')`;
      await sql`insert into account_triggers (account_login, slug) values ('dora', 'fix:')`;
      await sql`insert into repo_settings (repo_full_name, account_login) values ('dora/one', 'dora')`;
      await sql`insert into alerts (account, type, message) values ('alice', 'credential_invalid', 'm'), ('dora', 'credential_invalid', 'm')`;
      await sql`insert into activity (account, repo, kind, ref, model, note) values ('alice', 'alice/one', 'review', 'r', 'm', 'n'), ('dora', 'dora/one', 'review', 'r', 'm', 'n')`;
      const [doraRun] =
        await sql`insert into runs (installation_id, repo_id, issue_number, base_branch, model, budget_cents, timeout_s, status)
                values (77, 9, 1, 'main', 'claude-sonnet-5', 100, 600, 'no_fix') returning id`;
      await sql`insert into run_events (run_id, kind) values (${doraRun!['id']}, 'state_change')`;
      await sql`insert into gateway_tokens (token_hash, run_id, budget_cents, expires_at) values ('\\x01', ${doraRun!['id']}, 10, now())`;

      assert.deepEqual(await migrate(sql), {
        applied: [
          'legacy-baseline',
          '0001_initial',
          '0002_drop_hosted_account_state',
          '0003_drop_lifecycle_email_columns',
          '0004_installation_accounts',
          '0005_drop_gateway_leftovers',
          '0006_prompt_stamp',
        ],
        fromLegacy: true,
      });
      assert.deepEqual(await recorded(sql), [0, 1, 2, 3, 4, 5, 6]);
      assert.deepEqual(await shape(sql, schema), fresh);

      // Kept columns keep their data.
      const [alice] = await sql`select * from accounts where login = 'alice'`;
      assert.ok(!('role' in alice!) && !('invited_by' in alice!), 'the admin role and invited_by are dropped');
      assert.equal(alice!['email'], 'a@example.com');
      assert.equal(alice!['monthly_cap_cents'], 5000);
      assert.ok(
        !('terms_version' in alice!) && !('terms_accepted_at' in alice!) && !('deleted_at' in alice!),
        'the consent and deletion columns are dropped',
      );
      assert.ok(!('welcome_email_at' in alice!) && !('first_result_email_at' in alice!), 'the lifecycle email stamps are dropped');
      assert.equal((await sql`select count(*)::int as n from account_credentials where account_login = 'alice'`)[0]!['n'], 1);
      assert.equal((await sql`select count(*)::int as n from installations_map where account_login = 'alice'`)[0]!['n'], 1);
      assert.equal((await sql`select count(*)::int as n from alerts where account = 'alice'`)[0]!['n'], 1);
      assert.equal((await sql`select count(*)::int as n from activity where account = 'alice'`)[0]!['n'], 1);

      // The soft-deleted account is gone, and so is everything it owned.
      for (const [table, where] of [
        ['accounts', "login = 'dora'"],
        ['installations_map', 'installation_id = 77'],
        ['account_credentials', "account_login = 'dora'"],
        ['account_codex_credentials', "account_login = 'dora'"],
        ['account_fly', "account_login = 'dora'"],
        ['account_triggers', "account_login = 'dora'"],
        ['repo_settings', "account_login = 'dora'"],
        ['alerts', "account = 'dora'"],
        ['activity', "account = 'dora'"],
        ['runs', 'installation_id = 77'],
        ['run_events', `run_id = '${doraRun!['id']}'`],
      ] as const) {
        assert.equal(
          (await sql.unsafe(`select count(*)::int as n from ${table} where ${where}`))[0]!['n'],
          0,
          `${table} holds nothing of dora's`,
        );
      }
      assert.equal((await sql`select count(*)::int as n from run_events where run_id = ${run!['id']}`)[0]!['n'], 1);
      assert.equal((await sql`select pr_state from runs where id = ${run!['id']}`)[0]!['pr_state'], 'open');

      // A single legacy slug became a one-entry list; an existing list won.
      const t = new TenantStore('enc-key', new PgTenantRepository(sql));
      await t.load();
      assert.deepEqual(t.getAccountTriggers('alice').slugs, ['quell:']);
      assert.deepEqual(t.getAccountTriggers('bob').slugs, ['build:']);
      assert.deepEqual(t.getRepoSettings('alice/one').trigger?.slugs, ['go:']);
      assert.equal(t.getRepoSettings('alice/one').model, 'claude-sonnet-5');
      assert.equal(t.getAccount('dora'), undefined, 'the deleted account does not load');
      assert.ok(t.accountCredentialInfo('alice'), 'and the live account keeps its credential');
      assert.deepEqual(t.getRepoSettings('alice/two').trigger?.slugs, ['new:']);

      assert.deepEqual((await migrate(sql)).applied, [], 'a second boot is a no-op');
    });
  }
});

test('postgres migrations: an instance at 0004 drops the gateway leftovers and keeps its runs', opts, async () => {
  const { migrate, runMigrations, loadMigrations, loadLegacyBaseline, pgMigrationClient } = await import('../src/db/migrate.ts');
  const { PgRunStore } = await import('../src/adapters/postgres/stores.ts');
  await inScratchSchema('at0004', async (sql, schema) => {
    // The release before this one: everything up to 0004, with a finished run
    // that still has a gateway token and an abort reason recorded.
    const upTo4 = loadMigrations().filter((m) => m.version <= 4);
    await runMigrations(pgMigrationClient(sql), upTo4, loadLegacyBaseline());
    const [run] =
      await sql`insert into runs (installation_id, repo_id, issue_number, base_branch, model, budget_cents, cost_cents, timeout_s, status, error_code, abort_reason, finished_at)
              values (1, 2, 3, 'main', 'claude-sonnet-5', 100, 37, 600, 'budget_exceeded', 'budget_exceeded', 'budget_exceeded', now()) returning id`;
    await sql`insert into gateway_tokens (token_hash, run_id, budget_cents, expires_at) values ('\\x01', ${run!['id']}, 100, now())`;

    assert.deepEqual(await migrate(sql), { applied: ['0005_drop_gateway_leftovers', '0006_prompt_stamp'], fromLegacy: false });
    const s = await shape(sql, schema);
    assert.ok(!s.some((l) => l.startsWith('col gateway_tokens.')), 'the gateway token table is gone');
    assert.ok(!s.some((l) => l.startsWith('col runs.abort_reason ')), 'and so is the abort reason');

    // The run keeps its status, error code and cost, and the store reads it.
    const kept = await new PgRunStore(sql).getRun(String(run!['id']));
    assert.equal(kept?.status, 'budget_exceeded');
    assert.equal(kept?.errorCode, 'budget_exceeded');
    assert.equal(kept?.costCents, 37);
    assert.deepEqual((await migrate(sql)).applied, [], 'a second boot is a no-op');
  });
});

/**
 * The live instance this release upgrades: three people, each with a
 * personal install and their own settings, on the schema 0003 left. Each
 * install keeps its data under its own installation account; nothing leaks
 * between them; the spellings older releases left behind are folded into one.
 */
test('postgres migrations: per-login settings carry over to their installation accounts', opts, async () => {
  const { migrate, runMigrations, loadMigrations, loadLegacyBaseline, pgMigrationClient } = await import('../src/db/migrate.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  const { encryptSecret } = await import('../src/shared/crypto.ts');
  await inScratchSchema('instacct', async (sql) => {
    const upTo3 = loadMigrations().filter((m) => m.version <= 3);
    await runMigrations(pgMigrationClient(sql), upTo3, loadLegacyBaseline());
    const enc = (v: string) => encryptSecret(v, 'enc-key');

    // abdulmunimjemal: a personal install with every kind of setting.
    await sql`insert into accounts (login, email, default_lane, monthly_cap_cents, pr_review_on) values ('abdulmunimjemal', 'a@example.com', 'codex', 3000, false)`;
    await sql`insert into installations_map (installation_id, account_login) values (101, 'abdulmunimjemal')`;
    await sql`insert into account_credentials (account_login, kind, ciphertext, last_four) values ('abdulmunimjemal', 'anthropic_api_key', ${enc('sk-ant-aaaa')}, '…aaaa')`;
    await sql`insert into account_codex_credentials (account_login, kind, ciphertext, last_four) values ('abdulmunimjemal', 'openai_api_key', ${enc('sk-oa-bbbb')}, '…bbbb')`;
    await sql`insert into account_fly (account_login, api_token_ciphertext, app, image, last_four) values ('abdulmunimjemal', ${enc('fly-cccc')}, 'qb-a', 'img-a', '…cccc')`;
    await sql`insert into account_triggers (account_login, slug_on, slugs) values ('abdulmunimjemal', true, '["go:"]')`;
    await sql`insert into repo_settings (repo_full_name, account_login, lane) values ('abdulmunimjemal/quellbot', 'abdulmunimjemal', 'claude')`;
    await sql`insert into alerts (account, type, message) values ('abdulmunimjemal', 'credential_invalid', 'm')`;
    await sql`insert into activity (account, repo, kind, ref, model, note) values ('abdulmunimjemal', 'abdulmunimjemal/quellbot', 'review', 'r', 'm', 'n')`;

    // abdulmunimjundurahman: written by an older release in GitHub's own
    // casing, and with a stale second spelling of its credential.
    await sql`insert into accounts (login, email, created_at) values ('AbdulmunimJundurahman', 'b@example.com', now() - interval '30 days')`;
    await sql`insert into installations_map (installation_id, account_login) values (102, 'AbdulmunimJundurahman')`;
    await sql`insert into account_credentials (account_login, kind, ciphertext, last_four, updated_at) values
      ('AbdulmunimJundurahman', 'anthropic_api_key', ${enc('sk-ant-old1')}, '…old1', now() - interval '10 days'),
      ('abdulmunimjundurahman', 'claude_oauth_token', ${enc('oauth-new2')}, '…new2', now())`;
    await sql`insert into repo_settings (repo_full_name, account_login, enabled) values ('abdulmunimjundurahman/site', 'AbdulmunimJundurahman', false)`;
    await sql`insert into alerts (account, type, message) values ('AbdulmunimJundurahman', 'budget_cap_reached', 'm')`;

    // octo-teammate: settings only, and one repository that was saved while
    // signed in as somebody else.
    await sql`insert into accounts (login, codex_model) values ('octo-teammate', 'gpt-5-codex')`;
    await sql`insert into installations_map (installation_id, account_login) values (103, 'octo-teammate')`;
    await sql`insert into account_fly (account_login, api_token_ciphertext, app, image, last_four) values ('octo-teammate', ${enc('fly-dddd')}, 'qb-i', 'img-i', '…dddd')`;
    await sql`insert into repo_settings (repo_full_name, account_login, model) values ('octo-teammate/app', 'abdulmunimjemal', 'claude-opus-5')`;

    // An organisation install that only webhooks ever saw: no accounts row.
    await sql`insert into installations_map (installation_id, account_login) values (104, 'Acme')`;

    assert.deepEqual((await migrate(sql)).applied, ['0004_installation_accounts', '0005_drop_gateway_leftovers', '0006_prompt_stamp']);

    const logins = (await sql`select login from accounts order by login`).map((r) => r['login']);
    assert.deepEqual(logins, ['abdulmunimjemal', 'abdulmunimjundurahman', 'acme', 'octo-teammate']);
    assert.deepEqual(
      (await sql`select installation_id, account_login from installations_map order by installation_id`).map((r) => [
        Number(r['installation_id']),
        r['account_login'],
      ]),
      [
        [101, 'abdulmunimjemal'],
        [102, 'abdulmunimjundurahman'],
        [103, 'octo-teammate'],
        [104, 'acme'],
      ],
    );

    const t = new TenantStore('enc-key', new PgTenantRepository(sql));
    await t.load();
    // Each installation resolves to its own account, with its own settings.
    assert.equal(t.accountForInstallation(101), 'abdulmunimjemal');
    assert.equal(t.accountForInstallation(102), 'abdulmunimjundurahman');
    assert.equal(t.accountForInstallation(103), 'octo-teammate');
    assert.equal(t.accountForInstallation(104), 'acme');

    assert.equal(t.resolveCredential('abdulmunimjemal', 'abdulmunimjemal/quellbot')?.secret, 'sk-ant-aaaa');
    assert.equal(t.resolveCodexCredential('abdulmunimjemal')?.secret, 'sk-oa-bbbb');
    assert.equal(t.resolveFly('abdulmunimjemal', 'abdulmunimjemal/quellbot')?.app, 'qb-a');
    assert.deepEqual(t.getAccountTriggers('abdulmunimjemal').slugs, ['go:']);
    assert.equal(t.getLane('abdulmunimjemal', 'abdulmunimjemal/other'), 'codex');
    assert.equal(t.getPrReview('abdulmunimjemal').on, false);
    assert.equal(t.getBudget('abdulmunimjemal', { monthlyCapCents: 1, maxModelCallsPerRun: 1 }).monthlyCapCents, 3000);
    assert.equal(t.getAccount('abdulmunimjemal')?.email, 'a@example.com');

    assert.equal(t.getAccount('abdulmunimjundurahman')?.email, 'b@example.com', 'the old spelling became the account');
    assert.deepEqual(t.resolveCredential('abdulmunimjundurahman', 'x/y'), {
      secret: 'oauth-new2',
      kind: 'claude_oauth_token',
      source: 'account',
    });
    assert.equal(
      (await sql`select count(*)::int as n from account_credentials where lower(account_login) = 'abdulmunimjundurahman'`)[0]!['n'],
      1,
      'the stale spelling is gone',
    );
    assert.equal(t.isRepoEnabled('abdulmunimjundurahman/site'), false);
    assert.deepEqual(
      t.listRepoSettingsForAccount('abdulmunimjundurahman').map((r) => r.repo),
      ['abdulmunimjundurahman/site'],
    );

    assert.equal(t.resolveFly('octo-teammate', 'octo-teammate/app')?.app, 'qb-i');
    assert.equal(t.resolveLaneModel('octo-teammate', 'x/y', 'codex'), 'gpt-5-codex');
    assert.deepEqual(
      t.listRepoSettingsForAccount('octo-teammate').map((r) => r.repo),
      ['octo-teammate/app'],
      'a repository belongs to its owner, whoever saved it',
    );
    assert.deepEqual(
      t.listRepoSettingsForAccount('abdulmunimjemal').map((r) => r.repo),
      ['abdulmunimjemal/quellbot'],
    );

    // Nothing leaked across accounts.
    assert.equal(t.resolveCredential('octo-teammate', 'x/y'), null);
    assert.equal(t.resolveFly('abdulmunimjundurahman', 'x/y'), null);
    assert.equal(t.resolveCodexCredential('acme'), null);

    assert.equal(
      (await sql`select count(*)::int as n from alerts where account = 'abdulmunimjundurahman'`)[0]!['n'],
      1,
      'alerts follow the account',
    );
    assert.deepEqual((await migrate(sql)).applied, [], 'a second boot is a no-op');
  });
});

/**
 * The codex chain swap is the one write two instances race on: both hold the
 * same rotating refresh token, both refresh, and only one result may be kept.
 * The row lock makes the check and the write one step.
 */
test('postgres migrations: an instance at 0005 gains the prompt columns, and its older rows read as unrecorded', opts, async () => {
  const { migrate, runMigrations, loadMigrations, loadLegacyBaseline, pgMigrationClient } = await import('../src/db/migrate.ts');
  const { PgRunStore, PgActivityStore } = await import('../src/adapters/postgres/stores.ts');
  await inScratchSchema('stamp', async (sql) => {
    // The release before this one, with a run and a review already recorded.
    const upTo5 = loadMigrations().filter((m) => m.version <= 5);
    await runMigrations(pgMigrationClient(sql), upTo5, loadLegacyBaseline());
    const [old] = await sql`insert into runs (installation_id, repo_id, issue_number, base_branch, model, budget_cents, timeout_s, status)
      values (5, 50, 1, 'main', 'claude-sonnet-5', 100, 600, 'pr_opened') returning id`;
    await sql`insert into activity (account, repo, kind, ref, model, note) values ('acme', 'acme/app', 'review', '3', 'm', 'Reviewed PR #3')`;

    assert.deepEqual((await migrate(sql)).applied, ['0006_prompt_stamp']);

    const runs = new PgRunStore(sql);
    const activity = new PgActivityStore(sql);
    // Nothing is backfilled: an older row says it does not know.
    assert.equal((await runs.getRun(String(old!['id'])))?.prompt, null);
    assert.equal((await activity.list('acme'))[0]!.prompt, undefined);
    assert.equal((await runs.getRun(String(old!['id'])))?.status, 'pr_opened', 'and keeps everything else');

    // A new run and a new review keep the prompt that produced them.
    const created = await runs.insertRunIfNoActive({
      installationId: 5n,
      repoId: 50n,
      issueNumber: 2,
      triggerEventId: '',
      baseBranch: 'main',
      model: 'claude-sonnet-5',
      budgetCents: 100,
      timeoutS: 600,
      prompt: 'build@4',
    });
    assert.equal(created.kind, 'created');
    const runId = created.kind === 'created' ? created.run.id : '';
    assert.equal(created.kind === 'created' ? created.run.prompt : '', 'build@4');
    await runs.transitionRun(runId, 'preparing');
    assert.equal((await runs.getRun(runId))?.prompt, 'build@4', 'a transition does not lose it');

    await activity.record({
      account: 'acme',
      repo: 'acme/app',
      kind: 'review',
      ref: '4',
      costCents: 0,
      model: 'm',
      note: 'Reviewed PR #4',
      prompt: 'review@3, review-synth@1',
    });
    const [newest] = await activity.list('acme');
    assert.equal(newest!.prompt, 'review@3, review-synth@1');
    assert.equal((await activity.get('acme', newest!.id))?.prompt, 'review@3, review-synth@1');

    assert.deepEqual((await migrate(sql)).applied, [], 'a second boot is a no-op');
  });
});

test('postgres tenant: two instances swapping one codex chain, exactly one wins', opts, async () => {
  const { migrate } = await import('../src/db/migrate.ts');
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  await inScratchSchema('cas', async (sql) => {
    await migrate(sql);
    const a = new TenantStore('enc-key', new PgTenantRepository(sql));
    await a.setCodexCredential('acme', 'chatgpt_token', 'chain-0');
    await a.markCodexRejected('acme');
    const b = new TenantStore('enc-key', new PgTenantRepository(sql));
    await b.load();

    for (let round = 0; round < 5; round++) {
      const from = a.resolveCodexCredential('acme')!.secret;
      assert.equal(b.resolveCodexCredential('acme')?.secret, from, 'both instances start from the same chain');
      const [wonA, wonB] = await Promise.all([
        a.updateCodexSecretIfUnchanged('acme', from, `a-${round}`),
        b.updateCodexSecretIfUnchanged('acme', from, `b-${round}`),
      ]);
      assert.equal(Number(wonA) + Number(wonB), 1, `round ${round}: exactly one swap wins`);
      const winner = wonA ? `a-${round}` : `b-${round}`;
      const fresh = new TenantStore('enc-key', new PgTenantRepository(sql));
      await fresh.load();
      assert.equal(fresh.resolveCodexCredential('acme')?.secret, winner, 'the database holds the winner');
      assert.equal(fresh.codexRejectedAt('acme'), null, 'a stored refresh clears the rejection latch');
      assert.equal(a.resolveCodexCredential('acme')?.secret, winner);
      assert.equal(b.resolveCodexCredential('acme')?.secret, winner, 'the loser reads the newer chain');
    }
  });
});

test('postgres tenant: a write the database refuses rejects instead of being lost', opts, async () => {
  const postgres = (await import('postgres')).default;
  const { TenantStore } = await import('../src/tenant/store.ts');
  const { PgTenantRepository } = await import('../src/adapters/postgres/tenant.ts');
  const sql = postgres(URL!, { onnotice: () => {} });
  await sql.end();
  const t = new TenantStore('enc-key', new PgTenantRepository(sql));
  await assert.rejects(t.setAccountTriggers('acme', { slugOn: false, slugs: ['x:'], autoBuild: true, labelingOn: true }));
  assert.equal(t.getAccountTriggers('acme').slugOn, true, 'the store did not adopt a change it could not keep');
});
