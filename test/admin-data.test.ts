/**
 * What the operator console reports.
 *
 * Driven against the real memory adapters through the real AdminData, with two
 * tenants seeded, because the whole point of this surface is that it sees both
 * and the console's own provider sees neither across the boundary. Assertions
 * are on the numbers an operator reads, never on the queries behind them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adminData, install, seedActivity, seedRun, world } from './console-world.ts';
import { mrrCents, bucketErrorCode, fillDays, decodeRunCursor, encodeRunCursor } from '../src/domain/admin.ts';

/** Two accounts, an install each, one repo each. */
async function twoTenants() {
  const w = world();
  await install(w, 'nina', 11, { 501: 'nina/api' });
  await install(w, 'omar', 22, { 502: 'omar/web' });
  return w;
}

test('pulse: counts work across every tenant, not one', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr', costCents: 30 });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'pr', costCents: 12 });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 3, title: 'c', end: 'blocked' });

  const p = await adminData(w).pulse();
  assert.equal(p.runs.window, 3);
  assert.equal(p.runs.prsWindow, 2);
  assert.equal(p.runs.failedWindow, 1);
  assert.equal(p.runs.costCentsWindow, 42);
  assert.equal(p.activeAccounts, 2);
});

test('pulse: review and triage work counts beside fix runs, with its own spend', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr', costCents: 30 });
  await seedActivity(w, { account: 'omar', repo: 'omar/web', kind: 'review', note: 'reviewed', costCents: 7 });
  await seedActivity(w, { account: 'omar', repo: 'omar/web', kind: 'ci_triage', note: 'triaged', costCents: 3 });

  const p = await adminData(w).pulse();
  // The two ledgers stay separate: a review is not a fix run.
  assert.equal(p.runs.window, 1);
  assert.equal(p.activity.window, 2);
  assert.equal(p.activity.costCentsWindow, 10);
});

test('pulse: an account that only reviewed still counts as active', async () => {
  const w = await twoTenants();
  await seedActivity(w, { account: 'omar', repo: 'omar/web', kind: 'review', note: 'reviewed' });
  const p = await adminData(w).pulse();
  assert.equal(p.activeAccounts, 1);
});

test('pulse: work outside the window is excluded, and the previous window is the comparison', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'old', end: 'pr' });
  // Far enough back that a 7-day window cannot see it but a 14-day one can.
  w.clock.advance(9 * 86_400_000);
  await seedRun(w, { installationId: 11, repoId: 501, issue: 2, title: 'new', end: 'pr' });

  const p = await adminData(w).pulse(7);
  assert.equal(p.runs.window, 1, 'only the recent run is in the window');
  assert.equal(p.runs.prevWindow, 1, 'the older one lands in the window before it');
});

test('pulse: a failure is listed with the reason the run recorded', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 7, title: 'blocked one', end: 'blocked' });
  const p = await adminData(w).pulse();
  assert.equal(p.recentFailures.length, 1);
  assert.equal(p.recentFailures[0]?.repo, 'nina/api');
  assert.equal(p.recentFailures[0]?.issueNumber, 7);
});

test('pulse: signups are counted, and a deleted account is still counted as churn', async () => {
  const w = await twoTenants();
  const before = await adminData(w).pulse();
  assert.equal(before.signups.total, 2);
  assert.equal(before.signups.deleted, 0);

  w.tenant.softDeleteAccount('omar');
  const after = await adminData(w).pulse();
  assert.equal(after.signups.total, 2, 'the row survives a soft delete');
  assert.equal(after.signups.deleted, 1);
});

test('runs: the list spans tenants and names the account behind each run', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'pr' });

  const page = await adminData(w).runs({ limit: 25, filter: 'all' });
  assert.equal(page.rows.length, 2);
  assert.deepEqual(new Set(page.rows.map((r) => r.login)), new Set(['nina', 'omar']));
  assert.deepEqual(new Set(page.rows.map((r) => r.repo)), new Set(['nina/api', 'omar/web']));
});

