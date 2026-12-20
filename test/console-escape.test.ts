/**
 * Every console page renders hostile stored values as text.
 *
 * Repository names, run titles, model ids, statuses, event messages, policy
 * reasons, alert text, saved settings and query strings all reach the console
 * from somewhere the owner does not fully control: GitHub, the agent, an older
 * build that saved free text. This seeds each of them with markup, a quote
 * that would close an attribute, and a `javascript:` URL, renders every page,
 * and checks that none of it comes through as live HTML.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { MemoryAlertStore } from '../src/adapters/memory/store.ts';
import { handleDashboard } from '../src/console/router.ts';
import { escapeHtml } from '../src/console/format.ts';
import { minimalPage } from '../src/console/layout.ts';
import { noAccessPage, signinPage } from '../src/console/views/signin.ts';
import { githubAppCreatedPage, githubAppProblemPage, githubAppSetupPage } from '../src/console/views/github-app.ts';
import type { RunStatus } from '../src/domain/types.ts';
import { install, seedRun, world, type World } from './console-world.ts';
import { fakeReq, fakeRes, makeDeps } from './dashboard-harness.ts';

const XSS = '<script>alert(1)</script>';
const DQ = 'x" onmouseover="alert(2)';
const SQ = "x' onmouseover='alert(3)";
const JS_URL = 'javascript:alert(4)';
/** Markup and both quote breakouts in one value. */
const HOSTILE = `${XSS}${DQ}${SQ}`;
const EVIL_REPO = `acme/${HOSTILE}`;
const JS_REPO = 'javascript:alert(5)/x';
const EVIL_MODEL = `claude-${HOSTILE}`;

/**
 * Fail if the page carries any hostile value as live markup. The repo data
 * block is JSON inside a non-executing script tag, where a quote is escaped
 * as `\"`, so the quote checks look outside it; `<` is escaped everywhere.
 */
