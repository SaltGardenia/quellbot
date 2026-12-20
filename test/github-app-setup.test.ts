/**
 * First boot: creating the GitHub App from a manifest.
 *
 * The setup pages answer only while the server has no App, bind GitHub's
 * redirect to the browser that started the flow, and show the credentials
 * once without storing them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_EVENTS,
  APP_PERMISSIONS,
  type AppCredentials,
  appEnvVars,
  appGaps,
  appManifest,
  convertManifestCode,
  manifestPostUrl,
} from '../src/adapters/github/app-manifest.ts';
import { handleDashboard } from '../src/console/router.ts';
import type { DashboardDeps } from '../src/console/types.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { fakeReq, fakeRes, makeDeps, SECRET } from './dashboard-harness.ts';

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\nline2\n-----END RSA PRIVATE KEY-----\n';

const CREATED: AppCredentials = {
  id: 4242,
  slug: 'acme-quellbot',
  name: 'acme-quellbot',
  owner: 'acme',
  htmlUrl: 'https://github.com/apps/acme-quellbot',
  clientId: 'Iv1.abc',
  clientSecret: 'client-secret-value',
  webhookSecret: 'hook-secret-value',
  pem: PEM,
};

function deps(configured: boolean, convert: (code: string) => Promise<AppCredentials> = async () => CREATED): DashboardDeps {
  return { ...makeDeps(new TenantStore(SECRET)), publicUrl: 'https://quellbot.acme.dev', githubApp: { configured, convert } };
}

async function get(path: string, d: DashboardDeps, cookies?: string) {
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, cookies ? { extraCookies: cookies } : {}), res, d);
  return res;
}

/** The state the setup page handed this browser, as its cookie and in the GitHub URL. */
function stateFrom(res: Awaited<ReturnType<typeof get>>): string {
  const m = /qb_app_state=([^;]+)/.exec(String(res.headers['set-cookie']));
  assert.ok(m, 'the setup page sets a state cookie');
  return decodeURIComponent(m[1]!);
}

function manifestFrom(body: string): ReturnType<typeof appManifest> {
  const m = /name="manifest" value="([^"]+)"/.exec(body);
  assert.ok(m, 'the page carries the manifest');
  return JSON.parse(
    m[1]!
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
}

