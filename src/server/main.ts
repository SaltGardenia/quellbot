/**
 * The HTTP edge (node:http only). Verifies the webhook signature, dedupes the
 * delivery, routes the event, acknowledges with 202 immediately, then runs the
 * fix pipeline in the background: mint an installation token, build the REST
 * GitHub client, and drive evaluateTrigger -> executeRun with the local Claude
 * runner. Point a smee tunnel at POST /webhooks/github.
 *
 * Run: `pnpm dev`  (after `.env` is populated and a tunnel is forwarding).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { verifyWebhook, routeIssueEvent } from './webhook.ts';
import { MemoryRunStore, MemoryGatewayTokenStore, MemoryAlertStore, SystemClock } from '../adapters/memory/store.ts';
import { RestGitHubClient } from '../adapters/github/rest-client.ts';
import { LocalClaudeRunner } from '../adapters/runner/local-claude.ts';
import { FlyMachinesRunner } from '../adapters/runner/fly-machines.ts';
import { SshRunner } from '../adapters/runner/ssh.ts';
import type { RunnerBackend } from '../ports/index.ts';
import { mintAppJwt, loadPrivateKey, createInstallationToken, listInstallations, listInstallationRepos } from '../adapters/github/app-auth.ts';
import { createMailer } from '../shared/email.ts';
import type { InstallStatus, DashboardData, RunRow, RunDetail } from './dashboard.ts';
import { evaluateTrigger } from '../orchestrator/trigger.ts';
import { executeRun } from '../orchestrator/run.ts';
import { deploymentDefaults } from '../config/resolve.ts';
import { DEFAULT_CONFIG, modelForTier } from '../config/schema.ts';
import { listModels } from '../shared/models.ts';
import { reviewDiff, renderProgress, renderSummaryComment, inlineBody, answerComment, REVIEW_MARKER, type Finding } from '../shared/review.ts';
import { analyzeCiFailure, renderCiComment } from '../shared/ci.ts';
import { envCredentialProvider, loadEnv } from '../shared/env.ts';
import { handleGatewayProxy } from '../gateway/proxy.ts';
import { opsPageHtml, type OpsState } from './ops.ts';
import { handleDashboard } from './dashboard.ts';
import { TenantStore } from '../tenant/store.ts';
import postgres from 'postgres';
import { PgRunStore, PgGatewayTokenStore, PgAlertStore } from '../adapters/postgres/stores.ts';
import { resolveRunCredential } from '../tenant/credentials.ts';
import { timingSafeEqualStr } from '../shared/crypto.ts';
import type { TriggerSource, CredentialProvider, RunStore, GatewayTokenStore, RunRecord, AlertStore, AlertType } from '../ports/index.ts';

// --- load .env (no dependency) ---
try {
  for (const line of readFileSync('.env', 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!;
  }
} catch {
  /* .env optional */
}

const PORT = Number.parseInt(process.env['PORT'] ?? '8788', 10);
const WEBHOOK_SECRET = process.env['GITHUB_WEBHOOK_SECRET'] ?? 'dev-webhook-secret';
const APP_ID = process.env['GITHUB_APP_ID'];
const KEY_PATH = process.env['GITHUB_APP_PRIVATE_KEY_PATH'];
// The App private key can be provided inline (GITHUB_APP_PRIVATE_KEY, e.g. a Fly
// secret) or via a file path (dev). Inline wins so containers need no .pem file.
const PRIVATE_KEY = process.env['GITHUB_APP_PRIVATE_KEY']?.trim()
  ? process.env['GITHUB_APP_PRIVATE_KEY'].replace(/\\n/g, '\n')
  : KEY_PATH
    ? loadPrivateKey(KEY_PATH)
    : '';
const OPS_TOKEN = process.env['OPS_TOKEN'];
const RUNNER_BACKEND = process.env['RUNNER_BACKEND'] ?? 'local-claude';
const REQUIRE_OWN_FLY = process.env['REQUIRE_OWN_FLY'] !== 'false'; // SaaS: each account brings its own Fly runner
const SECRET_KEY = process.env['SECRET_KEY'] ?? WEBHOOK_SECRET; // encrypts tenant credentials
const PUBLIC_URL = process.env['PUBLIC_URL'] ?? `http://localhost:${PORT}`;
const defaults = deploymentDefaults();
const DATABASE_URL = process.env['DATABASE_URL'];

const clock = new SystemClock();
const runner = new LocalClaudeRunner();
const credential = envCredentialProvider(loadEnv(process.env, false));

// repoId -> "owner/repo", populated as webhooks arrive, for the ops page.
const repoNames = new Map<string, string>();

// Persistence: Postgres (Supabase or any) when DATABASE_URL is set - durable
// and safe across instances; otherwise in-memory for dev/tests.
let store: RunStore;
let gatewayTokens: GatewayTokenStore;
let tenant: TenantStore;
let alerts: AlertStore;
if (DATABASE_URL) {
  const sql = postgres(DATABASE_URL);
  await applyMigrations(sql);
  store = new PgRunStore(sql);
  gatewayTokens = new PgGatewayTokenStore(sql);
  alerts = new PgAlertStore(sql);
  tenant = new TenantStore(SECRET_KEY, sql);
  await tenant.load();
  console.log('  persistence: postgres');
} else {
  store = new MemoryRunStore(clock);
  gatewayTokens = new MemoryGatewayTokenStore(clock);
  alerts = new MemoryAlertStore(clock);
  tenant = new TenantStore(SECRET_KEY);
  console.log('  persistence: in-memory (set DATABASE_URL to persist)');
}
// Hydrate the repo id -> name cache so PR links resolve after a restart.
for (const [id, name] of Object.entries(await store.repoNameMap())) repoNames.set(id, name);

