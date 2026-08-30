/**
 * The console's run feed at scale: an account with thousands of runs must be
 * able to page through them, and must never see anybody else's.
 *
 * These drive the real provider (`createDashboardData`) against the memory
 * adapters, which are the same interfaces the server wires to Postgres, so what
 * is asserted here is the behaviour the console actually gets: the right window
 * of rows, a cursor that neither repeats nor skips, filters that narrow both
 * the rows and the counts beside them, and aggregates that do not depend on how
 * many rows were fetched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryRunStore, MemoryActivityStore } from '../src/adapters/memory/store.ts';
import { createDashboardData } from '../src/server/console-data.ts';
import { handleDashboard, type DashboardData, type RunsQuery } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import { flyRunCostUsd } from '../src/shared/cost.ts';
import type { ActivityKind, RunStatus } from '../src/domain/types.ts';
import { decodeFeedPosition, encodeFeedPosition } from '../src/domain/feed.ts';
import { FixedClock, StaticCredential } from './helpers.ts';
import { fakeReq, fakeRes, makeDeps, SECRET } from './dashboard-harness.ts';

const DEFAULTS = { monthlyCapCents: 5000, perRunCapCents: 100, maxModelCallsPerRun: 40 };
const START = new Date('2026-08-10T09:00:00.000Z');

interface World {
  store: MemoryRunStore;
  activity: MemoryActivityStore;
  tenant: TenantStore;
  clock: FixedClock;
  repoNames: Map<string, string>;
  data: DashboardData;
}

/** A console wired to the memory adapters, exactly as main.ts wires Postgres. */
function world(flyRate = 0, start = START): World {
  const clock = new FixedClock(start);
  const store = new MemoryRunStore(clock);
  const activity = new MemoryActivityStore(clock);
  const tenant = new TenantStore(SECRET);
  const repoNames = new Map<string, string>();
  const data = createDashboardData({
    store, activity, tenant, clock, repoNames, defaults: DEFAULTS,
    credential: new StaticCredential(false),
    flyRate,
  });
  return { store, activity, tenant, clock, repoNames, data };
}

/** Give `login` an installation, and teach the console the repo's name. */
async function install(w: World, login: string, installationId: number, repos: Record<number, string>): Promise<void> {
  w.tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
  w.tenant.linkInstallation(installationId, login);
  for (const [id, name] of Object.entries(repos)) {
    w.repoNames.set(id, name);
    await w.store.rememberRepoName(BigInt(id), name);
  }
}

const TO_PR: RunStatus[] = ['preparing', 'running', 'policy_check', 'publishing', 'pr_opened'];
const TO_NO_FIX: RunStatus[] = ['preparing', 'running', 'no_fix'];
const TO_BLOCKED: RunStatus[] = ['preparing', 'running', 'policy_check', 'policy_blocked'];

/**
 * Seed one run and walk it to `end`. Each run is a minute newer than the last,
 * so the feed order is unambiguous, and the clock advances by `durationMs`
 * mid-run so the machine-seconds aggregate has something real to total.
 */
async function seedRun(w: World, o: {
  installationId: number; repoId: number; issue: number; title: string;
  end?: 'pr' | 'no_fix' | 'blocked' | 'running'; costCents?: number; model?: string; durationMs?: number;
  /** How far to move the clock first. 0 seeds a row sharing the previous row's
   *  instant, which is what exercises the id half of the keyset. */
  advanceMs?: number;
}): Promise<string> {
  w.clock.advance(o.advanceMs ?? 60_000);
  const res = await w.store.insertRunIfNoActive({
    installationId: BigInt(o.installationId), repoId: BigInt(o.repoId), issueNumber: o.issue,
    triggerEventId: `te_${o.issue}`, baseBranch: 'main', model: o.model ?? 'claude-sonnet-5',
    budgetCents: 100, timeoutS: 600,
  });
  assert.equal(res.kind, 'created');
  const id = res.kind === 'created' ? res.run.id : '';
  if (o.costCents) await w.store.addCost(id, o.costCents);
  w.clock.advance(o.durationMs ?? 0);
  const path = o.end === 'no_fix' ? TO_NO_FIX
    : o.end === 'blocked' ? TO_BLOCKED
    : o.end === 'running' ? (['preparing', 'running'] as RunStatus[])
    : TO_PR;
  for (const to of path) {
    const last = to === path[path.length - 1];
    await w.store.transitionRun(id, to, last
      ? { report: { summary: o.title }, ...(o.end === undefined || o.end === 'pr' ? { prNumber: o.issue } : {}) }
      : {});
  }
  return id;
}

