/**
 * The console screenshots in the docs, rendered from this checkout.
 *
 * The real console router answers a local server on a random free port, signed
 * in as an invented teammate of an invented organisation, over in-memory
 * stores and fixed runs. Headless Chrome opens each screen in both themes at
 * 1440 pixels wide and twice the pixel density, the numbered callouts the docs
 * refer to are drawn into the page with its own design tokens, and the PNGs
 * land in docs/public/media/console/. A change to a view reaches the picture
 * the next time this runs, so the screenshots cannot drift from the product.
 *
 * Nothing here reads a database or a real account, and every name is made up.
 *
 *   pnpm docs:media:console
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { handleDashboard } from '../../src/console/router.ts';
import { sessionCookieValue } from '../../src/console/session.ts';
import { TenantStore } from '../../src/tenant/store.ts';
import type { DashboardDeps, RunDetail, RunRow, RunsPage, Snapshot } from '../../src/console/types.ts';
import type { InstanceAccess } from '../../src/ports/index.ts';
import { knownModels } from '../../src/lanes/model-catalog.ts';
import { launch, type Page } from './chrome.ts';
import { shrinkPng } from './png.ts';
import { recordSize } from './sizes.ts';

const OUT = new URL('../../docs/public/media/console/', import.meta.url);
const SECRET = 'docs-media-session-secret';
const WIDTH = 1440;

/** An invented organisation and teammate, so no picture carries a real login. */
const ORG = 'northwind';
const USER = 'maya-k';
const REPOS = [
  'northwind/api',
  'northwind/web',
  'northwind/billing-worker',
  'northwind/mobile',
  'northwind/infra',
  'northwind/docs',
  'northwind/legacy-cron',
];
const PRIVATE = ['northwind/api', 'northwind/billing-worker', 'northwind/infra', 'northwind/legacy-cron'];

const MIN = 60_000;
const HOUR = 60 * MIN;
// The console prints times relative to the clock, so the fixtures are too.
const now = Date.now();
const ago = (ms: number): string => new Date(now - ms).toISOString();

const RUNS: RunRow[] = [
  {
    id: 'run_7f3a91c2e4b8d0',
    repo: 'northwind/api',
    issue: 412,
    title: 'Retrying a flaky upload creates duplicate rows',
    status: 'running',
    model: 'claude-sonnet-5',
    costCents: 38,
    createdAt: ago(3 * MIN),
    finishedAt: null,
    prNumber: null,
    subPhase: 'verifying',
  },
  {
    id: 'act_rv_1',
    kind: 'review',
    repo: 'northwind/web',
    issue: 1187,
    title: 'Review: move the pricing table to server components',
    status: 'review',
    model: 'claude-sonnet-5',
    costCents: 9,
    createdAt: ago(11 * MIN),
    finishedAt: ago(10 * MIN),
    prNumber: 1187,
    url: 'https://github.com/northwind/web/pull/1187',
  },
  {
    id: 'run_c41d07aa9f12e3',
    repo: 'northwind/api',
    issue: 407,
    title: 'Webhook replay dedup drops valid deliveries',
    status: 'pr_opened',
    prState: 'open',
    model: 'claude-opus-5',
    costCents: 44,
    createdAt: ago(42 * MIN),
    finishedAt: ago(36 * MIN),
    prNumber: 409,
  },
  {
    id: 'act_ci_1',
    kind: 'ci_triage',
    repo: 'northwind/web',
    issue: 1184,
    title: 'test / unit failed: snapshot drift in PriceCard',
    status: 'ci_triage',
    model: 'claude-sonnet-5',
    costCents: 4,
    createdAt: ago(58 * MIN),
    finishedAt: ago(57 * MIN),
    prNumber: 1184,
    url: 'https://github.com/northwind/web/pull/1184',
  },
  {
    id: 'run_9be2f4410c7d55',
    repo: 'northwind/infra',
    issue: 91,
    title: 'Pin node 24 in the CI workflow',
    status: 'policy_blocked',
    model: 'claude-sonnet-5',
    costCents: 12,
    createdAt: ago(2 * HOUR),
    finishedAt: ago(2 * HOUR - 4 * MIN),
    prNumber: null,
  },
  {
    id: 'act_rp_1',
    kind: 'reply',
    repo: 'northwind/api',
    issue: 409,
    title: 'Answered: why is the dedup key a content hash?',
    status: 'reply',
    model: 'claude-sonnet-5',
    costCents: 2,
    createdAt: ago(3 * HOUR),
    finishedAt: ago(3 * HOUR),
    prNumber: 409,
    url: 'https://github.com/northwind/api/pull/409',
  },
  {
    id: 'run_51aa0e93b27c6f',
    repo: 'northwind/web',
    issue: 371,
    title: 'Empty state flashes before data loads',
    status: 'pr_opened',
    prState: 'merged',
    model: 'claude-sonnet-5',
    costCents: 29,
    createdAt: ago(5 * HOUR),
    finishedAt: ago(5 * HOUR - 6 * MIN),
    prNumber: 372,
  },
  {
    id: 'run_0d6e2b7f8a3c19',
    repo: 'northwind/billing-worker',
    issue: 58,
    title: 'Invoice totals round half-cents the wrong way',
    status: 'pr_opened',
    prState: 'open',
    model: 'gpt-5.6-terra',
    costCents: 33,
    createdAt: ago(26 * HOUR),
    finishedAt: ago(26 * HOUR - 7 * MIN),
    prNumber: 61,
  },
  {
    id: 'run_e8c3a5d1f09b74',
    repo: 'northwind/api',
    issue: 402,
    title: 'Retry storm when the provider answers 529',
    status: 'no_fix',
    model: 'claude-opus-5',
    costCents: 71,
    createdAt: ago(29 * HOUR),
    finishedAt: ago(29 * HOUR - 9 * MIN),
    prNumber: null,
  },
  {
    id: 'act_rv_2',
    kind: 'review',
    repo: 'northwind/mobile',
    issue: 233,
    title: 'Review: refresh the session token before cold start',
    status: 'review',
    model: 'claude-sonnet-5',
    costCents: 11,
    createdAt: ago(31 * HOUR),
    finishedAt: ago(31 * HOUR),
    prNumber: 233,
    url: 'https://github.com/northwind/mobile/pull/233',
  },
];