test('runs: the chips narrow the list and the counts describe the whole deployment', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'blocked' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 3, title: 'c', end: 'running' });
  const d = adminData(w);

  const all = await d.runs({ limit: 25, filter: 'all' });
  assert.deepEqual(all.counts, { all: 3, active: 1, failed: 1, prs: 1 });

  const failed = await d.runs({ limit: 25, filter: 'failed' });
  assert.equal(failed.rows.length, 1);
  assert.equal(failed.rows[0]?.issueNumber, 2);
  // The counts do not change with the chip: each one says what it would find.
  assert.deepEqual(failed.counts, all.counts);
});

test('runs: the lane filter splits claude from codex', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr', model: 'claude-opus-5' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'pr', model: 'gpt-5-codex' });
  const d = adminData(w);

  assert.equal((await d.runs({ limit: 25, filter: 'all', lane: 'claude' })).rows.length, 1);
  const codex = await d.runs({ limit: 25, filter: 'all', lane: 'codex' });
  assert.equal(codex.rows.length, 1);
  assert.equal(codex.rows[0]?.model, 'gpt-5-codex');
});

test('runs: paging walks the whole ledger without repeating a row', async () => {
  const w = await twoTenants();
  for (let i = 1; i <= 7; i++) {
    await seedRun(w, { installationId: 11, repoId: 501, issue: i, title: `run ${i}`, end: 'pr' });
  }
  const d = adminData(w);
  const seen: string[] = [];
  let before: { createdAt: Date; id: string } | undefined;
  for (let page = 0; page < 5; page++) {
    const p = await d.runs({ limit: 3, filter: 'all', ...(before ? { before } : {}) });
    seen.push(...p.rows.map((r) => r.id));
    if (!p.next) break;
    before = p.next;
  }
  assert.equal(seen.length, 7);
  assert.equal(new Set(seen).size, 7, 'no row appears twice');
});

test('runs: restricting to one account excludes the other, and no account excludes everything', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'pr' });
  const d = adminData(w);

  const nina = await d.runs({ limit: 25, filter: 'all', installationIds: [11n] });
  assert.equal(nina.rows.length, 1);
  assert.equal(nina.rows[0]?.login, 'nina');

  // The same rule the scoped store follows: an empty id list reads as "no
  // runs", never as "no predicate".
  const none = await d.runs({ limit: 25, filter: 'all', installationIds: [] });
  assert.equal(none.rows.length, 0);
});

test('plans: subscribers, MRR and the states worth looking at', async () => {
  const w = await twoTenants();
  w.tenant.ensureAccount('paid-monthly');
  w.tenant.setSubscription('paid-monthly', { status: 'active', plan: 'pro' });
  w.tenant.ensureAccount('paid-yearly');
  w.tenant.setSubscription('paid-yearly', { status: 'active', plan: 'pro-yearly' });
  w.tenant.ensureAccount('dunning');
  w.tenant.setSubscription('dunning', { status: 'on_hold', plan: 'pro' });
  w.tenant.ensureAccount('leaving');
  w.tenant.setSubscription('leaving', { status: 'cancelled', plan: 'pro' });
  w.tenant.ensureAccount('gone');
  w.tenant.setSubscription('gone', { status: 'expired', plan: 'pro' });

  const p = adminData(w).plans();
  // active + on_hold + cancelled are all still entitled; expired is not.
  assert.equal(p.pro, 4);
  assert.equal(p.needsAttention, 1, 'on_hold');
  assert.equal(p.cancelling, 1);
  assert.equal(p.mrrCents, mrrCents({ pro: 3, 'pro-yearly': 1 }));
});

test('plans: a deleted account stops counting toward revenue', async () => {
  const w = await twoTenants();
  w.tenant.ensureAccount('paid');
  w.tenant.setSubscription('paid', { status: 'active', plan: 'pro' });
  assert.equal(adminData(w).plans().pro, 1);

  w.tenant.softDeleteAccount('paid');
  assert.equal(adminData(w).plans().pro, 0);
  assert.equal(adminData(w).plans().mrrCents, 0);
});

test('mrr: a yearly subscription contributes a twelfth of its price each month', () => {
  assert.equal(mrrCents({ pro: 1 }), 2900);
  assert.equal(mrrCents({ 'pro-yearly': 12 }), 29000);
  assert.equal(mrrCents({}), 0);
});