async function seedActivity(w: World, o: { account: string; repo: string; kind: ActivityKind; note: string; costCents?: number; advanceMs?: number }): Promise<void> {
  w.clock.advance(o.advanceMs ?? 60_000);
  await w.activity.record({
    account: o.account, repo: o.repo, kind: o.kind, ref: '1', costCents: o.costCents ?? 0,
    model: 'claude-sonnet-5', note: o.note,
  });
}

const query = (over: Partial<RunsQuery> = {}): RunsQuery => ({ filter: 'all', limit: 25, ...over });

/** Walk every page of the feed, collecting ids in the order they were shown. */
async function walkPages(data: DashboardData, login: string, q: Partial<RunsQuery> = {}): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let before: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await data.runs(login, false, query({ ...q, ...(before ? { before } : {}) }));
    pages += 1;
    ids.push(...page.rows.map((r) => r.id));
    if (!page.next) break;
    before = page.next;
    assert.ok(pages < 20, 'the pager must terminate');
  }
  return { ids, pages };
}

test('runs page: walks 60 runs in bounded pages with no duplicates and no gaps', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const seeded: string[] = [];
  for (let i = 1; i <= 60; i += 1) {
    seeded.push(await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `Fix ${i}` }));
  }

  const { ids, pages } = await walkPages(w.data, 'acme');
  assert.equal(ids.length, 60, 'every run is reachable by paging');
  assert.equal(new Set(ids).size, 60, 'no run appears twice');
  assert.deepEqual(ids, [...seeded].reverse(), 'newest first, in creation order reversed');
  assert.equal(pages, 3, '60 rows at 25 a page');

  const first = await w.data.runs('acme', false, query());
  assert.equal(first.rows.length, 25, 'a page is bounded even though the account has 60 runs');
  assert.ok(first.next, 'more pages are offered');
});

test('runs page: one account never sees another account\'s runs, at any page', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await install(w, 'globex', 8, { 200: 'globex/core' });
  const acme: string[] = [];
  const globex: string[] = [];
  for (let i = 1; i <= 30; i += 1) {
    acme.push(await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `acme ${i}` }));
    globex.push(await seedRun(w, { installationId: 8, repoId: 200, issue: i, title: `globex ${i}` }));
  }

  const mine = await walkPages(w.data, 'acme');
  assert.deepEqual([...mine.ids].sort(), [...acme].sort(), 'acme sees exactly its own runs');
  assert.equal(mine.ids.some((id) => globex.includes(id)), false, 'and none of globex\'s');

  const theirs = await walkPages(w.data, 'globex');
  assert.deepEqual([...theirs.ids].sort(), [...globex].sort());

  // An account with no installation at all owns nothing, rather than everything.
  const stranger = await w.data.runs('nobody', false, query());
  assert.deepEqual(stranger.rows, []);
  assert.equal(stranger.counts.all, 0);
});

test('runs page: a cursor from one account is worthless to another', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await install(w, 'globex', 8, { 200: 'globex/core' });
  for (let i = 1; i <= 30; i += 1) await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `acme ${i}` });
  for (let i = 1; i <= 3; i += 1) await seedRun(w, { installationId: 8, repoId: 200, issue: i, title: `globex ${i}` });

  const acmePage = await w.data.runs('acme', false, query());
  assert.ok(acmePage.next);
  const stolen = await w.data.runs('globex', false, query({ before: acmePage.next! }));
  assert.equal(stolen.rows.every((r) => r.repo === 'globex/core'), true, 'a borrowed cursor still only reads globex rows');
});