test('setup: with no App, the page posts a manifest built from PUBLIC_URL to GitHub', async () => {
  const res = await get('/setup/github-app', deps(false));
  assert.equal(res.statusCode, 200);
  const state = stateFrom(res);
  assert.ok(res.body.includes(`action="https://github.com/settings/apps/new?state=${state}"`));
  const manifest = manifestFrom(res.body);
  assert.equal(manifest.hook_attributes.url, 'https://quellbot.acme.dev/webhooks/github');
  assert.equal(manifest.redirect_url, 'https://quellbot.acme.dev/setup/github-app/callback');
  assert.deepEqual(manifest.callback_urls, ['https://quellbot.acme.dev/auth/github/callback']);
  assert.equal(manifest.public, false);
  assert.deepEqual(manifest.default_permissions, { ...APP_PERMISSIONS });
  assert.deepEqual(manifest.default_events, [...APP_EVENTS]);
  // The page's own CSP lets this one form reach github.com; no other page may.
  assert.match(String(res.headers['content-security-policy']), /form-action 'self' https:\/\/github\.com/);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('setup: an organisation owner posts to that organisation, and junk falls back to the personal account', async () => {
  const org = await get('/setup/github-app?org=acme&name=Acme%20bot', deps(false));
  assert.ok(org.body.includes('https://github.com/organizations/acme/settings/apps/new?state='));
  assert.equal(manifestFrom(org.body).name, 'Acme bot');
  const junk = await get(`/setup/github-app?org=${encodeURIComponent('../../evil')}`, deps(false));
  assert.ok(junk.body.includes('https://github.com/settings/apps/new?state='));
  assert.ok(!junk.body.includes('evil'));
});

test('setup: once an App is configured, both pages are gone and / goes to the console', async () => {
  const d = deps(true);
  assert.equal((await get('/setup/github-app', d)).statusCode, 404);
  assert.equal((await get('/setup/github-app/callback?code=abc&state=x', d, 'qb_app_state=x')).statusCode, 404);
  assert.equal((await get('/', d)).headers['location'], '/app');
  // A server wired without the setup at all never offers it either.
  assert.equal((await get('/setup/github-app', makeDeps(new TenantStore(SECRET)))).statusCode, 404);
});

test('setup: a fresh server sends / and the sign-in page to the App setup', async () => {
  const d = deps(false);
  assert.equal((await get('/', d)).headers['location'], '/setup/github-app');
  const signin = await get('/app', d);
  assert.ok(signin.body.includes('href="/setup/github-app"'));
});

test('setup: a callback this browser did not start is refused without exchanging the code', async () => {
  let calls = 0;
  const d = deps(false, async () => {
    calls++;
    return CREATED;
  });
  for (const cookie of [undefined, 'qb_app_state=other-state']) {
    const res = await get('/setup/github-app/callback?code=abc123&state=attacker-state', d, cookie);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(calls, 0);
});

test('setup: the matching callback exchanges the code and shows the credentials once, as env vars', async () => {
  const seen: string[] = [];
  const d = deps(false, async (code) => {
    seen.push(code);
    return CREATED;
  });
  const state = stateFrom(await get('/setup/github-app', d));
  const res = await get(`/setup/github-app/callback?code=abc123&state=${state}`, d, `qb_app_state=${state}`);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(seen, ['abc123']);
  for (const name of [
    'GITHUB_APP_ID=4242',
    'GITHUB_APP_SLUG=acme-quellbot',
    'GITHUB_APP_CLIENT_ID=Iv1.abc',
    'GITHUB_WEBHOOK_SECRET=hook-secret-value',
  ]) {
    assert.ok(res.body.includes(name), name);
  }
  assert.ok(
    res.body.includes('GITHUB_APP_PRIVATE_KEY=-----BEGIN RSA PRIVATE KEY-----\\nMIIBOgIBAAJBAK\\nline2\\n-----END RSA PRIVATE KEY-----'),
  );
  assert.ok(res.body.includes('fly secrets set'));
  assert.ok(res.body.includes('https://github.com/apps/acme-quellbot/installations/new'));
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.match(String(res.headers['set-cookie']), /qb_app_state=;.*Max-Age=0/);
});

test('setup: a failed exchange says so and offers a fresh start', async () => {
  const d = deps(false, async () => {
    throw new Error('GitHub answered 404');
  });
  const state = stateFrom(await get('/setup/github-app', d));
  const res = await get(`/setup/github-app/callback?code=abc123&state=${state}`, d, `qb_app_state=${state}`);
  assert.equal(res.statusCode, 502);
  assert.ok(res.body.includes('href="/setup/github-app"'));
});

test('manifest: never asks for workflows, and posts only to github.com', () => {
  const m = appManifest('https://q.example.com/', 'x');
  assert.equal('workflows' in m.default_permissions, false);
  assert.equal(m.default_permissions['members'], 'read', 'organisation members sign in by membership');
  assert.equal(m.url, 'https://q.example.com');
  assert.equal(manifestPostUrl('s t'), 'https://github.com/settings/apps/new?state=s%20t');
  assert.equal(manifestPostUrl('s', 'evil.com/x'), 'https://github.com/settings/apps/new?state=s');
});

test('convertManifestCode: exchanges the code at GitHub and keeps what an instance needs', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const fakeFetch = async (url: string, init: { method: string }) => {
    calls.push({ url, method: init.method });
    return new Response(
      JSON.stringify({
        id: 7,
        slug: 'me-quellbot',
        name: 'me-quellbot',
        owner: { login: 'me' },
        html_url: 'https://github.com/apps/me-quellbot',
        client_id: 'Iv1.x',
        client_secret: 'cs',
        webhook_secret: 'ws',
        pem: PEM,
      }),
      { status: 201 },
    );
  };
  const c = await convertManifestCode('code_123', fakeFetch);
  assert.deepEqual(calls, [{ url: 'https://api.github.com/app-manifests/code_123/conversions', method: 'POST' }]);
  assert.equal(c.id, 7);
  assert.equal(c.owner, 'me');
  assert.equal(c.webhookSecret, 'ws');

  await assert.rejects(convertManifestCode('../app', fakeFetch), /not a manifest code/);
  assert.equal(calls.length, 1, 'a malformed code never reaches GitHub');
  await assert.rejects(
    convertManifestCode('code', async () => new Response('gone', { status: 404 })),
    /404/,
  );
});

test('appEnvVars: folds the key onto one line and leaves out a missing webhook secret', () => {
  const vars = Object.fromEntries(appEnvVars({ ...CREATED, webhookSecret: null }));
  assert.equal(vars['GITHUB_WEBHOOK_SECRET'], undefined);
  assert.equal(vars['GITHUB_APP_PRIVATE_KEY']!.includes('\n'), false);
  assert.equal(vars['GITHUB_APP_PRIVATE_KEY']!.replace(/\\n/g, '\n'), PEM.trim());
});

test('appGaps: names the permissions and events a live App lacks', () => {
  const gaps = appGaps({ permissions: { contents: 'read', issues: 'write', pull_requests: 'admin' }, events: ['issues'] });
  assert.ok(gaps.permissions.includes('contents: write'));
  assert.ok(!gaps.permissions.some((p) => p.startsWith('issues') || p.startsWith('pull_requests')));
  assert.ok(gaps.events.includes('workflow_run'));
  assert.ok(!gaps.events.includes('issues'));
  assert.deepEqual(appGaps({ permissions: { ...APP_PERMISSIONS }, events: [...APP_EVENTS] }), { permissions: [], events: [] });
});
