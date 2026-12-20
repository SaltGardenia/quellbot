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

test('model defaults: a model or effort that is not an id is refused whole, with a message, and nothing is saved', async () => {
  const tenant = await withAccount('acme');
  await tenant.setAccountModel('acme', 'claude-sonnet-5');
  await tenant.setCodexDefaults('acme', 'gpt-5.6-terra', 'high');
  const deps = makeDeps(tenant);

  const bad = [
    'defaultLane=codex&model=%3Cscript%3E',
    'defaultLane=codex&model=claude-sonnet-5%22%20onmouseover%3D%22x',
    'defaultLane=codex&model=gpt-5.6-sol',
    'defaultLane=codex&codexModel=--dangerously-bypass',
    'defaultLane=codex&codexModel=gpt%205',
    'defaultLane=codex&codexEffort=extreme',
  ];
  for (const body of bad) {
    const res = await post(deps, '/app/api/lane', `to=%2Fapp%2Frepositories&${body}`);
    const to = new URL(String(res.headers['location']), 'http://localhost');
    assert.equal(to.pathname, '/app/repositories', body);
    assert.equal(to.searchParams.get('lane'), 'bad', body);
    assert.match(to.searchParams.get('msg') ?? '', /was not saved/, body);
  }
  // Not one field of a refused form landed, the lane included.
  assert.equal(tenant.getAccount('acme')?.defaultLane ?? 'claude', 'claude');
  assert.equal(tenant.getAccountModel('acme'), 'claude-sonnet-5');
  assert.equal(tenant.getAccount('acme')?.codexModel, 'gpt-5.6-terra');
  assert.equal(tenant.getAccount('acme')?.codexEffort, 'high');

  // The refusal is shown on the page it lands on.
  const page = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/repositories?lane=bad&msg=That+Claude+model+was+not+saved', { login: 'acme' }), page, deps);
  assert.match(page.body, /<div class="banner bad"><div class="msg">That Claude model was not saved<\/div>/);
});

test('model defaults: a catalog model, a newer id of the right shape and a blank are all saved', async () => {
  const tenant = await withAccount('acme');
  const deps = makeDeps(tenant);

  await post(deps, '/app/api/lane', 'model=claude-opus-5&codexModel=gpt-5.6-sol&codexEffort=xhigh');
  assert.equal(tenant.getAccountModel('acme'), 'claude-opus-5');
  assert.equal(tenant.getAccount('acme')?.codexModel, 'gpt-5.6-sol');
  assert.equal(tenant.getAccount('acme')?.codexEffort, 'xhigh');

  // A model the catalog does not list yet still saves when it looks like one.
  await post(deps, '/app/api/lane', 'model=claude-opus-6-20270101&codexModel=ft%3Agpt-5.6-terra%3Aacme%3Atriage%3AAbC123');
  assert.equal(tenant.getAccountModel('acme'), 'claude-opus-6-20270101');
  assert.equal(tenant.getAccount('acme')?.codexModel, 'ft:gpt-5.6-terra:acme:triage:AbC123');

  await post(deps, '/app/api/lane', 'model=');
  assert.equal(tenant.getAccountModel('acme'), undefined, 'blank still means inherit');
});

test('repository modal: a bad model or effort is refused with a message the modal can show, and nothing is saved', async () => {
  const tenant = await withAccount('acme');
  const deps = makeDeps(tenant, { install: { installed: true, repos: ['acme/api'], detail: '' } });
  await tenant.setRepoSettings('acme/api', { accountLogin: 'acme', model: 'claude-sonnet-5' });

  for (const field of ['model=%3Cimg%20src%3Dx%3E', 'codexModel=-x', 'effort=%3Cb%3E']) {
    const res = fakeRes();
    const body = `repo=acme%2Fapi&lane=codex&${field}`;
    await handleDashboard(fakeReq('POST', '/app/api/repo', { login: 'acme', xhr: true, body }), res, deps);
    assert.equal(res.statusCode, 400, field);
    assert.match(String(res.headers['content-type']), /^text\/plain/, `${field}: the message is text, never markup`);
    assert.match(res.body, /was not saved/, field);
  }
  const s = tenant.getRepoSettings('acme/api');
  assert.equal(s.model, 'claude-sonnet-5', 'the saved model is untouched');
  assert.equal(s.lane, undefined, 'no field of a refused form landed');

  // Without script, the same refusal lands on the Repositories banner.
  const plain = await post(deps, '/app/api/repo', 'repo=acme%2Fapi&model=%3Cimg%3E');
  const to = new URL(String(plain.headers['location']), 'http://localhost');
  assert.equal(to.searchParams.get('repo'), 'bad');
  assert.match(to.searchParams.get('msg') ?? '', /Claude model was not saved/);

  // A good save still answers 204 for the modal.
  const ok = fakeRes();
  const body = 'repo=acme%2Fapi&lane=codex&codexModel=gpt-5.6-luna&effort=low';
  await handleDashboard(fakeReq('POST', '/app/api/repo', { login: 'acme', xhr: true, body }), ok, deps);
  assert.equal(ok.statusCode, 204);
  assert.equal(tenant.getRepoSettings('acme/api').codexModel, 'gpt-5.6-luna');
  assert.equal(tenant.getRepoSettings('acme/api').effort, 'low');
});
