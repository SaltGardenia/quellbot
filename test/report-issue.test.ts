/**
 * Where a console user goes with a problem: the project's GitHub Issues.
 *
 * Every console page has to keep one route to it, the profile page included,
 * and the link has to follow the one repository setting so a team running a
 * fork can point it at their own tracker.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/console/router.ts';
import type { DashboardDeps } from '../src/console/types.ts';
import { DEFAULT_REPO_URL, issuesUrl, repoUrlFrom } from '../src/config/project.ts';
import { fakeReq, fakeRes, makeDeps, withAccount } from './dashboard-harness.ts';

const LOGIN = 'octocat';
const PAGES = [
  '/app',
  '/app/setup',
  '/app/runs',
  '/app/repositories',
  '/app/usage',
  '/app/connections',
  '/app/triggers',
  '/app/alerts',
  '/app/profile',
];

async function page(deps: DashboardDeps, path: string): Promise<string> {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: LOGIN }), res, deps);
  assert.equal(res.statusCode, 200, `${path} renders`);
  return res.body;
}

test('report an issue: every console page links to the project issue tracker', async () => {
  const deps = makeDeps(await withAccount(LOGIN));
  for (const path of PAGES) {
    const html = await page(deps, path);
    assert.ok(html.includes(`href="${DEFAULT_REPO_URL}/issues"`), `${path} links to GitHub Issues`);
    assert.match(html, /Report an issue/);
  }
});

test('report an issue: the link follows the configured repository', async () => {
  const configured = 'https://github.com/acme/quellbot-fork';
  const deps = { ...makeDeps(await withAccount(LOGIN)), repoUrl: configured };
  for (const path of PAGES) {
    const html = await page(deps, path);
    assert.ok(html.includes(`href="${configured}/issues"`), `${path} links to the configured tracker`);
    assert.ok(!html.includes(`${DEFAULT_REPO_URL}/issues`), `${path} does not still point upstream`);
  }
});

test('report an issue: QUELLBOT_REPO_URL sets the repository, with the upstream project as the default', () => {
  assert.equal(repoUrlFrom({}), DEFAULT_REPO_URL);
  assert.equal(repoUrlFrom({ QUELLBOT_REPO_URL: '   ' }), DEFAULT_REPO_URL);
  assert.equal(repoUrlFrom({ QUELLBOT_REPO_URL: 'https://github.com/acme/qb/' }), 'https://github.com/acme/qb');
  assert.equal(issuesUrl('https://github.com/acme/qb'), 'https://github.com/acme/qb/issues');
});

test('the profile page shows who is signed in and the way out, and nothing else to act on', async () => {
  const html = await page(makeDeps(await withAccount(LOGIN)), '/app/profile');
  assert.ok(html.includes(`@${LOGIN}`), 'it names the signed-in user');
  assert.match(html, /href="\/auth\/logout"/, 'it offers sign-out');
  assert.doesNotMatch(html, /Delete (my )?account/i, 'there is no in-app account deletion');
});

test('the removed hosted-service routes are gone, and posting to them changes nothing', async () => {
  const tenant = await withAccount(LOGIN);
  await tenant.setAccountCredential(LOGIN, 'anthropic_api_key', 'sk-ant-secret-1234');
  const deps = makeDeps(tenant);
  for (const path of ['/app/api/account/delete', '/app/api/feedback']) {
    const res = fakeRes();
    await handleDashboard(fakeReq('POST', path, { login: LOGIN, body: `confirm=${LOGIN}` }), res, deps);
    assert.equal(res.statusCode, 302, `${path} is not a route`);
    assert.equal(res.headers['location'], '/app');
  }
  assert.ok(tenant.accountCredentialInfo(LOGIN), 'the account and its credential are untouched');

  // A fresh account with nothing connected: the old consent handler sent it to
  // the guided setup, so landing on /app shows the route is really gone.
  const fresh = makeDeps(await withAccount('newcomer'));
  const res = fakeRes();
  await handleDashboard(fakeReq('POST', '/app/consent', { login: 'newcomer', body: 'agree=yes' }), res, fresh);
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers['location'], '/app', '/app/consent is not a route');
});