// Multi-tenant SaaS: invitations seeded from env (merged with persisted ones).
for (const login of (process.env['INVITE_LOGINS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
  tenant.invite(login, 'env');
}
// Admins (can invite others) come from ADMIN_LOGINS; seed them as invited admins.
const adminLogins = new Set(
  (process.env['ADMIN_LOGINS'] ?? 'abdulmunimjemal').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
);
for (const login of adminLogins) {
  tenant.invite(login, 'admin-seed');
  tenant.ensureAccount(login, 'admin-seed', { role: 'admin' });
}

const mailer = createMailer({
  apiKey: process.env['RESEND_API_KEY'],
  from: process.env['MAIL_FROM'],
  replyTo: process.env['MAIL_REPLY_TO'],
});
const APP_SLUG = process.env['GITHUB_APP_SLUG'] ?? 'quellbot';
const BOT_HANDLE = (process.env['BOT_HANDLE'] ?? APP_SLUG).toLowerCase();
function mentionsBot(text: string | undefined): boolean {
  return !!text && new RegExp('@' + BOT_HANDLE + '\\b', 'i').test(text);
}

/** Live check that the quellbot App is installed for a user's account. */
async function applyMigrations(sql: ReturnType<typeof postgres>): Promise<void> {
  try {
    const text = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
    // Strip full-line comments first so a semicolon inside a comment can't split a statement.
    const sqlOnly = text.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    const stmts = sqlOnly.split(';').map((c) => c.trim()).filter(Boolean);
    let ok = 0;
    for (const stmt of stmts) {
      try { await sql.unsafe(stmt); ok++; }
      catch (e) { console.warn(`  [migrate] skipped: ${(e as Error).message.slice(0, 120)}`); }
    }
    console.log(`  migrations: applied ${ok}/${stmts.length} statements`);
  } catch (e) {
    console.warn(`  [migrate] could not read schema: ${(e as Error).message.slice(0, 120)}`);
  }
}

async function verifyInstall(login: string): Promise<InstallStatus> {
  if (!APP_ID || !PRIVATE_KEY) return { installed: false, detail: 'This deployment has no GitHub App configured.' };
  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const installs = await listInstallations(jwt);
    const mine = installs.find((i) => i.account.login.toLowerCase() === login.toLowerCase());
    if (!mine) return { installed: false, detail: `The App isn't installed on @${login} yet. Click Install above.` };
    tenant.linkInstallation(mine.id, login);
    const it = await createInstallationToken(jwt, mine.id);
    const repos = await listInstallationRepos(it.token).catch(() => ({ repositories: [] }));
    const names = repos.repositories.map((r) => r.full_name);
    return {
      installed: true,
      repoCount: mine.repository_selection === 'all' ? names.length : names.length,
      repos: names,
      detail: mine.repository_selection === 'all'
        ? `Installed on @${login} with access to all repositories.`
        : `Installed on @${login} · ${names.length} repo${names.length === 1 ? '' : 's'}: ${names.slice(0, 6).join(', ')}${names.length > 6 ? '…' : ''}`,
    };
  } catch (err) {
    return { installed: false, detail: `Could not check installation: ${(err as Error).message.slice(0, 120)}` };
  }
}

// Console data provider: turns run records into the rows the dashboard renders,
// scoped to the signed-in account (admins see everything).
function toRow(r: RunRecord): RunRow {
  const report = (r.report ?? {}) as { summary?: string };
  return {
    id: r.id,
    repo: repoNames.get(String(r.repoId)) ?? `repo:${r.repoId}`,
    issue: r.issueNumber,
    title: report.summary ?? `Issue #${r.issueNumber}`,
    status: r.status,
    model: r.model,
    costCents: r.costCents,
    createdAt: r.createdAt.toISOString(),
    finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
    prNumber: r.prNumber ?? null,
    subPhase: r.subPhase ?? null,
  };
}
function ownedBy(r: RunRecord, login: string): boolean {
  return (tenant.accountForInstallation(Number(r.installationId)) ?? '').toLowerCase() === login.toLowerCase();
}
const dashboardData: DashboardData = {
  // STRICT tenant isolation: an account only ever sees runs on installations it
  // owns - admin status grants team management, never visibility into other
  // tenants' runs, spend, or budgets. (System-wide view lives on /ops.)
  async snapshot(login, _isAdmin) {
    const all = await store.listRuns(200);
    const mine = all.filter((r) => ownedBy(r, login));
    const month = new Date().toISOString().slice(0, 7);
    const spendCents = mine.filter((r) => r.createdAt.toISOString().slice(0, 7) === month).reduce((a, r) => a + r.costCents, 0);
    const b = tenant.getBudget(login, defaults);
    return {
      runs: mine.map(toRow),
      spendCents,
      monthlyCapCents: b.monthlyCapCents,
      perRunCapCents: b.perRunCapCents,
      maxCalls: b.maxCalls,
    };
  },
  async run(login, _isAdmin, id): Promise<RunDetail | null> {
    const r = await store.getRun(id);
    if (!r || !ownedBy(r, login)) return null; // no cross-tenant access, ever
    const events = (await store.listRunEvents(id, 50)).map((e) => ({ ts: e.ts.toISOString(), kind: e.kind, detail: e.detail }));
    return {
      ...toRow(r),
      events,
      policyVerdict: r.policyVerdict ?? null,
      report: r.report ?? null,
      budgetCents: r.budgetCents,
      baseBranch: r.baseBranch,
      branchName: r.branchName ?? null,
    };
  },
};

const dashboardDeps = {
  tenant,
  mailer,
  alerts,
  data: dashboardData,
  clientId: process.env['GITHUB_OAUTH_CLIENT_ID'] ?? process.env['GITHUB_APP_CLIENT_ID'] ?? '',
  clientSecret: process.env['GITHUB_OAUTH_CLIENT_SECRET'] ?? '',
  sessionSecret: SECRET_KEY,
  publicUrl: PUBLIC_URL,
  installUrl: process.env['INSTALL_URL'] ?? `https://github.com/apps/${APP_SLUG}/installations/new`,
  adminLogins,
  verifyInstall,
  flyDefaults: {
    app: process.env['DEFAULT_SANDBOX_APP'] ?? process.env['FLY_SANDBOX_APP'] ?? 'quellbot-sandbox',
    image: process.env['DEFAULT_SANDBOX_IMAGE'] ?? process.env['SANDBOX_IMAGE_DIGEST'] ?? '',
  },
  // Open GitHub sign-up by default; set REQUIRE_INVITE=true to gate on invites.
  openSignup: process.env['REQUIRE_INVITE'] !== 'true',
  listModels: () => {
    const s = credential.isConfigured() ? credential.secret() : null;
    return listModels(s ? { kind: credential.kind(), secret: s } : undefined);
  },
  log: (m: string) => console.log(m),
};
console.log(`  email: ${mailer.configured ? `on (${mailer.from})` : 'off (set RESEND_API_KEY)'}`);
console.log(`  admins: ${[...adminLogins].join(', ') || 'none'}`);
console.log(`  model credential: ${credential.isConfigured() ? credential.kind() : 'UNSET (runs will be refused)'}`);

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

interface IssuesPayload {
  action?: string;
  label?: { name?: string };
  issue?: { number?: number; title?: string; body?: string | null; state?: string; user?: { login?: string }; pull_request?: unknown };
  comment?: { body?: string; user?: { login?: string; type?: string }; id?: number; in_reply_to_id?: number; path?: string; diff_hunk?: string };
  sender?: { login?: string };
  repository?: { name?: string; owner?: { login?: string }; id?: number };
  installation?: { id?: number };
  number?: number;
  workflow_run?: {
    id?: number;
    name?: string;
    conclusion?: string | null;
    head_branch?: string;
    head_sha?: string;
    html_url?: string;
    event?: string;
    pull_requests?: Array<{ number?: number }>;
  };
  pull_request?: {
    number?: number;
    additions?: number;
    title?: string;
    body?: string | null;
    head?: { ref?: string };
    user?: { login?: string; type?: string };
  };
}

const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

/** Raise a per-tenant alert and, for actionable types, send one throttled email. Best-effort, never throws. */
async function notify(account: string, type: AlertType, message: string, extra?: { repo?: string; runId?: string }): Promise<void> {
  try {
    const alert = await alerts.raise({
      account: account.toLowerCase(),
      type,
      message,
      ...(extra?.repo ? { repo: extra.repo } : {}),
      ...(extra?.runId ? { runId: extra.runId } : {}),
    });
    if (type !== 'credential_invalid' && type !== 'budget_cap_reached') return; // only actionable types email
    if (!mailer.configured) return;
    const email = tenant.getAccount(account)?.email;
    if (!email) return;
    const last = await alerts.lastEmailedAt(account.toLowerCase(), type);
    if (last && clock.now().getTime() - last.getTime() < 24 * 3600 * 1000) return; // throttle: one per 24h
    const r = await mailer.sendAlertEmail(email, type, message, `${PUBLIC_URL}/app`);
    if (r.ok) await alerts.markEmailed(alert.id);
  } catch (err) {
    console.error('[notify] failed:', (err as Error).message);
  }
}

/** Background: mint a token and run the fix pipeline. Never throws to caller. */
async function processTrigger(event: string, source: TriggerSource, guidance: string | null, payload: IssuesPayload): Promise<void> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const issueNumber = payload.issue?.number;
  const installationId = payload.installation?.id;
  if (!owner || !repo || !issueNumber || !installationId || !APP_ID || !PRIVATE_KEY) {
    console.error('[process] missing owner/repo/issue/installation or App creds; skipping');
    return;
  }

  // Actor: for a slug-on-open trigger it is the issue author; for a label or a
  // command it is whoever performed the action (sender).
  const actorLogin =
    source === 'slug_pattern' ? payload.issue?.user?.login ?? '' : payload.sender?.login ?? payload.issue?.user?.login ?? '';
  repoNames.set(String(payload.repository?.id ?? 0), `${owner}/${repo}`);
  void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), `${owner}/${repo}`);

  // Multi-tenant: the account that owns this installation is the org/user it's
  // installed on. Resolve the credential: repo override -> account -> deployment.
  tenant.linkInstallation(installationId, owner);
  const repoFullName = `${owner}/${repo}`;
  const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
  if (!tenant.isRepoEnabled(repoFullName)) { console.log(`[process] ${repoFullName} is disabled; skipping`); return; }
  const budget = tenant.getBudget(accountLogin, defaults);
  const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
  const runCredential: CredentialProvider = resolved ? resolved.provider : credential;
  const repoSettings = tenant.getRepoSettings(repoFullName);
  // Each account brings its own Fly runner (repo override -> account).
  const flyConfig = tenant.resolveFly(accountLogin, repoFullName);

  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, installationId);
    const github = new RestGitHubClient({ owner, repo, token });

    // Choose the runner from RUNNER_BACKEND. The two production paths are
    // 'fly-machines' (ephemeral Fly Machine per run) and 'ssh' (a host you
    // own). 'local-claude' is the dev fallback (runs on this control-plane
    // host through the gateway). All three run the same agent flow.
    const backend = process.env['RUNNER_BACKEND'] ?? 'local-claude';
    const modelToken = runCredential.secret();
    let runnerForRun: RunnerBackend = runner;
    // SaaS: each account brings its own Fly runner. The deployment default Fly
    // is allowed only for admin accounts (and when REQUIRE_OWN_FLY is off).
    const flyDefaultAllowed = !REQUIRE_OWN_FLY || adminLogins.has(accountLogin.toLowerCase()) || tenant.isAdmin(accountLogin);
    if (backend === 'fly-machines' && !flyConfig && !flyDefaultAllowed) {
      await github.createIssueComment(issueNumber, "### quellbot\n\nThis account hasn't connected a **Fly.io runner** yet, so I can't run fixes here. Fixes run in your own ephemeral Fly Machines \u2014 connect yours in the console under **Connections \u2192 Fly.io** (API token, sandbox app, and image ref), then re-trigger.\n\nSetup guide: https://quellbot.vercel.app/#guide").catch(() => {});
      console.log(`[process] ${owner}/${repo}#${issueNumber} refused: no Fly runner for @${accountLogin}`);
      return;
    }
    if (backend === 'fly-machines') {
      const flyToken = flyConfig?.apiToken ?? (flyDefaultAllowed ? process.env['FLY_API_TOKEN'] : undefined);
      const flyApp = flyConfig?.app ?? (flyDefaultAllowed ? process.env['FLY_SANDBOX_APP'] : undefined);
      const image = flyConfig?.image ?? (flyDefaultAllowed ? process.env['SANDBOX_IMAGE_DIGEST'] : undefined);
      if (flyToken && flyApp && image && modelToken) {
        runnerForRun = new FlyMachinesRunner({ flyApiToken: flyToken, app: flyApp, image, cloneToken: token, modelToken, modelKind: runCredential.kind(), github, ...(repoSettings.env ? { extraEnv: repoSettings.env } : {}) });
      } else {
        console.error('[process] RUNNER_BACKEND=fly-machines but FLY_API_TOKEN/FLY_SANDBOX_APP/SANDBOX_IMAGE_DIGEST/credential missing; falling back to local');
      }
    } else if (backend === 'ssh') {
      const host = process.env['SSH_HOST'];
      const user = process.env['SSH_USER'];
      const keyPath = process.env['SSH_KEY_PATH'];
      if (host && user && keyPath && modelToken) {
        runnerForRun = new SshRunner({
          host,
          user,
          keyPath,
          ...(process.env['SSH_PORT'] ? { port: Number.parseInt(process.env['SSH_PORT'], 10) } : {}),
          cloneToken: token,
          modelToken,
          modelKind: runCredential.kind(),
          github,
          ...(repoSettings.env ? { extraEnv: repoSettings.env } : {}),
        });
      } else {
        console.error('[process] RUNNER_BACKEND=ssh but SSH_HOST/SSH_USER/SSH_KEY_PATH/credential missing; falling back to local');
      }
    }

    const defaultBranch = await github.getDefaultBranch();
    console.log(`[process] ${owner}/${repo}#${issueNumber} via ${source} by @${actorLogin}`);

    const decision = await evaluateTrigger(
      {
        deliveryGuid: `wh-${owner}-${repo}-${issueNumber}-${clock.now().getTime()}`,
        installationId: BigInt(installationId),
        repoId: BigInt(payload.repository?.id ?? 0),
        repoDefaultBranch: defaultBranch,
        installationActive: true,
        repoActive: true,
        issueNumber,
        actorId: 0n,
        actorLogin,
        source,
        guidance,
        monthlyCapCents: budget.monthlyCapCents,
        perRunCapCents: budget.perRunCapCents,
        maxConcurrency: defaults.maxConcurrency,
        defaultModelTier: repoSettings.modelTier ?? (process.env['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet'),
        // Explicit model id: repo override -> account default -> platform default.
        model: tenant.resolveModel(
          accountLogin,
          repoFullName,
          process.env['DEFAULT_MODEL'] || modelForTier(process.env['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet'),
        ),
      },
      { store, github, credential: runCredential, clock },
    );
    console.log(`[process] trigger verdict: ${decision.verdict}`);
    if (!decision.accepted) {
      if (decision.verdict === 'refused_budget') {
        await github.createIssueComment(issueNumber, `### quellbot\n\nThis account has reached its **${money(budget.monthlyCapCents)} monthly cap**, so I did not start a run. Raise the cap in the console under **Usage**, then re-trigger.`).catch(() => {});
        await notify(accountLogin, 'budget_cap_reached', `Monthly cap of ${money(budget.monthlyCapCents)} reached; a run on ${repoFullName}#${issueNumber} was refused.`, { repo: repoFullName });
      }
      return;
    }

    const terminal = await executeRun(
      { runId: decision.accepted.runId, repoFullName: `${owner}/${repo}`, config: decision.accepted.config, guidance: decision.accepted.guidance },
      { store, github, runner: runnerForRun, gatewayTokens, credential: runCredential, clock },
    );
    console.log(`[process] terminal: ${terminal.status}${terminal.prNumber ? ` (PR #${terminal.prNumber})` : ''}`);
    const abort = terminal.abortReason;
    const runId = decision.accepted.runId;
    if (abort === 'credential_invalid') await notify(accountLogin, 'credential_invalid', `A run on ${repoFullName}#${issueNumber} was stopped: the connected Claude token is no longer valid. Reconnect it in Connections.`, { repo: repoFullName, runId });
    else if (abort === 'rate_limited') await notify(accountLogin, 'rate_limited', `A run on ${repoFullName}#${issueNumber} hit an Anthropic rate or usage limit.`, { repo: repoFullName, runId });
    else if (abort === 'budget_exceeded' || abort === 'runaway_stopped') await notify(accountLogin, 'run_failed', `A run on ${repoFullName}#${issueNumber} was stopped at its per-run cap.`, { repo: repoFullName, runId });
  } catch (err) {
    console.error('[process] error:', (err as Error).message);
  }
}

/** Read the set of diff lines we can attach inline comments to (RIGHT side). */
function commentableLines(files: Array<{ filename: string; patch?: string }>): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const f of files) {
    if (!f.patch) continue;
    const set = new Set<number>();
    let newLine = 0;
    for (const raw of f.patch.split('\n')) {
      if (raw.startsWith('@@')) { const m = /\+(\d+)/.exec(raw); newLine = m ? parseInt(m[1]!, 10) : newLine; continue; }
      const c = raw[0];
      if (c === '\\') continue;       // "\ No newline at end of file"
      if (c === '-') continue;        // removed line, no new-side number
      if (c === '+' || c === ' ' || raw === '') { set.add(newLine); newLine++; }
    }
    map.set(f.filename, set);
  }
  return map;
}