test('runs page: filters narrow the rows and the counts together', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api', 200: 'acme/web' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'opened a pr', end: 'pr' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 2, title: 'found nothing', end: 'no_fix' });
  await seedRun(w, { installationId: 7, repoId: 200, issue: 3, title: 'gate said no', end: 'blocked' });
  await seedRun(w, { installationId: 7, repoId: 200, issue: 4, title: 'still going', end: 'running' });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: 'reviewed the pr' });
  await seedActivity(w, { account: 'acme', repo: 'acme/web', kind: 'ci_triage', note: 'triaged the build' });
  await seedActivity(w, { account: 'acme', repo: 'acme/web', kind: 'hotfix', note: 'hotfixed the build' });

  const all = await w.data.runs('acme', false, query());
  assert.equal(all.rows.length, 7);
  assert.deepEqual(all.counts, { all: 7, active: 1, fixes: 5, reviews: 1, ci: 1, replies: 0, blocked: 1 });

  const active = await w.data.runs('acme', false, query({ filter: 'active' }));
  assert.deepEqual(active.rows.map((r) => r.title), ['still going']);

  const blocked = await w.data.runs('acme', false, query({ filter: 'blocked' }));
  assert.deepEqual(blocked.rows.map((r) => r.title), ['gate said no']);

  const reviews = await w.data.runs('acme', false, query({ filter: 'reviews' }));
  assert.deepEqual(reviews.rows.map((r) => r.title), ['reviewed the pr']);

  // "Fixes" is every run plus the hotfix activity the console files with them.
  const fixes = await w.data.runs('acme', false, query({ filter: 'fixes' }));
  assert.equal(fixes.rows.length, 5);
  assert.equal(fixes.rows.filter((r) => r.kind === 'hotfix').length, 1);

  // The counts a chip shows are the counts clicking it produces.
  for (const filter of ['all', 'active', 'fixes', 'reviews', 'ci', 'replies', 'blocked'] as const) {
    const page = await w.data.runs('acme', false, query({ filter }));
    assert.equal(page.rows.length, all.counts[filter], `${filter} chip count matches its rows`);
  }
});

test('runs page: repository and search narrow both ledgers', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api', 200: 'acme/web' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'flaky login test' });
  await seedRun(w, { installationId: 7, repoId: 200, issue: 2, title: 'broken pagination' });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: 'reviewed the login fix' });
  await seedActivity(w, { account: 'acme', repo: 'acme/web', kind: 'reply', note: 'answered a question' });

  const api = await w.data.runs('acme', false, query({ repo: 'acme/api' }));
  assert.deepEqual(api.rows.map((r) => r.title).sort(), ['flaky login test', 'reviewed the login fix']);
  assert.equal(api.counts.all, 2, 'the chips count the narrowed set, not the whole account');

  // Case-insensitive, and it reaches the activity ledger too.
  const login = await w.data.runs('acme', false, query({ q: 'LOGIN' }));
  assert.deepEqual(login.rows.map((r) => r.title).sort(), ['flaky login test', 'reviewed the login fix']);

  // A search matches the repository name as well as the title.
  const web = await w.data.runs('acme', false, query({ q: 'web' }));
  assert.deepEqual(web.rows.map((r) => r.title).sort(), ['answered a question', 'broken pagination']);

  const nothing = await w.data.runs('acme', false, query({ q: 'kubernetes' }));
  assert.deepEqual(nothing.rows, []);
  assert.equal(nothing.counts.all, 0);
});

test('runs page: runs and activity interleave by time across page boundaries', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const expected: string[] = [];
  for (let i = 1; i <= 10; i += 1) {
    await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `run ${i}` });
    expected.push(`run ${i}`);
    await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: `review ${i}` });
    expected.push(`review ${i}`);
  }

  const titles: string[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await w.data.runs('acme', false, query({ limit: 3, ...(before ? { before } : {}) }));
    assert.ok(page.rows.length <= 3, 'the page size is respected across the merge');
    titles.push(...page.rows.map((r) => r.title));
    if (!page.next) break;
    before = page.next;
  }
  assert.deepEqual(titles, [...expected].reverse(), 'one merged stream, newest first, no gaps');
  assert.equal(new Set(titles).size, titles.length, 'and nothing shown twice');
});

