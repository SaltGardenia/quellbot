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
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleDashboard, safeAppPath, type DashboardDeps, type InstallStatus } from '../src/server/dashboard.ts';
import { setSecurityHeaders } from '../src/server/headers.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { signCookie } from '../src/shared/crypto.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';

const SECRET = 'test-session-secret';

function fakeReq(method: string, path: string, opts: { login?: string; body?: string; extraCookies?: string } = {}): IncomingMessage {
  const jar: string[] = [];
  if (opts.login) jar.push(`qb_session=${signCookie(opts.login, SECRET)}`);
  if (opts.extraCookies) jar.push(opts.extraCookies);
  const body = opts.body ?? '';
  async function* gen(): AsyncGenerator<Buffer> {
    if (body) yield Buffer.from(body, 'utf8');
  }
  const req = gen() as unknown as IncomingMessage & { url: string; method: string; headers: Record<string, string> };
  req.url = path;
  req.method = method;
  req.headers = {
    ...(jar.length ? { cookie: jar.join('; ') } : {}),
    origin: 'http://localhost',
    'content-type': 'application/x-www-form-urlencoded',
  };
  return req;
}

type TestRes = ServerResponse & { statusCode: number; body: string; headers: Record<string, unknown> };

function fakeRes(): TestRes {
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, unknown>,
    headersSent: false,
    setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(headers ?? {})) this.headers[k.toLowerCase()] = v;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string) { if (chunk) this.body += chunk; return this; },
  };
  return res as unknown as TestRes;
}

const BILLING: NonNullable<DashboardDeps['billing']> = {
  proLabel: '$29/mo',
  yearlyLabel: '$290/yr',
  startCheckout: async (_login, period) => `https://test.checkout.dodopayments.com/session/cks_${period}`,
  portalLink: async () => null,
};

function makeDeps(tenant: TenantStore, billing?: DashboardDeps['billing']): DashboardDeps {
  return {
    tenant,
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    adminLogins: new Set<string>(),
    openSignup: true,
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => ({ installed: true, repos: [], detail: '' }),
    listModels: async () => [],
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'TEST-CODE', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: false }),
    // Unused on these code paths; present to satisfy the type.
    mailer: { configured: false } as unknown as DashboardDeps['mailer'],
    data: {} as unknown as DashboardDeps['data'],
    alerts: {} as unknown as DashboardDeps['alerts'],
    ...(billing ? { billing } : {}),
  };
}

function consented(login: string): TenantStore {
  const tenant = new TenantStore(SECRET);
  tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
  return tenant;
}

test('buy: a signed-in GET on /app/billing/checkout hands straight off to Dodo', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=yearly', { login: 'buyer' }), res, makeDeps(consented('buyer'), BILLING));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], 'https://test.checkout.dodopayments.com/session/cks_yearly');
});

test('buy: a tampered period buys monthly, never a product that does not exist', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=weekly', { login: 'buyer' }), res, makeDeps(consented('buyer'), BILLING));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], 'https://test.checkout.dodopayments.com/session/cks_monthly');
});

test('buy: the portal link before anyone has paid explains itself instead of erroring', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/portal', { login: 'buyer' }), res, makeDeps(consented('buyer'), BILLING));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing?err=no_subscription');
});

test('buy: a provider outage bounces back to billing with an error, not a blank page', async () => {
  const res = fakeRes();
  const down: NonNullable<DashboardDeps['billing']> = { ...BILLING, startCheckout: async () => { throw new Error('dodo down'); } };
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=monthly', { login: 'buyer' }), res, makeDeps(consented('buyer'), down));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing?err=billing_unavailable');
});

test('buy: signed out, the sign-in button carries the checkout destination', async () => {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/billing/checkout?period=monthly'), res, makeDeps(new TenantStore(SECRET), BILLING));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes(`/auth/github?next=${encodeURIComponent('/app/billing/checkout?period=monthly')}`));
  // The page says where sign-in leads, so the extra step reads as buying.
  assert.ok(res.body.includes('checkout'));
});

test('buy: /auth/github keeps a console-local next and drops an off-site one', async () => {
  const deps = makeDeps(new TenantStore(SECRET), BILLING);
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
  await handleDashboard(req, res, makeDeps(tenant, BILLING));
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app/billing/checkout?period=monthly');
  // The destination is honored once: the cookie is cleared with the redirect.
  assert.ok(JSON.stringify(res.headers['set-cookie']).includes('qb_next=;'));
});

test('csp: the form-action allow-list names the Dodo checkout hosts', () => {
  const res = fakeRes();
  setSecurityHeaders(res, true);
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