/** The run whose page is shown: the webhook fix, from trigger to pull request. */
function runDetail(id: string): RunDetail | null {
  const row = RUNS.find((r) => r.id === id);
  if (!row) return null;
  const t = (m: number): string => new Date(Date.parse(row.createdAt) + m * 1000).toISOString();
  const step = (s: number, from: string, to: string) => ({ ts: t(s), kind: 'state_change', detail: { from, to } });
  return {
    ...row,
    baseBranch: 'main',
    branchName: `quellbot/issue-${row.issue}`,
    infraUsd: 0.006,
    subsidized: false,
    prompt: 'build@4',
    policyVerdict: { pass: true, reasons: [] },
    report: {
      summary:
        'Deliveries are now deduplicated on the delivery id GitHub sends, not on the payload hash, so two distinct deliveries with the same body are both processed. A replay of the same delivery is still dropped.',
      changedFiles: ['src/webhooks/dedup.ts', 'src/webhooks/ingest.ts', 'test/webhooks/dedup.test.ts'],
    },
    events: [
      step(0, '', 'queued'),
      step(4, 'queued', 'preparing'),
      step(31, 'preparing', 'running'),
      { ts: t(212), kind: 'tests_passed', detail: { message: 'pnpm test: 214 passed' } },
      step(318, 'running', 'policy_check'),
      step(320, 'policy_check', 'publishing'),
      step(333, 'publishing', 'pr_opened'),
    ],
  };
}

const COUNTS = { all: 64, active: 1, fixes: 18, reviews: 31, ci: 9, replies: 6, blocked: 1 };

const SNAPSHOT: Snapshot = {
  counts: COUNTS,
  usage: {
    runs: 64,
    prs: 14,
    noFix: 2,
    blocked: 1,
    codex: 6,
    daily: [1, 3, 2, 0, 0, 4, 2, 3, 5, 2, 1, 0, 3, 4, 2, 6, 3, 1, 0, 0, 2, 4, 5, 3, 2, 1, 0, 3, 2, 1],
    costCents: 1874,
    monthCostCents: 1240,
    monthInfraSeconds: 6120,
    byRepo: [
      { repo: 'northwind/api', runs: 24, prs: 6, costCents: 812 },
      { repo: 'northwind/web', runs: 21, prs: 4, costCents: 538 },
      { repo: 'northwind/billing-worker', runs: 8, prs: 2, costCents: 291 },
      { repo: 'northwind/mobile', runs: 7, prs: 2, costCents: 187 },
      { repo: 'northwind/infra', runs: 4, prs: 0, costCents: 46 },
    ],
  },
  recent: RUNS.slice(0, 8),
  waiting: RUNS.filter((r) => r.prNumber && !r.kind && r.prState === 'open'),
  waitingTotal: 2,
  spendCents: 1240,
  monthlyCapCents: 5000,
  maxCalls: 40,
  subsidized: false,
  subsidizedCents: 0,
  infraUsd: 2.04,
};

