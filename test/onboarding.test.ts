/**
 * The Get started flow: a fresh account is guided from nothing to a first
 * run, and a fresh payment lands on the same page with a live activation pill
 * instead of "refresh and hope".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps, consented, BILLING, SECRET } from './dashboard-harness.ts';

test('setup: a fresh account sees the guided steps, install first, later steps gated', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/setup', { login: 'newbie' }), res, makeDeps(consented('newbie'), { install: { installed: false, repos: [], detail: '' } }));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('Get started'));
  assert.ok(res.body.includes('Install on GitHub')); // step 1 is the active one
  assert.ok(res.body.includes('Unlocks after the step above.')); // later steps wait
});

test('setup: steps read done from live state, and the Fly step offers both lanes', async () => {
  const tenant = consented('mid');
  tenant.setAccountCredential('mid', 'anthropic_api_key', 'sk-ant-test');
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/setup', { login: 'mid' }), res, makeDeps(tenant, { install: { installed: true, repos: ['a/b', 'a/c'], detail: '' } }));
  assert.ok(res.body.includes('2 repositories connected'));
  assert.ok(res.body.includes('Claude connected'));
  // The now-active Fly step carries the browser path and the CLI path.
  assert.ok(res.body.includes('personal_access_tokens'));
  assert.ok(res.body.includes('Get the connect command'));
});

test('setup: arriving from checkout shows the activation pill that polls plan-state', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/setup?status=success', { login: 'buyer' }), res, makeDeps(consented('buyer'), { billing: BILLING }));
  assert.ok(res.body.includes('activating'));
  assert.ok(res.body.includes('/app/api/plan-state'));
});

test('setup: an already-active subscription shows Pro active with no poll', async () => {
  const tenant = consented('paid');
  tenant.setSubscription('paid', { status: 'active' });
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/setup?status=success', { login: 'paid' }), res, makeDeps(tenant, { billing: BILLING }));
  assert.ok(res.body.includes('Pro active'));
  assert.ok(!res.body.includes('/app/api/plan-state'));
});

test('setup: plan-state answers with the live plan for the signed-in account', async () => {
  const tenant = consented('watcher');
  const free = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/api/plan-state', { login: 'watcher' }), free, makeDeps(tenant));
  assert.deepEqual(JSON.parse(free.body), { plan: 'free', status: null });
  tenant.setSubscription('watcher', { status: 'active' });
  const pro = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/api/plan-state', { login: 'watcher' }), pro, makeDeps(tenant));
  assert.equal(JSON.parse(pro.body).plan, 'pro');
});

test('setup: a brand-new consent lands on the guided setup; a veteran goes back to work', async () => {
  const freshT = new TenantStore(SECRET);
  freshT.ensureAccount('fresh', 'oauth');
  const a = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/consent', { login: 'fresh', body: 'agree=yes' }), a, makeDeps(freshT));
  assert.equal(a.statusCode, 302);
  assert.equal(a.headers['location'], '/app/setup');

  const vetT = new TenantStore(SECRET);
  vetT.ensureAccount('vet', 'oauth');
  vetT.setAccountCredential('vet', 'anthropic_api_key', 'sk-ant-test');
  vetT.setAccountFly('vet', 'tok', 'app', 'img');
  const b = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/consent', { login: 'vet', body: 'agree=yes' }), b, makeDeps(vetT));
  assert.equal(b.headers['location'], '/app');
});

test('setup: connect-code returns to the page that asked, never off-site', async () => {
  const deps = makeDeps(consented('coder'));
  const ok = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/connect-code', { login: 'coder', body: 'to=%2Fapp%2Fsetup' }), ok, deps);
  assert.equal(ok.headers['location'], '/app/setup?code=TEST-CODE');
  const evil = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/connect-code', { login: 'coder', body: 'to=https%3A%2F%2Fevil.example' }), evil, deps);
  assert.equal(evil.headers['location'], '/app/connections?code=TEST-CODE');
});
