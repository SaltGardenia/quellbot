/**
 * Settings forms keep what they did not carry, clear what they carried blank,
 * refuse values that are not numbers, and land back where they were posted
 * from.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/console/router.ts';
import type { DashboardDeps } from '../src/console/types.ts';
import { fakeReq, fakeRes, makeDeps, withAccount } from './dashboard-harness.ts';

async function post(deps: DashboardDeps, path: string, body: string) {
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', path, { login: 'acme', body }), res, deps);
  return res;
}

test('model defaults: posting only the codex model keeps the saved effort, and the reverse', async () => {
  const tenant = await withAccount('acme');
  await tenant.setCodexDefaults('acme', 'gpt-a', 'high');
  const deps = makeDeps(tenant);

  await post(deps, '/app/api/lane', 'codexModel=gpt-b');
  assert.equal(tenant.getAccount('acme')?.codexModel, 'gpt-b');
  assert.equal(tenant.getAccount('acme')?.codexEffort, 'high');

  await post(deps, '/app/api/lane', 'codexEffort=low');
  assert.equal(tenant.getAccount('acme')?.codexModel, 'gpt-b');
  assert.equal(tenant.getAccount('acme')?.codexEffort, 'low');

  // A field carried blank still clears, as it always has.
  await post(deps, '/app/api/lane', 'codexModel=&codexEffort=low');
  assert.equal(tenant.getAccount('acme')?.codexModel, undefined);
});

test('repository env: saved, kept by a form without the field, cleared by a blank one', async () => {
  const tenant = await withAccount('acme');
  const deps = makeDeps(tenant, { install: { installed: true, repos: ['acme/api'], detail: '' } });

  await post(deps, '/app/api/repo', 'repo=acme%2Fapi&env=A%3D1%0AB%3D2');
  assert.deepEqual(tenant.getRepoSettings('acme/api').env, { A: '1', B: '2' });

  await post(deps, '/app/api/repo', 'repo=acme%2Fapi&model=claude-x');
  assert.deepEqual(tenant.getRepoSettings('acme/api').env, { A: '1', B: '2' });

  await post(deps, '/app/api/repo', 'repo=acme%2Fapi&env=');
  assert.equal(tenant.getRepoSettings('acme/api').env, undefined);
});

test('fly: both answers land on a return path that already has a query', async () => {
  const tenant = await withAccount('acme');
  const deps = makeDeps(tenant);

  const cleared = await post(deps, '/app/api/fly', 'to=%2Fapp%2Fsetup%3Fcode%3DAB&apiToken=');
  assert.equal(cleared.headers['location'], '/app/setup?code=AB&fly=cleared');

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('', { status: 401 });
  try {
    const bad = await post(deps, '/app/api/fly', 'to=%2Fapp%2Fsetup%3Fcode%3DAB&apiToken=FlyV1%20x');
    const to = new URL(String(bad.headers['location']), 'http://localhost');
    assert.equal(to.pathname, '/app/setup');
    assert.equal(to.searchParams.get('code'), 'AB');
    assert.equal(to.searchParams.get('fly'), 'bad');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('monthly cap: only a whole number string in range is saved', async () => {
  const tenant = await withAccount('acme');
  const deps = makeDeps(tenant);
  const cap = () => tenant.getBudget('acme', { monthlyCapCents: 999, maxModelCallsPerRun: 1 }).monthlyCapCents;

  await post(deps, '/app/api/budget', 'monthlyCap=12.5');
  assert.equal(cap(), 1250);

  for (const v of ['10oops', '-1', 'abc', '1e300', 'Infinity']) {
    await post(deps, '/app/api/budget', `monthlyCap=${encodeURIComponent(v)}`);
    assert.equal(cap(), 1250, `"${v}" leaves the cap unchanged`);
  }

  await post(deps, '/app/api/budget', 'monthlyCap=');
  assert.equal(cap(), 999, 'blank falls back to the deployment default');
});
