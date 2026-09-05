/**
 * Renders the console screenshots used on the marketing site.
 *
 * The old ones were captured by hand from a real account, so they aged badly:
 * they drifted a whole accent colour behind the design tokens and still showed
 * the retired fix-me label and /fix command. These are generated from the
 * console's own renderer against seeded data, so they cannot drift again: run
 * `pnpm shots` and the pictures follow the code.
 *
 * Nothing here touches a database or a real account, and every name in the
 * fixtures is invented, so the images carry no customer or owner data.
 *
 *   pnpm shots
 *   CHROME=/path/to/chrome pnpm shots
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { renderConsole, signinPage } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import type { DashboardDeps } from '../src/server/dashboard.ts';

const WIDTH = 1360;
const HEIGHT = 900;
const GIVE_UP_MS = 30_000;

const CANDIDATES = [
  process.env['CHROME'],
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter((p): p is string => Boolean(p));

const chrome = CANDIDATES.find((p) => existsSync(p));
if (!chrome) throw new Error(`no Chrome found. Tried:\n  ${CANDIDATES.join('\n  ')}\nSet CHROME to its path.`);

/** An invented org, so no screenshot ever carries a real login or repository. */
const LOGIN = 'octo-labs';
const REPOS = ['octo-labs/api', 'octo-labs/web', 'octo-labs/infra', 'octo-labs/mobile'];

const HOUR = 3600_000;
const now = Date.parse('2026-09-05T14:20:00Z');
const ago = (ms: number) => new Date(now - ms).toISOString();

type Row = Record<string, unknown>;
const RUNS: Row[] = [
  { id: 'r1', repo: 'octo-labs/api', issue: 412, title: 'Retrying a flaky upload creates duplicate rows', status: 'running', model: 'claude-sonnet-5', costCents: 38, createdAt: ago(2 * 60_000), finishedAt: null, prNumber: null, prState: null, subPhase: 'testing' },
  { id: 'r2', repo: 'octo-labs/web', issue: 388, title: 'Dark-mode toggle resets on route change', status: 'policy_check', model: 'claude-sonnet-5', costCents: 21, createdAt: ago(6 * 60_000), finishedAt: null, prNumber: null, prState: null, subPhase: null },
  { id: 'r3', repo: 'octo-labs/api', issue: 407, title: 'Webhook replay dedup drops valid deliveries', status: 'pr_opened', model: 'claude-opus-5', costCents: 44, createdAt: ago(38 * 60_000), finishedAt: ago(37 * 60_000), prNumber: 409, prState: 'open', subPhase: null },
  { id: 'r4', repo: 'octo-labs/infra', issue: 91, title: 'Bump sandbox image to node 24.6', status: 'policy_blocked', model: 'claude-sonnet-5', costCents: 12, createdAt: ago(HOUR), finishedAt: ago(HOUR - 60_000), prNumber: null, prState: null, subPhase: null },
  { id: 'r5', repo: 'octo-labs/web', issue: 371, title: 'Empty state flashes before data loads', status: 'pr_opened', model: 'claude-sonnet-5', costCents: 29, createdAt: ago(3 * HOUR), finishedAt: ago(3 * HOUR - 90_000), prNumber: 372, prState: 'merged', subPhase: null },
  { id: 'r6', repo: 'octo-labs/api', issue: 402, title: 'Retry storm on provider 529', status: 'no_fix', model: 'claude-opus-5', costCents: 71, createdAt: ago(9 * HOUR), finishedAt: ago(9 * HOUR - 120_000), prNumber: null, prState: null, subPhase: null },
  { id: 'r7', repo: 'octo-labs/mobile', issue: 55, title: 'Session token refresh races on cold start', status: 'pr_opened', model: 'gpt-5.6-codex', costCents: 33, createdAt: ago(26 * HOUR), finishedAt: ago(26 * HOUR - 80_000), prNumber: 56, prState: 'open', subPhase: null },
];

const SNAPSHOT = {
  counts: { all: 62, active: 2, fixes: 7, reviews: 34, ci: 9, replies: 12, blocked: 1 },
  usage: {
    runs: 7, prs: 3, noFix: 1, blocked: 1, codex: 1,
    daily: [0, 1, 0, 2, 1, 3, 0, 2, 4, 1, 0, 2, 5, 3],
    costCents: 248, monthCostCents: 1240, monthInfraSeconds: 5400,
    byRepo: [
      { repo: 'octo-labs/api', runs: 3, prs: 1, costCents: 153 },
      { repo: 'octo-labs/web', runs: 2, prs: 1, costCents: 50 },
      { repo: 'octo-labs/mobile', runs: 1, prs: 1, costCents: 33 },
      { repo: 'octo-labs/infra', runs: 1, prs: 0, costCents: 12 },
    ],
  },
  recent: RUNS,
  waiting: RUNS.filter((r) => r['prState'] === 'open'),
  waitingTotal: 2,
  spendCents: 1240,
  monthlyCapCents: 4000,
  maxCalls: 0,
  subsidized: false,
  subsidizedCents: 0,
  infraUsd: 1.9,
};