/** The organisation, with its credentials, runner and a few repository overrides, as a team would leave it. */
async function seedTenant(): Promise<TenantStore> {
  const tenant = new TenantStore(SECRET);
  await tenant.ensureAccount(ORG);
  // Invented values: they only have to end in the four characters the console shows.
  await tenant.setAccountCredential(ORG, 'anthropic_api_key', 'sk-ant-api03-docs-example-not-a-key-3f9a');
  await tenant.setCodexCredential(ORG, 'openai_api_key', 'sk-proj-docs-example-not-a-key-7c21');
  await tenant.setAccountFly(
    ORG,
    'fo1_docs-example-not-a-token-a41e',
    'northwind-quellbot-sandbox',
    'ghcr.io/abdulmunimjemal/quellbot-sandbox:0.10.0',
  );
  await tenant.setAccountModel(ORG, 'claude-sonnet-5-5');
  await tenant.setCodexDefaults(ORG, 'gpt-6.1-terra', 'medium');
  await tenant.setBudget(ORG, { monthlyCapCents: 5000 });
  await tenant.setRepoSettings('northwind/api', { accountLogin: ORG, model: 'claude-opus-5-5', trigger: { slugs: ['quell:', 'fix:'] } });
  await tenant.setRepoSettings('northwind/billing-worker', {
    accountLogin: ORG,
    trigger: { slugs: ['quell:', 'billing:'] },
    env: { TZ: 'UTC', LEDGER_MODE: 'sandbox' },
    lane: 'codex',
    codexModel: 'gpt-6.1-terra',
    effort: 'high',
    autoBuild: false,
  });
  await tenant.setRepoSettings('northwind/web', { accountLogin: ORG, env: { NODE_ENV: 'test' } });
  await tenant.setRepoSettings('northwind/legacy-cron', { accountLogin: ORG, enabled: false });
  return tenant;
}

function deps(tenant: TenantStore, publicUrl: string): DashboardDeps {
  const access: InstanceAccess = {
    servedOwners: async () => [ORG],
    servesOwner: async () => true,
    accountsFor: async () => [{ login: ORG, type: 'Organization', installationId: 4101 }],
    forget: () => {},
  };
  return {
    tenant,
    access,
    sessionSecret: SECRET,
    publicUrl,
    installUrl: 'https://github.com/apps/northwind-quellbot/installations/new',
    clientId: 'docs-client',
    clientSecret: 'docs-secret',
    flyDefaults: { app: 'northwind-quellbot-sandbox', image: 'ghcr.io/abdulmunimjemal/quellbot-sandbox:0.10.0' },
    runnerBackend: 'fly',
    verifyInstall: async () => ({ installed: true, repos: REPOS, privateRepos: PRIVATE, repoCount: REPOS.length, detail: '' }),
    listModels: async () => ({ models: knownModels('claude'), source: 'account' }),
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'K7QD-2M9X', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: true }),
    data: {
      snapshot: async () => SNAPSHOT,
      runs: async (): Promise<RunsPage> => ({ rows: RUNS, counts: COUNTS, next: null }),
      run: async (_login, id) => runDetail(id),
    },
    alerts: { list: async () => [], unreadCount: async () => 0 } as unknown as DashboardDeps['alerts'],
  };
}

/** A numbered marker: what to ring, and where its badge sits. */
interface Callout {
  /** CSS selector of the element to mark (the first match). */
  sel: string;
  /** Badge place: on the top-left corner (default), on the top-right corner, or just outside the left edge. */
  at?: 'tl' | 'tr' | 'l';
  /** Grow the ring by this many pixels around the element. */
  pad?: number;
  /** Ring the children's bounding box rather than the element's own, for a row narrower than its container. */
  fit?: boolean;
}

interface Shot {
  name: string;
  path: string;
  /** Viewport height in CSS pixels, or 'full' for the whole page. */
  height: number | 'full';
  /** Run in the page before the callouts are drawn, such as opening a modal. */
  prepare?: string;
  callouts: Callout[];
}