/** Find quellbot's own summary comment on a PR (so re-reviews update it in place). */
async function findReviewComment(github: RestGitHubClient, prNumber: number): Promise<number | null> {
  try {
    const cs = await github.listIssueComments(prNumber);
    const hit = cs.find((c) => (c.user?.login ?? '').endsWith('[bot]') && (c.body ?? '').includes(REVIEW_MARKER));
    return hit ? hit.id : null;
  } catch { return null; }
}

async function editOrComment(github: RestGitHubClient, prNumber: number, id: number | null, body: string): Promise<void> {
  if (id) { try { await github.editIssueComment(id, body); return; } catch { /* fall through to a fresh comment */ } }
  await github.postIssueComment(prNumber, body).catch(() => {});
}

/** Resolve the model credential + model id + repo conventions for a PR account. */
async function reviewContext(github: RestGitHubClient, accountLogin: string, repoFullName: string, baseRef?: string): Promise<{ cred: { kind: 'claude_oauth_token' | 'anthropic_api_key'; secret: string }; model: string; conventions?: string } | null> {
  const resolved = resolveRunCredential(tenant, credential, accountLogin, repoFullName);
  const runCred = resolved ? resolved.provider : credential;
  const secret = runCred.isConfigured() ? runCred.secret() : null;
  if (!secret) return null;
  const model = tenant.resolveModel(accountLogin, repoFullName, process.env['DEFAULT_MODEL'] || modelForTier(process.env['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet'));
  const conventions = (await github.getFileText('CLAUDE.md', baseRef)) ?? (await github.getFileText('AGENTS.md', baseRef)) ?? undefined;
  return { cred: { kind: runCred.kind(), secret }, model, ...(conventions ? { conventions } : {}) };
}

function collectDiff(files: Array<{ filename: string; status?: string; additions?: number; deletions?: number; patch?: string }>, cap = 180_000): string {
  let diff = '';
  for (const f of files) {
    if (f.patch) diff += `\n--- ${f.filename} (${f.status ?? 'modified'}, +${f.additions ?? 0} -${f.deletions ?? 0}) ---\n${f.patch}\n`;
    if (diff.length > cap) { diff += '\n… (diff truncated for review)\n'; break; }
  }
  return diff;
}

/** Background: review a pull request. Shows live progress, posts inline comments plus a summary. Never throws to caller. */
async function processPrReview(payload: IssuesPayload, reReview = false): Promise<void> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const pr = payload.pull_request;
  const prNumber = pr?.number ?? payload.number;
  const installationId = payload.installation?.id;
  if (!owner || !repo || !prNumber || !installationId || !APP_ID || !PRIVATE_KEY) return;
  const repoFullName = `${owner}/${repo}`;
  repoNames.set(String(payload.repository?.id ?? 0), repoFullName);
  void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), repoFullName);

  const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
  const cfg = tenant.getPrReview(accountLogin);
  if (!cfg.on) return;
  if (!tenant.isRepoEnabled(repoFullName)) return;
  // Never review our own fix PRs or other bots.
  if ((pr?.head?.ref ?? '').startsWith('quellbot/') || pr?.user?.type === 'Bot') return;

  let progressId: number | null = null;
  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, installationId);
    const github = new RestGitHubClient({ owner, repo, token });

    // Live progress: eyes reaction + a single comment we edit in place (reused across re-reviews).
    await github.react(0n, { issueNumber: prNumber }).catch(() => {});
    progressId = await findReviewComment(github, prNumber);
    if (progressId) await github.editIssueComment(progressId, renderProgress('reading', reReview)).catch(() => {});
    else progressId = await github.postIssueComment(prNumber, renderProgress('reading', reReview)).catch(() => null);

    const prData = await github.getPullRequest(prNumber);
    const adds = prData.additions ?? 0;
    if (adds > cfg.maxAdds) {
      const msg = `### quellbot review\n\nThis PR adds **${adds.toLocaleString()}** lines, over the **${cfg.maxAdds.toLocaleString()}**-line threshold, so I skipped the automated review. Large PRs are hard to review well and risky to merge; please split it into smaller, focused PRs and I will review each one.\n\n<sub>Threshold is configurable per account in the quellbot console.</sub>\n${REVIEW_MARKER}`;
      await editOrComment(github, prNumber, progressId, msg);
      console.log(`[review] ${repoFullName}#${prNumber} too big (${adds} > ${cfg.maxAdds})`);
      return;
    }

    const files = await github.listPullFiles(prNumber);
    const diff = collectDiff(files);
    if (!diff.trim()) {
      await editOrComment(github, prNumber, progressId, `### quellbot review\n\nNothing textual to review in this diff.\n${REVIEW_MARKER}`);
      console.log(`[review] ${repoFullName}#${prNumber} no textual diff; skipping`);
      return;
    }

    const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
    if (!ctx) { console.log('[review] no credential; skipping'); return; }
    if (progressId) await github.editIssueComment(progressId, renderProgress('reviewing', reReview)).catch(() => {});
    console.log(`[review] ${repoFullName}#${prNumber} reviewing (+${adds}, model ${ctx.model}${ctx.conventions ? ', +conventions' : ''}${reReview ? ', re-review' : ''})`);
    let ciFailures = '';
    try {
      const checks = await github.listCheckRuns(prData.head.sha);
      const failed = checks.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out');
      if (failed.length) ciFailures = failed.map((c) => `- ${c.name}`).join('\n');
    } catch { /* CI status is best-effort context */ }
    const result = await reviewDiff(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff, ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(ciFailures ? { ciFailures } : {}) });
    if (!result) {
      await editOrComment(github, prNumber, progressId, `### quellbot review\n\nI could not produce a usable review this time, so nothing was posted to the diff.\n\n<sub>quellbot · advisory. This can happen on very large or unusual diffs.</sub>\n${REVIEW_MARKER}`);
      console.log('[review] model returned no usable review');
      return;
    }

    // Anchor findings to diff lines where we can; the rest go into the summary.
    const commentable = commentableLines(files);
    let placed: Array<{ path: string; line: number; side: 'RIGHT'; body: string }> = [];
    let unplaced: Finding[] = [];
    for (const f of result.findings) {
      if (f.severity !== 'praise' && f.line && commentable.get(f.file)?.has(f.line)) placed.push({ path: f.file, line: f.line, side: 'RIGHT', body: inlineBody(f) });
      else unplaced.push(f); // praise (and unanchorable findings) stay in the summary only
    }
    if (placed.length) {
      const body = `### quellbot review\n\n${result.summary}\n\n<sub>Inline notes on the diff below. Full summary in quellbot's comment. Model \`${ctx.model}\`.</sub>`;
      try {
        await github.createReviewWithComments(prNumber, body, placed);
      } catch (e) {
        console.error('[review] inline post failed, folding into summary:', (e as Error).message);
        unplaced = [...result.findings];
        placed = [];
      }
    }
    await editOrComment(github, prNumber, progressId, renderSummaryComment(result, ctx.model, unplaced, { reReview, placedCount: placed.length }));
    console.log(`[review] ${repoFullName}#${prNumber} posted (${placed.length} inline, ${unplaced.length} summary)`);
  } catch (err) {
    console.error('[review] error:', (err as Error).message);
  }
}