test('snapshot: aggregates are computed by the store, not from a page of rows', async () => {
  const RATE = 0.001; // USD/sec, so the infra estimate is exactly seconds * rate
  const w = world(RATE);
  await install(w, 'acme', 7, { 100: 'acme/api', 200: 'acme/web' });
  await install(w, 'globex', 8, { 300: 'globex/core' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'a', end: 'pr', costCents: 10, durationMs: 2000 });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 2, title: 'b', end: 'pr', costCents: 20, durationMs: 4000 });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 3, title: 'c', end: 'no_fix', costCents: 5, durationMs: 6000 });
  await seedRun(w, { installationId: 7, repoId: 200, issue: 4, title: 'd', end: 'running', durationMs: 9000 });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: 'r', costCents: 3 });
  await seedActivity(w, { account: 'acme', repo: 'acme/web', kind: 'ci_triage', note: 'c', costCents: 4 });
  // Another tenant's rows must not move a single one of acme's numbers.
  await seedRun(w, { installationId: 8, repoId: 300, issue: 9, title: 'theirs', end: 'pr', costCents: 999, durationMs: 60_000 });
  await seedActivity(w, { account: 'globex', repo: 'globex/core', kind: 'review', note: 'theirs', costCents: 777 });

  const snap = await w.data.snapshot('acme', false);

  assert.deepEqual(snap.counts, { all: 6, active: 1, fixes: 4, reviews: 1, ci: 1, replies: 0, blocked: 0 });
  assert.equal(snap.usage.runs, 6, 'four runs and two activity rows in the window');
  assert.equal(snap.usage.prs, 2);
  assert.equal(snap.usage.noFix, 1);
  assert.equal(snap.usage.blocked, 0);
  assert.equal(snap.usage.codex, 0);
  assert.equal(snap.usage.costCents, 10 + 20 + 5 + 3 + 4);
  assert.equal(snap.spendCents, 42, 'month spend is the same 42 cents, un-truncated');
  assert.equal(snap.subsidized, false);
  assert.deepEqual(snap.usage.byRepo, [
    { repo: 'acme/api', runs: 4, prs: 2, costCents: 38 },
    { repo: 'acme/web', runs: 2, prs: 0, costCents: 4 },
  ]);
  // Only finished runs have machine seconds: 2s + 4s + 6s, never the live one.
  assert.equal(snap.infraUsd, flyRunCostUsd(12, RATE));
  assert.equal(snap.usage.daily.length, 30, 'thirty sparkline buckets');
  assert.equal(snap.usage.daily.reduce((a, b) => a + b, 0), 6, 'which total the window');
  assert.equal(snap.usage.daily[29], 6, 'all of them landing today');

  assert.deepEqual(snap.waiting.map((r) => r.title), ['b', 'a'], 'open pull requests, newest first');
  assert.equal(snap.recent.length, 6);
  assert.equal(snap.recent[0]!.title, 'c', 'ci triage is the newest thing that happened');
  assert.equal(snap.recent.some((r) => r.title === 'theirs'), false, 'never another tenant\'s row');

  assert.deepEqual((await w.data.snapshot('globex', false)).usage.byRepo, [
    { repo: 'globex/core', runs: 2, prs: 1, costCents: 999 + 777 },
  ]);
});

test('snapshot: the Overview lists stay bounded however busy the account is', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  for (let i = 1; i <= 40; i += 1) await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `Fix ${i}`, end: 'pr' });

  const snap = await w.data.snapshot('acme', false);
  assert.equal(snap.counts.all, 40, 'the count is the truth');
  assert.equal(snap.recent.length, 8, 'the live feed is not');
  assert.equal(snap.waiting.length, 5);
  assert.equal(snap.recent[0]!.title, 'Fix 40', 'and it leads with the newest');
});

// ------------------------------- over HTTP -------------------------------

/** Render a console page for `login` and return the HTML. */
async function get(w: World, login: string, path: string, repos: string[] = []): Promise<string> {
  const deps = makeDeps(w.tenant, { install: { installed: true, repos, detail: '' } });
  deps.data = w.data;
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login }), res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}

/** The card titles on a rendered run page, in the order they appear. */
function cardTitles(html: string): string[] {
  return [...html.matchAll(/<div class="scard-t">([^<]*)<\/div>/g)].map((m) => m[1]!);
}

/** The href of the pager's "Older" link, un-escaped back into a real URL. */
function olderHref(html: string): string | null {
  const m = /<a class="btn btns sm" href="([^"]+)"[^>]*>Older/.exec(html);
  return m ? m[1]!.replace(/&amp;/g, '&') : null;
}