const SHOTS: Shot[] = [
  {
    name: 'overview',
    path: '/app',
    height: 'full',
    callouts: [
      { sel: '[data-qb="s1"]', at: 'tl' },
      { sel: '[data-qb="s2"]', at: 'tl' },
      { sel: '[data-qb="s3"]', at: 'tl' },
      { sel: '[data-qb="s4"]', at: 'tl' },
      { sel: '[data-qb="waiting"]', at: 'tl' },
      { sel: '[data-qb="live"]', at: 'tl' },
    ],
  },
  {
    name: 'runs',
    path: '/app/runs',
    height: 1000,
    callouts: [
      { sel: '.chips', at: 'l', pad: 6, fit: true },
      { sel: '[data-qb="repo-picker"]', at: 'tl', pad: 4 },
      { sel: '.scard', at: 'tr' },
      { sel: '.stages', at: 'l', pad: 4, fit: true },
    ],
  },
  {
    name: 'run',
    path: '/app/run/run_c41d07aa9f12e3',
    height: 'full',
    callouts: [
      { sel: '.refchips', at: 'l', pad: 6, fit: true },
      { sel: '.pipe', at: 'l', pad: 8 },
      { sel: '.log', at: 'l', pad: 4 },
      { sel: '[data-qb="gate"]', at: 'tl' },
      { sel: '[data-qb="cost"]', at: 'tl' },
    ],
  },
  {
    name: 'repositories',
    path: '/app/repositories',
    height: 1000,
    callouts: [
      { sel: '.repotools', at: 'tl', pad: -2 },
      { sel: '.repolistrow[data-repo="northwind/api"] .rlactions', at: 'l', pad: 6 },
      { sel: '[data-qb="defaults"]', at: 'tl' },
    ],
  },
  {
    name: 'repository-modal',
    path: '/app/repositories',
    height: 1000,
    prepare: `document.querySelector('.repolistrow[data-repo="northwind/billing-worker"] .rconfigure').click(); await new Promise((r) => setTimeout(r, 400));`,
    callouts: [
      { sel: '.field:has(#f_lane)', at: 'l', pad: 6 },
      { sel: '#fw_codexmodel', at: 'l', pad: 6 },
      { sel: '#f_slugs', at: 'l', pad: 6 },
      { sel: '#f_env', at: 'l', pad: 6 },
    ],
  },
  {
    name: 'connections',
    path: '/app/connections',
    height: 910,
    callouts: [
      { sel: '[data-qb="cred"]', at: 'tl' },
      { sel: '[data-qb="lane"]', at: 'tl' },
      { sel: '[data-qb="app"]', at: 'tl' },
      { sel: '[data-qb="fly"]', at: 'tl' },
    ],
  },
  {
    name: 'triggers',
    path: '/app/triggers',
    height: 900,
    callouts: [1, 2, 3, 4, 5].map((n) => ({ sel: `[data-qb="t${n}"] .toggle`, at: 'l' as const, pad: 5 })),
  },
  {
    name: 'usage',
    path: '/app/usage',
    height: 850,
    callouts: [
      { sel: '[data-qb="u1"]', at: 'tl' },
      { sel: '[data-qb="u2"]', at: 'tl' },
      { sel: '[data-qb="u3"]', at: 'tl' },
    ],
  },
];

/**
 * Tag the cards a callout needs by their visible title, so the shots above can
 * name them without depending on the order of the page's markup.
 */
const TAG_CARDS = `(() => {
  const byTitle = (re, tag) => {
    for (const t of document.querySelectorAll('.cardtitle, .sectlabel, h2, h3')) {
      if (re.test(t.textContent.trim())) { const c = t.closest('.card') || t.parentElement; if (c && !c.dataset.qb) { c.dataset.qb = tag; return; } }
    }
  };
  document.querySelectorAll('.statcard').forEach((c, i) => (c.dataset.qb = 's' + (i + 1)));
  byTitle(/^Waiting on your review/i, 'waiting');
  byTitle(/^Live activity/i, 'live');
  byTitle(/^Policy gate/i, 'gate');
  byTitle(/^Cost/i, 'cost');
  byTitle(/^Default model/i, 'defaults');
  byTitle(/^Model credential/i, 'cred');
  byTitle(/^Model lane|^Default lane/i, 'lane');
  byTitle(/^GitHub App/i, 'app');
  byTitle(/^Fly/i, 'fly');
  const picker = document.querySelector('select[name="repo"]');
  if (picker) (picker.closest('form') || picker).dataset.qb = 'repo-picker';
  const cards = [...document.querySelectorAll('main .card')];
  const page = location.pathname;
  if (page === '/app/triggers') document.querySelectorAll('.trow').forEach((c, i) => (c.dataset.qb = 't' + (i + 1)));
  if (page === '/app/usage') cards.slice(0, 3).forEach((c, i) => (c.dataset.qb = 'u' + (i + 1)));
})()`;

