/**
 * The buy flow: pricing CTA -> sign-in -> consent -> Dodo checkout.
 *
 * Two production regressions are anchored here. The Upgrade button used to be
 * a form POST whose response redirected to Dodo, and CSP `form-action` makes
 * Chrome silently refuse that hop, so the button read as dead. And the sign-in
 * flow used to forget where the visitor was headed, dumping a would-be buyer
 * on the overview. The billing handoffs are GET navigations now, and a `next`
 * destination survives sign-in and consent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { handleDashboard, safeAppPath, type DashboardDeps } from '../src/server/dashboard.ts';
import { setSecurityHeaders } from '../src/server/headers.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps, consented, BILLING, SECRET } from './dashboard-harness.ts';

test('buy: a signed-in GET on /app/billing/checkout hands straight off to Dodo', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=yearly', { login: 'buyer' }), res, makeDeps(consented('buyer'), { billing: BILLING }));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], 'https://test.checkout.dodopayments.com/session/cks_yearly');
});

test('buy: a tampered period buys monthly, never a product that does not exist', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=weekly', { login: 'buyer' }), res, makeDeps(consented('buyer'), { billing: BILLING }));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], 'https://test.checkout.dodopayments.com/session/cks_monthly');
});

test('buy: the portal link before anyone has paid explains itself instead of erroring', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/portal', { login: 'buyer' }), res, makeDeps(consented('buyer'), { billing: BILLING }));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing?err=no_subscription');
});

test('buy: a provider outage bounces back to billing with an error, not a blank page', async () => {
  const res = fakeRes();
  const down: NonNullable<DashboardDeps['billing']> = { ...BILLING, startCheckout: async () => { throw new Error('dodo down'); } };
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=monthly', { login: 'buyer' }), res, makeDeps(consented('buyer'), { billing: down }));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing?err=billing_unavailable');
});

test('buy: signed out, the sign-in button carries the checkout destination', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=monthly'), res, makeDeps(new TenantStore(SECRET), { billing: BILLING }));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes(`/auth/github?next=${encodeURIComponent('/app/billing/checkout?period=monthly')}`));
  // The page says where sign-in leads, so the extra step reads as buying.
  assert.ok(res.body.includes('checkout'));
});

test('buy: /auth/github keeps a console-local next and drops an off-site one', async () => {
  const deps = makeDeps(new TenantStore(SECRET), { billing: BILLING });
  const ok = fakeRes();
  await handleDashboard(fakeReq('GET', `/auth/github?next=${encodeURIComponent('/app/billing/checkout?period=monthly')}`), ok, deps);
  assert.equal(ok.statusCode, 302);
  assert.match(String(ok.headers['location']), /^https:\/\/github\.com\/login\/oauth\/authorize/);
  assert.ok(JSON.stringify(ok.headers['set-cookie']).includes('qb_next='));

  const bad = fakeRes();
  await handleDashboard(fakeReq('GET', `/auth/github?next=${encodeURIComponent('https://evil.example/')}`), bad, deps);
  assert.equal(bad.statusCode, 302);
  assert.ok(!JSON.stringify(bad.headers['set-cookie'] ?? []).includes('qb_next='));
});

test('buy: accepting the terms forwards to the pending checkout, not the overview', async () => {
  const tenant = new TenantStore(SECRET);
  tenant.ensureAccount('newbuyer', 'oauth');
  const res = fakeRes();
  const req = fakeReq('POST', '/app/consent', {
    login: 'newbuyer',
    body: 'agree=yes',
    extraCookies: `qb_next=${encodeURIComponent('/app/billing/checkout?period=monthly')}`,
  });
  await handleDashboard(req, res, makeDeps(tenant, { billing: BILLING }));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing/checkout?period=monthly');
  // The destination is honored once: the cookie is cleared with the redirect.
  assert.ok(JSON.stringify(res.headers['set-cookie']).includes('qb_next=;'));
});

test('csp: the form-action allow-list names the Dodo checkout hosts', () => {
  const res = fakeRes();
  setSecurityHeaders(res as unknown as ServerResponse, true);
  const csp = String(res.headers['content-security-policy']);
  assert.ok(csp.includes("form-action 'self' https://checkout.dodopayments.com https://test.checkout.dodopayments.com"));
});

test('safeAppPath: only printable console-local paths survive', () => {
  assert.equal(safeAppPath('/app/billing/checkout?period=yearly'), '/app/billing/checkout?period=yearly');
  assert.equal(safeAppPath('/app'), '/app');
  assert.equal(safeAppPath('https://evil.example/app'), null);
  assert.equal(safeAppPath('//evil.example/app'), null);
  assert.equal(safeAppPath('/elsewhere'), null);
  assert.equal(safeAppPath('/app/x\r\nSet-Cookie: hax'), null);
  assert.equal(safeAppPath(''), null);
  assert.equal(safeAppPath(null), null);
  assert.equal(safeAppPath(undefined), null);
  assert.equal(safeAppPath('/app/' + 'a'.repeat(600)), null);
});