test('GET /app/runs: the pager walks to older rows and back', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  for (let i = 1; i <= 60; i += 1) await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `Fix ${i}` });

  const first = await get(w, 'acme', '/app/runs');
  assert.ok(first.includes('>Fix 60<'), 'the newest run is on page one');
  assert.ok(!first.includes('>Fix 35<'), 'the 26th-newest is not');

  const older = olderHref(first);
  assert.ok(older && older.includes('before='), 'page one offers an Older link carrying a cursor');

  const second = await get(w, 'acme', older!);
  assert.ok(second.includes('>Fix 35<'), 'the older page picks up exactly where page one stopped');
  assert.ok(!second.includes('>Fix 36<'), 'with no row repeated');
  assert.ok(!second.includes('>Fix 10<'), 'and still bounded to a page');
  assert.ok(/href="[^"]*"[^>]*>&larr; Newer/.test(second), 'and offers a way back');

  const third = await get(w, 'acme', olderHref(second)!);
  assert.ok(third.includes('>Fix 1<'), 'the last page reaches the oldest run');
  assert.equal(olderHref(third), null, 'and offers nothing older');
});

test('GET /app/runs: deep links keep working, and carry through the pager', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api', 200: 'acme/web' });
  for (let i = 1; i <= 30; i += 1) {
    await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `api ${i}`, end: 'pr' });
  }
  await seedRun(w, { installationId: 7, repoId: 200, issue: 99, title: 'web live', end: 'running' });

  const active = await get(w, 'acme', '/app/runs?filter=active');
  assert.ok(active.includes('>web live<'));
  assert.ok(!active.includes('>api 30<'), 'a finished run is not active');

  const byRepo = await get(w, 'acme', '/app/runs?repo=acme%2Fweb');
  assert.ok(byRepo.includes('>web live<'));
  assert.ok(!byRepo.includes('>api 30<'));

  const searched = await get(w, 'acme', '/app/runs?q=api+3');
  assert.ok(searched.includes('>api 3<'));
  assert.ok(!searched.includes('>web live<'));

  const paged = olderHref(await get(w, 'acme', '/app/runs?repo=acme%2Fapi'));
  assert.ok(paged?.includes('repo=acme%2Fapi'), 'the Older link keeps the repository filter');
});

test('GET /app/runs: the toolbar offers the account\'s repositories and the search box', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'only run' });

  const html = await get(w, 'acme', '/app/runs', ['acme/api', 'acme/web']);
  assert.ok(html.includes('<option value="acme/api"'), 'installed repos are pickable');
  assert.ok(html.includes('<option value="acme/web"'));
  assert.ok(/<form class="searchbox" method="GET" action="\/app\/runs"/.test(html), 'the search box submits to the runs page');
  assert.ok(!html.includes('Search is not available yet'), 'and is no longer disabled');
});

// --------------------- review follow-ups: cursors and boundaries ---------------------

test('cursor: a half-written pair is rejected, not read as an absent ledger', () => {
  const runs = { createdAt: new Date('2026-01-02T00:00:00.000Z'), id: 'run_1' };
  const activity = { createdAt: new Date('2026-01-01T00:00:00.000Z'), id: 'a1' };
  const whole = encodeFeedPosition({ runs, activity });
  assert.deepEqual(decodeFeedPosition(whole), { runs, activity });

  // A pair with an id but no timestamp is a claim about a position that cannot
  // be honoured. Reading it as "this ledger has no cursor" would silently
  // restart that ledger from its newest row and repeat rows already seen, so
  // the whole token is refused and the caller falls back to page one.
  assert.equal(decodeFeedPosition('~run_1~2026-01-01T00:00:00.000Z~a1'), null);
  assert.equal(decodeFeedPosition('2026-01-02T00:00:00.000Z~~2026-01-01T00:00:00.000Z~a1'), null);
  assert.equal(decodeFeedPosition('2026-01-02T00:00:00.000Z~run_1~~a1'), null);
  assert.equal(decodeFeedPosition('2026-01-02T00:00:00.000Z~run_1~2026-01-01T00:00:00.000Z~'), null);
  assert.equal(decodeFeedPosition('not-a-date~run_1~~'), null);
  assert.equal(decodeFeedPosition('~~~'), null, 'a token claiming nothing is not a position');
  assert.equal(decodeFeedPosition('a~b~c'), null, 'the wrong number of fields is refused');

  // One ledger genuinely unread is still legal: that is page one for it.
  assert.deepEqual(decodeFeedPosition(encodeFeedPosition({ runs })), { runs });
  assert.deepEqual(decodeFeedPosition(encodeFeedPosition({ activity })), { activity });
});