/** Draw the numbered rings and badges, in the page's own accent. */
function drawCallouts(callouts: Callout[]): string {
  return `(() => {
  const list = ${JSON.stringify(callouts)};
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:2147483647';
  document.body.appendChild(layer);
  const missing = [];
  list.forEach((c, i) => {
    const el = document.querySelector(c.sel);
    if (!el) { missing.push(c.sel); return; }
    let r = el.getBoundingClientRect();
    if (c.fit && el.children.length) {
      const rs = [...el.children].map((k) => k.getBoundingClientRect());
      const l = Math.min(...rs.map((k) => k.left)), t = Math.min(...rs.map((k) => k.top));
      r = { left: l, top: t, width: Math.max(...rs.map((k) => k.right)) - l, height: Math.max(...rs.map((k) => k.bottom)) - t };
    }
    const pad = c.pad ?? 4;
    const x = r.left + scrollX - pad, y = r.top + scrollY - pad, w = r.width + pad * 2, h = r.height + pad * 2;
    const ring = document.createElement('div');
    ring.style.cssText = 'position:absolute;left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px;border:2px solid var(--accent);border-radius:12px';
    layer.appendChild(ring);
    const b = document.createElement('div');
    b.textContent = String(i + 1);
    const at = c.at ?? 'tl';
    const bx = at === 'tr' ? x + w - 17 : at === 'l' ? x - 42 : x - 17;
    const by = at === 'l' ? y + h / 2 - 17 : y - 17;
    b.style.cssText = 'position:absolute;left:' + bx + 'px;top:' + by + 'px;width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:var(--accent);color:var(--on-accent);font:700 17px/1 var(--font-mono);box-shadow:0 0 0 3px var(--bg),0 6px 16px -6px rgba(0,0,0,.6)';
    layer.appendChild(b);
  });
  return missing;
})()`;
}

async function capture(page: Page, base: string, shot: Shot, theme: 'light' | 'dark'): Promise<void> {
  setTheme(theme);
  await page.viewport(WIDTH, shot.height === 'full' ? 900 : shot.height);
  await page.goto(base + shot.path);
  // Every entrance animation at its end and every live pulse at rest, so the
  // frame is the page as it settles rather than a moment of it fading in.
  await page.eval(
    `(() => { const s = document.createElement('style'); s.textContent = '*,*::before,*::after{animation:none!important;transition:none!important}'; document.head.appendChild(s); return true; })()`,
  );
  const height = shot.height === 'full' ? await page.eval<number>('document.documentElement.scrollHeight') : shot.height;
  if (shot.height === 'full') await page.viewport(WIDTH, height);
  recordSize(`console/${shot.name}`, WIDTH, height);
  if (shot.prepare) await page.eval(`(async () => { ${shot.prepare} return true; })()`);
  await page.eval(TAG_CARDS);
  const missing = await page.eval<string[]>(drawCallouts(shot.callouts));
  if (missing.length) throw new Error(`${shot.name}: no element for ${missing.join(', ')}`);
  const raw = await page.png();
  const file = new URL(`${shot.name}-${theme}.png`, OUT);
  const small = await shrinkPng(raw);
  writeFileSync(file, small);
  console.log(`${shot.name}-${theme}.png  ${(small.length / 1024).toFixed(0)} KB  <-  ${shot.path}`);
}

// The theme the next request renders in, read by the server below.
let theme: 'light' | 'dark' = 'dark';
const setTheme = (t: 'light' | 'dark'): void => {
  theme = t;
};

const tenant = await seedTenant();
const server = createServer((req: IncomingMessage, res) => {
  // Every request arrives signed in as the invented teammate, in the theme
  // being captured, the way a browser with those two cookies would send it.
  req.headers.cookie = `qb_session=${sessionCookieValue(USER, SECRET)}; qb_theme=${theme}`;
  handleDashboard(req, res, deps(tenant, base)).then(
    (handled) => {
      if (!handled) res.writeHead(404).end();
    },
    (err: Error) => {
      res.writeHead(500).end(err.message);
    },
  );
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

mkdirSync(OUT, { recursive: true });
const browser = await launch();
try {
  const page = await browser.page();
  const only = process.argv.slice(2);
  for (const shot of SHOTS) {
    if (only.length && !only.includes(shot.name)) continue;
    for (const t of ['light', 'dark'] as const) await capture(page, base, shot, t);
  }
} finally {
  await browser.close();
  server.close();
}