/** A human @-mentioned quellbot in a PR comment: reply conversationally, grounded in the diff. */
async function processPrCommentReply(payload: IssuesPayload): Promise<void> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const prNumber = payload.issue?.number;
  const installationId = payload.installation?.id;
  const question = payload.comment?.body ?? '';
  const commenter = payload.comment?.user?.login ?? '';
  if (!owner || !repo || !prNumber || !installationId || !APP_ID || !PRIVATE_KEY) return;
  if (commenter.endsWith('[bot]')) return; // never reply to bots (including ourselves)
  const repoFullName = `${owner}/${repo}`;
  const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
  if (!tenant.getPrReview(accountLogin).on) return;
  if (!tenant.isRepoEnabled(repoFullName)) return;
  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, installationId);
    const github = new RestGitHubClient({ owner, repo, token });
    const prData = await github.getPullRequest(prNumber);
    const files = await github.listPullFiles(prNumber);
    const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
    if (!ctx) return;
    let thread = '';
    try {
      const cs = await github.listIssueComments(prNumber);
      thread = cs.map((c) => `${c.user?.login ?? '?'}: ${c.body ?? ''}`).join('\n\n---\n\n');
    } catch { /* thread context is best-effort */ }
    const answer = await answerComment(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff: collectDiff(files, 150_000), ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(thread ? { thread } : {}), question });
    if (!answer) return;
    await github.postIssueComment(prNumber, `${answer}\n\n<sub>quellbot · advisory · model \`${ctx.model}\`.</sub>`);
    console.log(`[review] replied to @mention on ${repoFullName}#${prNumber}`);
  } catch (err) {
    console.error('[review] comment reply error:', (err as Error).message);
  }
}

