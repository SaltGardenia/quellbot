import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/server/dashboard.ts';
import { fakeReq, fakeRes, makeDeps, consented } from './dashboard-harness.ts';

const LOGIN = 'octocat';
function baseRun(over: Record<string, unknown> = {}) {
  return { id: 'run_x', repo: 'northwind/api', issue: 1, title: 'Fix it', status: 'pr_opened', model: 'claude-opus-4-6', costCents: 10,
    createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), prNumber: 7, ...over };
}
async function render(path: string, runs: unknown[], run: unknown): Promise<string> {
  const deps = makeDeps(consented(LOGIN), { runs });
  (deps as { data: unknown }).data = { snapshot: async () => ({ runs, spendCents: 0, monthlyCapCents: 0, perRunCapCents: 0, maxCalls: 0, subsidized: false, subsidizedCents: 0, infraUsd: 0 }), run: async () => run };
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: LOGIN }), res, deps);
  assert.equal(res.statusCode, 200);
  return res.body;
}

test('run detail escapes untrusted event kinds and tolerates a malformed report', async () => {
  const run = { ...baseRun(), events: [{ ts: new Date().toISOString(), kind: '<img src=x onerror=alert(1)>', detail: {} }],
    policyVerdict: {}, report: { summary: { not: 'a string' }, changedFiles: ['ok.ts', 42] }, budgetCents: 100, baseBranch: 'main', branchName: 'b' };
  const body = await render('/app/run/run_x', [baseRun()], run);
  assert.ok(!body.includes('<img src=x'), 'event kind must be escaped');
  assert.ok(body.includes('&lt;img src=x'));
  assert.ok(!body.includes('What quellbot wrote'), 'non-string summary is not rendered');
  assert.ok(body.includes('ok.ts'));
});

test('run stream groups by calendar day, not elapsed 24 hours', async () => {
  const now = new Date();
  const lateYesterday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 30 * 60_000).toISOString();
  const body = await render('/app/runs', [baseRun({ createdAt: lateYesterday, finishedAt: lateYesterday })], null);
  assert.ok(body.includes('>Yesterday<'), 'a run 30 minutes before the UTC day boundary is Yesterday');
  assert.ok(!body.includes('>Today<'));
});