function ctxFor(view: string, path: string, runId?: string): { deps: DashboardDeps } & Record<string, unknown> {
  const tenant = new TenantStore('screenshot-key');
  tenant.ensureAccount(LOGIN, 'shots', {});
  // A fully connected account, so the pictures show the product working rather
  // than a setup checklist. Stubbed instead of seeded: storing a real credential
  // would mean encrypting one, and no screenshot should involve a key at all.
  Object.assign(tenant, {
    accountCredentialInfo: () => ({ kind: 'claude_oauth_token', lastFour: '3f9a' }),
    accountCodexCredentialInfo: () => ({ kind: 'codex_oauth', lastFour: '7c21' }),
    accountFlyInfo: () => ({ app: 'quellbot-sandbox', image: 'quellbot/runner:latest', lastFour: 'a41e' }),
  });
  return {
    login: LOGIN,
    isAdmin: false,
    theme: 'dark',
    url: new URL(`https://console.quellbot.dev${path}`),
    ...(runId ? { runId } : {}),
    deps: {
      tenant,
      sessionSecret: 's',
      publicUrl: 'https://console.quellbot.dev',
      installUrl: 'https://github.com/apps/quellbot/installations/new',
      adminLogins: new Set<string>(),
      clientId: 'screenshot-client',
      clientSecret: 'screenshot-secret',
      flyDefaults: { app: 'quellbot-sandbox', image: 'quellbot/runner:latest' },
      verifyInstall: async () => ({ installed: true, repos: REPOS, detail: '' }),
      listModels: async () => [
        { id: 'claude-opus-5', name: 'Claude Opus 5' },
        { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
      ],
      listCodexModels: async () => [
        { id: 'gpt-5.6-codex', name: 'GPT-5.6 Codex' },
        { id: 'gpt-5.6-codex-mini', name: 'GPT-5.6 Codex mini' },
      ],
      createConnectCode: () => ({ code: 'ABCD-2345', expiresInSec: 600 }),
      laneStatus: () => ({ claude: true, codex: true }),
      data: {
        snapshot: async () => SNAPSHOT,
        runs: async () => ({ rows: RUNS, counts: SNAPSHOT.counts, next: null }),
        run: async () => ({
          ...RUNS[2],
          status: 'pr_opened',
          baseBranch: 'main',
          branchName: 'quellbot/fix-407',
          infraUsd: 0.004,
          subsidized: false,
          policyVerdict: { allowed: true, checks: [
            { name: 'denied paths', ok: true },
            { name: 'secret-shaped strings', ok: true },
            { name: 'size and file count', ok: true },
            { name: 'symlinks and submodules', ok: true },
          ] },
          report: { summary: 'Webhook replay dedup drops valid deliveries', filesChanged: 3, added: 21, removed: 3, testsAdded: 1 },
          events: [
            { ts: ago(41 * 60_000), kind: 'queued', detail: { issue: 407 } },
            { ts: ago(40 * 60_000), kind: 'machine_started', detail: { region: 'iad' } },
            { ts: ago(39 * 60_000), kind: 'planning', detail: {} },
            { ts: ago(38 * 60_000), kind: 'editing', detail: { files: 3 } },
            { ts: ago(37 * 60_000), kind: 'testing', detail: { passed: true } },
            { ts: ago(37 * 60_000), kind: 'policy_check', detail: { allowed: true } },
            { ts: ago(37 * 60_000), kind: 'pr_opened', detail: { number: 409 } },
          ],
        }),
      },
      alerts: { list: async () => [], unreadCount: async () => 0, dismiss: async () => {} },
    },
    view,
  };
}

/** Chrome keeps running after --screenshot, so wait for a finished PNG and stop it. */
async function shoot(page: string, out: string, profile: string): Promise<void> {
  rmSync(out, { force: true });
  const child = spawn(
    chrome!,
    [
      '--headless', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb',
      `--window-size=${WIDTH},${HEIGHT}`, '--virtual-time-budget=5000',
      `--screenshot=${out}`, `--user-data-dir=${profile}`, `file://${page}`,
    ],
    { stdio: 'ignore' },
  );
  try {
    for (let waited = 0; waited < GIVE_UP_MS; waited += 250) {
      await sleep(250);
      if (existsSync(out)) {
        const buf = readFileSync(out);
        if (buf.length > 8 && buf.subarray(-8, -4).toString('latin1') === 'IEND') return void (await sleep(250));
      }
    }
    throw new Error(`Chrome wrote no PNG for ${out} within ${GIVE_UP_MS / 1000}s`);
  } finally {
    child.kill('SIGKILL');
  }
}

const SHOTS: ReadonlyArray<{ file: string; view: string; path: string; runId?: string }> = [
  { file: 'overview.png', view: 'overview', path: '/app' },
  { file: 'repositories.png', view: 'repos', path: '/app/repositories' },
  { file: 'connections.png', view: 'conn', path: '/app/connections' },
  { file: 'triggers.png', view: 'triggers', path: '/app/triggers' },
  { file: 'run.png', view: 'run', path: '/app/runs/r3', runId: 'r3' },
];

const out = fileURLToPath(new URL('../web/assets/', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'quellbot-shots-'));

try {
  for (const shot of SHOTS) {
    const html = await renderConsole(shot.view as never, ctxFor(shot.view, shot.path, shot.runId) as never);
    const page = join(work, 'page.html');
    writeFileSync(page, html);
    await shoot(page, join(out, shot.file), join(work, 'profile'));
    console.log(`${shot.file}  <-  ${shot.path}`);
  }
  // The sign-in page is not a console view, so it is rendered directly. It used
  // to be captured from the deployed site, which defeated the point of this
  // script: a change to the renderer would not reach the picture, and a DNS or
  // TLS failure would have quietly committed a screenshot of Chrome's error page.
  writeFileSync(join(work, 'page.html'), signinPage(ctxFor('overview', '/app').deps, 'dark'));
  await shoot(join(work, 'page.html'), join(out, 'signin.png'), join(work, 'profile'));
  console.log('signin.png  <-  signinPage()');
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(`\n${SHOTS.length + 1} screenshot(s) written to web/assets/`);
