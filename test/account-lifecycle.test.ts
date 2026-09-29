import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { handleDashboard, sessionLogin, sessionCookieValue } from '../src/server/dashboard.ts';
import { fakeReq, fakeRes, makeDeps, consented, SECRET } from './dashboard-harness.ts';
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
  assert.equal(sessionLogin(reqWithCookie(sessionCookieValue('octocat', SECRET, issued + 864e5)), SECRET, issued), null, 'a future issue time is rejected');
});

test('deleting an account clears its secrets, signs it out, and signing in again reactivates it', async () => {
  const tenant = consented('octocat');
  tenant.setAccountCredential('octocat', 'anthropic_api_key', 'sk-ant-secret-1234');
  tenant.setAccountFly('octocat', 'fo1_token', 'octocat-quellbot-sandbox', 'img');
  tenant.setRepoSettings('octocat/legacy', { accountLogin: 'octocat', env: { A: '1' } });
  tenant.setRepoCredential('octocat/legacy', 'anthropic_api_key', 'sk-ant-repo-9999');
  const deps = makeDeps(tenant);

  const wrong = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account/delete', { login: 'octocat', body: 'confirm=someone-else' }), wrong, deps);
  assert.equal(wrong.statusCode, 302);
  assert.match(String(wrong.headers['location']), /confirm_login/);
  assert.ok(tenant.accountCredentialInfo('octocat'), 'a mistyped confirmation changes nothing');

  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account/delete', { login: 'octocat', body: 'confirm=octocat' }), res, deps);
  assert.equal(res.statusCode, 302);
  assert.match(String(res.headers['location']), /logout\?deleted=1/);
  assert.equal(tenant.accountCredentialInfo('octocat'), null);
  assert.equal(tenant.accountFlyInfo('octocat'), null);
  assert.ok(tenant.isDeleted('octocat'));
  assert.equal(tenant.getAccount('octocat')?.email, undefined);
  const legacy = tenant.listRepoSettingsForAccount('octocat').find((r) => r.repo === 'octocat/legacy')?.settings;
  assert.equal(legacy?.credential, undefined, 'repo-scoped credential is gone');
  assert.equal(legacy?.env, undefined, 'repo-scoped env is gone');

  // Another browser's still-valid cookie is rejected everywhere at once.
  const other = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), other, deps);
  assert.ok(!other.body.includes('/app/api/credential'), 'a deleted account cannot use a second session');
  assert.match(other.body, /Sign in/, 'it lands on the sign-in page');

  assert.equal(tenant.reactivateAccount('octocat'), true);
  assert.ok(!tenant.isDeleted('octocat'));
  assert.equal(tenant.reactivateAccount('octocat'), false);
});

test('deleting an account is offered on Profile, not on Connections', async () => {
  const deps = makeDeps(consented('octocat'));

  const profile = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/profile', { login: 'octocat' }), profile, deps);
  assert.match(profile.body, /action="\/app\/api\/account\/delete"/, 'the form is on the page that owns the account');
  assert.match(profile.body, /name="confirm"/, 'still gated by typing the login');

  const conn = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), conn, deps);
  assert.ok(conn.body.includes('/app/api/credential'), 'Connections still renders');
  assert.ok(!conn.body.includes('/app/api/account/delete'), 'Connections no longer offers it');

  // The endpoint is unmoved, and a mistyped confirmation lands back on the page
  // the form is now on rather than the one it left.
  const wrong = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account/delete', { login: 'octocat', body: 'confirm=someone-else' }), wrong, deps);
  assert.equal(wrong.headers['location'], '/app/profile?err=confirm_login');

  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/api/account/delete', { login: 'octocat', body: 'confirm=octocat' }), res, deps);
  assert.match(String(res.headers['location']), /logout\?deleted=1/, 'the endpoint still deletes');
});

test('the deletion notice goes to the address the account held, before it is wiped', async () => {
  const tenant = consented('octocat');
  tenant.ensureAccount('octocat', 'oauth', { email: 'octo@example.com' });
  const seen: Array<{ login: string; email?: string }> = [];
  const deps = {
    ...makeDeps(tenant),
    onAccountDeleted: (login: string, o: { email?: string }) => { seen.push({ login, ...o }); },
  };

  await handleDashboard(fakeReq('POST', '/app/api/account/delete', { login: 'octocat', body: 'confirm=octocat' }), fakeRes(), deps);
  assert.deepEqual(seen, [{ login: 'octocat', email: 'octo@example.com' }]);
  assert.equal(tenant.getAccount('octocat')?.email, undefined, 'and the address is gone afterwards');
});

/**
 * The operator purge, which is a different thing from the in-app deletion above.
 * Deleting from Profile leaves the row behind with deleted_at set;
 * removing an account from the database outright leaves nothing to read. The
 * session cookie is self-contained and survives either, so both have to be
 * refused at the same gate.
 */
test('a session outlives a purged account, and must not let it back in', async () => {
  // A store hydrated from a database that no longer holds this account: the
  // rows were removed and the process restarted. The cookie in the browser is
  // still well inside its seven days.
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), res, makeDeps(tenant));

  assert.match(res.body, /Sign in/, 'it lands on the sign-in page');
  assert.ok(!res.body.includes('/app/api/credential'), 'and cannot reach the credential form');
});

test('a purged account is not resurrected by accepting the terms again', async () => {
  // The gate has to hold BEFORE the consent step, because accepting the terms
  // writes through ensureAccount. Letting the session past would recreate the
  // account with a fresh created_at and no sign-in, quietly undoing the purge.
  const tenant = new TenantStore(SECRET);
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/consent', { login: 'octocat', body: 'agree=yes' }), res, makeDeps(tenant));

  assert.equal(tenant.getAccount('octocat'), undefined, 'no account row was written');
  assert.ok(!tenant.acceptedTermsVersion('octocat'), 'and no consent was recorded for it');
});

test('a live account is untouched by that gate', async () => {
  // The guard rejects on absence, not on anything it happens to read, so the
  // ordinary signed-in case has to keep working.
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', '/app/connections', { login: 'octocat' }), res, makeDeps(consented('octocat')));

  assert.ok(res.body.includes('/app/api/credential'), 'the signed-in page still renders');
  assert.doesNotMatch(res.body, /Sign in to quellbot/);
});