test('error codes: the known set survives, raw exception text folds into one bucket', () => {
  assert.equal(bucketErrorCode('budget_exceeded'), 'budget_exceeded');
  assert.equal(bucketErrorCode('ECONNRESET reading from 10.0.0.4:5432 while...'), 'other');
  assert.equal(bucketErrorCode(null), null);
});

test('day buckets: a quiet day is a zero, not a missing bar', () => {
  const now = new Date('2026-09-01T12:00:00Z');
  const filled = fillDays([{ day: '2026-09-01', n: 4 }], 3, now);
  assert.deepEqual(filled, [
    { day: '2026-08-30', n: 0 },
    { day: '2026-08-31', n: 0 },
    { day: '2026-09-01', n: 4 },
  ]);
});

test('cursor: a round trip preserves the position, and junk decodes to nothing', () => {
  const c = { createdAt: new Date('2026-09-01T10:11:12.000Z'), id: 'abc-123' };
  assert.deepEqual(decodeRunCursor(encodeRunCursor(c)), c);
  assert.equal(decodeRunCursor('nonsense'), null);
  assert.equal(decodeRunCursor(''), null);
  assert.equal(decodeRunCursor(null), null);
});

test('pulse: one account is one active account, whatever case its rows carry', async () => {
  const w = world();
  // Mixed case on the way in. The installation map normalises, activity
  // normalises, and the union has to agree with both or one person counts twice.
  await install(w, 'Nina', 11, { 501: 'nina/api' });
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr' });
  await seedActivity(w, { account: 'NINA', repo: 'nina/api', kind: 'review', note: 'reviewed' });

  const p = await adminData(w).pulse();
  assert.equal(p.activeAccounts, 1);
});

test('pulse: a signup lands in the window of the clock that created it', async () => {
  const w = world();
  // The store stamps createdAt from the world's fixed clock, so an account made
  // here is inside the trailing window rather than at the host's wall time.
  w.tenant.ensureAccount('fresh');
  const p = await adminData(w).pulse(30);
  assert.equal(p.signups.total, 1);
  assert.equal(p.signups.window, 1, 'created now, so inside the window');
  assert.equal(p.signups.daily.at(-1)?.n, 1, 'and in today bucket, not a bucket off the end');
});

test('pulse: an account created before the window counts in total but not in it', async () => {
  const w = world();
  w.tenant.ensureAccount('old-timer');
  w.clock.advance(40 * 86_400_000);
  w.tenant.ensureAccount('newcomer');

  const p = await adminData(w).pulse(30);
  assert.equal(p.signups.total, 2);
  assert.equal(p.signups.window, 1);
});

test('plans: a cancelled subscription is not counted as renewing', async () => {
  const w = world();
  const soon = new Date(w.clock.now().getTime() + 3 * 86_400_000);
  w.tenant.ensureAccount('leaving');
  w.tenant.setSubscription('leaving', { status: 'cancelled', plan: 'pro', renewsAt: soon });

  const p = adminData(w).plans();
  assert.equal(p.cancelling, 1);
  assert.equal(p.renewingSoon, 0, 'entitled to the period end, but it will not renew');
});

test('plans: a renewal date in the past is not "soon"', async () => {
  const w = world();
  const stale = new Date(w.clock.now().getTime() - 60 * 86_400_000);
  w.tenant.ensureAccount('stale');
  w.tenant.setSubscription('stale', { status: 'active', plan: 'pro', renewsAt: stale });
  assert.equal(adminData(w).plans().renewingSoon, 0);

  const upcoming = new Date(w.clock.now().getTime() + 3 * 86_400_000);
  w.tenant.setSubscription('stale', { status: 'active', plan: 'pro', renewsAt: upcoming });
  assert.equal(adminData(w).plans().renewingSoon, 1);
});