test('cursor: one meant for the other ledger yields no rows, never the newest page', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  for (let i = 1; i <= 5; i += 1) await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `run ${i}` });
  await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: 'review 1' });

  const scope = { account: 'acme', installationIds: [7n] };
  const all = (await w.store.listRunsPage(scope, { limit: 10 })).rows;
  const runRow = all.find((r) => r.id === 'run_3')!;
  const actRow = (await w.activity.listActivityPage(scope, { limit: 10 })).rows[0]!;
  const runCursor = { createdAt: runRow.createdAt, id: runRow.id };
  const actCursor = { createdAt: actRow.createdAt, id: actRow.id };

  // Handing a ledger a key it could never have minted must not degrade into
  // "no cursor at all": that is how a pager starts repeating its first page.
  assert.deepEqual((await w.store.listRunsPage(scope, { limit: 10, before: actCursor })).rows, []);
  assert.deepEqual((await w.activity.listActivityPage(scope, { limit: 10, before: runCursor })).rows, []);
  // Its own key still pages normally: run_3 leaves run_2 and run_1 behind it.
  assert.deepEqual(
    (await w.store.listRunsPage(scope, { limit: 10, before: runCursor })).rows.map((r) => r.id),
    ['run_2', 'run_1'],
  );
});

test('keyset: rows sharing one instant still page exactly once, in id order', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const ids: string[] = [];
  // Every row at the SAME created_at, so ordering rests entirely on the id half
  // of the (created_at, id) keyset. An implementation that ignored the id, or
  // compared it the wrong way round, would drop or repeat rows here.
  for (let i = 1; i <= 30; i += 1) {
    ids.push(await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `same ${i}`, advanceMs: 0 }));
  }
  const created = (await w.store.listRunsPage({ account: 'acme', installationIds: [7n] }, { limit: 50 })).rows;
  assert.equal(new Set(created.map((r) => r.createdAt.getTime())).size, 1, 'the fixture really does share one instant');

  const expected = [...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); // id desc
  for (const limit of [7, 25]) {
    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await w.data.runs('acme', false, query({ limit, ...(before ? { before } : {}) }));
      seen.push(...page.rows.map((r) => r.id));
      if (!page.next) break;
      before = page.next;
    }
    assert.equal(new Set(seen).size, 30, `limit ${limit}: every row exactly once`);
    assert.deepEqual(seen, expected, `limit ${limit}: in (created_at desc, id desc) order`);
  }
});

test('month spend follows finished_at, so the console and the budget cap agree', async () => {
  // Created at 23:30 on the last day of July, finished 01:00 into August. The
  // cap counts it in August (RunStore.monthlySpend keys on finished_at), so the
  // console must not show it in July.
  const w = world(0, new Date('2026-07-31T23:29:00.000Z'));
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'spans midnight', costCents: 40, durationMs: 90 * 60_000 });
  const spanning = (await w.store.listRunsPage({ account: 'acme', installationIds: [7n] }, { limit: 5 })).rows[0]!;
  assert.equal(spanning.createdAt.toISOString().slice(0, 7), '2026-07');
  assert.equal(spanning.finishedAt!.toISOString().slice(0, 7), '2026-08');

  const scope = { account: 'acme', installationIds: [7n] };
  const july = await w.store.runUsage(scope, { month: '2026-07', days: 30 });
  const august = await w.store.runUsage(scope, { month: '2026-08', days: 30 });
  assert.equal(july.monthCostCents, 0, 'not the month it started in');
  assert.equal(august.monthCostCents, 40, 'the month it finished in, and was charged for');
  assert.equal(august.monthCostCents, await w.store.monthlySpend(7n, '2026-08'), 'exactly what the cap counts');
  assert.equal(july.monthInfraSeconds, 0);
  assert.equal(august.monthInfraSeconds, 90 * 60, 'machine seconds land in the same month as the cost');

  // The window is still about when work happened, so the run is visible in both.
  assert.equal(july.runs, 1);
  assert.equal(august.runs, 1);
});

