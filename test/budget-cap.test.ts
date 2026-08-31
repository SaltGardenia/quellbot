/**
 * The monthly cap is the only cap anyone sets.
 *
 * The per-run cap used to be a setting in two places (Usage & budget, and a
 * per-repo override in the Configure modal), which meant every account had to
 * decide what a single run was allowed to cost before it had ever seen one.
 * The bound itself did not go away: it is a deployment safety limit the gateway
 * still debits against. What went away is the knob. These drive the console the
 * way a user does and assert exactly that: one cap to set, run costs still
 * shown, and nothing that offers a per-run ceiling.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard, type DashboardDeps, type RunDetail, type RunRow } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import { fakeReq, fakeRes, fakeData, makeDeps } from './dashboard-harness.ts';

const LOGIN = 'octocat';
const DEFAULTS = { monthlyCapCents: 2000, maxModelCallsPerRun: 40 };

function account(): { tenant: TenantStore; deps: DashboardDeps } {
  const tenant = new TenantStore('test-session-secret');
  tenant.recordTermsAcceptance(LOGIN, CURRENT_TERMS_VERSION);
  tenant.ensureAccount(LOGIN, 'test', {});
  const deps = makeDeps(tenant, { install: { installed: true, repos: ['octocat/api'], detail: '' } });
  return { tenant, deps };
}

async function page(deps: DashboardDeps, path: string): Promise<string> {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: LOGIN }), res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}

async function post(deps: DashboardDeps, path: string, body: string): Promise<number> {
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', path, { login: LOGIN, body }), res, deps);
  return res.statusCode;
}

test('usage offers one cap to set, and it is the monthly one', async () => {
  const { deps } = account();
  const html = await page(deps, '/app/usage');
  // Exactly one cap is editable, and it is the monthly one. The per-run field
  // that used to sit beside it is gone from the form, not merely hidden.
  assert.deepEqual(html.match(/name="\w*[Cc]ap"/g), ['name="monthlyCap"']);
  assert.doesNotMatch(html, /Per-run cap \(USD\)/, 'and nothing invites anyone to set one');
});

test('saving the budget records the monthly cap and nothing else', async () => {
  const { tenant, deps } = account();
  // A per-run figure posted by hand (an old bookmark, a curl) must not become a
  // setting again just because the name is still in someone's muscle memory.
  assert.equal(await post(deps, '/app/api/budget', 'monthlyCap=50.00&perRunCap=9.00'), 302);
  assert.deepEqual(tenant.getBudget(LOGIN, DEFAULTS), { monthlyCapCents: 5000, maxCalls: 40 });
});

test('a repository cannot be given a per-run budget', async () => {
  const { deps } = account();
  const before = await page(deps, '/app/repositories');
  assert.doesNotMatch(before, /name="budgetCents"/, 'the Configure modal offers no per-run budget');

  assert.equal(await post(deps, '/app/api/repo', 'repo=octocat/api&budgetCents=40'), 302);
  const after = await page(deps, '/app/repositories');
  assert.doesNotMatch(after, /¢\/run/, 'and a posted one is not stored or advertised as an override');
});

test('a run still shows what it cost, with no cap beside it', async () => {
  const rows: RunRow[] = [{
    id: 'run_x', repo: 'octocat/api', issue: 4, title: 'Fix the parser', status: 'pr_opened',
    model: 'claude-opus-4-6', costCents: 38, createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(), prNumber: 7,
  }];
  const detail: RunDetail = { ...rows[0]!, events: [], policyVerdict: {}, report: null, baseBranch: 'main', branchName: 'b' };
  const { deps } = account();
  deps.data = { ...fakeData(rows), run: async () => detail };

  const feed = await page(deps, '/app/runs');
  assert.ok(feed.includes('$0.38'), 'the run card still prices the run');
  assert.doesNotMatch(feed, /run cap/, 'without measuring it against a cap');

  const one = await page(deps, '/app/run/run_x');
  assert.ok(one.includes('$0.38'), 'and so does the run page');
  assert.doesNotMatch(one, /run cap/);
});
