/**
 * Who can reach the operator console.
 *
 * This is the security test for the feature: /app/admin reads every tenant's
 * runs, spend and account state, so the only thing standing between a customer
 * and another customer's data is the check at these two routes. Both admin
 * sources are exercised (the deployment allowlist and the durable
 * accounts.role), because either one alone is enough to be an operator and a
 * regression in either is a leak.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/server/dashboard.ts';
import { AdminData } from '../src/server/admin-data.ts';
import { consented, emptyAdminStore, fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';
import type { TenantStore } from '../src/tenant/store.ts';
import { encodeRunCursor } from '../src/domain/admin.ts';

const ADMIN_PATHS = ['/app/admin', '/app/admin/runs', '/app/admin/accounts', '/app/admin/accounts/someone'];

function deps(tenant: TenantStore, adminLogins: string[] = []) {
  return makeDeps(tenant, { adminLogins, admin: new AdminData(emptyAdminStore(), tenant) });
}

async function get(path: string, tenant: TenantStore, adminLogins: string[], login: string) {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login }), res, deps(tenant, adminLogins));
  return res;
}

for (const path of ADMIN_PATHS) {
  test(`admin: ${path} is refused to an ordinary account`, async () => {
    const tenant = consented('nina');
    const res = await get(path, tenant, [], 'nina');
    assert.equal(res.statusCode, 302);
    // Back to their own console, not a 403: a 403 would confirm the page is
    // there and worth probing.
    assert.equal(res.headers['location'], '/app');
    assert.equal(res.body, '');
  });

  test(`admin: ${path} opens for a login on the deployment allowlist`, async () => {
    const tenant = consented('nina');
    const res = await get(path, tenant, ['nina'], 'nina');
    assert.equal(res.statusCode, 200);
  });

  test(`admin: ${path} opens for an account whose stored role is admin`, async () => {
    const tenant = consented('nina');
    tenant.setRole('nina', 'admin');
    // Empty allowlist on purpose: the durable role has to carry it alone.
    const res = await get(path, tenant, [], 'nina');
    assert.equal(res.statusCode, 200);
  });

  test(`admin: ${path} does not exist when the deployment has no operator console`, async () => {
    const tenant = consented('nina');
    const res = fakeRes();
    // Even for an operator: with no admin surface configured the path is not a
    // page, so it redirects rather than answering 200 with an excuse.
    await handleDashboard(fakeReq('GET', path, { login: 'nina' }), res, makeDeps(tenant, { adminLogins: ['nina'] }));
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers['location'], '/app');
  });

  test(`admin: ${path} is refused to a signed-out visitor`, async () => {
    const tenant = consented('nina');
    const res = fakeRes();
    await handleDashboard(fakeReq('GET', path), res, deps(tenant, ['nina']));
    // The sign-in page, never the operator view.
    assert.equal(res.statusCode, 200);
    assert.doesNotMatch(res.body, /Pulse/);
    assert.match(res.body, /Sign in|Continue with GitHub/i);
  });
}

test('admin: the allowlist is matched case-insensitively', async () => {
  const tenant = consented('Nina');
  const res = await get('/app/admin', tenant, ['NINA'], 'Nina');
  assert.equal(res.statusCode, 200);
});

test('admin: the rail offers the operator link only to an operator', async () => {
  const tenant = consented('nina');
  const asUser = await get('/app', tenant, [], 'nina');
  assert.doesNotMatch(asUser.body, /href="\/app\/admin"/);

  const asAdmin = await get('/app', tenant, ['nina'], 'nina');
  assert.match(asAdmin.body, /href="\/app\/admin"/);
});

test('admin: an unknown path under /app/admin does not fall through to another view', async () => {
  const tenant = consented('nina');
  const res = await get('/app/admin/nonsense', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 302);
  // Back to the operator console, not to the customer one: they are an operator
  // and the page they asked for simply is not there.
  assert.equal(res.headers['location'], '/app/admin');
});

test('admin: a login that never existed reads as missing, not as an error', async () => {
  const tenant = consented('nina');
  const res = await get('/app/admin/accounts/ghost', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /No such account/);
});

test('admin: a hostile login in the path cannot inject markup', async () => {
  const tenant = consented('nina');
  const evil = encodeURIComponent('<script>alert(1)</script>');
  const res = await get(`/app/admin/accounts/${evil}`, tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /<script>alert\(1\)/);
  // And prove it was rendered-and-escaped rather than merely absent: the login
  // reaches the topbar subtitle whether or not the account exists.
  assert.match(res.body, /&lt;script&gt;alert\(1\)/);
});

test('admin: a malformed cursor renders page one, not a phantom page further in', async () => {
  const tenant = consented('nina');
  const res = await get('/app/admin/runs?before=garbage', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  // The query ignored it, so the page must not present itself as having come
  // from somewhere: no Newer link back to a position that was never visited,
  // and the junk value never reaches a link.
  assert.doesNotMatch(res.body, /&larr; Newer/);
  assert.doesNotMatch(res.body, /garbage/);
});

test('admin: a cursor that decoded is offered a way back', async () => {
  const tenant = consented('nina');
  const cursor = encodeURIComponent(encodeRunCursor({ createdAt: new Date('2026-09-01T00:00:00Z'), id: 'x' }));
  const res = await get(`/app/admin/runs?before=${cursor}`, tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /&larr; Newer/);
});

test('admin: a malformed percent-escape in the path redirects rather than throwing', async () => {
  const tenant = consented('nina');
  // decodeURIComponent throws URIError on a lone '%'. An operator typing a URL
  // badly must land back on the list, not on a 500.
  const res = await get('/app/admin/accounts/%', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/admin/accounts');
});

test('admin: an unoffered page size falls back to the default', async () => {
  const tenant = consented('nina');
  const res = await get('/app/admin/accounts?per=99999', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  // The 25 chip is the selected one, so the absurd size was refused rather than
  // honoured into a ten-thousand-row render.
  assert.match(res.body, /class="chip xs on"[^>]*>25</);
});

test('admin: a deployment with no mailer still offers a way to reach support', async () => {
  const tenant = consented('nina');
  const res = fakeRes();
  // makeDeps configures no sendFeedback, which is a real configuration (local,
  // CI, a deployment with no Resend key). Removing the billing card must not
  // leave that console with no support route at all.
  await handleDashboard(fakeReq('GET', '/app/billing', { login: 'nina' }), res, deps(tenant, []));
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /mailto:support@quellbot\.dev/);
});

test('admin: the billing page no longer carries a second feedback door', async () => {
  const tenant = consented('nina');
  const res = fakeRes();
  // A deployment with a mailer, so the floating widget actually renders: the
  // point is that it is the ONE way in, not that neither exists.
  const withMailer = { ...deps(tenant, []), sendFeedback: async () => ({ ok: true }) };
  await handleDashboard(fakeReq('GET', '/app/billing', { login: 'nina' }), res, withMailer);
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /Support &amp; feedback/);
  assert.match(res.body, /id="fbopen"/);
});

test('admin: an account row is a row, and the way into it is a real link', async () => {
  const tenant = consented('nina');
  tenant.ensureAccount('someone');
  const res = await get('/app/admin/accounts', tenant, ['nina'], 'nina');
  assert.equal(res.statusCode, 200);
  // role="row" on an anchor replaces its native link role, so a screen reader
  // hears a focusable row that never says it navigates. The row is a row and
  // the login is an anchor; the stretched pseudo-element does the rest.
  assert.doesNotMatch(res.body, /<a[^>]*role="row"/);
  assert.match(res.body, /<div role="row" class="admrow">/);
  assert.match(res.body, /<a class="rowlink" href="\/app\/admin\/accounts\/someone">/);
  // And the sort control stays operable, with the sort state on the header.
  assert.match(res.body, /role="columnheader"[^>]*aria-sort="descending"/);
});