/** A human @-mentioned quellbot on an inline review comment: reply in that thread. */
async function processReviewCommentReply(payload: IssuesPayload): Promise<void> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const prNumber = payload.pull_request?.number;
  const installationId = payload.installation?.id;
  const c = payload.comment;
  const question = c?.body ?? '';
  const commenter = c?.user?.login ?? '';
  if (!owner || !repo || !prNumber || !installationId || !APP_ID || !PRIVATE_KEY || !c?.id) return;
  if (commenter.endsWith('[bot]')) return;
  const repoFullName = `${owner}/${repo}`;
  const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
  if (!tenant.getPrReview(accountLogin).on) return;
  if (!tenant.isRepoEnabled(repoFullName)) return;
  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, installationId);
    const github = new RestGitHubClient({ owner, repo, token });
    const prData = await github.getPullRequest(prNumber);
    const files = await github.listPullFiles(prNumber);
    const ctx = await reviewContext(github, accountLogin, repoFullName, prData.base?.ref);
    if (!ctx) return;
    let thread = '';
    try {
      const all = await github.listReviewComments(prNumber);
      const rootId = c.in_reply_to_id ?? c.id;
      thread = all
        .filter((x) => x.id === rootId || x.in_reply_to_id === rootId)
        .sort((a, b) => a.id - b.id)
        .map((x) => `${x.user?.login ?? '?'}: ${x.body ?? ''}`)
        .join('\n\n---\n\n');
    } catch { /* thread context is best-effort */ }
    const q = `On \`${c.path ?? '(file)'}\`:\n\`\`\`diff\n${(c.diff_hunk ?? '').slice(0, 4000)}\n\`\`\`\nThe comment: ${question}`;
    const answer = await answerComment(ctx.cred, ctx.model, { title: prData.title, body: prData.body ?? '', diff: collectDiff(files, 120_000), ...(ctx.conventions ? { conventions: ctx.conventions } : {}), ...(thread ? { thread } : {}), question: q });
    if (!answer) return;
    await github.replyToReviewComment(prNumber, c.in_reply_to_id ?? c.id, `${answer}\n\n<sub>quellbot · advisory.</sub>`);
    console.log(`[review] replied to review-comment mention on ${repoFullName}#${prNumber}`);
  } catch (err) {
    console.error('[review] review-comment reply error:', (err as Error).message);
  }
}

