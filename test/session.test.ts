import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { handleDashboard } from '../src/console/router.ts';
import { sessionLogin, sessionCookieValue } from '../src/console/session.ts';
import { fakeReq, fakeRes, makeDeps, withAccount, SECRET, type TestRes } from './dashboard-harness.ts';
import { TenantStore } from '../src/tenant/store.ts';

function reqWithCookie(value: string): IncomingMessage {
  return { headers: { cookie: `qb_session=${value}` } } as unknown as IncomingMessage;
}

test('a session stops working after seven days even though the secret never rotates', () => {
  const issued = Date.now() - 6 * 864e5;
  const c = sessionCookieValue('octocat', SECRET, issued);
  assert.equal(sessionLogin(reqWithCookie(c), SECRET), 'octocat');
  assert.equal(sessionLogin(reqWithCookie(c), SECRET, issued + 8 * 864e5), null);
  assert.equal(sessionLogin(reqWithCookie('octocat.notamac'), SECRET), null);
  assert.equal(
    sessionLogin(reqWithCookie(sessionCookieValue('octocat', SECRET, issued + 864e5)), SECRET, issued),
    null,
    'a future issue time is rejected',
  );
});

/**
 * An account removed from the database outright leaves nothing to read, but
 * the session cookie is self-contained and outlives it. The session has to be
 * refused, or the first handler that writes through ensureAccount would bring
 * the account back with no sign-in at all.
 */
test('a session outlives a removed account, and must not let it back in', async () => {
  // A store hydrated from a database that no longer holds this account: the
  // rows were removed and the process restarted. The cookie in the browser is
  // still well inside its seven days.
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), res, makeDeps(tenant));

  assert.match(res.body, /Sign in/, 'it lands on the sign-in page');
  assert.ok(!res.body.includes('/app/api/credential'), 'and cannot reach the credential form');
});

test('a removed account is not recreated by a settings form', async () => {
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/triggers', { login: 'octocat', body: 'slugOn=on' }), res, makeDeps(tenant));

  assert.equal(tenant.getAccount('octocat'), undefined, 'no account row was written');
});

test('a live account is untouched by that gate', async () => {
  // The guard rejects on absence, not on anything it happens to read, so the
  // ordinary signed-in case has to keep working.
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), res, makeDeps(withAccount('octocat')));

  assert.ok(res.body.includes('/app/api/credential'), 'the signed-in page still renders');
  assert.doesNotMatch(res.body, /Sign in to quellbot/);
});

/**
 * Drive the GitHub OAuth callback with GitHub's side answered locally: the
 * token exchange, the user, and the address list.
 */
async function signIn(tenant: TenantStore, login: string, extraCookies = ''): Promise<TestRes> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/login/oauth/access_token')) return Response.json({ access_token: 'gho_test' });
    if (u.endsWith('/user')) return Response.json({ login, email: null });
    return Response.json([]);
  }) as typeof fetch;
  try {
    const res = fakeRes();
    const cookies = ['qb_state=s1', extraCookies].filter(Boolean).join('; ');
    await handleDashboard(fakeReq('GET', '/auth/github/callback?code=c1&state=s1', { extraCookies: cookies }), res, makeDeps(tenant));
    return res;
  } finally {
    globalThis.fetch = orig;
  }
}

test('sign-in: a brand-new account lands on the guided setup, a returning one on the overview', async () => {
  const tenant = new TenantStore(SECRET);
  const first = await signIn(tenant, 'fresh');
  assert.equal(first.statusCode, 302);
  assert.equal(first.headers['location'], '/app/setup');
  assert.ok(tenant.getAccount('fresh'), 'signing in creates the account');
  assert.ok(JSON.stringify(first.headers['set-cookie']).includes('qb_session='), 'and starts a session');

  const again = await signIn(tenant, 'fresh');
  assert.equal(again.headers['location'], '/app');
});

test('sign-in: a page the visitor was headed to wins, and is honored once', async () => {
  const deep = '/app/runs?filter=fixes';
  const res = await signIn(new TenantStore(SECRET), 'newcomer', `qb_next=${encodeURIComponent(deep)}`);
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], deep);
  assert.ok(JSON.stringify(res.headers['set-cookie']).includes('qb_next=;'), 'the destination cookie is cleared');
});