test('ownership: an installation resolves to its account whatever the casing', () => {
  // Both write paths lowercase today, so this is the belt to that braces: the
  // check ownedBy used to do was case-insensitive on BOTH sides, and losing
  // that would empty an account's entire scope rather than fail loudly.
  const tenant = new TenantStore(SECRET);
  tenant.linkInstallation(11, 'Alice');
  tenant.linkInstallation(12, 'ALICE');
  tenant.linkInstallation(13, 'bob');

  assert.deepEqual(tenant.installationsForAccount('alice').sort(), [11, 12]);
  assert.deepEqual(tenant.installationsForAccount('ALICE').sort(), [11, 12]);
  assert.deepEqual(tenant.installationsForAccount('AlIcE').sort(), [11, 12]);
  assert.deepEqual(tenant.installationsForAccount('bob'), [13]);
  // And it stays the exact inverse of the forward lookup ownedBy used.
  for (const id of [11, 12, 13]) {
    const account = tenant.accountForInstallation(id)!;
    assert.ok(tenant.installationsForAccount(account).includes(id));
  }
});

test('run detail: a storage failure is an error, not a missing run', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const id = await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'a run' });

  // An id that cannot be a run key is genuinely not found.
  assert.equal(await w.data.run('acme', false, 'a1'), null);
  assert.ok(await w.data.run('acme', false, id));

  // A database that is down must not be reported to the user as "no such run":
  // that hides an outage behind a page that looks merely empty.
  const broken = createDashboardData({
    store: { ...w.store, getRun: async () => { throw new Error('connection terminated unexpectedly'); } } as never,
    activity: w.activity, tenant: w.tenant, clock: w.clock, repoNames: w.repoNames,
    defaults: DEFAULTS, credential: new StaticCredential(false), flyRate: 0,
  });
  await assert.rejects(() => broken.run('acme', false, id), /connection terminated/);
});

test('GET /app/runs: paging is correct wherever the boundary falls between the two ledgers', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  const expected: string[] = [];
  // Strict alternation, so successive 25-row pages end on different sources:
  // page 1 finishes on one ledger and page 2 on the other, which is exactly the
  // case a single shared cursor would get wrong.
  for (let i = 1; i <= 30; i += 1) {
    await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `run ${i}` });
    expected.push(`run ${i}`);
    await seedActivity(w, { account: 'acme', repo: 'acme/api', kind: 'review', note: `review ${i}` });
    expected.push(`review ${i}`);
  }

  const titles: string[] = [];
  const boundaries: string[] = [];
  let path = '/app/runs';
  for (let guard = 0; guard < 10; guard += 1) {
    const html = await get(w, 'acme', path);
    const page = cardTitles(html);
    assert.ok(page.length <= 25, 'a page stays bounded');
    titles.push(...page);
    boundaries.push(page[page.length - 1]!.split(' ')[0]!); // 'run' | 'review'
    const next = olderHref(html);
    if (!next) break;
    path = next;
  }

  assert.deepEqual(titles, [...expected].reverse(), 'one merged stream, newest first');
  assert.equal(new Set(titles).size, titles.length, 'nothing shown twice');
  assert.equal(titles.length, 60, 'and nothing skipped');
  assert.ok(boundaries.includes('run'), 'a page boundary fell on a run');
  assert.ok(boundaries.includes('review'), 'and another fell on an activity row');
});

test('Overview: the waiting tile counts every open pull request, not the five it lists', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  for (let i = 1; i <= 8; i += 1) {
    await seedRun(w, { installationId: 7, repoId: 100, issue: i, title: `pr ${i}`, end: 'pr' });
  }
  await seedRun(w, { installationId: 7, repoId: 100, issue: 50, title: 'nothing to do', end: 'no_fix' });

  const snap = await w.data.snapshot('acme', false);
  assert.equal(snap.waiting.length, 5, 'the list stays bounded');
  assert.equal(snap.waitingTotal, 8, 'the count does not');

  const html = await get(w, 'acme', '/app');
  assert.match(html, /Waiting on you<\/div>\s*<div class="statrow"><span class="statnum">8<\/span>/);
});

test('Repositories: row stats say which period they cover', async () => {
  const w = world();
  await install(w, 'acme', 7, { 100: 'acme/api' });
  await seedRun(w, { installationId: 7, repoId: 100, issue: 1, title: 'recent', end: 'pr', costCents: 12 });

  const html = await get(w, 'acme', '/app/repositories', ['acme/api', 'acme/quiet']);
  assert.ok(html.includes('30d: 1 run · 1 PR · $0.12'), 'a repo with a run in the window is labelled as 30 days');
  // A repo with nothing in the window must not claim it has never run at all:
  // these figures are a trailing window, and the copy has to say so.
  assert.ok(html.includes('no runs in the last 30 days'));
  assert.ok(!html.includes('no runs yet'));
});