/** Background: a workflow run failed. Read the failed jobs/logs, explain the likely cause, and comment. */
async function processCiFailure(payload: IssuesPayload): Promise<void> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const run = payload.workflow_run;
  const installationId = payload.installation?.id;
  if (!owner || !repo || !run?.id || !installationId || !APP_ID || !PRIVATE_KEY) return;
  const repoFullName = `${owner}/${repo}`;
  repoNames.set(String(payload.repository?.id ?? 0), repoFullName);
  void store.rememberRepoName(BigInt(payload.repository?.id ?? 0), repoFullName);

  const accountLogin = tenant.accountForInstallation(installationId) ?? owner;
  if (!tenant.getCiTriage(accountLogin).on) return;
  if (!tenant.isRepoEnabled(repoFullName)) return;

  try {
    const jwt = mintAppJwt(APP_ID, PRIVATE_KEY, Math.floor(clock.now().getTime() / 1000));
    const { token } = await createInstallationToken(jwt, installationId);
    const github = new RestGitHubClient({ owner, repo, token });

    const jobs = await github.listWorkflowJobs(run.id);
    const failedJobs = jobs.filter((j) => j.conclusion === 'failure');
    if (!failedJobs.length) { console.log(`[ci] ${repoFullName} run ${run.id} failed but no failed job found; skipping`); return; }
    const failedSummary = failedJobs
      .map((j) => {
        const steps = (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
        return `- ${j.name}${steps.length ? `: ${steps.join(', ')}` : ''}`;
      })
      .join('\n');
    const logs = await github.getJobLogs(failedJobs[0]!.id);

    // CI vs CD: an OPEN PR on the head commit means CI (comment on the PR). A merge commit
    // on the default branch with no open PR means CD (notify on the commit, no fix offer).
    let prNum: number | undefined;
    try {
      const pulls = run.head_sha ? await github.listPullsForSha(run.head_sha) : [];
      prNum = pulls.find((pp) => pp.state === 'open')?.number ?? run.pull_requests?.map((pp) => pp.number).find(Boolean);
    } catch {
      prNum = run.pull_requests?.[0]?.number;
    }
    const kind: 'ci' | 'cd' = prNum ? 'ci' : 'cd';
    let diff = '';
    let changeTitle: string | undefined;
    if (prNum) {
      const prData = await github.getPullRequest(prNum).catch(() => null);
      changeTitle = prData?.title;
      diff = collectDiff(await github.listPullFiles(prNum).catch(() => []), 60_000);
    } else if (run.head_sha) {
      const c = await github.getCommit(run.head_sha).catch(() => null);
      changeTitle = c?.message?.split('\n')[0];
      diff = collectDiff(c?.files ?? [], 60_000);
    }

    const ctx = await reviewContext(github, accountLogin, repoFullName, run.head_branch);
    if (!ctx) { console.log('[ci] no credential; skipping'); return; }
    console.log(`[ci] ${repoFullName} run ${run.id} triaging (${failedJobs.length} failed job(s), model ${ctx.model})`);
    const analysis = await analyzeCiFailure(ctx.cred, ctx.model, {
      workflow: run.name ?? 'CI',
      failed: failedSummary,
      logTail: logs,
      branch: run.head_branch ?? '',
      sha: run.head_sha ?? '',
      ...(changeTitle ? { changeTitle } : {}),
      ...(diff ? { diff } : {}),
      ...(ctx.conventions ? { conventions: ctx.conventions } : {}),
    });
    if (!analysis) { console.log('[ci] model returned no triage; skipping'); return; }
    const body = renderCiComment(analysis, ctx.model, run.html_url ?? '', kind);
    if (prNum) await github.createIssueComment(prNum, body);
    else if (run.head_sha) await github.createCommitComment(run.head_sha, body);
    console.log(`[ci] ${repoFullName} run ${run.id} triaged (${kind}) -> ${prNum ? `PR #${prNum}` : `commit ${(run.head_sha ?? '').slice(0, 7)}`}`);
  } catch (err) {
    console.error('[ci] error:', (err as Error).message);
  }
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readRawBody(req);
  const headers = {
    signature256: req.headers['x-hub-signature-256'] as string | undefined,
    event: req.headers['x-github-event'] as string | undefined,
    deliveryGuid: req.headers['x-github-delivery'] as string | undefined,
  };

  const verified = verifyWebhook(WEBHOOK_SECRET, raw, headers);
  if (!verified.ok) {
    await store.bumpCounter('webhook_bad_signature');
    return json(res, 401, { error: verified.reason });
  }
  const fresh = await store.claimDelivery(headers.deliveryGuid!);
  if (!fresh) return json(res, 202, { status: 'duplicate_delivery' });

  let payload: IssuesPayload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(res, 202, { status: 'unparseable' });
  }

  // Pull-request review path (separate from the issue -> fix path).
  if ((headers.event ?? '') === 'pull_request') {
    const act = payload.action ?? '';
    if (act === 'opened' || act === 'reopened' || act === 'ready_for_review') {
      json(res, 202, { status: 'accepted_for_review' });
      void processPrReview(payload, false);
    } else if (act === 'synchronize') {
      // New commits pushed to the PR: re-review, updating the same summary in place.
      json(res, 202, { status: 'accepted_for_rereview' });
      void processPrReview(payload, true);
    } else {
      json(res, 202, { status: 'ignored', event: 'pull_request', action: act });
    }
    return;
  }

  // Inline review-comment replies: only when quellbot is @-mentioned.
  if ((headers.event ?? '') === 'pull_request_review_comment') {
    if ((payload.action ?? '') === 'created' && mentionsBot(payload.comment?.body)) {
      json(res, 202, { status: 'accepted_review_comment' });
      void processReviewCommentReply(payload);
    } else {
      json(res, 202, { status: 'ignored', event: 'pull_request_review_comment' });
    }
    return;
  }

  // A PR conversation comment that @-mentions quellbot: reply (not the /fix path).
  if ((headers.event ?? '') === 'issue_comment' && (payload.action ?? '') === 'created' && payload.issue?.pull_request && mentionsBot(payload.comment?.body)) {
    json(res, 202, { status: 'accepted_pr_comment' });
    void processPrCommentReply(payload);
    return;
  }

  // CI failure triage: a GitHub Actions workflow finished failing.
  if ((headers.event ?? '') === 'workflow_run') {
    if ((payload.action ?? '') === 'completed' && payload.workflow_run?.conclusion === 'failure') {
      json(res, 202, { status: 'accepted_ci' });
      void processCiFailure(payload);
    } else {
      json(res, 202, { status: 'ignored', event: 'workflow_run', action: payload.action });
    }
    return;
  }

  // Per-repo trigger overrides (set in the dashboard) win over the defaults.
  const rOwner = payload.repository?.owner?.login;
  const rName = payload.repository?.name;
  const dflt = { label: DEFAULT_CONFIG.trigger.label, slugs: DEFAULT_CONFIG.trigger.slugs, command: DEFAULT_CONFIG.trigger.command };
  const triggers = rOwner && rName ? tenant.resolveTriggers(rOwner, `${rOwner}/${rName}`, dflt) : { ...dflt, slugs: [...dflt.slugs] };
  const routed = routeIssueEvent(headers.event ?? '', payload, {
    triggerLabel: triggers.label,
    slugs: triggers.slugs,
    command: triggers.command,
  });
  if (!routed) return json(res, 202, { status: 'ignored', event: headers.event });

  // Acknowledge fast; run the pipeline in the background.
  json(res, 202, { status: 'accepted_for_processing', source: routed.source });
  void processTrigger(headers.event ?? '', routed.source, routed.guidance, payload);
}

