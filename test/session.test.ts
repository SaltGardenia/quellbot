import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { handleDashboard } from '../src/console/router.ts';
import { sessionLogin, sessionCookieValue } from '../src/console/session.ts';
import { fakeReq, fakeRes, makeDeps, SECRET, type TestRes } from './dashboard-harness.ts';
import { TenantStore } from '../src/tenant/store.ts';
import type { InstallationAccount } from '../src/ports/index.ts';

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

const ACME = { login: 'acme', type: 'Organization' as const, installationId: 5 };

/**
 * A session names a person. Whether they may manage anything is asked on
 * every request, so someone who left the organisation (or whose account the
 * instance stopped serving) is turned away while their cookie is still valid.
 */
test('a session for someone who manages no account gets the no-access page, not the console', async () => {
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), res, makeDeps(tenant, { accounts: () => [] }));

  assert.equal(res.statusCode, 403);
  assert.match(res.body, /No access to this quellbot/);
  assert.ok(!res.body.includes('/app/api/credential'), 'and cannot reach the credential form');
});

test('a settings form from someone who manages no account writes nothing', async () => {
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/triggers', { login: 'octocat', body: 'slugOn=on' }),
    res,
    makeDeps(tenant, { accounts: () => [] }),
  );

  assert.equal(res.statusCode, 403);
  assert.equal(tenant.getAccount('octocat'), undefined, 'no account row was written');
});

test('a member of an organisation changes the organisation settings, not a copy of their own', async () => {
  const tenant = new TenantStore(SECRET);
  const deps = makeDeps(tenant, { accounts: () => [ACME] });
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/triggers', { login: 'alice', body: 'slugOn=on&slugs=go%3A' }), res, deps);

  assert.equal(res.statusCode, 302);
  assert.deepEqual(tenant.getAccountTriggers('acme').slugs, ['go:']);
  assert.equal(tenant.getAccount('alice'), undefined, 'the person has no settings of their own');

  // A second member sees and edits the same settings.
  const page = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/triggers', { login: 'bob' }), page, deps);
  assert.match(page.body, /go:/);
});

test('someone who manages two accounts picks one; a forged choice falls back to their own', async () => {
  const tenant = new TenantStore(SECRET);
  const deps = makeDeps(tenant, { accounts: (u) => [{ login: u, type: 'User' }, ACME] });

  const chosen = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account', { login: 'alice', body: 'account=ACME' }), chosen, deps);
  assert.match(JSON.stringify(chosen.headers['set-cookie']), /qb_account=acme/);

  const refused = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account', { login: 'alice', body: 'account=evil' }), refused, deps);
  assert.equal(refused.headers['set-cookie'], undefined, 'an account they may not manage is never chosen');

  const asAcme = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/triggers', { login: 'alice', body: 'slugOn=on&slugs=org%3A', extraCookies: 'qb_account=acme' }),
    asAcme,
    deps,
  );
  const forged = fakeRes();
  await handleDashboard(
    fakeReq('POST', '/app/api/triggers', { login: 'alice', body: 'slugOn=on&slugs=mine%3A', extraCookies: 'qb_account=evil' }),
    forged,
    deps,
  );
  assert.deepEqual(tenant.getAccountTriggers('acme').slugs, ['org:']);
  assert.deepEqual(tenant.getAccountTriggers('alice').slugs, ['mine:']);
  assert.deepEqual(tenant.getAccountTriggers('evil').slugs, ['quell:', 'build:', 'fix:'], 'nothing was written for the forged account');

  const page = fakeRes();
  await handleDashboard(fakeReq('GET', '/app', { login: 'alice', extraCookies: 'qb_account=acme' }), page, deps);
  assert.match(page.body, /action="\/app\/api\/account"/, 'the rail offers the switch');
  assert.match(page.body, /as @alice/, 'and says who is signed in');
});

/**
 * Drive the GitHub OAuth callback with GitHub's side answered locally: the
 * token exchange, the user, and the address list.
 */
async function signIn(
  tenant: TenantStore,
  login: string,
  extraCookies = '',
  o: { accounts?: (user: string) => InstallationAccount[]; email?: string } = {},
): Promise<TestRes> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes('/login/oauth/access_token')) return Response.json({ access_token: 'gho_test' });
    if (u.endsWith('/user')) return Response.json({ login, email: null });
    if (u.endsWith('/user/emails') && o.email) return Response.json([{ email: o.email, primary: true, verified: true }]);
    return Response.json([]);
  }) as typeof fetch;
  try {
    const res = fakeRes();
    const cookies = ['qb_state=s1', extraCookies].filter(Boolean).join('; ');
    const deps = makeDeps(tenant, o.accounts ? { accounts: o.accounts } : {});
    await handleDashboard(fakeReq('GET', '/auth/github/callback?code=c1&state=s1', { extraCookies: cookies }), res, deps);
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
  assert.ok(tenant.getAccount('fresh'), 'the account they manage now exists');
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

test('sign-in: someone who belongs to no served account is told so and gets no session', async () => {
  const tenant = new TenantStore(SECRET);
  const res = await signIn(tenant, 'stranger', '', { accounts: () => [] });
  assert.equal(res.statusCode, 403);
  assert.match(res.body, /@stranger/);
  assert.match(res.body, /ALLOWED_OWNERS/);
  assert.equal(res.headers['set-cookie'], undefined, 'no session cookie');
  assert.equal(tenant.getAccount('stranger'), undefined);
});

test('sign-in: alert mail goes to a personal account owner, never to an organisation member', async () => {
  const tenant = new TenantStore(SECRET);
  await signIn(tenant, 'alice', '', { accounts: (u) => [{ login: u, type: 'User' }, ACME], email: 'alice@example.com' });
  assert.equal(tenant.getAccount('alice')?.email, 'alice@example.com');

  await signIn(tenant, 'bob', '', { accounts: () => [ACME], email: 'bob@example.com' });
  assert.ok(tenant.getAccount('acme'), 'the organisation account exists');
  assert.equal(tenant.getAccount('acme')?.email, undefined);
});