test('accounts: the list spans tenants and carries each one totals', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr', costCents: 30 });
  await seedRun(w, { installationId: 11, repoId: 501, issue: 2, title: 'b', end: 'blocked', costCents: 10 });
  await seedActivity(w, { account: 'omar', repo: 'omar/web', kind: 'review', note: 'x', costCents: 5 });

  const page = await adminData(w).accounts({ filter: 'all', sort: 'recent', page: 1, limit: 25 });
  const nina = page.rows.find((r) => r.login === 'nina');
  const omar = page.rows.find((r) => r.login === 'omar');

  assert.equal(nina?.ledger.runs, 2);
  assert.equal(nina?.ledger.prs, 1);
  assert.equal(nina?.ledger.failed, 1);
  assert.equal(nina?.ledger.costCents, 40);
  // A review is spend, and it is activity, but it is not a fix run.
  assert.equal(omar?.ledger.runs, 0);
  assert.equal(omar?.ledger.costCents, 5);
});

test('accounts: the chips split by plan, and a deleted account leaves every other bucket', async () => {
  const w = await twoTenants();
  w.tenant.setSubscription('nina', { status: 'active', plan: 'pro' });
  w.tenant.softDeleteAccount('omar');
  const d = adminData(w);

  const all = await d.accounts({ filter: 'all', sort: 'recent', page: 1, limit: 25 });
  assert.deepEqual(all.rows.map((r) => r.login), ['nina'], 'deleted accounts are their own bucket');
  assert.equal(all.counts.pro, 1);
  assert.equal(all.counts.deleted, 1);

  const gone = await d.accounts({ filter: 'deleted', sort: 'recent', page: 1, limit: 25 });
  assert.deepEqual(gone.rows.map((r) => r.login), ['omar']);
});

test('accounts: search matches a login or an email, and nothing else', async () => {
  const w = world();
  w.tenant.ensureAccount('ada', 'oauth', { email: 'ada@example.com' });
  w.tenant.ensureAccount('grace');
  const d = adminData(w);

  const byLogin = await d.accounts({ filter: 'all', sort: 'recent', q: 'ADA', page: 1, limit: 25 });
  assert.deepEqual(byLogin.rows.map((r) => r.login), ['ada'], 'case-insensitive');

  const byEmail = await d.accounts({ filter: 'all', sort: 'recent', q: 'example.com', page: 1, limit: 25 });
  assert.deepEqual(byEmail.rows.map((r) => r.login), ['ada']);

  const none = await d.accounts({ filter: 'all', sort: 'recent', q: 'nobody', page: 1, limit: 25 });
  assert.equal(none.rows.length, 0);
  assert.equal(none.total, 0);
});

test('accounts: sorting picks a different order, and paging does not lose a row', async () => {
  const w = world();
  await install(w, 'big', 11, { 501: 'big/repo' });
  await install(w, 'small', 22, { 502: 'small/repo' });
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'a', end: 'pr', costCents: 500 });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'b', end: 'pr', costCents: 5 });
  const d = adminData(w);

  const bySpend = await d.accounts({ filter: 'all', sort: 'spend', page: 1, limit: 25 });
  assert.equal(bySpend.rows[0]?.login, 'big');

  const p1 = await d.accounts({ filter: 'all', sort: 'spend', page: 1, limit: 1 });
  const p2 = await d.accounts({ filter: 'all', sort: 'spend', page: 2, limit: 1 });
  assert.equal(p1.pages, 2);
  assert.deepEqual([...p1.rows, ...p2.rows].map((r) => r.login), ['big', 'small']);
});

/** The flags on one account, freshly read. */
async function flagsOf(w: Awaited<ReturnType<typeof world>>, login: string): Promise<string[]> {
  const page = await adminData(w).accounts({ filter: 'all', sort: 'recent', q: login, page: 1, limit: 25 });
  return page.rows[0]?.flags ?? [];
}

test('accounts: an account that has connected nothing is stalled, not at fault', async () => {
  const w = world();
  w.tenant.ensureAccount('stuck');
  assert.deepEqual(await flagsOf(w, 'stuck'), ['no_model_credential', 'no_runner']);
});

test('accounts: a failed payment and a retrying one are different flags', async () => {
  const w = world();
  w.tenant.ensureAccount('dead');
  w.tenant.setSubscription('dead', { status: 'failed', plan: 'pro' });
  const dead = await flagsOf(w, 'dead');
  assert.ok(dead.includes('payment_failed'));
  assert.ok(!dead.includes('payment_retrying'), 'a dead card is not a retrying one');

  w.tenant.ensureAccount('dunning');
  w.tenant.setSubscription('dunning', { status: 'on_hold', plan: 'pro' });
  const dunning = await flagsOf(w, 'dunning');
  assert.ok(dunning.includes('payment_retrying'));
  assert.ok(!dunning.includes('payment_failed'), 'still entitled, still being retried');
});

