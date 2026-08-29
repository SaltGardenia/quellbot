import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { handleDashboard, sessionLogin, sessionCookieValue } from '../src/server/dashboard.ts';
import { fakeReq, fakeRes, makeDeps, consented, SECRET } from './dashboard-harness.ts';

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
  assert.ok(!other.body.includes('id="delete-account"'), 'a deleted account cannot use a second session');
  assert.match(other.body, /Sign in/, 'it lands on the sign-in page');

  assert.equal(tenant.reactivateAccount('octocat'), true);
  assert.ok(!tenant.isDeleted('octocat'));
  assert.equal(tenant.reactivateAccount('octocat'), false);
});
