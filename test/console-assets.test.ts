/**
 * The console's stylesheet and script are real files served beside the pages,
 * and the Secure cookie flag follows the deployment's own URL.
 */
import { test } from 'node:test';
import type { DashboardDeps } from '../src/console/types.ts';
import assert from 'node:assert/strict';
import { handleDashboard } from '../src/console/router.ts';
import { fakeReq, fakeRes, linkedAsset, makeDeps, withAccount } from './dashboard-harness.ts';

const PAGES = [
  '/app',
  '/app/setup',
  '/app/runs',
  '/app/repositories',
  '/app/connections',
  '/app/triggers',
  '/app/usage',
  '/app/profile',
  '/app/alerts',
];

async function get(path: string, login?: string, deps?: DashboardDeps) {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, login ? { login } : {}), res, deps ?? makeDeps(await withAccount('acme')));
  return res;
}

test('assets: every page, signed in or not, links a stylesheet and a script that load without a session', async () => {
  const pages = [...(await Promise.all(PAGES.map((p) => get(p, 'acme')))), await get('/app')];
  for (const page of pages) {
    assert.equal(page.statusCode, 200);
    const css = await linkedAsset(page.body, 'css');
    const js = await linkedAsset(page.body, 'js');
    assert.equal(css.statusCode, 200);
    assert.match(String(css.headers['content-type']), /^text\/css/);
    assert.ok(css.body.includes('--accent'), 'the stylesheet carries the design tokens');
    assert.equal(js.statusCode, 200);
    assert.match(String(js.headers['content-type']), /^text\/javascript/);
  }
});

test('assets: the linked version is cached for good, any other is checked again', async () => {
  const page = await get('/app', 'acme');
  const linked = await linkedAsset(page.body, 'css');
  assert.match(String(linked.headers['cache-control']), /immutable/);
  const bare = await get('/app/assets/console.css');
  assert.equal(bare.statusCode, 200);
  assert.equal(bare.body, linked.body);
  assert.equal(bare.headers['cache-control'], 'no-cache');
});

test('assets: pages carry no inline style block and no inline program', async () => {
  for (const page of await Promise.all(PAGES.map((p) => get(p, 'acme')))) {
    assert.doesNotMatch(page.body, /<style\b/);
    // The only inline script left is a JSON data block, which never runs.
    for (const m of page.body.matchAll(/<script\b([^>]*)>/g)) {
      assert.ok(/\bsrc="/.test(m[1]!) || /type="application\/json"/.test(m[1]!), `inline script: ${m[0]}`);
    }
  }
});

test('assets: a saved repository value cannot close the data block it rides in', async () => {
  const tenant = await withAccount('acme');
  await tenant.setRepoSettings('acme/api', { accountLogin: 'acme', env: { X: '</script><script>alert(1)</script>' } });
  const page = await get('/app/repositories', 'acme', makeDeps(tenant, { install: { installed: true, repos: ['acme/api'], detail: '' } }));
  const block = /<script type="application\/json" id="qb-repos">([\s\S]*?)<\/script>/.exec(page.body);
  assert.ok(block, 'the settings ride in a data block');
  assert.ok(!block[1]!.includes('<'), 'no raw < inside it');
  assert.equal(JSON.parse(block[1]!).settings['acme/api'].env, 'X=</script><script>alert(1)</script>');
});

test('cookies: Secure follows the deployment URL, with no setting to forget', async () => {
  for (const [publicUrl, secure] of [
    ['https://q.example', true],
    ['http://localhost', false],
  ] as const) {
    const deps = makeDeps(await withAccount('acme'));
    deps.publicUrl = publicUrl;
    const res = await get('/auth/logout', undefined, deps);
    assert.equal(String(res.headers['set-cookie']).includes('; Secure'), secure, publicUrl);
  }
});