function opsAuthed(url: string): boolean {
  if (!OPS_TOKEN) return true; // no token set = open (dev)
  const token = new URL(url, 'http://x').searchParams.get('token');
  return token !== null && timingSafeEqualStr(token, OPS_TOKEN);
}

async function buildOpsState(): Promise<OpsState> {
  const [runs, counters] = await Promise.all([store.listRuns(100), store.counterSnapshot()]);
  return {
    service: 'quellbot',
    config: {
      runnerBackend: RUNNER_BACKEND,
      modelTier: process.env['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet',
      credentialKind: credential.kind(),
      credentialConfigured: credential.isConfigured(),
      appId: APP_ID ?? null,
      perRunCapCents: defaults.perRunCapCents,
      monthlyCapCents: defaults.monthlyCapCents,
      maxConcurrency: defaults.maxConcurrency,
      maxModelCallsPerRun: defaults.maxModelCallsPerRun,
    },
    counters,
    runs: runs.map((r) => {
      const repo = repoNames.get(String(r.repoId)) ?? String(r.repoId);
      const named = repoNames.has(String(r.repoId));
      return {
        id: r.id,
        repo,
        issueNumber: r.issueNumber,
        status: r.status,
        subPhase: r.subPhase,
        model: r.model,
        costCents: r.costCents,
        prNumber: r.prNumber,
        prUrl: r.prNumber && named ? `https://github.com/${repo}/pull/${r.prNumber}` : null,
        createdAt: r.createdAt.toISOString(),
        finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
        errorCode: r.errorCode ?? r.abortReason ?? null,
      };
    }),
  };
}

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  // Invitation-based SaaS dashboard (OAuth login + per-account/repo config).
  const path = url.split('?')[0] ?? '/';
  if (path === '/' || path.startsWith('/auth') || path === '/app' || path.startsWith('/app/')) {
    handleDashboard(req, res, dashboardDeps)
      .then((handled) => {
        if (!handled && !res.headersSent) json(res, 404, { error: 'not_found' });
      })
      .catch((err) => {
        console.error('[dashboard] error', err);
        if (!res.headersSent) json(res, 500, { error: 'internal' });
      });
    return;
  }
  if (req.method === 'GET' && url === '/healthz') {
    return json(res, 200, { ok: true, service: 'quellbot', appConfigured: Boolean(APP_ID && PRIVATE_KEY), credential: credential.isConfigured() });
  }
  if (req.method === 'GET' && (url === '/ops' || url.startsWith('/ops?'))) {
    if (!opsAuthed(url)) return json(res, 401, { error: 'ops_token_required' });
    const html = opsPageHtml();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html) });
    return res.end(html);
  }
  if (req.method === 'GET' && url.startsWith('/ops/api/state')) {
    if (!opsAuthed(url)) return json(res, 401, { error: 'ops_token_required' });
    buildOpsState().then((s) => json(res, 200, s)).catch((err) => json(res, 500, { error: String(err) }));
    return;
  }
  if (url.startsWith('/gateway/')) {
    const subpath = url.slice('/gateway'.length); // e.g. /v1/messages
    handleGatewayProxy(req, res, subpath, { gatewayTokens, store, credential, maxCalls: defaults.maxModelCallsPerRun, log: (m) => console.log(m) }).catch((err) => {
      console.error('[gateway] error', err);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
    });
    return;
  }
  if (req.method === 'POST' && url === '/webhooks/github') {
    handleWebhook(req, res).catch((err) => {
      console.error('[webhook] error', err);
      json(res, 500, { error: 'internal' });
    });
    return;
  }
  json(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => {
  console.log(`quellbot listening on :${PORT}  (app=${APP_ID ?? 'unset'}, runner=${RUNNER_BACKEND})`);
  console.log(`  POST /webhooks/github   <- point your smee tunnel here`);
  console.log(`  GET  /ops               <- control panel${OPS_TOKEN ? ' (append ?token=…)' : ' (open; set OPS_TOKEN to lock)'}`);
});