function assertInert(html: string, page: string): void {
  assert.ok(!html.includes(XSS), `${page}: a script tag came through raw`);
  assert.ok(!html.toLowerCase().includes('<script>'), `${page}: an inline script tag came through`);
  const outside = html.replace(/<script type="application\/json"[^>]*>[\s\S]*?<\/script>/g, '');
  assert.ok(!outside.includes(`" onmouseover="`), `${page}: a double quote closed an attribute`);
  assert.ok(!outside.includes(`' onmouseover='`), `${page}: a single quote closed an attribute`);
  assert.doesNotMatch(html, /(href|src|action|formaction)\s*=\s*["']?\s*javascript:/i, `${page}: a javascript: URL became a link`);
}

/** The page shows the hostile text, so the check above was not vacuous. */
function assertShown(html: string, page: string): void {
  assert.ok(html.includes(escapeHtml(XSS)), `${page}: the hostile value was not rendered at all`);
}

async function hostileWorld(): Promise<{ w: World; runId: string; activityId: string }> {
  const w = world();
  await install(w, 'acme', 1, { 10: EVIL_REPO, 11: JS_REPO });
  await w.tenant.ensureAccount('acme', { email: `${HOSTILE}@example.com` });

  // A finished fix run, then a blocked one carrying every field the run page prints.
  await seedRun(w, { installationId: 1, repoId: 10, issue: 1, title: HOSTILE, model: EVIL_MODEL, costCents: 25 });
  await seedRun(w, { installationId: 1, repoId: 11, issue: 2, title: HOSTILE, model: EVIL_MODEL, costCents: 5 });
  const created = await w.store.insertRunIfNoActive({
    installationId: 1n,
    repoId: 10n,
    issueNumber: 3,
    triggerEventId: 'te_3',
    baseBranch: HOSTILE,
    model: EVIL_MODEL,
    budgetCents: 100,
    timeoutS: 600,
  });
  assert.equal(created.kind, 'created');
  const runId = created.kind === 'created' ? created.run.id : '';
  for (const to of ['preparing', 'running', 'policy_check'] as RunStatus[]) await w.store.transitionRun(runId, to, {});
  await w.store.appendEvent(runId, HOSTILE, { message: HOSTILE });
  await w.store.appendEvent(runId, 'state_change', { from: HOSTILE, to: HOSTILE });
  await w.store.transitionRun(runId, 'policy_blocked', {
    errorCode: HOSTILE,
    branchName: HOSTILE,
    policyVerdict: { pass: false, reasons: [HOSTILE, { rule: HOSTILE, path: HOSTILE }] },
    report: { summary: HOSTILE, changedFiles: [HOSTILE] },
  } as never);

  // A review whose kind, note, model and link are all hostile.
  await w.activity.record({
    account: 'acme',
    repo: EVIL_REPO,
    kind: HOSTILE as never,
    ref: HOSTILE,
    costCents: 1,
    model: EVIL_MODEL,
    note: HOSTILE,
    url: JS_URL,
  });
  const [activity] = await w.activity.list('acme');

  // Settings an older build could have saved as free text.
  await w.tenant.setAccountModel('acme', EVIL_MODEL);
  await w.tenant.setCodexDefaults('acme', HOSTILE, HOSTILE);
  await w.tenant.setAccountTriggers('acme', { slugOn: true, slugs: [HOSTILE], autoBuild: false, labelingOn: false });
  await w.tenant.setAccountCredential('acme', 'anthropic_api_key', `sk-ant-${HOSTILE}`);
  await w.tenant.setCodexCredential('acme', HOSTILE, `sk-${HOSTILE}`);
  await w.tenant.setAccountFly('acme', `FlyV1 ${HOSTILE}`, HOSTILE, HOSTILE);
  await w.tenant.setRepoSettings(EVIL_REPO, {
    accountLogin: 'acme',
    model: EVIL_MODEL,
    codexModel: HOSTILE,
    effort: HOSTILE,
    trigger: { slugs: [HOSTILE] },
    env: { A: HOSTILE },
  });
  return { w, runId, activityId: activity!.id };
}

async function render(w: World, path: string): Promise<string> {
  const deps = makeDeps(w.tenant, { install: { installed: true, repos: [EVIL_REPO, JS_REPO], detail: HOSTILE } });
  deps.data = w.data;
  const alerts = new MemoryAlertStore(w.clock);
  await alerts.raise({ account: 'acme', type: HOSTILE as never, message: HOSTILE, repo: EVIL_REPO });
  deps.alerts = alerts;
  deps.listModels = async () => ({ models: [{ id: HOSTILE, name: HOSTILE }], source: 'account' });
  deps.listCodexModels = async () => [{ id: HOSTILE, name: HOSTILE }];
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', path, { login: 'acme' }) as IncomingMessage, res, deps);
  assert.equal(res.statusCode, 200, `${path} rendered`);
  return res.body;
}

test('every console page renders hostile repo names, titles, models and codes as text', async () => {
  const { w, runId, activityId } = await hostileWorld();
  const q = encodeURIComponent(HOSTILE);
  const pages = [
    '/app',
    '/app/runs',
    `/app/runs?q=${q}`,
    `/app/runs?repo=${encodeURIComponent(EVIL_REPO)}`,
    `/app/run/${runId}`,
    `/app/run/${activityId}`,
    `/app/repositories?repo=bad&msg=${q}`,
    `/app/connections?lane=bad&msg=${q}`,
    `/app/connections?claude=bad&msg=${q}`,
    '/app/triggers',
    `/app/usage?fly=partial&msg=${q}`,
    '/app/profile',
    '/app/alerts',
    '/app/setup',
  ];
  for (const path of pages) {
    const html = await render(w, path);
    assertInert(html, path);
    assertShown(html, path);
  }
});

test('a javascript: link stored on a run never becomes an href', async () => {
  const { w, activityId } = await hostileWorld();
  const html = await render(w, `/app/run/${activityId}`);
  assert.ok(!html.includes(JS_URL), 'the stored javascript: URL is dropped, not printed');
  assert.match(html, /No link was recorded/);
});

test('the pages outside the signed-in console escape what they print', () => {
  const deps = makeDeps(world().tenant);
  const theme = 'dark' as const;
  const app = {
    id: 1,
    slug: HOSTILE,
    name: HOSTILE,
    owner: HOSTILE,
    htmlUrl: JS_URL,
    clientId: HOSTILE,
    clientSecret: HOSTILE,
    webhookSecret: HOSTILE,
    pem: HOSTILE,
  };
  const pages: Array<[string, string]> = [
    ['sign-in', signinPage(deps, theme, `/app/runs?q=${HOSTILE}`)],
    ['no access', noAccessPage(HOSTILE, theme)],
    ['minimal page', minimalPage(HOSTILE, 'Nothing to see.', theme)],
    [
      'App setup',
      githubAppSetupPage({
        publicUrl: 'https://quellbot.example.com',
        name: HOSTILE,
        org: HOSTILE,
        manifestJson: HOSTILE,
        postUrl: 'https://github.com/settings/apps/new',
        theme,
      }),
    ],
    ['App created', githubAppCreatedPage(app, theme)],
    ['App problem', githubAppProblemPage(HOSTILE, HOSTILE, theme)],
  ];
  for (const [name, html] of pages) assertInert(html, name);
  for (const [name, html] of pages.slice(1)) assertShown(html, name);
});