test('accounts: a latched codex rejection is its own flag', async () => {
  const w = world();
  w.tenant.ensureAccount('codexer');
  w.tenant.setCodexCredential('codexer', 'codex_chatgpt', 'a'.repeat(40));
  assert.ok(!(await flagsOf(w, 'codexer')).includes('codex_rejected'), 'connected and working');

  w.tenant.markCodexRejected('codexer');
  assert.ok((await flagsOf(w, 'codexer')).includes('codex_rejected'));
});

test('accounts: the attention chip finds exactly the flagged accounts', async () => {
  const w = world();
  w.tenant.ensureAccount('fine');
  w.tenant.setCodexCredential('fine', 'codex_chatgpt', 'a'.repeat(40));
  w.tenant.setAccountFly('fine', 'tok', 'a', 'i');
  w.tenant.ensureAccount('broken');

  const attention = await adminData(w).accounts({ filter: 'attention', sort: 'recent', page: 1, limit: 25 });
  assert.deepEqual(attention.rows.map((r) => r.login), ['broken']);
});

test('accounts: a page past the end lands on the last one rather than on nothing', async () => {
  const w = world();
  w.tenant.ensureAccount('only-one');
  // Narrowing while deep in the list must not answer "page 9 of 1" with no rows
  // and hide the match sitting on page one.
  const page = await adminData(w).accounts({ filter: 'all', sort: 'recent', page: 9, limit: 25 });
  assert.equal(page.pages, 1);
  assert.equal(page.page, 1);
  assert.equal(page.rows.length, 1);
});

test('account detail: one account, its runs only, and no such account is null', async () => {
  const w = await twoTenants();
  await seedRun(w, { installationId: 11, repoId: 501, issue: 1, title: 'mine', end: 'pr' });
  await seedRun(w, { installationId: 22, repoId: 502, issue: 2, title: 'theirs', end: 'pr' });
  const d = adminData(w);

  const detail = await d.account('nina');
  assert.equal(detail?.account.login, 'nina');
  assert.equal(detail?.ledger.runs, 1);
  assert.deepEqual(detail?.runs.map((r) => r.repo), ['nina/api'], "the other tenant's run is not here");

  assert.equal(await d.account('nobody'), null);
});

test('account detail: the newest fifteen runs, and not the sixteenth', async () => {
  const w = world();
  await install(w, 'busy', 11, { 501: 'busy/repo' });
  for (let i = 1; i <= 16; i++) {
    await seedRun(w, { installationId: 11, repoId: 501, issue: i, title: `run ${i}`, end: 'pr' });
  }
  const detail = await adminData(w).account('busy');
  assert.equal(detail?.runs.length, 15);
  assert.equal(detail?.runs[0]?.issueNumber, 16, 'newest first');
  assert.equal(detail?.runs.at(-1)?.issueNumber, 2);
  assert.ok(!detail?.runs.some((r) => r.issueNumber === 1), 'the oldest fell off the end');
  // The totals still count every run, not just the page.
  assert.equal(detail?.ledger.runs, 16);
});

test('account detail: a login is found whatever case it is asked for', async () => {
  const w = world();
  w.tenant.ensureAccount('Ada');
  assert.equal((await adminData(w).account('ADA'))?.account.login, 'Ada');
});

test('accounts: the page size is only ever one we offered', async () => {
  const w = world();
  for (let i = 0; i < 30; i++) w.tenant.ensureAccount(`user-${i}`);
  const d = adminData(w);
  // The list is sliced in the process, so an arbitrary size is a way to ask us
  // to render ten thousand rows. dashboard.ts refuses one; this pins that the
  // data layer honours what it is given.
  assert.equal((await d.accounts({ filter: 'all', sort: 'recent', page: 1, limit: 25 })).rows.length, 25);
  assert.equal((await d.accounts({ filter: 'all', sort: 'recent', page: 1, limit: 50 })).rows.length, 30);
});
