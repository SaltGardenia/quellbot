/**
 * The quellbot console. A faithful implementation of the Claude Design system
 * in `design/DESIGN.md` (source of truth): a 262px sidebar + blurred header
 * shell with Overview, Runs, Run detail, Repositories, Connections, Usage
 * and Alerts views, dark + light themes, Geist type.
 *
 * Server-rendered (raw node:http, zero deps). Real data comes from `deps.data`
 * (runs, spend, counters); connections are verified live against the provider
 * APIs ("test on connect"). GitHub OAuth sign-in, open to everyone.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';

/**
 * The design tokens, shared with the marketing site. One file is the source of
 * truth for both surfaces (web/assets/tokens.css; the Docker image copies it),
 * so the accent is changed in exactly one place.
 */
const TOKENS_CSS = readFileSync(new URL('../../web/assets/tokens.css', import.meta.url), 'utf8');
import { signCookie, verifyCookie, generateToken, timingSafeEqualStr } from '../shared/crypto.ts';
import { verifyClaudeCredential, verifyCodexCredential, verifyFly } from '../shared/verify.ts';
import { connectCredential, type ConnectKind } from '../tenant/connect-credential.ts';
import { laneStaticModels, laneEfforts, DEFAULT_CODEX_EFFORT } from '../shared/lane.ts';
import { CURRENT_TERMS_VERSION, TERMS_URL, PRIVACY_URL, SUPPORT_EMAIL, needsConsent } from '../shared/terms.ts';
import { readCappedBody, multipartBoundary, parseMultipart } from './body.ts';
import {
  FEEDBACK_CATEGORIES,
  MAX_FEEDBACK_BODY_BYTES,
  MAX_FEEDBACK_IMAGES,
  MAX_FEEDBACK_IMAGE_BYTES,
  MAX_FEEDBACK_IMAGE_MB,
  MAX_FEEDBACK_MESSAGE_CHARS,
  feedbackPromise,
  validateFeedback,
  type FeedbackReport,
} from '../shared/feedback.ts';
import { planForStatus, planNeedsAttention, subscriptionIsBillable } from '../tenant/plan.ts';
import { isAdminLogin } from '../tenant/admin.ts';
import { AdminData, PULSE_DAYS } from './admin-data.ts';
import { ADMIN_RUNS_PAGE_SIZE, viewAdminAccount, viewAdminAccounts, viewAdminPulse, viewAdminRuns } from './admin-views.ts';
import { ACCOUNTS_PAGE_SIZE, ACCOUNT_PAGE_SIZES, type AccountsQuery } from './admin-data.ts';
import { asAccountFilter, asAccountSort, asAdminRunFilter, decodeRunCursor, encodeRunCursor, type AdminRunsQuery } from '../domain/admin.ts';
import type { TenantStore, RepoSettings } from '../tenant/store.ts';
import { DEFAULT_ACCOUNT_TRIGGERS } from '../tenant/store.ts';
import type { Alert, AlertStore } from '../ports/index.ts';
import {
  FEED_FILTERS,
  FEED_FILTER_LABELS,
  asFeedFilter,
  type FeedCounts,
  type FeedFilter,
  type FeedUsage,
  type RepoUsage,
} from '../domain/feed.ts';
import type { ModelInfo } from '../shared/models.ts';
import type { CredentialKind, PrState } from '../domain/types.ts';

export interface InstallStatus {
  installed: boolean;
  repoCount?: number;
  repos?: string[];
  /** Lowercased full names of the PRIVATE repos, so the console can show which
   *  ones the plan gate is holding. */
  privateRepos?: string[];
  detail: string;
}

/** A run as the console renders it (built by main.ts from the run store). */
export interface RunRow {
  id: string;
  repo: string;
  issue: number;
  title: string;
  status: string;
  model: string;
  costCents: number;
  createdAt: string; // ISO
  finishedAt: string | null;
  prNumber: number | null;
  /** What that pull request became. Absent on an activity row, which never
   *  opened one. */
  prState?: PrState;
  subPhase?: string | null;
  kind?: string;   // review | ci_triage | reply | hotfix; absent = a fix run
  url?: string;    // external link (GitHub PR/commit) for non-fix activity
}

export interface RunDetail extends RunRow {
  events: Array<{ ts: string; kind: string; detail: Record<string, unknown> }>;
  policyVerdict: unknown;
  report: unknown;
  baseBranch: string;
  branchName: string | null;
  infraUsd?: number;      // estimated Fly infra cost for this run
  subsidized?: boolean;   // model cost was covered by a flat subscription
}

/**
 * Everything the console needs about an account that is NOT a page of rows.
 *
 * This used to carry the account's whole run list, which meant every page paid
 * for every run the account had ever done and a busy tenant silently lost its
 * newest rows off the end of a 200-row window. It now carries aggregates the
 * store computed, plus two deliberately small row lists for the Overview.
 */
export interface Snapshot {
  /** Feed row counts per chip bucket, over the account's whole history. */
  counts: FeedCounts;
  /** Trailing-window totals: the Overview tiles, the sparkline, spend by repo. */
  usage: FeedUsage;
  /** The newest rows, for the Overview's live feed. Bounded, never the feed. */
  recent: RunRow[];
  /** Fix runs whose pull request is still open, newest first. Bounded for
   *  rendering, and narrowed by the same predicate as `waitingTotal`. */
  waiting: RunRow[];
  /** How many there are in total, which is what the tile reports: `waiting` is
   *  capped, so counting it would under-report a busy account. */
  waitingTotal: number;
  spendCents: number;        // billed model spend this month (the capped figure)
  monthlyCapCents: number;
  maxCalls: number;
  subsidized: boolean;       // account pays a flat Claude subscription (OAuth), not metered API
  subsidizedCents: number;   // model cost this month when subsidized: shown for visibility, never capped
  infraUsd: number;          // estimated Fly infra cost this month (est, not billed by quellbot)
}

/** What `/app/runs` asks for: one page of the feed, narrowed by the chips. */
export interface RunsQuery {
  filter: FeedFilter;
  /** Exact "owner/repo" from the repository picker. */
  repo?: string;
  /** Free text from the topbar search box. */
  q?: string;
  /** Opaque cursor token from `?before=`; absent means the newest page. */
  before?: string;
  limit: number;
}

/** One page of the feed plus the chip counts for the same narrowing. */
export interface RunsPage {
  rows: RunRow[];
  /** Counts under the current repo/search narrowing, so the chips add up. */
  counts: FeedCounts;
  /** Cursor token for the next (older) page; null at the end of the feed. */
  next: string | null;
}

export interface DashboardData {
  snapshot(login: string, isAdmin: boolean): Promise<Snapshot>;
  /** One account-scoped page of the run feed. Never reads the whole ledger. */
  runs(login: string, isAdmin: boolean, query: RunsQuery): Promise<RunsPage>;
  run(login: string, isAdmin: boolean, id: string): Promise<RunDetail | null>;
}

export interface DashboardDeps {
  tenant: TenantStore;
  data: DashboardData;
  alerts: AlertStore;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  publicUrl: string;
  installUrl: string;
  adminLogins: Set<string>;
  /**
   * Deployment-wide reads for the operator console. Absent means this
   * deployment has no admin surface at all, and the routes 404 through to the
   * usual redirect; present does NOT mean the caller may use it, which is what
   * the isAdmin check at the route is for.
   */
  admin?: AdminData;
  verifyInstall: (login: string) => Promise<InstallStatus>;
  listModels: () => Promise<ModelInfo[]>;
  /** Whether each lane can actually run for this account, so the UI never
   * offers a lane that would fail. Claude may fall back to a deployment
   * credential; codex is account-only. */
  laneStatus: (login: string) => { claude: boolean; codex: boolean };
  /** Mint a short-lived code for the `npx quellbot-connect` onboarding command. */
  createConnectCode: (login: string) => { code: string; expiresInSec: number };
  /** Live OpenAI model list for an account's codex lane (empty for ChatGPT tokens). */
  listCodexModels: (login: string) => Promise<ModelInfo[]>;
  flyDefaults: { app: string; image: string };
  /**
   * Deliver a feedback report to the support inbox. Omitted when the
   * deployment has no mailer, and the widget then says so and gives the
   * address rather than pretending a report was sent.
   */
  sendFeedback?: (report: FeedbackReport) => Promise<{ ok: boolean; error?: string }>;
  /** APP_VERSION, attached to a feedback report so it names what was deployed. */
  appVersion?: string;
  /** Called once when sign-in creates a brand-new account (welcome mail). */
  onAccountCreated?: (login: string) => void;
  /**
   * Called once when a deletion is accepted, with the address captured BEFORE
   * the soft delete cleared it. Best effort, like the welcome mail: the account
   * is already gone by the time this runs and a failed send must not undo that.
   */
  onAccountDeleted?: (login: string, o: { email?: string; subscriptionCancelled: boolean }) => void;
  /**
   * Absent when Dodo is not configured (local dev, CI), which is why it is
   * optional rather than a disabled object: with no billing there is no plan,
   * no upsell, and nothing gated, so the UI omits the whole surface.
   */
  billing?: {
    /** Where a fresh checkout sends the user; the plan is granted by webhook. */
    startCheckout: (login: string, period: 'monthly' | 'yearly') => Promise<string>;
    /** Hosted portal to change or cancel; null before anyone has ever paid. */
    portalLink: (login: string) => Promise<string | null>;
    /**
     * Stop the account's subscription renewing. Throws when it could not be
     * cancelled, and the caller must treat that as "still billing": deleting
     * anyway would leave someone charged with no console left to stop it from.
     */
    cancelSubscription: (login: string) => Promise<void>;
    proLabel: string;
    yearlyLabel: string;
  };
  log?: (m: string) => void;
}

/** The account-credential forms on the Connections page. */
const CREDENTIAL_FORMS: Array<{
  path: string;
  flash: string;
  kindOf: (v: string | undefined) => ConnectKind;
  clear: (deps: DashboardDeps, login: string) => void;
}> = [
  {
    path: '/app/api/credential',
    flash: 'claude',
    kindOf: (v) => (v === 'anthropic_api_key' ? 'claude_api_key' : 'claude_oauth'),
    clear: (deps, login) => deps.tenant.clearAccountCredential(login),
  },
  {
    path: '/app/api/codex',
    flash: 'codex',
    kindOf: (v) => (v === 'chatgpt_token' ? 'codex_chatgpt' : 'codex_api_key'),
    clear: (deps, login) => deps.tenant.clearCodexCredential(login),
  },
];

const COOKIE = 'qb_session';
const STATE = 'qb_state';
const THEME = 'qb_theme';
/** Where to land after sign-in; set by /auth/github?next=, honored once. */
const NEXT = 'qb_next';

type View = 'overview' | 'setup' | 'runs' | 'run' | 'repos' | 'conn' | 'triggers' | 'usage' | 'billing' | 'alerts' | 'admin' | 'adminRuns' | 'adminAccounts' | 'adminAccount';

// ------------------------------- plumbing -------------------------------

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers['cookie'] ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * The address to send transactional mail to.
 *
 * Prefers the primary VERIFIED address from /user/emails. Unverified addresses
 * are skipped deliberately: sending to one means mailing an address the owner
 * has never proven they control, which is both a deliverability problem and a
 * way to have quellbot send mail to a stranger. Falls back to the public
 * profile address, then to nothing, and never throws: a failure here must not
 * be able to break sign-in.
 */
async function primaryVerifiedEmail(accessToken: string, publicEmail: string | null): Promise<string | null> {
  try {
    const res = await fetch('https://api.github.com/user/emails', {
      headers: { authorization: `Bearer ${accessToken}`, 'user-agent': 'quellbot', accept: 'application/vnd.github+json' },
    });
    if (res.ok) {
      const list = (await res.json()) as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
      const hit = list.find((e) => e.primary && e.verified && e.email) ?? list.find((e) => e.verified && e.email);
      if (hit?.email) return hit.email;
    }
  } catch { /* fall through to the public address */ }
  return publicEmail;
}

const SESSION_TTL_MS = 7 * 864e5;
/** The signed session value carries its issue time, so a captured cookie stops working after the TTL even though the secret never rotates. */
export function sessionCookieValue(login: string, sessionSecret: string, now = Date.now()): string {
  return signCookie(`${login}|${now}`, sessionSecret);
}
export function sessionLogin(req: IncomingMessage, sessionSecret: string, now = Date.now()): string | null {
  const c = cookies(req)[COOKIE];
  const v = c ? verifyCookie(c, sessionSecret) : null;
  if (!v) return null;
  const bar = v.lastIndexOf('|');
  if (bar <= 0) return null; // legacy cookie without an issue time: sign in again
  const issued = Number(v.slice(bar + 1));
  if (!Number.isFinite(issued) || issued > now || now - issued > SESSION_TTL_MS) return null;
  return v.slice(0, bar);
}

/**
 * Read a dashboard form body. Capped: these are settings forms and pasted
 * credentials, so 1MB is already generous, and without a limit a signed-in
 * (or merely session-less) caller can make the process buffer arbitrarily much.
 * Oversized bodies read as empty, which every caller already treats as a
 * missing field rather than a valid value.
 */
const MAX_FORM_BYTES = 1_000_000;

/**
 * Read a dashboard form body, or null when it is too large.
 *
 * NULL, not `{}`. Handlers read checkboxes as "present or not", so an empty
 * object is indistinguishable from a form with every box unticked: an oversized
 * body used to silently save slugOn=false, autoBuild=false and labelingOn=false,
 * meaning a megabyte pasted into one field turned three features off instead of
 * being rejected. Callers must treat null as refuse, never as "no fields set".
 */
async function readBody(req: IncomingMessage): Promise<Record<string, string> | null> {
  try {
    const raw = await readCappedBody(req, MAX_FORM_BYTES);
    return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  } catch {
    return null;
  }
}

export const FEEDBACK_PATH = '/app/api/feedback';

/**
 * Take one report from the feedback widget and mail it to support.
 *
 * Everything the endpoint needs to be safe is already in place by the time
 * this runs: the caller is signed in, past the consent gate, past the CSRF
 * origin check, and inside the tight `feedback` rate-limit bucket. What is left
 * is this handler's own job: read a BOUNDED body (the widget's multipart form
 * is the one body the generic reader skips), trust nothing in it, and answer
 * with a sentence the panel can show the user as-is.
 *
 * The plan comes from the account, never from the request, because the plan is
 * what decides the promise we make back.
 */
async function handleFeedback(
  req: IncomingMessage,
  deps: DashboardDeps,
  login: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!deps.sendFeedback) {
    return { status: 503, body: { ok: false, detail: 'Sending feedback is not set up on this deployment.' } };
  }
  const boundary = multipartBoundary(req.headers['content-type']);
  if (!boundary) {
    return { status: 400, body: { ok: false, detail: 'That form could not be read. Reload the page and try again.' } };
  }
  let raw: Buffer;
  try {
    raw = await readCappedBody(req, MAX_FEEDBACK_BODY_BYTES);
  } catch {
    return { status: 413, body: { ok: false, detail: `That is more than ${MAX_FEEDBACK_IMAGE_MB} MB of images. Send fewer, or smaller ones.` } };
  }
  // One part per field plus the images, and a couple spare: a body made of
  // nothing but empty parts stops being scanned rather than being counted.
  const parts = parseMultipart(raw, boundary, MAX_FEEDBACK_IMAGES + 6);
  const field = (name: string): string =>
    parts.find((pt) => pt.name === name && pt.filename === undefined)?.data.toString('utf8').trim() ?? '';

  const valid = validateFeedback({
    category: field('category'),
    message: field('message'),
    uploads: parts.filter((pt) => pt.name === 'image' && pt.filename !== undefined).map((pt) => ({ filename: pt.filename ?? '', data: pt.data })),
  });
  if (!valid.ok) return { status: 400, body: { ok: false, detail: valid.detail } };

  const plan = planForStatus(deps.tenant.subscriptionStatus(login));
  const account = deps.tenant.getAccount(login);
  const sent = await deps.sendFeedback({
    category: valid.category,
    message: valid.message,
    images: valid.images,
    login,
    plan,
    ...(account?.email ? { email: account.email } : {}),
    // Only ever a console path of our own: the widget reports where the user
    // was, and an arbitrary string from the request has no business landing in
    // a mail we send ourselves.
    page: safeAppPath(field('page')) ?? '/app',
    version: deps.appVersion ?? 'dev',
  });
  if (!sent.ok) {
    deps.log?.(`[feedback] @${login} report could not be sent: ${sent.error ?? 'unknown'}`);
    return { status: 502, body: { ok: false, detail: 'We could not send that just now.' } };
  }
  deps.log?.(`[feedback] @${login} (${plan}) sent a ${valid.category} report with ${valid.images.length} image(s)`);
  return { status: 200, body: { ok: true, promise: feedbackPromise(plan) } };
}

/** A client fetch sends this header so the endpoint answers 204 instead of a redirect (no page reload). */
function isXhr(req: IncomingMessage): boolean {
  return (req.headers['x-requested-with'] ?? '') === 'fetch';
}

/**
 * CSRF defence for state-changing requests: the browser must say the request
 * came from our own origin.
 *
 * The session cookie is SameSite=Lax, which already stops a cross-site form
 * POST from carrying it, so this is the second lock rather than the only one.
 * `requireHeader` decides what an absent Origin AND Referer means, and both
 * answers are correct for their surface:
 *
 *  - Browser surfaces (`/app`) pass true. Every browser sends Origin on a
 *    cross-site POST, so absence is not a normal browser request and trusting
 *    it lets anything that strips the header walk through the gate.
 *  - Non-browser callers (the connect CLI on /api/connect) pass false: curl and
 *    Node send neither header, and they cannot be induced to carry a victim's
 *    cookie, which is the whole premise of CSRF.
 */
export function sameOrigin(
  headers: { origin?: string | undefined; referer?: string | undefined },
  publicUrl: string,
  requireHeader = false,
): boolean {
  const claimed = headers.origin || headers.referer;
  if (!claimed) return !requireHeader;
  try {
    return new URL(claimed).origin === new URL(publicUrl).origin;
  } catch {
    return false; // an unparseable Origin is a forgery attempt, not a bare client
  }
}

/**
 * The repos (lowercased "owner/repo") the signed-in account actually has the
 * quellbot App installed on. Repo-settings writes are gated on this so one user
 * can never configure, disable, or plant a credential/env on another tenant's
 * repo. Fails CLOSED (owns nothing) if the live install check errors.
 */
async function ownedRepos(deps: DashboardDeps, login: string): Promise<Set<string>> {
  try {
    const inst = await deps.verifyInstall(login);
    return new Set((inst.repos ?? []).map((r) => r.toLowerCase()));
  } catch {
    return new Set();
  }
}

function redirect(res: ServerResponse, location: string, setCookie?: string | string[]): void {
  const headers: Record<string, string | string[]> = { location };
  if (setCookie) headers['set-cookie'] = setCookie;
  res.writeHead(302, headers);
  res.end();
}
function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}
/**
 * Whether cookies may carry the Secure flag.
 *
 * Set from the deployment's own PUBLIC_URL rather than per-request, because a
 * request's own scheme is http behind Fly's TLS-terminating proxy and would
 * make production look insecure. Local dev on http://localhost must NOT set
 * Secure or the browser drops the cookie and sign-in silently fails.
 */
let secureCookies = false;
export function setSecureCookies(on: boolean): void { secureCookies = on; }

function cookie(name: string, value: string, maxAge: number): string {
  // Secure keeps the session cookie off any plaintext request. Without it a
  // single http:// link to the console leaks a valid session to the network.
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;
}
function themeCookie(req: IncomingMessage): 'dark' | 'light' {
  return cookies(req)[THEME] === 'light' ? 'light' : 'dark';
}

/**
 * Validate a "where to go after sign-in" destination. Anything but a printable
 * console-local path is dropped: an absolute URL or exotic characters would
 * turn the sign-in flow into an open redirect or a header-injection vector.
 */
export function safeAppPath(v: string | null | undefined): string | null {
  if (!v || v.length > 512 || !v.startsWith('/app')) return null;
  if (/[^\x20-\x7e]/.test(v)) return null;
  return v;
}

// ------------------------------- routing -------------------------------

export async function handleDashboard(req: IncomingMessage, res: ServerResponse, deps: DashboardDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', deps.publicUrl);
  const path = url.pathname;

  if (path === '/') {
    redirect(res, '/app');
    return true;
  }

  if (path === '/auth/github') {
    if (!deps.clientId || !deps.clientSecret) {
      html(res, 500, minimalPage('Sign-in is unavailable', 'Sign-in is not set up on this deployment yet. This is on our side, not yours; write to support and we will sort it out.', themeCookie(req)));
      return true;
    }
    const state = generateToken().slice(0, 24);
    const setCookies = [cookie(STATE, state, 600)];
    // Where to land after sign-in (e.g. checkout, from a pricing-page CTA).
    // Only console-local paths are ever honored, or this is an open redirect.
    // It rides a short-lived cookie because GitHub owns the query string for
    // the whole OAuth round-trip.
    const next = safeAppPath(url.searchParams.get('next'));
    if (next) setCookies.push(cookie(NEXT, next, 600));
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', deps.clientId);
    authorize.searchParams.set('redirect_uri', `${deps.publicUrl}/auth/github/callback`);
    authorize.searchParams.set('state', state);
    // Without this the token cannot read /user/emails, and GitHub only returns
    // an address on /user if the user made it public, which most have not. No
    // address means no welcome mail and no health alerts, so the feature would
    // silently do nothing for nearly everyone.
    authorize.searchParams.set('scope', 'user:email');
    redirect(res, authorize.toString(), setCookies);
    return true;
  }

  if (path === '/auth/github/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const jar = cookies(req);
    const jarState = jar[STATE];
    if (!code || !state || !jarState || !timingSafeEqualStr(state, jarState)) {
      html(res, 400, signinPage(deps, themeCookie(req)));
      return true;
    }
    try {
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: deps.clientId, client_secret: deps.clientSecret, code }),
      });
      const tok = (await tokenRes.json()) as { access_token?: string };
      if (!tok.access_token) throw new Error('no access token');
      const userRes = await fetch('https://api.github.com/user', {
        headers: { authorization: `Bearer ${tok.access_token}`, 'user-agent': 'quellbot', accept: 'application/vnd.github+json' },
      });
      const user = (await userRes.json()) as { login?: string; email?: string | null };
      if (!user.login) throw new Error('no user');
      const login = user.login;
      const email = await primaryVerifiedEmail(tok.access_token, user.email ?? null);

      // The allowlist alone, deliberately: this decides whether to SEED the
      // admin role, and the durable half of isAdminLogin reads the very role
      // the next line is about to write.
      const isAdmin = deps.adminLogins.has(login.toLowerCase());
      const isNewAccount = !deps.tenant.getAccount(login);
      // A soft-deleted account that signs in before the purge is reactivated;
      // its secrets are gone, so setup starts over.
      const reactivated = deps.tenant.reactivateAccount(login);
      deps.tenant.ensureAccount(login, isAdmin ? 'admin-seed' : 'oauth', {
        ...(isAdmin ? { role: 'admin' as const } : {}),
        ...(email ? { email } : {}),
      });
      // Isolated: this is optional mail running INSIDE the OAuth callback. A
      // synchronous throw would fail sign-in after the account already exists,
      // and the retry would see an existing account and skip the welcome
      // forever, losing both the session and the email.
      if (isNewAccount) {
        try {
          void Promise.resolve(deps.onAccountCreated?.(login)).catch((e: unknown) =>
            deps.log?.(`[welcome] ${(e as Error).message}`));
        } catch (e) {
          deps.log?.(`[welcome] ${(e as Error).message}`);
        }
      }
      // The /app guard would redirect here anyway; going straight there saves a
      // hop and makes the consent step the first thing a new account sees. A
      // destination captured at /auth/github (checkout, from a pricing CTA)
      // beats the overview; consent still interposes first and then forwards
      // to the same place, so NEXT is only cleared when consent won't need it.
      const needConsent = needsConsent(deps.tenant.acceptedTermsVersion(login));
      const next = safeAppPath(jar[NEXT]);
      redirect(res, needConsent ? '/app/consent' : next ?? '/app', [
        cookie(COOKIE, sessionCookieValue(login, deps.sessionSecret), 604800),
        `${STATE}=; Path=/; Max-Age=0`,
        ...(needConsent && next ? [] : [`${NEXT}=; Path=/; Max-Age=0`]),
      ]);
    } catch (err) {
      deps.log?.(`[oauth] ${(err as Error).message}`);
      html(res, 502, minimalPage('Sign-in failed', 'GitHub did not complete the sign-in. Try again; if it keeps happening, write to support.', themeCookie(req)));
    }
    return true;
  }

  if (path === '/auth/logout') {
    // Attributes must match the cookie that was set, Secure included, or the
    // browser treats this as a different cookie and the session survives logout.
    const deleted = url.searchParams.get('deleted') === '1';
    redirect(res, deleted ? '/app?deleted=1' : '/app', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`);
    return true;
  }

  if (path === '/app' || path.startsWith('/app/')) {
    const theme = themeCookie(req);
    // CSRF: every state-changing dashboard request in one place, so a new
    // endpoint is covered the day it is added rather than the day someone
    // remembers to guard it. Connecting a credential, changing a budget and
    // disabling a repo are all reachable by POST from this session.
    if (req.method === 'POST' && !sameOrigin(req.headers as { origin?: string; referer?: string }, deps.publicUrl, true)) {
      if (isXhr(req)) return json(res, 403, { ok: false, detail: 'Request blocked: it did not come from quellbot.' }), true;
      html(res, 403, minimalPage('Blocked', 'That request did not come from quellbot. Go back and try again.', theme));
      return true;
    }
    // Read the form ONCE here and refuse an oversized one before any handler
    // runs, so no handler can observe the "every checkbox unticked" illusion.
    //
    // The feedback endpoint is the single exception, and it is named rather
    // than sniffed from the content type: skipping the read for ANY multipart
    // request would let a caller post multipart to /app/api/triggers and have
    // every checkbox read as unticked, which is exactly the illusion this
    // guards against. It reads its own body, under its own cap, below.
    let postBody: Record<string, string> = {};
    if (req.method === 'POST' && path !== FEEDBACK_PATH) {
      const parsed = await readBody(req);
      if (parsed === null) {
        if (isXhr(req)) return json(res, 413, { ok: false, detail: 'That form was too large.' }), true;
        html(res, 413, minimalPage('Too large', 'That form was too large to process. Shorten the fields and try again.', theme));
        return true;
      }
      postBody = parsed;
    }
    // Theme toggle works signed-in or out (the sign-in page has a toggle too).
    if (path === '/app/theme') {
      const to = url.searchParams.get('to') || '/app';
      const next = theme === 'dark' ? 'light' : 'dark';
      redirect(res, to.startsWith('/app') ? to : '/app', `${THEME}=${next}; SameSite=Lax; Path=/; Max-Age=31536000`);
      return true;
    }
    // A soft-deleted account is signed out everywhere at once: any session it
    // still holds on another browser stops here, not only the one that deleted.
    //
    // The account must also still EXIST. A session cookie is self-contained, so
    // it stays valid for its whole TTL after the rows behind it are gone: asking
    // isDeleted() about a purged login reads a deleted_at off a row that is not
    // there and answers false, and the session walks straight back in. The
    // consent gate below would then recreate the account through ensureAccount,
    // undoing the purge with no OAuth round trip and a brand new created_at.
    // Requiring the account is safe because the callback creates it before it
    // ever issues a cookie.
    const sessionUser = sessionLogin(req, deps.sessionSecret);
    const account = sessionUser ? deps.tenant.getAccount(sessionUser) : undefined;
    const login = sessionUser && account && !account.deletedAt ? sessionUser : null;
    if (!login) {
      // A fetch caller cannot do anything with a page of sign-in HTML, and a
      // 200 carrying it reads as success: the feedback panel would say "sent"
      // for a report nobody received.
      if (isXhr(req)) return json(res, 401, { ok: false, detail: 'Your session has ended. Reload the page and sign in again.' }), true;
      // Remember where the visitor was headed (a pricing CTA deep-links to
      // /app/billing/checkout) so the GitHub button resumes there instead of
      // dumping a would-be buyer on the overview to hunt for the page again.
      const wanted = req.method === 'GET' ? safeAppPath(url.pathname + url.search) : null;
      html(res, 200, signinPage(deps, theme, wanted));
      return true;
    }

    // Feature 007: the consent gate. Guards app ENTRY, not just the OAuth
    // callback, so a deep link or a still-valid session from before the version
    // bump cannot walk past it. /app/consent itself is exempt or it would
    // redirect to itself forever.
    const accepted = deps.tenant.acceptedTermsVersion(login);
    // A destination captured before sign-in (a pricing CTA deep-links straight
    // to checkout) survives the consent step, so a brand-new buyer agrees once
    // and lands on the payment page, not back on the overview.
    const consentNext = safeAppPath(cookies(req)[NEXT]);
    const clearNext = `${NEXT}=; Path=/; Max-Age=0`;
    if (path === '/app/consent') {
      if (req.method === 'POST') {
        const body = postBody;
        if (body['agree'] !== 'yes') {
          html(res, 200, consentPage(theme, login, !!accepted, true));
          return true;
        }
        deps.tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
        deps.log?.(`[consent] ${login} accepted terms ${CURRENT_TERMS_VERSION}`);
        // A brand-new account (nothing connected yet) starts on the guided
        // setup; anyone re-consenting after a terms bump goes back to work.
        const fresh = !deps.tenant.accountCredentialInfo(login) && !deps.tenant.accountCodexCredentialInfo(login) && !deps.tenant.accountFlyInfo(login);
        redirect(res, consentNext ?? (fresh ? '/app/setup' : '/app'), clearNext);
        return true;
      }
      // Already up to date: nothing to consent to, so don't show a dead page.
      if (!needsConsent(accepted)) { redirect(res, consentNext ?? '/app', consentNext ? clearNext : undefined); return true; }
      html(res, 200, consentPage(theme, login, !!accepted));
      return true;
    }
    if (needsConsent(accepted)) {
      // XHR callers get a status they can act on rather than a login page's HTML.
      if (isXhr(req)) return json(res, 403, { ok: false, detail: 'Accept the updated terms to continue.' }), true;
      redirect(res, '/app/consent');
      return true;
    }

    const isAdmin = isAdminLogin(deps.adminLogins, deps.tenant, login);

    // live test endpoints. POST tests the value typed into the form (before
    // saving, nothing is stored); with no typed value it falls back to the
    // saved credential. GitHub is always the live install check.
    if (path === '/app/api/test/github') {
      const s = await deps.verifyInstall(login);
      return json(res, 200, { ok: s.installed, detail: s.detail, repoCount: s.repoCount ?? 0 }), true;
    }
    if (path === '/app/api/test/claude') {
      let kind: CredentialKind = 'claude_oauth_token';
      let secret = '';
      if (req.method === 'POST') {
        const b = postBody;
        secret = (b['secret'] ?? '').trim();
        kind = b['kind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token';
      }
      if (secret) return json(res, 200, await verifyClaudeCredential(kind, secret)), true;
      const c = deps.tenant.resolveCredential(login, '');
      if (!c) return json(res, 200, { ok: false, detail: 'Enter a token above, or connect one, then test.' }), true;
      return json(res, 200, await verifyClaudeCredential(c.kind, c.secret)), true;
    }
    if (path === '/app/api/test/fly') {
      let apiToken = '', app = '';
      if (req.method === 'POST') {
        const b = postBody;
        apiToken = (b['apiToken'] ?? '').trim();
        app = (b['app'] ?? '').trim();
      }
      if (apiToken) return json(res, 200, await verifyFly(apiToken, app || undefined)), true;
      const f = deps.tenant.resolveFly(login, '');
      if (!f) return json(res, 200, { ok: false, detail: 'Enter a token above, or connect one, then test.' }), true;
      return json(res, 200, await verifyFly(f.apiToken, f.app)), true;
    }
    if (path === '/app/api/test/codex') {
      let kind: 'openai_api_key' | 'chatgpt_token' = 'openai_api_key';
      let secret = '';
      if (req.method === 'POST') {
        const b = postBody;
        secret = (b['secret'] ?? '').trim();
        kind = b['kind'] === 'chatgpt_token' ? 'chatgpt_token' : 'openai_api_key';
      }
      if (secret) return json(res, 200, await verifyCodexCredential(kind, secret)), true;
      const c = deps.tenant.resolveCodexCredential(login);
      if (!c) return json(res, 200, { ok: false, detail: 'Enter a key or token above, or connect one, then test.' }), true;
      const ckind = c.kind === 'chatgpt_token' ? 'chatgpt_token' : 'openai_api_key';
      return json(res, 200, await verifyCodexCredential(ckind, c.secret)), true;
    }

    // connect actions
    // The two credential forms differ only in which lane they target, so they
    // share one handler; connectCredential does the verify-then-store.
    for (const form of CREDENTIAL_FORMS) {
      if (req.method !== 'POST' || path !== form.path) continue;
      const body = postBody;
      const secret = (body['secret'] ?? '').trim();
      if (!secret) { form.clear(deps, login); redirect(res, `/app/connections?${form.flash}=cleared`); return true; }
      const v = await connectCredential(deps.tenant, login, form.kindOf(body['kind']), secret);
      redirect(res, `/app/connections?${form.flash}=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(v.detail)}`);
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/connect-code') {
      const { code } = deps.createConnectCode(login);
      // The Get started page mints codes too and needs the reply on itself.
      const back = safeAppPath(postBody['to']) ?? '/app/connections';
      redirect(res, `${back}${back.includes('?') ? '&' : '?'}code=${encodeURIComponent(code)}`);
      return true;
    }
    // The account's model defaults have ONE writer, because they are one
    // setting: a model only means anything on the lane it belongs to. Both the
    // page that calls this "Default model" and the page that calls it "Model
    // lane" post the same four fields here, so there is nowhere for two copies
    // of them to drift apart. Each field is only written when the form carried
    // it, so a form offering a subset can never read as "clear the rest".
    if (req.method === 'POST' && path === '/app/api/lane') {
      const body = postBody;
      // Back to whichever page this was posted from, rather than always to
      // Connections: saving from Repositories used to bounce the user away.
      const back = safeAppPath(body['to']) ?? '/app/connections';
      if (body['defaultLane'] !== undefined) deps.tenant.setDefaultLane(login, body['defaultLane'] === 'codex' ? 'codex' : 'claude');
      if (body['model'] !== undefined) deps.tenant.setAccountModel(login, (body['model'] ?? '').trim() || null);
      if (body['codexModel'] !== undefined || body['codexEffort'] !== undefined) {
        deps.tenant.setCodexDefaults(login, (body['codexModel'] ?? '').trim() || null, (body['codexEffort'] ?? '').trim() || null);
      }
      redirect(res, `${back}${back.includes('?') ? '&' : '?'}lane=ok`);
      return true;
    }
    if (path === '/app/api/account/delete' && req.method === 'POST') {
      const body = postBody;
      if ((body['confirm'] ?? '').trim().toLowerCase() !== login.toLowerCase()) {
        redirect(res, '/app/billing?err=confirm_login');
        return true;
      }
      // Money first. Deleting an account that is still renewing at Dodo bills
      // someone who no longer has a console to stop it from, so a cancellation
      // that did not succeed refuses the deletion rather than proceeding.
      const acct = deps.tenant.getAccount(login);
      const billable = subscriptionIsBillable(deps.tenant.subscriptionStatus(login));
      let subscriptionCancelled = false;
      if (billable && deps.billing) {
        try {
          await deps.billing.cancelSubscription(login);
        } catch (e) {
          deps.log?.(`[account] @${login} NOT deleted: cancelling Dodo subscription ${acct?.dodoSubscriptionId ?? 'unknown'} failed: ${(e as Error).message}`);
          redirect(res, '/app/billing?err=cancel_failed');
          return true;
        }
        // Recorded here rather than left to the webhook that follows. It makes
        // a retried delete a no-op, and it is what tells that webhook the
        // cancellation is already accounted for, so it does not send a second
        // notice on top of the deletion email.
        deps.tenant.setSubscription(login, { status: 'cancelled' });
        subscriptionCancelled = true;
      } else if (billable) {
        // Deleting here would leave the subscription renewing with no console
        // left to cancel it from, which is the exact outcome cancel-first
        // exists to prevent. Refuse instead.
        deps.log?.(`[account] @${login} NOT deleted: a billable subscription and no payment provider configured on this deployment`);
        redirect(res, '/app/billing?err=cancel_failed');
        return true;
      }
      // Captured before the soft delete, which clears the address.
      const email = acct?.email;
      deps.tenant.softDeleteAccount(login);
      deps.onAccountDeleted?.(login, { ...(email ? { email } : {}), subscriptionCancelled });
      deps.log?.(`[account] @${login} requested deletion; secrets cleared, purge scheduled${subscriptionCancelled ? ', subscription cancelled' : ''}`);
      redirect(res, '/auth/logout?deleted=1', `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookies ? '; Secure' : ''}`);
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/fly') {
      const body = postBody;
      // The Get started page pastes tokens too and needs the reply on itself.
      const back = safeAppPath(body['to']) ?? '/app/connections';
      const apiToken = (body['apiToken'] ?? '').trim();
      if (!apiToken) {
        deps.tenant.clearAccountFly(login);
        redirect(res, `${back}?fly=cleared`);
        return true;
      }
      // Same verify-then-store path as the CLI, so the browser and the terminal
      // agree on the per-account sandbox app name (Fly app names are global).
      const v = await connectCredential(deps.tenant, login, 'fly', apiToken, {
        app: (body['app'] ?? '').trim(), image: (body['image'] ?? '').trim(), defaultImage: deps.flyDefaults.image,
      });
      const detail = v.ok || !v.detail.includes('no sandbox image') ? v.detail
        : 'This deployment is not finished: no sandbox image is configured. Email support@quellbot.dev.';
      redirect(res, `${back}?fly=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(detail)}`);
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/repo') {
      const body = postBody;
      const repo = (body['repo'] ?? '').trim();
      if (repo.includes('/')) {
        // Only ever write settings for a repo this account owns (App installed on it).
        if (!(await ownedRepos(deps, login)).has(repo.toLowerCase())) {
          if (isXhr(req)) { res.writeHead(403); res.end(); }
          else redirect(res, '/app/repositories?repo=bad&msg=' + encodeURIComponent('You can only configure repositories the quellbot App is installed on for your account.'));
          return true;
        }
        const patch: Record<string, unknown> = { accountLogin: login };
        // A model is saved against its own lane, so switching lanes can never
        // hand a Claude id to codex (or the reverse).
        const model = (body['model'] ?? '').trim();
        patch['model'] = model || undefined; // '' = inherit account/platform default
        const codexModel = (body['codexModel'] ?? '').trim();
        patch['codexModel'] = codexModel || undefined;
        const lane = body['lane'];
        patch['lane'] = lane === 'codex' || lane === 'claude' ? lane : undefined; // '' = inherit account default lane
        const effort = (body['effort'] ?? '').trim();
        patch['effort'] = effort || undefined;
        // Blank means "inherit the account default", so an empty box clears the
        // override rather than configuring the repo with no triggers at all.
        const slugs = (body['triggerSlugs'] ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10);
        patch['trigger'] = slugs.length ? { slugs } : undefined;
        const ab = (body['autoBuild'] ?? '').trim();
        patch['autoBuild'] = ab === 'on' ? true : ab === 'off' ? false : undefined;
        const envRaw = body['env'];
        if (envRaw && envRaw.trim()) {
          const env: Record<string, string> = {};
          for (const line of envRaw.split('\n')) {
            const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
            if (m) env[m[1]!] = m[2]!.trim();
          }
          patch['env'] = env;
        }
        deps.tenant.setRepoSettings(repo, patch);
        const repoSecret = body['repoSecret']?.trim();
        if (repoSecret) {
          const k = (body['repoKind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
          deps.tenant.setRepoCredential(repo, k, repoSecret);
        }
        if (isXhr(req)) { res.writeHead(204); res.end(); }
        else redirect(res, '/app/repositories?repo=ok');
      } else if (isXhr(req)) { res.writeHead(400); res.end(); }
      else redirect(res, '/app/repositories?repo=bad&msg=' + encodeURIComponent('Repository must be in owner/repo form.'));
      return true;
    }

    if (req.method === 'POST' && path === '/app/api/repo/enabled') {
      const body = postBody;
      const repo = (body['repo'] ?? '').trim();
      const enabled = body['enabled'] === 'true';
      if (repo.includes('/')) {
        // Only ever toggle a repo this account owns (App installed on it).
        if (!(await ownedRepos(deps, login)).has(repo.toLowerCase())) {
          if (isXhr(req)) { res.writeHead(403); res.end(); }
          else redirect(res, '/app/repositories');
          return true;
        }
        deps.tenant.setRepoSettings(repo, { enabled, accountLogin: login });
      }
      if (isXhr(req)) { res.writeHead(204); res.end(); }
      else redirect(res, '/app/repositories');
      return true;
    }

    if (req.method === 'POST' && path === '/app/api/repo/bulk-enabled') {
      const body = postBody;
      const enabled = body['enabled'] === 'true';
      const repos = (body['repos'] ?? '').split(',').map((s) => s.trim()).filter((r) => r.includes('/'));
      // Only ever toggle repos this account owns (App installed on them).
      const owned = await ownedRepos(deps, login);
      for (const r of repos) if (owned.has(r.toLowerCase())) deps.tenant.setRepoSettings(r, { enabled, accountLogin: login });
      if (isXhr(req)) { res.writeHead(204); res.end(); }
      else redirect(res, '/app/repositories');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/prreview') {
      const body = postBody;
      const on = body['on'] === 'on';
      const maxAdds = Math.max(100, Number.parseInt(body['maxAdds'] ?? '', 10) || 7000);
      deps.tenant.setPrReview(login, on, maxAdds);
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/ci') {
      const body = postBody;
      deps.tenant.setCiTriage(login, body['on'] === 'on');
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    // The activation pill on /app/setup polls this after checkout until the
    // Dodo webhook lands, replacing "refresh and hope" with a visible flip.
    // Read-only, session-gated; it reveals nothing the billing page doesn't.
    if (req.method === 'GET' && path === '/app/api/plan-state') {
      const status = deps.tenant.subscriptionStatus(login);
      return json(res, 200, { plan: planForStatus(status), status: status ?? null }), true;
    }
    // Billing. Both of these hand the user off to a Dodo-hosted page: no card
    // details ever reach quellbot, and nothing here grants a plan. Entitlement
    // is only ever set by the verified webhook, never by the user coming back
    // from checkout, which anyone could do by visiting the return URL.
    // They are GET navigations, not form POSTs, deliberately: our CSP's
    // `form-action` makes Chrome check the redirect target of a form
    // submission, so a POST answered with a 302 to Dodo was silently dropped
    // and the Upgrade button read as dead. A GET link has no such rule, and
    // nothing state-changing happens on our side, so a cross-site GET can at
    // worst show someone their own payment page. The old POST endpoints stay
    // routed for anything that still submits them.
    const handoff =
      path === '/app/billing/checkout' || path === '/app/api/billing/checkout' ? 'checkout'
      : path === '/app/billing/portal' || path === '/app/api/billing/portal' ? 'portal'
      : null;
    if (handoff && (req.method === 'GET' || req.method === 'POST')) {
      if (!deps.billing) { redirect(res, '/app/billing'); return true; }
      // Anything other than an explicit 'yearly' buys monthly, so a tampered
      // value cannot select a product that does not exist.
      const period = (url.searchParams.get('period') ?? postBody['period']) === 'yearly' ? 'yearly' as const : 'monthly' as const;
      try {
        const to = handoff === 'portal' ? await deps.billing.portalLink(login) : await deps.billing.startCheckout(login, period);
        if (!to) { redirect(res, '/app/billing?err=no_subscription'); return true; }
        deps.log?.(`[billing] @${login} -> ${handoff}${handoff === 'checkout' ? ` (${period})` : ''}`);
        redirect(res, to);
      } catch (e) {
        deps.log?.(`[billing] ${handoff} failed for @${login}: ${(e as Error).message}`);
        redirect(res, '/app/billing?err=billing_unavailable');
      }
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/budget') {
      const body = postBody;
      const toCents = (v?: string): number | null | undefined => {
        const t = (v ?? '').trim();
        if (!t) return null; // blank clears back to the deployment default
        const n = Number.parseFloat(t);
        return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined; // invalid = leave unchanged
      };
      const patch: { monthlyCapCents?: number | null } = {};
      const m = toCents(body['monthlyCap']); if (m !== undefined) patch.monthlyCapCents = m;
      deps.tenant.setBudget(login, patch);
      redirect(res, '/app/usage?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === FEEDBACK_PATH) {
      const r = await handleFeedback(req, deps, login);
      json(res, r.status, r.body);
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/alerts/dismiss') {
      const body = postBody;
      const id = (body['id'] ?? '').trim();
      if (id) await deps.alerts.dismiss(login, id); // account-scoped inside the store
      redirect(res, '/app/alerts');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/alerts/dismiss-all') {
      // The store has no bulk dismiss, so this walks the account's own list.
      // `dismiss` is account-scoped inside the store, so nothing else is touched.
      const open = await deps.alerts.list(login);
      for (const a of open) if (!a.readAt) await deps.alerts.dismiss(login, a.id);
      redirect(res, safeAppPath(postBody['next']) ?? '/app/alerts');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/triggers') {
      const body = postBody;
      // The slug box is one-per-line. An empty list would silently disable
       // auto-triggering while the toggle still said "on", so it falls back to
       // the defaults; turning it off is what the toggle is for.
      const slugs = (body['slugs'] ?? '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10);
      deps.tenant.setAccountTriggers(login, {
        slugOn: body['slugOn'] === 'on',
        slugs: slugs.length ? slugs : [...DEFAULT_ACCOUNT_TRIGGERS.slugs],
        autoBuild: body['autoBuild'] === 'on',
        labelingOn: body['labelingOn'] === 'on',
      });
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    // views
    let view: View = 'overview';
    let runId: string | null = null;
    let adminLogin: string | null = null;
    if (path === '/app/runs') view = 'runs';
    else if (path.startsWith('/app/run/')) { view = 'run'; runId = decodeURIComponent(path.slice('/app/run/'.length)); }
    else if (path === '/app/repositories') view = 'repos';
    else if (path === '/app/connections') view = 'conn';
    else if (path === '/app/triggers') view = 'triggers';
    else if (path === '/app/usage') view = 'usage';
    else if (path === '/app/billing') view = 'billing';
    else if (path === '/app/alerts') view = 'alerts';
    else if (path === '/app/setup') view = 'setup';
    // The operator surface. Cross-tenant data sits behind these two paths, so
    // the check is here, at the routes, and a non-admin is sent back to their
    // own console rather than shown a 403 that confirms the page exists.
    else if (path === '/app/admin' || path.startsWith('/app/admin/')) {
      // The dependency is part of the gate: with no operator console configured
      // these paths do not exist, and saying so to an admin is still saying it.
      if (!isAdmin || !deps.admin) { redirect(res, '/app'); return true; }
      if (path === '/app/admin') view = 'admin';
      else if (path === '/app/admin/runs') view = 'adminRuns';
      else if (path === '/app/admin/accounts') view = 'adminAccounts';
      else if (path.startsWith('/app/admin/accounts/')) {
        view = 'adminAccount';
        // A login, so cap it the way every other user-supplied segment is: this
        // becomes a map key and a rendered value. decodeURIComponent throws on a
        // lone '%', and an operator typing a URL badly should land back on the
        // list rather than on a 500.
        try {
          adminLogin = decodeURIComponent(path.slice('/app/admin/accounts/'.length)).slice(0, 80);
        } catch {
          redirect(res, '/app/admin/accounts');
          return true;
        }
        if (!adminLogin) { redirect(res, '/app/admin/accounts'); return true; }
      }
      else { redirect(res, '/app/admin'); return true; }
    }
    else if (path !== '/app') { redirect(res, '/app'); return true; }

    html(res, 200, await renderConsole(view, { login, isAdmin, theme, deps, url, runId, adminLogin }));
    return true;
  }

  return false;
}

/**
 * Read the admin run list's narrowing out of the URL.
 *
 * Every value is length-capped before it reaches a SQL predicate, and anything
 * unrecognised falls back to the widest sane default rather than erroring: a
 * hand-edited or stale link should land on page one, not on a 500.
 */
export function adminRunsQueryFrom(url: URL): AdminRunsQuery {
  const p = url.searchParams;
  const repo = (p.get('repo') ?? '').trim().slice(0, 140);
  const lane = p.get('lane');
  const before = decodeRunCursor((p.get('before') ?? '').slice(0, 200));
  return {
    limit: ADMIN_RUNS_PAGE_SIZE,
    filter: asAdminRunFilter(p.get('filter')),
    ...(lane === 'claude' || lane === 'codex' ? { lane } : {}),
    ...(repo ? { repo } : {}),
    ...(before ? { before } : {}),
  };
}

/**
 * Read the accounts list's narrowing out of the URL. Same rule as every other
 * parser here: cap what reaches a predicate, and fall back rather than error.
 */
export function accountsQueryFrom(url: URL): AccountsQuery {
  const p = url.searchParams;
  const q = (p.get('q') ?? '').trim().slice(0, 120);
  const page = Number.parseInt(p.get('page') ?? '1', 10);
  const per = Number.parseInt(p.get('per') ?? '', 10);
  return {
    filter: asAccountFilter(p.get('filter')),
    sort: asAccountSort(p.get('sort')),
    ...(q ? { q } : {}),
    // A page number out of range lands on page one rather than on an empty list
    // with no way back. AdminData.accounts clamps it again against what exists.
    page: Number.isFinite(page) && page > 0 ? Math.min(page, 10_000) : 1,
    // A page size only off the offered list: this one is sliced in the process,
    // so an arbitrary ?per= is a way to ask us to render ten thousand rows.
    limit: (ACCOUNT_PAGE_SIZES as readonly number[]).includes(per) ? per : ACCOUNTS_PAGE_SIZE,
  };
}

// ------------------------------- console render -------------------------------

interface Ctx {
  login: string;
  isAdmin: boolean;
  theme: 'dark' | 'light';
  deps: DashboardDeps;
  url: URL;
  runId: string | null;
  /** The account an operator is drilling into; null on every other view. */
  adminLogin?: string | null;
}

export async function renderConsole(view: View, ctx: Ctx): Promise<string> {
  const { deps, login, isAdmin } = ctx;
  const snap = await deps.data.snapshot(login, isAdmin);
  const activeCount = snap.counts.active;
  const unread = await deps.alerts.unreadCount(login).catch(() => 0);
  // The bell popover lists alerts, so it only costs a query when there is
  // something unread to list; a quiet account pays nothing for it.
  const alerts = unread ? (await deps.alerts.list(login).catch((): Alert[] => [])).filter((a) => !a.readAt).slice(0, 5) : [];

  let body = '';
  if (view === 'run' && ctx.runId) {
    const detail = await deps.data.run(login, isAdmin, ctx.runId);
    body = detail ? viewRunDetail(detail) : `<a href="/app/runs" class="backlink mb16"><span class="arr">←</span>All runs</a><div class="card"><div class="b">Run not found</div><p class="dim sm mt6">It may belong to another account, or it was a review, CI triage, or reply, which live on GitHub rather than here.</p></div>`;
  } else if (view === 'runs') {
    const query = runsQueryFrom(ctx.url);
    const [page, inst] = await Promise.all([
      deps.data.runs(login, isAdmin, query),
      // The repository picker offers the account's installed repos, the same
      // list the Repositories page shows; a failed check just means no picker.
      deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' })),
    ]);
    body = viewRuns(snap, page, query, inst, ctx.url);
  } else if (view === 'repos') {
    // Both catalogs: the defaults card and the per-repo modal are lane-aware,
    // so each lane needs its own list. A failed fetch is an empty catalog, not
    // a failed page.
    const [inst, models, codexModels] = await Promise.all([
      deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' })),
      deps.listModels().catch((): ModelInfo[] => []),
      deps.listCodexModels(login).catch((): ModelInfo[] => []),
    ]);
    body = viewRepos(deps, login, ctx.url, snap, inst, models, codexModels);
  } else if (view.startsWith('admin')) {
    // Unreachable without the isAdmin gate at the route, and belt-and-braces
    // here too: a view that reads every tenant must never render off a stale
    // assumption about who asked for it.
    if (!isAdmin || !deps.admin) body = emptyState('Not available', 'This deployment has no operator console.');
    else if (view === 'admin') {
      const [pulse, plans] = [await deps.admin.pulse(), deps.admin.plans()];
      body = viewAdminPulse(pulse, plans, PULSE_DAYS);
    } else if (view === 'adminAccounts') {
      const q = accountsQueryFrom(ctx.url);
      body = viewAdminAccounts(await deps.admin.accounts(q), q);
    } else if (view === 'adminAccount') {
      const detail = ctx.adminLogin ? await deps.admin.account(ctx.adminLogin) : null;
      body = detail
        ? viewAdminAccount(detail, new Date())
        : `<a href="/app/admin/accounts" class="backlink mb16"><span class="arr">&larr;</span>All accounts</a>${emptyState('No such account', 'Nothing has ever signed in under that login.')}`;
    } else {
      const q = adminRunsQueryFrom(ctx.url);
      // The view is told about `before` only when it actually narrowed the
      // query. Handing it the raw parameter meant a junk cursor rendered as
      // page two, with a Newer link, over page one's rows.
      const before = q.before ? encodeRunCursor(q.before) : null;
      body = viewAdminRuns(
        await deps.admin.runs(q),
        { filter: q.filter, ...(q.lane ? { lane: q.lane } : {}), ...(q.repo ? { repo: q.repo } : {}), ...(before ? { before } : {}) },
        ctx.url,
      );
    }
  } else if (view === 'conn') body = await viewConnections(deps, login, ctx.url);
  else if (view === 'triggers') body = viewTriggers(deps, login, ctx.url);
  else if (view === 'usage') body = viewUsage(snap, ctx.url);
  else if (view === 'billing') body = viewBilling(deps, login, isAdmin, ctx.url);
  else if (view === 'alerts') body = viewAlerts(await deps.alerts.list(login).catch(() => []), ctx.url);
  else if (view === 'setup') {
    const inst = await deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewSetup(deps, login, snap, inst, ctx.url);
  } else {
    const inst = await deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewOverview(deps, login, snap, inst, ctx.url);
  }

  const titles: Record<View, [string, string]> = {
    overview: ['Overview', `${activeCount} active · ${humanCount(snap.counts.all, 'run')}`],
    runs: ['Runs', `${activeCount} active · ${humanCount(snap.counts.all, 'run')}`],
    run: ['Run detail', ''],
    repos: ['Repositories', humanCount(deps.tenant.listRepoSettingsForAccount(login).length, 'override')],
    conn: ['Connections', 'verified live'],
    triggers: ['Triggers', 'account defaults'],
    usage: ['Usage & budget', monthLabel()],
    billing: ['Profile & billing', planLabel(deps, login)],
    alerts: ['Alerts', ''],
    setup: ['Get started', 'first run in minutes'],
    admin: ['Admin', `deployment-wide · last ${PULSE_DAYS} days`],
    adminRuns: ['Admin', 'every run, every tenant'],
    adminAccounts: ['Admin', 'every account'],
    adminAccount: ['Admin', ctx.adminLogin ? `@${ctx.adminLogin}` : 'account'],
  };
  const [title, sub] = titles[view];
  return shell({ view, title, sub, ctx, activeCount, snap, body, unread, alerts });
}

/**
 * Every dropdown in the console, upgraded once.
 *
 * Progressive enhancement, deliberately: the server always renders a real
 * `<select name= id=>`, so each form posts the same fields and still works with
 * JavaScript off. This script wraps that select in a button and a listbox we
 * can paint with our own tokens, because a native popup is drawn by the OS and
 * ignores the palette entirely. The select stays in the DOM and stays the
 * source of truth, so picking an option writes `.value` and fires `change`,
 * and every existing handler (an inline `onchange` submit, the repo modal
 * reading `[name=lane].value`) keeps working untouched.
 */
/**
 * The widget's behaviour. One script, shipped once a page beside the markup.
 *
 * Deliberately not progressively enhanced: picking files, pasting a screenshot
 * and showing what was attached have no form-post equivalent worth pretending
 * about, and the address is on the panel and in the footer for anyone who
 * cannot run it. What it does owe is keyboard use, and it pays that in full:
 * Escape closes, Tab cycles inside the panel only, and focus returns to
 * whatever opened it.
 *
 * The limits are interpolated from the server's own constants, so the message
 * the user sees before sending is the same rule the endpoint enforces after.
 */
const FEEDBACK_SCRIPT = `<script id="qbfb">
(function(){
  var pan=document.getElementById('fbpanel');if(!pan)return;
  var fab=document.getElementById('fbopen'),form=document.getElementById('fbform');
  var sentEl=document.getElementById('fbsent'),failEl=document.getElementById('fbfailed');
  var msg=document.getElementById('fbmsg'),cat=document.getElementById('fbcat'),file=document.getElementById('fbfile');
  var listEl=document.getElementById('fbfiles'),errEl=document.getElementById('fberr'),sendBtn=document.getElementById('fbsend');
  var MAXN=${MAX_FEEDBACK_IMAGES},MAXB=${MAX_FEEDBACK_IMAGE_BYTES},MAXMB=${MAX_FEEDBACK_IMAGE_MB};
  var picked=[],opener=null;
  function say(t){errEl.textContent=t||'';errEl.hidden=!t;}
  function show(which){form.hidden=which!=='form';sentEl.hidden=which!=='sent';failEl.hidden=which!=='failed';}
  /* The enhanced dropdown parks the real <select> at tabindex=-1, so asking for
     it here would trap focus on something nobody can see. */
  function tabbable(){
    var all=pan.querySelectorAll('a[href],button:not([disabled]),select:not([tabindex="-1"]),textarea:not([disabled]),input:not([type=hidden]):not([disabled])'),out=[];
    for(var i=0;i<all.length;i++){if(all[i].offsetParent!==null||all[i].type==='file')out.push(all[i]);}
    return out;
  }
  function open(from){opener=from||fab;pan.hidden=false;if(fab)fab.setAttribute('aria-expanded','true');show('form');say('');if(msg)msg.focus();}
  function close(){pan.hidden=true;if(fab)fab.setAttribute('aria-expanded','false');if(opener&&opener.focus)opener.focus();}
  function draw(){
    listEl.textContent='';
    picked.forEach(function(f,i){
      var li=document.createElement('li');
      var n=document.createElement('span');n.className='fbfname mono';n.textContent=f.name||'screenshot';
      var z=document.createElement('span');z.className='fbfsize';z.textContent=Math.max(1,Math.round(f.size/1024))+' KB';
      var x=document.createElement('button');x.type='button';x.className='linkbtn';x.textContent='Remove';
      x.setAttribute('aria-label','Remove '+(f.name||'image'));
      x.addEventListener('click',function(){picked.splice(i,1);draw();say('');});
      li.appendChild(n);li.appendChild(z);li.appendChild(x);listEl.appendChild(li);
    });
  }
  function add(files){
    var err='';
    for(var i=0;i<files.length;i++){
      var f=files[i];
      if(!f||!/^image\\//.test(f.type||'')){err='That file is not an image. Attach a PNG, JPEG, GIF or WebP screenshot.';continue;}
      if(picked.length>=MAXN){err='Attach at most '+MAXN+' images.';break;}
      picked.push(f);
    }
    var total=0;picked.forEach(function(f){total+=f.size;});
    while(picked.length&&total>MAXB){total-=picked.pop().size;err='Those images come to more than '+MAXMB+' MB in total. Send fewer, or smaller ones.';}
    say(err);draw();
  }
  for(var o=document.querySelectorAll('[data-fb-open]'),i=0;i<o.length;i++){
    (function(el){el.addEventListener('click',function(){open(el);});})(o[i]);
  }
  document.getElementById('fbclose').addEventListener('click',close);
  document.getElementById('fbcancel').addEventListener('click',close);
  document.getElementById('fbcloseok').addEventListener('click',close);
  document.getElementById('fbclosebad').addEventListener('click',close);
  document.getElementById('fbretry').addEventListener('click',function(){show('form');if(msg)msg.focus();});
  document.getElementById('fbagain').addEventListener('click',function(){picked=[];if(msg)msg.value='';draw();show('form');say('');if(msg)msg.focus();});
  file.addEventListener('change',function(){add(file.files||[]);file.value='';});
  /* Screenshot then paste is the whole point: most people never save the file. */
  document.addEventListener('paste',function(e){
    if(pan.hidden||!e.clipboardData)return;
    var items=e.clipboardData.items||[],found=[];
    for(var i=0;i<items.length;i++){if(items[i].kind==='file'&&/^image\\//.test(items[i].type||'')){var f=items[i].getAsFile();if(f)found.push(f);}}
    if(found.length){e.preventDefault();add(found);}
  });
  document.addEventListener('keydown',function(e){
    if(pan.hidden)return;
    if(e.key==='Escape'){e.preventDefault();close();return;}
    if(e.key!=='Tab')return;
    var f=tabbable();if(!f.length)return;
    var first=f[0],last=f[f.length-1];
    if(!pan.contains(document.activeElement)){e.preventDefault();first.focus();}
    else if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}
    else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}
  });
  form.addEventListener('submit',function(e){
    e.preventDefault();say('');
    if(!(msg.value||'').trim()){say('Tell us what happened, in your own words.');msg.focus();return;}
    var fd=new FormData();
    fd.append('category',cat.value);fd.append('message',msg.value);fd.append('page',location.pathname);
    picked.forEach(function(f){fd.append('image',f,f.name||'screenshot.png');});
    sendBtn.disabled=true;sendBtn.textContent='Sending\\u2026';
    function done(){sendBtn.disabled=false;sendBtn.textContent='Send feedback';}
    /* No Content-Type of our own: the browser owns the multipart boundary. */
    fetch('/app/api/feedback',{method:'POST',headers:{'X-Requested-With':'fetch'},body:fd})
      .then(function(r){return r.json().then(function(d){return {s:r.status,d:d||{}};},function(){return {s:r.status,d:{}};});})
      .then(function(x){
        done();
        if(x.s===200&&x.d.ok){
          if(x.d.promise)document.getElementById('fbsentp').textContent=x.d.promise;
          picked=[];msg.value='';draw();show('sent');document.getElementById('fbagain').focus();return;
        }
        /* A field we can name is fixed in place; anything else is a delivery
           failure, and that has to say so rather than look like a typo. */
        if(x.s===400||x.s===413){say(x.d.detail||'That could not be sent. Check the fields and try again.');return;}
        document.getElementById('fbfailp').textContent=x.d.detail||'Something went wrong on our side.';
        show('failed');document.getElementById('fbretry').focus();
      })
      .catch(function(){
        done();
        document.getElementById('fbfailp').textContent='We could not reach quellbot from this page.';
        show('failed');document.getElementById('fbretry').focus();
      });
  });
})();
</script>`;

const SELECT_SCRIPT = `<script id="qbsel">
(function(){
  var CAP=322,seq=0,live=null;
  var ARROW='<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  function enhance(sel){
    if(sel.multiple||sel.size>1||sel.getAttribute('data-qbsel'))return;
    sel.setAttribute('data-qbsel','1');
    var cls=sel.className,uid='qbsel'+(++seq),i;
    var wrap=document.createElement('div');wrap.className='qbsel';
    sel.parentNode.insertBefore(wrap,sel);wrap.appendChild(sel);
    sel.classList.add('qbsel-native');sel.setAttribute('tabindex','-1');
    var btn=document.createElement('button');
    btn.type='button';btn.id=uid+'b';btn.className='qbsel-btn'+(cls?' '+cls:'');
    btn.setAttribute('aria-haspopup','listbox');btn.setAttribute('aria-expanded','false');btn.setAttribute('aria-controls',uid+'p');
    if(sel.disabled)btn.disabled=true;
    var val=document.createElement('span');val.className='qbsel-val';btn.appendChild(val);
    var arr=document.createElement('span');arr.className='qbsel-arr';arr.innerHTML=ARROW;btn.appendChild(arr);
    var lab=(sel.labels&&sel.labels[0])||null;
    if(lab){if(!lab.id)lab.id=uid+'l';btn.setAttribute('aria-labelledby',lab.id+' '+btn.id);}
    var pop=document.createElement('ul');
    pop.className='qbsel-pop'+((' '+cls+' ').indexOf(' mono ')>=0?' mono':'');
    pop.id=uid+'p';pop.setAttribute('role','listbox');pop.hidden=true;
    if(lab)pop.setAttribute('aria-labelledby',lab.id);
    var items=[];
    for(i=0;i<sel.options.length;i++){
      var li=document.createElement('li'),tx=document.createElement('span');
      li.className='qbsel-opt';li.id=uid+'o'+i;li.setAttribute('role','option');li.setAttribute('data-i',String(i));
      tx.className='qbsel-otext';tx.textContent=sel.options[i].textContent||sel.options[i].value;li.appendChild(tx);
      if(sel.options[i].disabled)li.setAttribute('aria-disabled','true');
      pop.appendChild(li);items.push(li);
    }
    wrap.appendChild(btn);wrap.appendChild(pop);
    var at=-1,buf='',bufAt=0;
    function sync(){
      var k=sel.selectedIndex;
      val.textContent=k>=0?(sel.options[k].textContent||''):'';
      for(var j=0;j<items.length;j++)items[j].setAttribute('aria-selected',j===k?'true':'false');
    }
    function mark(k){
      if(at>=0&&items[at])items[at].classList.remove('at');
      at=k;
      if(k<0||!items[k]){btn.removeAttribute('aria-activedescendant');return;}
      items[k].classList.add('at');btn.setAttribute('aria-activedescendant',items[k].id);
      var r=items[k].getBoundingClientRect(),p=pop.getBoundingClientRect();
      if(r.top<p.top)pop.scrollTop-=p.top-r.top;else if(r.bottom>p.bottom)pop.scrollTop+=r.bottom-p.bottom;
    }
    /* Fixed and measured on open: a card with overflow:hidden would clip an
       absolutely positioned popup, and a list with no room under the button
       has to flip above it. A transformed ancestor (the page-rise animation
       leaves an identity matrix on <main>) makes "fixed" resolve against that
       ancestor rather than the viewport, so the origin is measured from a
       parked 0,0 rather than assumed to be the viewport corner. */
    function place(){
      var vh=window.innerHeight,vw=window.innerWidth,phone=vw<=560,r=btn.getBoundingClientRect();
      pop.style.maxHeight='';pop.style.left='0px';pop.style.top='0px';
      if(phone){pop.style.width=(vw-24)+'px';pop.style.minWidth='';pop.style.maxWidth='';}
      // At least as wide as the trigger, wider if the labels need it (the
      // repository picker is a narrow pill over long "owner/repo" names).
      else{pop.style.width='auto';pop.style.minWidth=r.width+'px';pop.style.maxWidth=Math.max(r.width,Math.min(460,vw-24))+'px';}
      var o=pop.getBoundingClientRect(),full=pop.scrollHeight+2;
      var below=vh-r.bottom-12,above=r.top-12;
      var down=below>=Math.min(CAP,full)||below>=above;
      var mh=Math.max(120,Math.min(CAP,down?below:above));
      pop.style.maxHeight=mh+'px';
      var h=Math.min(full,mh);
      pop.style.left=((phone?12:Math.max(12,Math.min(r.left,vw-o.width-12)))-o.left)+'px';
      pop.style.top=((down?r.bottom+6:r.top-6-h)-o.top)+'px';
    }
    function show(){
      if(live&&live.close!==close)live.close(false);
      pop.hidden=false;btn.setAttribute('aria-expanded','true');
      place();mark(sel.selectedIndex);
      live={close:close,wrap:wrap};
      window.addEventListener('scroll',place,true);window.addEventListener('resize',place);
    }
    function close(back){
      if(pop.hidden)return;
      pop.hidden=true;btn.setAttribute('aria-expanded','false');mark(-1);
      window.removeEventListener('scroll',place,true);window.removeEventListener('resize',place);
      if(live&&live.close===close)live=null;
      if(back)btn.focus();
    }
    function step(from,d){for(var k=from+d;k>=0&&k<items.length;k+=d)if(!sel.options[k].disabled)return k;return at;}
    function edge(d){for(var k=d>0?0:items.length-1;k>=0&&k<items.length;k+=d)if(!sel.options[k].disabled)return k;return at;}
    function pick(k){
      if(k<0||!sel.options[k]||sel.options[k].disabled)return;
      if(sel.selectedIndex!==k){sel.selectedIndex=k;sel.dispatchEvent(new Event('change',{bubbles:true}));}
      sync();close(true);
    }
    function type(ch){
      var now=Date.now();
      if(now-bufAt>800)buf='';
      bufAt=now;buf+=ch.toLowerCase();
      var from=(at<0?0:at)+(buf.length>1?0:1);
      for(var n=0;n<items.length;n++){
        var k=(from+n)%items.length;
        if(sel.options[k].disabled)continue;
        if((sel.options[k].textContent||'').trim().toLowerCase().indexOf(buf)===0){mark(k);return;}
      }
    }
    btn.addEventListener('click',function(e){e.preventDefault();if(pop.hidden)show();else close(true);});
    btn.addEventListener('keydown',function(e){
      var k=e.key,printable=k&&k.length===1&&!e.metaKey&&!e.ctrlKey&&!e.altKey;
      if(pop.hidden){
        if(k==='ArrowDown'||k==='ArrowUp'||k==='Enter'||k===' '||k==='Spacebar'){e.preventDefault();show();}
        else if(printable){e.preventDefault();show();type(k);}
        return;
      }
      if(k==='ArrowDown'){e.preventDefault();mark(step(at<0?-1:at,1));}
      else if(k==='ArrowUp'){e.preventDefault();mark(step(at<0?items.length:at,-1));}
      else if(k==='Home'){e.preventDefault();mark(edge(1));}
      else if(k==='End'){e.preventDefault();mark(edge(-1));}
      else if(k==='Enter'||k===' '||k==='Spacebar'){e.preventDefault();pick(at);}
      else if(k==='Escape'){e.preventDefault();close(true);}
      else if(k==='Tab'){close(false);}
      else if(printable){e.preventDefault();type(k);}
    });
    /* mousedown is swallowed so the button keeps focus and the outside-click
       handler never sees a click on our own list. */
    pop.addEventListener('mousedown',function(e){e.preventDefault();});
    pop.addEventListener('click',function(e){
      var li=e.target.closest?e.target.closest('.qbsel-opt'):null;
      if(li&&li.getAttribute('aria-disabled')!=='true')pick(parseInt(li.getAttribute('data-i'),10));
    });
    pop.addEventListener('mousemove',function(e){
      var li=e.target.closest?e.target.closest('.qbsel-opt'):null;
      if(li&&li.getAttribute('aria-disabled')!=='true')mark(parseInt(li.getAttribute('data-i'),10));
    });
    /* Anything that writes select.value and says so keeps the button honest. */
    sel.addEventListener('change',sync);
    /* A <label for> click lands on the hidden select; hand it to the button. */
    sel.addEventListener('focus',function(){btn.focus();});
    sync();
  }
  document.addEventListener('mousedown',function(e){if(live&&!live.wrap.contains(e.target))live.close(false);});
  function all(){var s=document.querySelectorAll('select');for(var i=0;i<s.length;i++)enhance(s[i]);}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',all);else all();
})();
</script>`;

function shell(o: { view: View; title: string; sub: string; ctx: Ctx; activeCount: number; snap: Snapshot; body: string; unread: number; alerts: Alert[] }): string {
  const { ctx, snap } = o;
  const { login, isAdmin, theme } = ctx;
  // "Get started" leads the nav until the account can actually run something:
  // a model, a runner, and at least one run. Cheap tenant reads only; the live
  // GitHub install check stays on the setup page itself.
  const setupOpen =
    (!ctx.deps.tenant.accountCredentialInfo(login) && !ctx.deps.tenant.accountCodexCredentialInfo(login)) ||
    !ctx.deps.tenant.accountFlyInfo(login) || snap.counts.all === 0;
  const spendPct = o.snap.monthlyCapCents > 0 ? Math.min(100, Math.round((o.snap.spendCents / o.snap.monthlyCapCents) * 100)) : 0;
  // The rail's spend card is the signed-in account's OWN month. On the operator
  // pages every other number is deployment-wide, so leaving it there invites
  // reading one personal figure as a company one.
  const ownSpend = !o.view.startsWith('admin');
  const nav = (v: View | 'run', href: string, label: string, icon: string, extra = '') => {
    // A detail page keeps its list's entry lit: /app/run/:id belongs to Runs,
    // and both operator pages belong to the one Admin entry.
    const on = o.view === v || (v === 'runs' && o.view === 'run') || (v === 'admin' && o.view.startsWith('admin'));
    return `<a href="${href}" class="navlink${on ? ' on' : ''}" aria-label="${label}"${on ? ' aria-current="page"' : ''}>${icon}<span>${label}</span>${extra}</a>`;
  };
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot &middot; ${escapeHtml(o.title)}</title>${HEAD}</head><body>
<div class="app">
  <aside class="side">
    <div class="side-logo">${LOGO_LOCKUP(23)}</div>
    <nav class="nav">
      ${setupOpen ? nav('setup', '/app/setup', 'Get started', icon('circle-check')) : ''}
      ${nav('overview', '/app', 'Overview', icon('layout-grid'))}
      ${nav('runs', '/app/runs', 'Runs', icon('activity'), o.activeCount ? `<span class="navbadge">${o.activeCount}</span>` : '')}
      ${nav('repos', '/app/repositories', 'Repositories', icon('book'))}
      ${nav('usage', '/app/usage', 'Usage & budget', icon('chart-column'))}
      <div class="navsect">Settings</div>
      ${nav('conn', '/app/connections', 'Connections', icon('link-2'))}
      ${nav('triggers', '/app/triggers', 'Triggers', icon('zap'))}
      ${nav('alerts', '/app/alerts', 'Alerts', icon('bell'), o.unread ? `<span class="navbadge">${o.unread}</span>` : '')}
      ${ctx.deps.billing ? nav('billing', '/app/billing', 'Profile & billing', icon('circle-dollar-sign')) : ''}
      ${isAdmin && ctx.deps.admin ? `<div class="navsect">Operator</div>${nav('admin', '/app/admin', 'Admin', icon('terminal'))}` : ''}
    </nav>
    <div class="side-foot">
      ${ownSpend ? `<div class="spendcard">
        <div class="spendtop"><span class="dim">This month</span><span>${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)}</span></div>
        ${snap.subsidized
          ? `<div class="spendfoot mt4">subscription &middot; not billed</div>`
          : `<div class="track"><span style="width:${spendPct}%" class="fill-accent"></span></div><div class="spendfoot">${spendPct}% of ${money(snap.monthlyCapCents)} monthly cap</div>`}
      </div>` : ''}
      <div class="acct">
        <a class="acct-link" href="/app/billing">
          <span class="avatar">${escapeHtml(initials(login))}</span>
          <span class="acct-id"><span class="acct-login block">@${escapeHtml(login)}</span><span class="acct-role block">${isAdmin ? 'Admin' : 'Member'}</span></span>
        </a>
        <a href="/auth/logout" class="signout">Sign out</a>
      </div>
      <div class="legalrow"><a href="https://quellbot.dev/privacy" target="_blank" rel="noopener">Privacy</a><span>&middot;</span><a href="https://quellbot.dev/terms" target="_blank" rel="noopener">Terms</a><span>&middot;</span><a href="https://quellbot.dev/refunds" target="_blank" rel="noopener">Refunds</a><span>&middot;</span><a href="mailto:support@quellbot.dev">Support</a></div>
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1>${escapeHtml(o.title)}</h1>${o.sub ? `<span class="hsub">${escapeHtml(o.sub)}</span>` : ''}
      <div class="grow"></div>
      <form class="searchbox" method="GET" action="/app/runs" role="search"><input name="q" type="search" placeholder="Search runs, repos&hellip;" aria-label="Search runs" value="${escapeAttr(ctx.url.pathname === '/app/runs' ? (ctx.url.searchParams.get('q') ?? '') : '')}" maxlength="120" autocomplete="off"><button type="submit" aria-label="Search">${icon('search', 14)}</button></form>
      <button class="iconbtn" onclick="qbTheme()" title="Toggle theme" aria-label="Toggle theme"><span class="ic-sun">${icon('sun')}</span><span class="ic-moon">${icon('moon')}</span></button>
      <button class="iconbtn" id="bell" onclick="qbBell()" title="Alerts" aria-label="Alerts">${icon('bell')}${o.unread ? '<span class="dot"></span>' : ''}</button>
      <a class="topdoc" href="https://quellbot.dev" target="_blank" rel="noopener">Docs${icon('external-link', 13)}</a>
    </header>
    <div class="popover" id="notifpop" hidden>
      <div class="popover-head"><span>Alerts</span>${o.unread
        ? `<form method="POST" action="/app/api/alerts/dismiss-all"><input type="hidden" name="next" value="${escapeAttr(ctx.url.pathname)}"><button class="linkbtn" type="submit">Mark all read</button></form>`
        : `<a href="/app/alerts" class="faint">All alerts</a>`}</div>
      ${o.alerts.length
        ? o.alerts.map((a) => `<a href="/app/alerts" class="popoverrow">${icon('circle-alert')}<span class="min0"><span class="t block">${escapeHtml(a.message)}</span><span class="m block mono">${a.repo ? escapeHtml(a.repo) + ' &middot; ' : ''}${rel(a.createdAt.toISOString())}</span></span></a>`).join('')
        : `<div class="popoverrow faint sm">Nothing needs your attention.</div>`}
    </div>
    <main>${o.body}</main>
  </div>
</div>
<script>
function qbBell(){var p=document.getElementById('notifpop'),b=document.getElementById('bell');if(!p)return;p.hidden=!p.hidden;if(b)b.classList.toggle('on',!p.hidden);}
document.addEventListener('click',function(e){var p=document.getElementById('notifpop'),b=document.getElementById('bell');if(p&&!p.hidden&&!p.contains(e.target)&&b&&!b.contains(e.target)){p.hidden=true;b.classList.remove('on');}});
function qbCopy(id,btn){var el=document.getElementById(id);if(!el)return;var t=el.textContent||'';
  // innerHTML, not textContent: the button carries a leading icon that a text
  // swap would eat and never put back.
  var done=function(){var o=btn.innerHTML;btn.innerHTML='${icon('check', 14)}Copied';setTimeout(function(){btn.innerHTML=o;},1600);};
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done,function(){});return;}
  // Fallback for non-secure contexts, where the async clipboard API is absent.
  var ta=document.createElement('textarea');ta.value=t;document.body.appendChild(ta);ta.select();
  try{document.execCommand('copy');done();}catch(e){}document.body.removeChild(ta);}
async function qbTest(kind){
  var pill=document.getElementById(kind+'-pill'),line=document.getElementById(kind+'-line'),prev=pill?pill.className:'';
  if(pill){pill.className='pill testing';pill.innerHTML='<span class="dot"></span>Testing…';}
  try{
    var opts={};
    if(kind==='claude'){var s=document.getElementById('claude-secret'),k=document.getElementById('claude-kind');if(s){var b=new URLSearchParams();b.set('secret',(s.value||'').trim());b.set('kind',k?k.value:'claude_oauth_token');opts={method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b.toString()};}}
    else if(kind==='fly'){var t=document.getElementById('fly-token'),a=document.getElementById('fly-app');if(t){var b2=new URLSearchParams();b2.set('apiToken',(t.value||'').trim());b2.set('app',a?(a.value||'').trim():'');opts={method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b2.toString()};}}
    else if(kind==='codex'){var cs=document.getElementById('codex-secret'),ck=document.getElementById('codex-kind');if(cs){var b3=new URLSearchParams();b3.set('secret',(cs.value||'').trim());b3.set('kind',ck?ck.value:'openai_api_key');opts={method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b3.toString()};}}
    var r=await fetch('/app/api/test/'+kind,opts),d=await r.json();
    var unk=!d.ok&&/^Could not (reach|check)/.test(d.detail||'');
    if(pill){if(d.ok){pill.className='pill ok';pill.innerHTML='<span class="dot"></span>'+(kind==='github'?('Installed'+(d.repoCount?' · '+d.repoCount+' repos':'')):'Connected');}
      else if(unk){pill.className=prev;}
      else{pill.className='pill '+(kind==='fly'?'warn':'bad');pill.innerHTML='<span class="dot"></span>'+(kind==='github'?'Not installed':(kind==='fly'?'Required':'Not connected'));}}
    if(line){line.className='testline '+(d.ok?'ok':(unk||kind==='fly'?'':'bad'));line.textContent=unk?'Could not reach the provider to test right now. Your saved credential is unchanged; try again in a moment.':(d.detail||'');}
  }catch(e){if(pill)pill.className=prev;if(line)line.textContent='Test failed: '+e.message;}
}
window.addEventListener('DOMContentLoaded',function(){ if(document.getElementById('github-pill')) qbTest('github'); });
</script>
${feedbackWidget(ctx)}
${SELECT_SCRIPT}
</body></html>`;
}

/**
 * The feedback widget: one way to tell us something, from every page.
 *
 * A floating button in the corner rather than a page, because the moment
 * someone wants to report something is the moment they are looking at the
 * thing, and navigating away loses it. It opens a panel over the page, keeps
 * focus inside while it is open, closes on Escape, and hides itself entirely
 * while a modal is up so it can never sit on top of one.
 *
 * The context we already know is attached automatically and SAID on the panel:
 * a report that has to be followed by "which page? what plan?" costs the person
 * who sent it another round trip, and collecting anything silently is not ours
 * to do.
 *
 * Rendered only when the deployment can actually deliver mail. With no mailer
 * there is nothing honest for the button to promise, so the support address
 * stays the path instead.
 */
function feedbackWidget(ctx: Ctx): string {
  const { deps, login } = ctx;
  // No mailer on this deployment, so there is nothing to submit a form to. The
  // button stays, as a mailto: every page keeps one way to reach us, and the
  // alternative is a console with no support route at all. This is also why the
  // billing page no longer carries its own card, and it must keep being true.
  if (!deps.sendFeedback) {
    return `<a class="fab" href="mailto:${SUPPORT_EMAIL}">${icon('mail', 16)}<span>Email support</span></a>`;
  }
  const plan = planForStatus(deps.tenant.subscriptionStatus(login));
  const email = deps.tenant.getAccount(login)?.email ?? '';
  const promise = feedbackPromise(plan);
  const page = safeAppPath(ctx.url.pathname) ?? '/app';
  const version = deps.appVersion ?? 'dev';
  const attached = [
    `the page you are on (<span class="mono">${escapeHtml(page)}</span>)`,
    `your login <span class="mono">@${escapeHtml(login)}</span>`,
    `your plan (${plan === 'pro' ? 'Pro' : 'Free'})`,
    ...(email ? [`your email <span class="mono">${escapeHtml(email)}</span>`] : []),
    `the app version <span class="mono">${escapeHtml(version)}</span>`,
  ];
  return `
<button type="button" class="fab" id="fbopen" data-fb-open aria-haspopup="dialog" aria-expanded="false" aria-controls="fbpanel">${icon('message-square', 16)}<span>Feedback</span></button>
<div class="fbpanel" id="fbpanel" role="dialog" aria-modal="true" aria-labelledby="fbtitle" hidden>
  <div class="fbhead"><span id="fbtitle">Send feedback</span><button type="button" class="linkbtn" id="fbclose" aria-label="Close feedback">${icon('x', 17)}</button></div>
  <form id="fbform" class="fbform">
    <div class="fbbody">
      <div class="field"><label for="fbcat">What is this about</label><select id="fbcat" name="category">${FEEDBACK_CATEGORIES.map((c) => `<option value="${c.id}">${escapeHtml(c.label)}</option>`).join('')}</select></div>
      <div class="field"><label for="fbmsg">What happened</label><textarea id="fbmsg" name="message" rows="4" maxlength="${MAX_FEEDBACK_MESSAGE_CHARS}" required placeholder="What you expected, what happened instead, and where you were."></textarea></div>
      <div class="field">
        <span class="fieldlabel">Screenshots</span>
        <div class="fbdrop"><label class="btn btns sm" for="fbfile">${icon('plus', 14)}Add images</label><input type="file" id="fbfile" accept="image/png,image/jpeg,image/gif,image/webp" multiple><span class="fbhint">or paste one here. Up to ${MAX_FEEDBACK_IMAGES}, ${MAX_FEEDBACK_IMAGE_MB} MB in all.</span></div>
        <ul class="fbfiles" id="fbfiles"></ul>
      </div>
      <p class="fbnote">Sent with this: ${attached.slice(0, -1).join(', ')} and ${attached[attached.length - 1]}. Nothing else is read from the page.</p>
      <p class="fbpromise">${escapeHtml(promise)}</p>
      <p class="fberr" id="fberr" role="alert" hidden></p>
    </div>
    <div class="fbfoot"><button class="btn btnp sm" type="submit" id="fbsend">Send feedback</button><button type="button" class="btn btng sm" id="fbcancel">Cancel</button></div>
  </form>
  <div class="fbstate" id="fbsent" role="status" hidden>
    <span class="fbmark ok">${icon('circle-check', 20)}</span>
    <p class="fbstate-t">Sent. Thank you.</p>
    <p class="fbstate-p" id="fbsentp">${escapeHtml(promise)}</p>
    <div class="fbfoot"><button type="button" class="btn btns sm" id="fbagain">Send another</button><button type="button" class="btn btng sm" id="fbcloseok">Close</button></div>
  </div>
  <div class="fbstate" id="fbfailed" role="alert" hidden>
    <span class="fbmark bad">${icon('circle-alert', 20)}</span>
    <p class="fbstate-t">That did not send.</p>
    <p class="fbstate-p" id="fbfailp">Something went wrong on our side.</p>
    <p class="fbstate-p">Email <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a> and we will pick it up there.</p>
    <div class="fbfoot"><button type="button" class="btn btns sm" id="fbretry">Try again</button><button type="button" class="btn btng sm" id="fbclosebad">Close</button></div>
  </div>
</div>
${FEEDBACK_SCRIPT}`;
}

// ------------------------------- views -------------------------------

/**
 * Everything a repository overrides, named, newest-relevant first.
 *
 * The row's subtitle and its pill are the same fact stated twice, and they used
 * to be worked out twice: the pill counted `env` and `modelTier`, which the
 * subtitle never printed, while the subtitle printed `lane` and `autoBuild`,
 * which the pill never counted. So a repo could read "inherits defaults" on one
 * line and carry a Custom pill on the next, each of them right about half of
 * the settings. Both now come from this list, so a repo with an override always
 * says which, and only a repo with none says it inherits.
 *
 * Settings stored for the lane the repo is NOT on are named too, prefixed with
 * that lane. They change nothing today, but they are overrides: leaving them
 * unsaid is exactly how the row came to contradict itself.
 */
function repoOverrides(s: RepoSettings, accountLane: 'claude' | 'codex'): string[] {
  const out: string[] = [];
  const lane = s.lane ?? accountLane;
  const short = (m: string): string => m.replace('claude-', '');
  if (s.lane) out.push(s.lane);
  // The model this repo will actually run leads, so the row never advertises
  // one the lane would reject.
  const onLane = lane === 'codex' ? s.codexModel : s.model;
  const offLane = lane === 'codex' ? s.model : s.codexModel;
  if (onLane) out.push(short(onLane));
  else if (lane !== 'codex' && s.modelTier) out.push(s.modelTier);
  if (offLane) out.push(`${lane === 'codex' ? 'claude' : 'codex'}:${short(offLane)}`);
  if (s.modelTier && (lane === 'codex' || onLane)) out.push(`tier:${s.modelTier}`);
  if (s.effort) out.push(`effort:${s.effort}`);
  if (s.trigger?.slugs?.length) out.push(`slugs:${s.trigger.slugs.join(' ')}`);
  else if (s.trigger) out.push('own-triggers');
  if (s.autoBuild !== undefined) out.push(s.autoBuild ? 'auto-build' : 'approve-first');
  if (s.credential) out.push('repo-token');
  if (s.fly) out.push('own-fly');
  if (s.env) out.push('own-env');
  return out;
}

/**
 * A catalog with the saved id appended when the live list no longer names it.
 *
 * Catalogs move: a model saved months ago can be retired, and a ChatGPT
 * subscription token cannot list the OpenAI catalog at all. Without this the
 * select falls back to its first option, which reads as though the account had
 * chosen that, and saving the form would quietly rewrite the setting.
 */
function withSaved(choices: ModelInfo[], ...saved: string[]): ModelInfo[] {
  const out = [...choices];
  for (const id of saved) if (id && !out.some((m) => m.id === id)) out.push({ id, name: `${id} (saved)` });
  return out;
}

/**
 * The account's model defaults, as one lane-first form.
 *
 * A model only means anything on its own lane, so the lane is chosen first and
 * the catalog under it follows: Claude offers the Anthropic catalog, Codex its
 * own plus the reasoning effort that applies to nothing else. Before this, the
 * Repositories card offered a Claude picker whatever the lane was, so a codex
 * account could set a model that would never be used while the one that WOULD
 * be used was edited on another page.
 *
 * Rendered by both pages that show these defaults, from one definition posting
 * to one endpoint, so the two can never offer different answers to the same
 * question. The inactive lane's fields stay in the form rather than being
 * dropped: they still carry their saved values, so switching lane saves the new
 * lane's model without discarding the other's.
 */
function modelDefaultsForm(o: {
  /** Field-id prefix, so two of these could share a page without colliding. */
  idPrefix: string;
  lane: 'claude' | 'codex';
  lanes: { claude: boolean; codex: boolean };
  claudeModel: string;
  claudeChoices: ModelInfo[];
  codexModel: string;
  codexChoices: ModelInfo[];
  codexEffort: string;
  /** The page to come back to after saving. */
  to: string;
  submitLabel: string;
}): string {
  const p = o.idPrefix;
  // A lane with no credential cannot run, so it is not selectable. The one
  // already saved stays selectable so we never silently rewrite the config.
  const laneOpt = (v: 'claude' | 'codex', label: string): string =>
    `<option value="${v}"${o.lane === v ? ' selected' : ''}${o.lanes[v] || o.lane === v ? '' : ' disabled'}>${label}${o.lanes[v] ? '' : ' - not connected'}</option>`;
  const opts = (choices: ModelInfo[], selected: string): string =>
    choices.map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`).join('');
  // Each catalog keeps its own inherit option at the top: picking it means "no
  // account override", which is what a blank value has always meant.
  const claudeOpts = opts(withSaved([{ id: '', name: 'Platform default' }, ...o.claudeChoices], o.claudeModel), o.claudeModel);
  const codexOpts = opts(withSaved(o.codexChoices, o.codexModel), o.codexModel);
  const effortOpts = laneEfforts('codex').map((e) => `<option value="${e}"${o.codexEffort === e ? ' selected' : ''}>${e}</option>`).join('');
  const codex = o.lane === 'codex';
  const field = (id: string, label: string, control: string, on: boolean): string =>
    `<div class="field" id="${p}-${id}w"${on ? '' : ' hidden'}><label for="${p}-${id}">${label}</label>${control}</div>`;
  return `<form method="POST" action="/app/api/lane" id="${p}-form">
    <input type="hidden" name="to" value="${escapeAttr(o.to)}">
    <div class="col" style="gap:14px">
      <div class="field"><label for="${p}-lane">Default lane</label><select id="${p}-lane" name="defaultLane">${laneOpt('claude', 'Claude (Anthropic)')}${laneOpt('codex', 'Codex (OpenAI)')}</select><div class="hint">Pick the lane first, the model list below follows it. A lane you have not connected cannot be the default.</div></div>
      ${field('model', 'Model (Claude catalog)', `<select id="${p}-model" name="model">${claudeOpts}</select>`, !codex)}
      ${field('codexmodel', 'Model (Codex catalog)', `<select id="${p}-codexmodel" name="codexModel">${codexOpts}</select>`, codex)}
      ${field('effort', 'Codex effort', `<select id="${p}-effort" name="codexEffort">${effortOpts}</select>`, codex)}
    </div>
    <div class="formactions mt16"><button class="btn btnp sm" type="submit">${o.submitLabel}</button></div>
  </form>
  <script>(function(){var f=document.getElementById(${JSON.stringify(`${p}-form`)});if(!f)return;
  var l=f.querySelector('[name=defaultLane]');if(!l)return;
  function show(id,on){var el=document.getElementById(${JSON.stringify(p)}+'-'+id+'w');if(el)el.hidden=!on;}
  // Only the chosen lane's catalog is on screen, so the picker can never offer
  // a model that lane would not run. The styled select fires change on the real
  // one, so this needs no knowledge of it.
  function sync(){var codex=l.value==='codex';show('model',!codex);show('codexmodel',codex);show('effort',codex);}
  l.addEventListener('change',sync);sync();})();</script>`;
}

/**
 * Overview: the dashboard. Four health tiles, the pull requests waiting on a
 * human, and a two-column body of live activity, spend, and model lanes. Every
 * number is derived from the snapshot and the tenant record, never stored, so
 * the page cannot drift from what the account actually is.
 */
function viewOverview(deps: DashboardDeps, login: string, snap: Snapshot, inst: InstallStatus, url: URL): string {
  const claudeCred = deps.tenant.accountCredentialInfo(login);
  const codexCred = deps.tenant.accountCodexCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const missing: string[] = [];
  // Installing the App is a separate GitHub flow from OAuth sign-in; without it
  // no repos are connected and nothing ever runs, so surface it first.
  if (!inst.installed) missing.push('install the GitHub App');
  if (!claudeCred && !codexCred) missing.push('connect a model credential');
  if (!fly) missing.push('connect a Fly.io runner');
  const missingText = missing.length === 2 ? missing.join(' and ') : missing.join(', ');
  const setup = missing.length
    ? `<div class="setupbar">
        <div class="setup-ico">${icon('circle-check', 19)}</div>
        <div class="grow"><div class="setup-t">Finish setting up quellbot</div><div class="dim sm">${missing.length} step${missing.length === 1 ? '' : 's'} left: ${missingText}.</div></div>
        <a class="btn btnp" href="/app/setup">Open setup</a>
      </div>` : '';

  // "Waiting on you" is every fix run whose pull request is STILL OPEN, not
  // every run that once opened one: a PR the owner merged or closed is history,
  // not a review request, and it kept sitting here demanding one. The tile
  // beside the list counts the same predicate, so the number and the rows
  // always agree. Both lists arrive bounded from the store; the counts beside
  // them are aggregates, so none of this grows with the account's history.
  const waiting = snap.waiting;
  const usage = snap.usage;
  const spendCents = snap.subsidized ? snap.subsidizedCents : snap.spendCents;
  const spendPct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;

  const services = [
    { icon: 'github', name: 'GitHub App', ok: inst.installed },
    { icon: 'flydotio', name: 'Fly.io runner', ok: Boolean(fly) },
  ];
  const lanes = accountLanes(deps, login, snap);
  const unhealthy = [...services, ...lanes].filter((x) => !x.ok).length;

  const tiles = [
    statCard({
      kicker: 'Waiting on you', value: String(snap.waitingTotal),
      delta: snap.counts.active ? `${snap.counts.active} in flight` : '', deltaTone: 'accent',
      note: 'pull requests to review',
    }),
    statCard({
      kicker: 'Runs &middot; 30d', value: String(usage.runs),
      note: `${usage.prs} PR${usage.prs === 1 ? '' : 's'} &middot; ${usage.noFix} no-fix &middot; ${usage.blocked} blocked`,
      child: sparkline(usage.daily),
    }),
    statCard({
      kicker: 'Spend &middot; 30d', value: money(spendCents),
      note: snap.subsidized ? 'subscription &middot; not billed' : `of ${money(snap.monthlyCapCents)} monthly cap`,
      child: snap.subsidized ? '' : track(spendPct),
    }),
    statCard({
      kicker: 'Connections', value: unhealthy ? `${unhealthy} need attention` : 'All verified',
      note: `${humanCount(lanes.length, 'lane')} &middot; ${humanCount(services.length, 'service')}`,
      child: `<div class="conntile">${[...services, ...lanes].map((x) =>
        `<span class="svc" title="${escapeAttr(x.name)}" style="color:${x.ok ? 'var(--dim)' : 'var(--warn)'}">${icon(x.icon, 15)}<span class="dot" style="background:${x.ok ? 'var(--ok)' : 'var(--warn)'}"></span></span>`).join('')}<a href="/app/connections">Manage &rarr;</a></div>`,
    }),
  ].join('');

  // No slice here: the store already bounds this list (WAITING_LIMIT), and the
  // card holds a ceiling of its own, so a second copy of the number would only
  // be somewhere for the two to disagree.
  const waitingBody = waiting.length
    ? waiting.map((r) => `<a class="waitrow" href="https://github.com/${escapeAttr(r.repo)}/pull/${r.prNumber}" target="_blank" rel="noopener">${icon('git-pull-request', 16)}<span class="grow min0"><span class="t block">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</span><span class="m block">${escapeHtml(r.repo)} #${r.prNumber}</span></span><span class="age">${rel(r.createdAt)}</span><span class="go">Review &rarr;</span></a>`).join('')
    : emptyState('Nothing waiting on you', 'When quellbot opens a pull request it lands here until you review it. It never merges anything itself.');

  const activity = snap.recent.length
    ? snap.recent.map((r) => activityRow(r)).join('')
    : emptyState('Nothing yet', 'Trigger an issue in an installed repository, or mention quellbot on a pull request. Every run lands here as it happens.');

  return `${planGateBanner(deps, login, inst)}${setup}
  <div class="stats">${tiles}</div>
  <div class="card p0 mb16 waitcard">
    <div class="cardhead"><span class="cardtitle">Waiting on your review${snap.waitingTotal ? ` <span class="mono sm faint">${snap.waitingTotal}</span>` : ''}</span><a href="/app/runs">All runs &rarr;</a></div>
    <div class="waitlist">${waitingBody}</div>
    <div class="cardnote">quellbot never merges. Approving is yours.</div>
  </div>
  <div class="ovgrid">
    <div class="ovcell">
      <div class="card p0 actcard">
        <div class="cardhead"><span class="cardtitle">Live activity</span><a href="/app/runs">All runs &rarr;</a></div>
        <div class="actlist">${activity}</div>
      </div>
    </div>
    <div class="col">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Spend by repository</span><a href="/app/usage">Usage &rarr;</a></div>
        ${spendByRepo(usage.byRepo)}
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Model lanes</span><a href="/app/connections">Manage &rarr;</a></div>
        ${lanes.map((l) => laneRow(l)).join('')}
        <a class="laneadd" href="/app/connections">${icon('plus', 14)}Add a lane</a>
      </div>
    </div>
  </div>`;
}

/** One health tile: kicker, metric, optional delta, note, and a child chart. */
export function statCard(o: { kicker: string; value: string; delta?: string; deltaTone?: string; note?: string; child?: string }): string {
  return `<div class="statcard">
    <div class="kick">${o.kicker}</div>
    <div class="statrow"><span class="statnum">${o.value}</span>${o.delta ? `<span class="delta ${o.deltaTone ?? ''}">${o.delta}</span>` : ''}</div>
    ${o.note ? `<div class="statnote">${o.note}</div>` : ''}
    ${o.child ? `<div class="statchild">${o.child}</div>` : ''}
  </div>`;
}

/** A filled progress bar. `size` is '', 'sm' or 'lg'; `fill` a `.fill-*` class. */
function track(pct: number, fill = 'fill-accent', size = ''): string {
  return `<div class="track${size ? ' ' + size : ''}"><span style="width:${Math.max(0, Math.min(100, pct))}%" class="${fill}"></span></div>`;
}

/** Calendar day (UTC) an instant falls in, so grouping is by date, not by elapsed hours. */
function utcDay(ms: number): number {
  const x = new Date(ms);
  return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
}

/**
 * Daily run counts, oldest first; the last bar lights up when today has runs.
 * The buckets are aggregated by the store, not counted from rows, so the chart
 * is honest for an account with thousands of runs rather than for the newest
 * page of them.
 */
export function sparkline(days: readonly number[]): string {
  if (!days.length) return '';
  const max = Math.max(1, ...days);
  const last = days.length - 1;
  return `<div class="spark">${days.map((v, i) =>
    `<span class="${i === last && v > 0 ? 'on' : ''}" style="height:${Math.max(8, Math.round((v / max) * 100))}%"></span>`).join('')}</div>`;
}

/** One run in the live feed. */
function activityRow(r: RunRow): string {
  const inner = `${pill(r.status)}
    <span class="grow min0"><span class="t block">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</span><span class="m block">${escapeHtml(r.repo)} &middot; ${escapeHtml(r.model.replace('claude-', ''))}</span></span>
    <span class="r"><span class="cost block">${money(r.costCents)}</span><span class="when block">${rel(r.createdAt)}</span></span>`;
  return `<a class="actrow" href="${rowHref(r)}">${inner}</a>`;
}

/**
 * Where a feed row goes when clicked.
 *
 * Every row in the feed has a detail page now, a review and a reply included,
 * so this is uniform: the console is the hub and the detail page carries the
 * link out to GitHub. Rows used to send anything that was not a fix run to a
 * run id that could not exist, which rendered "Run not found" on activity the
 * account plainly owns.
 */
function rowHref(r: RunRow): string {
  return `/app/run/${encodeURIComponent(r.id)}`;
}

/** Spend split by repository, largest first, with the leader in the accent. */
function spendByRepo(byRepo: readonly RepoUsage[]): string {
  const rows = byRepo.filter((r) => r.costCents > 0).slice(0, 6);
  if (!rows.length) return emptyState('No spend yet', 'Costs appear here once runs complete.');
  const max = rows[0]!.costCents || 1;
  const total = rows.reduce((n, r) => n + r.costCents, 0);
  return `<div class="spendlist">${rows.map((r, i) =>
    `<div><div class="hd"><span class="nm">${escapeHtml(r.repo)}</span><span class="amt">${money(r.costCents)}</span></div><span class="bar${i === 0 ? ' top' : ''}" style="width:${Math.max(3, Math.round((r.costCents / max) * 100))}%"></span></div>`).join('')}
    <div class="ft"><span class="k">30 days</span><span class="v">${money(total)}</span></div>
  </div>`;
}

/** A model lane as the console describes it: credential, health, and run share. */
interface LaneInfo { id: 'claude' | 'codex'; name: string; icon: string; value: string; ok: boolean; isDefault: boolean; share: number | null }

/**
 * The lanes worth showing: every lane with a credential, plus the account
 * default even when its credential is missing, because a default lane that
 * cannot run is exactly the thing the card exists to surface.
 */
function accountLanes(deps: DashboardDeps, login: string, snap: Snapshot): LaneInfo[] {
  const claude = deps.tenant.accountCredentialInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  const def = deps.tenant.getAccount(login)?.defaultLane === 'codex' ? 'codex' : 'claude';
  const total = snap.usage.runs;
  const onCodex = snap.usage.codex;
  const share = (n: number) => (total ? Math.round((n / total) * 100) : null);
  const out: LaneInfo[] = [];
  if (claude || def === 'claude') out.push({
    id: 'claude', name: 'Claude', icon: 'anthropic', ok: Boolean(claude), isDefault: def === 'claude',
    value: claude ? `${credLabel(claude.kind)} &middot; ${escapeHtml(claude.lastFour)}` : 'no credential connected',
    share: claude ? share(total - onCodex) : null,
  });
  if (codex || def === 'codex') out.push({
    id: 'codex', name: 'Codex', icon: 'terminal', ok: Boolean(codex), isDefault: def === 'codex',
    value: codex ? `${credLabel(codex.kind)} &middot; ${escapeHtml(codex.lastFour)}` : 'no credential connected',
    share: codex ? share(onCodex) : null,
  });
  return out;
}

/** Plain-English name for a stored credential kind. */
function credLabel(kind: string): string {
  if (kind === 'claude_oauth_token') return 'oauth token';
  if (kind === 'chatgpt_token') return 'chatgpt subscription';
  if (kind.endsWith('api_key')) return 'api key';
  return kind.replace(/_/g, ' ');
}

function laneRow(l: LaneInfo): string {
  return `<div class="lanerow" style="color:${l.ok ? 'var(--ink)' : 'var(--faint)'}">${icon(l.icon, 17)}
    <span class="grow min0"><span class="row-c gap7"><span class="nm ink">${l.name}</span>${l.isDefault ? '<span class="badge">default</span>' : ''}</span><span class="val block">${l.value}</span></span>
    <span class="rt"><span class="st ${l.ok ? 'ok' : 'warn'} block">${l.ok ? 'connected' : 'reconnect'}</span><span class="share block">${l.share == null ? 'idle' : `${l.share}% of runs`}</span></span>
  </div>`;
}

/** Rows per page of the run feed. Keyset-paginated, so this is a real bound. */
const RUNS_PAGE_SIZE = 25;

/** How many previous-page cursors a URL carries before "Newer" walks back to
 *  the newest page instead. Keeps a deep-paged link from growing without end. */
const CURSOR_STACK_MAX = 40;

/**
 * Read `/app/runs?...` into the store query. Every value is length-capped:
 * these reach a SQL predicate, and an unbounded search string is a way to make
 * one account's page expensive for everybody.
 */
export function runsQueryFrom(url: URL): RunsQuery {
  const p = url.searchParams;
  const trimmed = (key: string, max: number) => (p.get(key) ?? '').trim().slice(0, max);
  const repo = trimmed('repo', 140);
  const q = trimmed('q', 120);
  const before = trimmed('before', 200);
  return {
    filter: asFeedFilter(p.get('filter')),
    limit: RUNS_PAGE_SIZE,
    ...(repo ? { repo } : {}),
    ...(q ? { q } : {}),
    ...(before ? { before } : {}),
  };
}

/** A `/app/runs` link that keeps the current narrowing and swaps the position. */
function runsHref(query: RunsQuery, stack: string[], before: string | null): string {
  const p = new URLSearchParams();
  if (query.filter !== 'all') p.set('filter', query.filter);
  if (query.repo) p.set('repo', query.repo);
  if (query.q) p.set('q', query.q);
  if (before) p.set('before', before);
  for (const c of stack) p.append('p', c);
  const qs = p.toString();
  return qs ? `/app/runs?${qs}` : '/app/runs';
}

/**
 * The run stream: every card is one thing quellbot produced, newest first, one
 * bounded page at a time. The chip counts come from the same narrowing as the
 * rows, so what a chip promises is what clicking it shows.
 */
function viewRuns(snap: Snapshot, page: RunsPage, query: RunsQuery, inst: InstallStatus, url: URL): string {
  const chips = FEED_FILTERS.map((id) => {
    const n = page.counts[id];
    // A bucket with nothing in it is noise, unless it is "All" or the one the
    // user is standing in (which must stay clickable to show it is empty).
    if (id !== 'all' && n === 0 && query.filter !== id) return '';
    const href = runsHref({ ...query, filter: id }, [], null);
    return `<a href="${escapeAttr(href)}" class="chip${query.filter === id ? ' on' : ''}">${FEED_FILTER_LABELS[id]}${n ? ` <span class="mono sm faint">${n}</span>` : ''}</a>`;
  }).join('');

  // The repository picker offers what the account has installed, plus whatever
  // it is currently filtered to (so a link to a since-removed repo still reads).
  const repos = [...new Set([...(inst.repos ?? []), ...(query.repo ? [query.repo] : [])])].sort();
  const picker = repos.length
    ? `<form class="repopick" method="GET" action="/app/runs">
        ${query.filter === 'all' ? '' : `<input type="hidden" name="filter" value="${escapeAttr(query.filter)}">`}
        ${query.q ? `<input type="hidden" name="q" value="${escapeAttr(query.q)}">` : ''}
        <label class="sr-only" for="runrepo">Repository</label>
        <select id="runrepo" name="repo" onchange="this.form.submit()">
          <option value=""${query.repo ? '' : ' selected'}>All repositories</option>
          ${repos.map((r) => `<option value="${escapeAttr(r)}"${query.repo?.toLowerCase() === r.toLowerCase() ? ' selected' : ''}>${escapeHtml(r)}</option>`).join('')}
        </select>
        <noscript><button class="btn btns sm" type="submit">Filter</button></noscript>
      </form>`
    : '';

  const body = page.rows.length
    ? dayGroups(page.rows).map(([day, list]) => `<div class="dayk kick">${day}</div>${list.map((r) => streamCard(r, snap)).join('')}`).join('')
    : `<div class="card"><div class="empty">${emptyBody(page, query)}</div></div>`;

  // Both bounds matter: the stack comes straight off the URL, and it is written
  // back into every link on the page.
  const stack = url.searchParams.getAll('p').filter((c) => c.length <= 200).slice(-CURSOR_STACK_MAX);
  const newerTo = query.before ? runsHref(query, stack.slice(0, -1), stack[stack.length - 1] ?? null) : null;
  const olderTo = page.next
    ? runsHref(query, query.before ? [...stack, query.before].slice(-CURSOR_STACK_MAX) : stack, page.next)
    : null;
  const pager = newerTo || olderTo
    ? `<div class="streampager">
        <a class="btn btns sm${newerTo ? '' : ' off'}" href="${escapeAttr(newerTo ?? '/app/runs')}"${newerTo ? '' : ' aria-hidden="true" tabindex="-1"'}>&larr; Newer</a>
        <span class="pgnote dim sm">${page.rows.length ? `Page ${stack.length + (query.before ? 1 : 0) + 1} &middot; ${humanCount(page.counts[query.filter], 'run')}` : ''}</span>
        <a class="btn btns sm${olderTo ? '' : ' off'}" href="${escapeAttr(olderTo ?? '/app/runs')}"${olderTo ? '' : ' aria-hidden="true" tabindex="-1"'}>Older &rarr;</a>
      </div>`
    : '';

  return `${searchNote(query)}<div class="streamtools"><div class="chips">${chips}</div>${picker}</div><div class="stream">${body}</div>${pager}`;
}

/** A line saying what the page is narrowed to, with a way back out of it. */
function searchNote(query: RunsQuery): string {
  if (!query.q && !query.repo) return '';
  const bits = [
    ...(query.q ? [`matching &ldquo;${escapeHtml(query.q)}&rdquo;`] : []),
    ...(query.repo ? [`in ${escapeHtml(query.repo)}`] : []),
  ];
  return `<div class="row-c gap8 dim sm" style="margin:0 0 12px">
    <span>Showing runs ${bits.join(' ')}.</span>
    <a href="${escapeAttr(runsHref({ filter: query.filter, limit: query.limit }, [], null))}">Clear</a>
  </div>`;
}

/** The right "nothing here" copy for why this page came back empty. */
function emptyBody(page: RunsPage, query: RunsQuery): string {
  if (query.q || query.repo) {
    return `<div class="t">Nothing matches this search</div><div class="b mt4">Try a different repository or search term.</div>`;
  }
  if (page.counts.all) return `<div class="t">Nothing matches this filter</div><div class="b mt4">Try another filter.</div>`;
  return `<div class="t">Nothing yet</div><div class="b mt4">Trigger an issue in an installed repository, or mention quellbot on a pull request. Every run lands here as it happens.</div>`;
}

/**
 * Group a page's rows by calendar day (UTC), not by elapsed 24h windows: a run
 * at 23:30 yesterday is "Yesterday" at 00:30 today. Grouping is per page, so a
 * day that straddles a page boundary simply gets its header again.
 */
function dayGroups(rows: readonly RunRow[]): Array<[string, RunRow[]]> {
  const now = Date.now();
  const dayKey = (iso: string) => {
    const d = Math.round((utcDay(now) - utcDay(Date.parse(iso))) / 864e5);
    if (d <= 0) return 'Today';
    if (d === 1) return 'Yesterday';
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  };
  const groups: Array<[string, RunRow[]]> = [];
  for (const r of rows) {
    const k = dayKey(r.createdAt);
    const g = groups[groups.length - 1];
    if (g && g[0] === k) g[1].push(r); else groups.push([k, [r]]);
  }
  return groups;
}

function streamCard(r: RunRow, snap: Snapshot): string {
  const fix = !r.kind || r.kind === 'hotfix';
  const href = rowHref(r);
  const kind = ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply', hotfix: 'Hotfix' } as Record<string, string>)[r.kind ?? ''] ?? 'Fix';
  const ref = r.issue ? `${escapeHtml(r.repo)}#${r.issue}` : escapeHtml(r.repo);
  const title = escapeHtml(r.title || 'Run ' + r.id.slice(0, 8));
  const live = isLive(r.status);
  let mid = '';
  let foot = '';
  if (fix) {
    mid = stageStrip(r.status);
    const tail = r.prNumber
      ? `<span class="acc">Pull request #${r.prNumber} ↗</span>`
      : live ? `<span class="faint">${r.subPhase ? escapeHtml(r.subPhase) : 'alive'} ${dur(r.createdAt, null)}</span>`
      : statusTone(r.status) === 'bad' ? `<span class="bad">${escapeHtml(statusMeta(r.status).label)}</span>` : '';
    foot = `<span class="dim">${escapeHtml(r.model.replace('claude-', ''))}</span><span class="dim">${money(r.costCents)}</span>${r.finishedAt ? `<span class="dim">${dur(r.createdAt, r.finishedAt)}</span>` : ''}<span class="grow"></span>${tail}`;
  } else {
    const where = r.kind === 'review' ? 'posted as a PR review · advisory' : r.kind === 'ci_triage' ? 'comment on the failing check' : r.kind === 'reply' ? 'reply on the thread' : '';
    foot = `<span class="dim">${where}</span>${r.costCents ? `<span class="dim">${money(r.costCents)}</span>` : ''}<span class="grow"></span>${r.url ? '<span class="acc">Open on GitHub ↗</span>' : ''}`;
  }
  return `<a href="${href}" class="card scard${live ? ' live' : ''}">
    <div class="scard-h"><span class="kick${fix ? ' accent' : ''}">${kind}</span><span class="mono xs faint">${ref}</span><span class="grow"></span><span class="mono xs faint">${rel(r.createdAt)}</span>${pill(r.status)}</div>
    <div class="scard-t">${title}</div>
    ${mid}
    <div class="scard-f mono xs">${foot}</div>
  </a>`;
}

/** Where a fix run is in its five visible stages, as a horizontal strip. */
const STAGE: Record<string, number> = { queued: 0, preparing: 0, running: 1, policy_check: 2, publishing: 3, pr_opened: 5 };
function stageStrip(status: string): string {
  const names = ['Sandbox', 'Agent', 'Policy gate', 'Push', 'PR'];
  const live = isLive(status);
  const tone = statusTone(status);
  let stage = STAGE[status];
  if (stage === undefined) stage = status === 'policy_blocked' ? 2 : 1; // terminal failures stop mid-pipeline
  return `<div class="stages">${names.map((n, i) => {
    let cls = '', glyph = '';
    if (i < stage) { cls = 'done'; glyph = '✓'; }
    else if (i === stage) { if (live) cls = 'now'; else if (tone === 'bad') { cls = 'stop'; glyph = '!'; } else if (status === 'no_fix') { cls = 'done'; glyph = '✓'; } }
    const sep = i < names.length - 1 ? `<span class="stg-sep${i < stage ? ' done' : ''}"></span>` : '';
    return `<span class="stg ${cls}"><i>${glyph}</i>${n}</span>${sep}`;
  }).join('')}</div>`;
}

/** The detail page for a review, CI triage or reply: what it was, and where it lives. */
function viewActivityDetail(r: RunDetail): string {
  const label = ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply' } as Record<string, string>)[r.kind ?? ''] ?? 'Activity';
  const blurb = ({
    review: 'quellbot reviewed this pull request and posted its findings on GitHub.',
    ci_triage: 'quellbot read the failed run and posted the likely root cause on GitHub.',
    reply: 'quellbot answered a mention on this thread.',
  } as Record<string, string>)[r.kind ?? ''] ?? '';
  const ref = r.prNumber ? `${escapeHtml(r.repo)}#${r.prNumber}` : escapeHtml(r.repo);
  const fact = (k: string, v: string) => `<div class="frow"><span class="t">${k}</span><span class="a mono">${v}</span></div>`;
  return `<a href="/app/runs" class="backlink mb16"><span class="arr">&larr;</span>All runs</a>
  <div class="runhead">
    <div class="runpills">${pill(r.status)}<span class="kindtag mono">${label.toUpperCase()}</span></div>
    <h1 class="runtitle">${escapeHtml(r.title || label)}</h1>
    <div class="runmeta mono">${ref} &middot; ${rel(r.createdAt)}</div>
  </div>
  <div class="cards2">
    <div class="card">
      <div class="cardhead"><span class="cardtitle">What happened</span></div>
      <p class="dim sm" style="margin:0 0 12px">${blurb}</p>
      ${r.url ? `<a class="btn btns sm" href="${escapeAttr(r.url)}" target="_blank" rel="noopener">Open on GitHub${icon('external-link', 14)}</a>`
        : `<p class="faint sm" style="margin:0">No link was recorded for this one.</p>`}
    </div>
    <div class="card">
      <div class="cardhead"><span class="cardtitle">Cost</span></div>
      <div class="bignum">${money(r.costCents)}<span class="dim sm" style="font-size:13px;font-weight:400"> this one</span></div>
      ${fact('Model', escapeHtml(r.model))}
      ${fact('Repository', escapeHtml(r.repo))}
      ${fact('When', escapeHtml(new Date(r.createdAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'))}
    </div>
  </div>
  <p class="faint sm mt12">Reviews, CI triage and replies run against the diff and the logs. They never clone your repository into a sandbox and never push a branch, so there is no pipeline or policy gate to show.</p>`;
}

function viewRunDetail(r: RunDetail): string {
  // A review, CI triage or reply has no pipeline: nothing was cloned, no diff
  // was gated, no branch was pushed. Rendering the fix layout for one showed a
  // page of empty cards, so these get their own, and the page resolves for
  // every id in the feed rather than only the ones that opened a pull request.
  if (r.kind && r.kind !== 'hotfix') return viewActivityDetail(r);
  const events = r.events.slice(-40);
  const report = (r.report ?? {}) as { changedFiles?: unknown; summary?: unknown };
  const files = Array.isArray(report.changedFiles) ? report.changedFiles.filter((f): f is string => typeof f === 'string') : [];
  const summary = typeof report.summary === 'string' ? report.summary : '';
  const pv = (r.policyVerdict ?? {}) as { pass?: boolean; allowed?: boolean; reasons?: string[] };
  const gateOk = pv.pass ?? pv.allowed ?? (r.status === 'pr_opened' || r.status === 'publishing' ? true : undefined);
  const gatePill = gateOk === undefined ? '<span class="pill dim">Pending</span>' : gateOk ? '<span class="pill ok">Passed</span>' : '<span class="pill bad">Blocked</span>';
  const kind = ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply', hotfix: 'Hotfix' } as Record<string, string>)[r.kind ?? ''] ?? 'Fix';
  const when = r.finishedAt ? `finished in ${dur(r.createdAt, r.finishedAt)}` : `alive ${dur(r.createdAt, null)}`;
  const logline = (t: string, kindCls: string, k: string, rest: string) =>
    `<div class="logline"><span class="faint">${t}</span>  <span class="${kindCls}">${escapeHtml(k.padEnd(14))}</span>${rest}</div>`;
  const log = events.length ? events.map((e) => {
    const d = e.detail as { from?: string; to?: string; message?: string };
    const t = new Date(e.ts).toISOString().slice(11, 19);
    if (e.kind === 'state_change' && d.to) return logline(t, d.to === 'pr_opened' ? 'ok' : statusTone(d.to) === 'bad' ? 'bad' : 'ink', statusMeta(d.to).label.toLowerCase(), d.from ? `<span class="faint">from ${escapeHtml(d.from)}</span>` : '');
    return logline(t, 'ink', e.kind, d.message ? escapeHtml(String(d.message)) : '');
  }).join('') : '<div class="logline faint">No events recorded yet. Agent output stays inside the sandbox; only what it writes in the PR reaches you.</div>';
  // The run record does not carry what started it, so the trigger chip names
  // the issue it came from rather than guessing between slug, /build and mention.
  const issueUrl = r.issue ? `https://github.com/${r.repo}/issues/${r.issue}` : '';
  // A run stays in the feed after its pull request is merged or closed - it is
  // history either way - so the Result chip says which, rather than always
  // reading as though the PR were still waiting on someone.
  const prOutcome = r.prState === 'merged' ? 'merged' : r.prState === 'closed' ? 'closed' : 'pull request';
  const resultKind = r.prNumber ? prOutcome : r.status === 'no_fix' ? 'no-fix comment' : 'comment';
  const resultUrl = r.prNumber ? `https://github.com/${r.repo}/pull/${r.prNumber}` : (r.url ?? '');
  const resultLabel = r.prNumber ? `${r.repo} PR #${r.prNumber}` : r.url ? `${r.repo} ${resultKind}` : '';
  return `
  <a href="/app/runs" class="backlink mb16"><span class="arr">←</span>All runs</a>
  <div class="row-c gap12 mb6">${pill(r.status)}<span class="kick accent">${kind}</span><span class="runid">${escapeHtml(r.id.slice(0, 14))}</span></div>
  <h2 class="detail-title">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</h2>
  <div class="detailsub">${escapeHtml(r.repo)}${r.issue ? '#' + r.issue : ''} · started ${rel(r.createdAt)} · ${when} · ${escapeHtml(r.model.replace('claude-', ''))}</div>
  <div class="refchips">
    ${refChip('Triggered by', r.issue ? 'issue' : 'webhook', r.issue ? `${r.repo}#${r.issue}` : r.repo, issueUrl)}
    ${resultLabel ? refChip('Result', resultKind, resultLabel, resultUrl) : refChip('Result', 'pending', 'Nothing published yet', '')}
  </div>
  <div class="detailgrid">
    <div class="detailcol">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Pipeline</span></div>
        ${pipeline(r.status)}
      </div>
      <div class="card fill">
        <div class="cardhead"><span class="cardtitle">Run timeline</span><span class="mono xs faint">what left the sandbox, nothing else</span></div>
        <pre class="log">${log}</pre>
      </div>
      ${summary ? `<div class="card"><div class="cardhead"><span class="cardtitle">What quellbot wrote in the PR</span></div><div class="dim sm lh">${escapeHtml(summary)}</div></div>` : ''}
    </div>
    <div class="detailcol">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Cost</span></div>
        <div class="row-c gap8" style="align-items:baseline;margin-bottom:12px"><span class="statnum">${money(r.costCents)}</span><span class="dim" style="font-size:13px">${r.subsidized ? 'subscription' : 'this run'}</span></div>
        <div class="kv"><span>Model</span><span>${escapeHtml(r.model.replace('claude-', ''))}</span></div>
        <div class="kv"><span>Lane</span><span>${escapeHtml(laneOfModel(r.model))}</span></div>
        <div class="kv"><span>Branch</span><span>${escapeHtml(r.branchName || '-')}</span></div>
        <div class="kv"><span>Base</span><span>${escapeHtml(r.baseBranch || '-')}</span></div>
        ${r.infraUsd ? `<div class="kv"><span>Fly infra</span><span>${usd(r.infraUsd)} <span class="faint">est</span></span></div>` : ''}
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Policy gate ${hint('Deterministic checks on the diff before anything reaches your repo, not model judgement. A blocked run never reaches your remote.')}</span>${gatePill}</div>
        <p class="dim mb12" style="margin:0;font-size:13px;line-height:1.55">Deterministic checks, run before any push.</p>
        ${(pv.reasons ?? []).length ? (pv.reasons ?? []).slice(0, 6).map((x) => checkRow(x, '', 'bad')).join('') : gateOk ? checkRow('No default-branch, workflow, or hard-denied path edits', 'passed', 'ok') + checkRow('Diff within the configured limits', 'passed', 'ok') : checkRow('Runs once the agent returns a diff', 'pending', 'dim')}
      </div>
      ${files.length ? `<div class="card fill"><div class="cardhead"><span class="cardtitle">Changed files</span><span class="mono xs faint">${files.length}</span></div><div class="filelist">${files.map((f) => `<span>${escapeHtml(f)}</span>`).join('')}</div></div>` : ''}
    </div>
  </div>`;
}

/** The six visible states of a run, as a vertical pipeline. */
const PIPE_STEPS: Array<[string, string]> = [
  ['Triggered', 'Issue matched a trigger word'],
  ['Workspace staged', 'Cloned with a short-lived installation token'],
  ['Agent working', 'The lane CLI in an isolated sandbox'],
  ['Policy gate', 'Deterministic checks on the diff'],
  ['Branch pushed', 'Pushed to your repo for you; the machine never gets push access'],
  ['Pull request opened', 'For your review. quellbot never merges'],
];
/** Which pipeline step a live status is sitting in. */
const PIPE_AT: Record<string, number> = { queued: 1, preparing: 1, running: 2, policy_check: 3, publishing: 4 };

function pipeline(status: string): string {
  const live = isLive(status);
  const bad = statusTone(status) === 'bad';
  let at = PIPE_AT[status];
  // A terminal run stops where it died: the gate for a policy block, the agent
  // for anything that crashed or ran out of budget, and nowhere for a clean run.
  if (at === undefined) at = status === 'policy_blocked' ? 3 : bad ? 2 : status === 'no_fix' ? 3 : PIPE_STEPS.length;
  const glyph: Record<string, string> = { ok: '✓', active: '•', bad: '✕', pending: '' };
  return `<div class="pipe">${PIPE_STEPS.map(([title, detail], i) => {
    const state = i < at ? 'ok' : i === at ? (live ? 'active' : bad ? 'bad' : 'pending') : 'pending';
    const stem = i === PIPE_STEPS.length - 1 ? '' : '<span class="pipe-stem"></span>';
    return `<div class="pipe-s ${state}"><div class="pipe-rail"><span class="pipe-n">${glyph[state]}</span>${stem}</div><div class="pipe-b"><div class="pipe-t">${title}</div><div class="pipe-d">${detail}</div></div></div>`;
  }).join('')}</div>`;
}

/** A labelled reference out to GitHub; without a URL it reads as a dashed placeholder. */
function refChip(kicker: string, sub: string, label: string, url: string): string {
  const inner = `<span class="k">${escapeHtml(kicker)} · ${escapeHtml(sub)}</span><span class="v">${escapeHtml(label)}${url ? icon('external-link', 12) : ''}</span>`;
  return url
    ? `<a class="refchip" href="${escapeAttr(url)}" target="_blank" rel="noopener">${inner}</a>`
    : `<span class="refchip">${inner}</span>`;
}

/** A hover/focus explainer bubble next to a label. */
function hint(text: string): string {
  return `<span class="hint-q"><span class="q" tabindex="0" role="button" aria-label="${escapeAttr(text)}">?</span><span class="tip" role="tooltip">${escapeHtml(text)}</span></span>`;
}

/** Which lane a model id belongs to, for the run detail Lane row. */
function laneOfModel(model: string): string {
  return model.startsWith('claude') ? 'claude' : 'codex';
}
function checkRow(name: string, val: string, tone: string): string {
  const glyph = tone === 'ok' ? '✓' : tone === 'bad' ? '✕' : tone === 'accent' ? '•' : '–';
  return `<div class="checkrow"><span class="checkg ${tone}">${glyph}</span><span class="lbl">${escapeHtml(name)}</span>${val ? `<span class="val">${escapeHtml(val)}</span>` : ''}</div>`;
}

function viewRepos(deps: DashboardDeps, login: string, url: URL, snap: Snapshot, inst: InstallStatus, models: ModelInfo[], liveCodexModels: ModelInfo[] = []): string {
  const gateBanner = planGateBanner(deps, login, inst);
  const overrides = deps.tenant.listRepoSettingsForAccount(login);
  const names = new Set<string>();
  (inst.repos ?? []).forEach((n) => names.add(n));
  overrides.forEach((o) => names.add(o.repo));
  const list = [...names];
  const privateSet = new Set((inst.privateRepos ?? []).map((n) => n.toLowerCase()));
  const acct = deps.tenant.getAccount(login);
  const curModel = deps.tenant.getAccountModel(login) ?? '';
  const accountLane = acct?.defaultLane === 'codex' ? 'codex' : 'claude';
  const acctCodexModel = acct?.codexModel ?? '';
  const acctCodexEffort = acct?.codexEffort ?? DEFAULT_CODEX_EFFORT;
  // A repo cannot be pointed at a lane the account has not connected.
  const repoLanes = deps.laneStatus(login);
  // The curated codex list plus whatever the account's own key can see, the
  // same catalog Connections builds, so the two pages offer the same models.
  const codexChoices = [...laneStaticModels('codex')];
  for (const m of liveCodexModels) if (!codexChoices.some((c) => c.id === m.id)) codexChoices.push(m);
  const optsFrom = (choices: ModelInfo[]) => (selected: string, inheritLabel: string) =>
    `<option value=""${selected ? '' : ' selected'}>${inheritLabel}</option>` +
    choices.map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`).join('');

  // Per-repository totals the store already grouped, keyed for lookup: the row
  // stats used to be recomputed by scanning the account's whole run list once
  // per repository, which was quadratic in a busy account's history. These are
  // a TRAILING 30 DAYS, not all time, which is why each row says so: a repo
  // whose only run is older reads "no runs in the last 30 days", never "no runs
  // yet", which would be a lie.
  const repoUsage = new Map(snap.usage.byRepo.map((r) => [r.repo.toLowerCase(), r]));
  const settingsMap: Record<string, { model: string; codexModel: string; slugs: string; autoBuild: string; env: string; lane: string; effort: string; enabled: boolean }> = {};
  const counts = { all: 0, custom: 0, default: 0, off: 0 };
  let enabledN = 0;
  let customN = 0;
  const rows = list.map((name) => {
    const s = deps.tenant.getRepoSettings(name);
    const rr = repoUsage.get(name.toLowerCase()) ?? { repo: name, runs: 0, prs: 0, costCents: 0 };
    const prs = rr.prs;
    const spend = rr.costCents;
    // The pill and the subtitle from one list, so they cannot contradict.
    const tags = repoOverrides(s, accountLane);
    const custom = tags.length > 0;
    const enabled = s.enabled !== false;
    settingsMap[name] = {
      model: s.model ?? '',
      slugs: (s.trigger?.slugs ?? []).join('\n'),
      autoBuild: s.autoBuild === undefined ? '' : s.autoBuild ? 'on' : 'off',
      env: s.env ? Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join('\n') : '',
      codexModel: s.codexModel ?? '',
      lane: s.lane ?? '', effort: s.effort ?? '', enabled,
    };
    const subtitle = custom ? tags : ['inherits defaults'];
    const cat = !enabled ? 'off' : custom ? 'custom' : 'default';
    counts.all += 1;
    counts[cat] += 1;
    if (enabled) enabledN += 1;
    if (custom) customN += 1;
    const pillCls = enabled ? (custom ? 'ok' : 'dim') : 'bad';
    const pillTxt = enabled ? (custom ? 'Custom' : 'Default') : 'Off';
    const stat = rr.runs ? `30d: ${rr.runs} run${rr.runs === 1 ? '' : 's'} · ${prs} PR${prs === 1 ? '' : 's'} · ${money(spend)}` : 'no runs in the last 30 days';
    return `<div class="repolistrow${enabled ? '' : ' off'}" data-name="${escapeAttr(name.toLowerCase())}" data-repo="${escapeAttr(name)}" data-custom="${custom ? '1' : '0'}" data-cat="${cat}">
      <input type="checkbox" class="repocheck" aria-label="Select ${escapeAttr(name)}">
      <span class="repoico">${icon('book', 17)}</span>
      <div class="nmcol">
        <div class="row-c gap8"><span class="repo-name">${escapeHtml(name)}</span>${privateSet.has(name.toLowerCase()) ? '<span class="pill dim">Private</span>' : ''}</div>
        <div class="rltags">${subtitle.map((t) => escapeHtml(t)).join(' · ')}</div>
      </div>
      <span class="rlactions">
        <span class="pill ${pillCls} rlpill"><span class="dot"></span>${pillTxt}</span>
        <span class="rlstat">${stat}</span>
        <span class="links">
          <button type="button" class="linkbtn rtoggle" data-enabled="${enabled ? 'true' : 'false'}">${enabled ? 'Disable' : 'Enable'}</button>
          <button type="button" class="linkbtn rconfigure">Configure</button>
        </span>
      </span>
    </div>`;
  }).join('');

  // One modal serves every row, so its two catalogs have to name every model
  // any row has saved. Without this a repo pinned to a model the catalog no
  // longer lists opened on a blank select, and saving would silently drop the
  // override. Connections has always done this for the account default; the
  // modal did not.
  const saved = Object.values(settingsMap);
  const modelOpts = optsFrom(withSaved(models, ...saved.map((v) => v.model)));
  // The codex lane has its own catalog, so a repo pinned to codex is offered
  // codex models and never a Claude id it would choke on.
  const codexModelOpts = optsFrom(withSaved(codexChoices.filter((m) => m.id), ...saved.map((v) => v.codexModel)));

  const privateN = list.filter((n) => privateSet.has(n.toLowerCase())).length;
  const spend30 = snap.usage.costCents;

  const chip = (id: string, label: string, n: number) =>
    `<button type="button" class="chip repocat${id === 'all' ? ' on' : ''}" data-cat="${id}">${label} <span class="mono faint">${n}</span></button>`;
  const toolbar = `<div class="repotools">
    <div class="row-c gap10" style="flex-wrap:wrap">
      <input id="reposearch" class="repofilter" placeholder="Filter ${list.length} ${list.length === 1 ? 'repository' : 'repositories'}&hellip;" autocomplete="off">
      <button id="selectall" class="btn btns sm" type="button">Select page</button>
      <button id="addrepo" class="btn btnp sm" type="button">${icon('plus', 15)}Add repository</button>
    </div>
    <div class="chips">${chip('all', 'All', counts.all)}${chip('custom', 'Custom', counts.custom)}${chip('default', 'Default', counts.default)}${chip('off', 'Off', counts.off)}</div>
  </div>`;

  const pager = `<div class="repopager" id="repopager">
    <span class="pgrange" id="pgrange"></span>
    <span class="perlabel">Per page</span>
    <span class="seg sm n3" role="group" aria-label="Rows per page">
      <input type="radio" name="perpage" id="pp25" value="25" checked><label for="pp25">25</label>
      <input type="radio" name="perpage" id="pp50" value="50"><label for="pp50">50</label>
      <input type="radio" name="perpage" id="pp100" value="100"><label for="pp100">100</label>
      <span class="ind"></span>
    </span>
    <button type="button" class="btn btns sm" id="pgprev">&larr; Prev</button>
    <button type="button" class="btn btns sm" id="pgnext">Next &rarr;</button>
  </div>`;

  const listCard = list.length
    ? `<div class="card p0">${toolbar}<div id="repolist" class="repolist">${rows}</div><div class="empty" id="repoempty" hidden><div class="t">No repository matches</div><div class="b">Clear the filter or search, or install the GitHub App on more repositories.</div></div>${pager}</div>`
    : `<div class="card"><div class="row-c gap12" style="align-items:flex-start"><div class="ico">${icon('github', 21)}</div><div class="grow min0"><div class="cardtitle">No repositories yet</div><p class="dim sm mt3">${escapeHtml(inst.detail || 'Install the quellbot App on your repositories to see them here.')}</p><p class="faint sm mt3">quellbot currently binds to the account you sign in as; team/org installs are not yet reflected here.</p></div><a class="btn btnp sm" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${icon('github', 15)}Install on GitHub</a></div></div>`;

  const bulkbar = `<div class="bulkbar" id="bulkbar" hidden><span id="bulkcount">0 selected</span><div class="ml-a row-c gap10"><button class="btn btns sm" id="bulkenable" type="button">Enable</button><button class="btn btns sm" id="bulkdisable" type="button">Disable</button><button class="linkbtn" id="bulkclear" type="button">Clear</button></div></div>`;

  // Lane first, then the catalog that belongs to it. This card used to offer a
  // Claude picker whatever the lane was, under a line explaining that on a
  // codex account the model that actually runs is edited somewhere else: the
  // card let you set a model that would never be used. Same form, same
  // endpoint and same four fields as the one on Connections, so the two pages
  // cannot disagree about the account's defaults.
  const modelCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">Default model ${hint('Every repository inherits this lane and its model unless it carries its own override. The Claude catalog is fetched live from Anthropic and cached, so new models show up on their own.')}</span></div>
    ${modelDefaultsForm({
      idPrefix: 'acct', lane: accountLane, lanes: repoLanes,
      claudeModel: curModel, claudeChoices: models,
      codexModel: acctCodexModel, codexChoices: codexChoices,
      codexEffort: acctCodexEffort,
      to: '/app/repositories', submitLabel: 'Save defaults',
    })}
    <p class="hint">These are your account defaults. The same settings appear on <a href="/app/connections">Connections</a>.</p>
  </div>`;

  const glanceCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">At a glance</span></div>
    <div class="kv"><span>Repositories</span><span>${list.length}</span></div>
    <div class="kv"><span>Enabled</span><span>${enabledN}</span></div>
    <div class="kv"><span>Custom overrides</span><span>${customN}</span></div>
    <div class="kv"><span>Private</span><span>${privateN}</span></div>
    <div class="kv"><span>Spend &middot; 30d</span><span>${money(spend30)}</span></div>
  </div>`;

  const modal = `<div class="modal-backdrop" id="repomodal" hidden>
    <div class="modal">
      <div class="modal-head"><span id="modaltitle">Configure repository</span><button type="button" class="linkbtn" id="modalclose" aria-label="Close">${icon('x', 17)}</button></div>
      <p class="modal-lead">Override the lane, model or trigger words for one repository. Blank fields inherit your account defaults.</p>
      <form id="repoform">
        <div class="col" style="gap:14px">
          <div class="field"><label for="f_repo">Repository</label><input name="repo" id="f_repo" placeholder="northwind/api" class="mono" required></div>
          <div class="field"><label for="f_lane">Lane</label><select name="lane" id="f_lane"><option value="">Inherit account default</option><option value="claude"${repoLanes.claude ? '' : ' disabled'}>Claude${repoLanes.claude ? '' : ' - not connected'}</option><option value="codex"${repoLanes.codex ? '' : ' disabled'}>Codex${repoLanes.codex ? '' : ' - not connected'}</option></select><div class="hint">Pick the lane first, the model list below follows it. A repo can only use a lane you have connected.</div></div>
          <div class="row2">
            <div class="field" id="fw_model"><label for="f_model">Model (Claude catalog)</label><select name="model" id="f_model">${modelOpts('', 'Inherit account default')}</select></div>
            <div class="field" id="fw_codexmodel" hidden><label for="f_codexmodel">Model (Codex catalog)</label><select name="codexModel" id="f_codexmodel">${codexModelOpts('', 'Inherit account default')}</select></div>
          </div>
          <div class="row2">
            <div class="field"><label for="f_slugs">Opening slugs</label><textarea name="triggerSlugs" id="f_slugs" rows="3" placeholder="one per line" class="mono"></textarea><div class="hint">Blank inherits your account slugs.</div></div>
            <div class="field"><label for="f_autobuild">Auto-build</label><select name="autoBuild" id="f_autobuild"><option value="">Inherit account default</option><option value="on">Yes, build after planning</option><option value="off">No, wait for /build</option></select></div>
          </div>
        </div>
        <div class="sectlabel mt18">Advanced</div>
        <div class="row2">
          <div class="field"><label for="f_env">Extra run env</label><input name="env" id="f_env" placeholder="NODE_ENV=test" class="mono"><div class="hint">KEY=value, one per line.</div></div>
          <div class="field" id="fw_effort" hidden><label for="f_effort">Codex effort</label><select name="effort" id="f_effort"><option value="">Inherit</option>${laneEfforts('codex').map((e) => `<option value="${e}">${e}</option>`).join('')}</select></div>
        </div>
        <div class="formactions mt22"><button class="btn btnp sm" type="submit" id="modalsave">Save</button><button type="button" class="btn btng sm" id="modalcancel">Cancel</button></div>
      </form>
    </div>
  </div>`;
  const reposScript = `<script>window.__accountLane=${JSON.stringify(accountLane)};window.__repoSettings=${JSON.stringify(settingsMap).split('<').join('\\u003c')};
(function(){
  var S=window.__repoSettings||{}, listEl=document.getElementById('repolist');
  document.addEventListener('change',function(e){if(e.target&&e.target.id==='f_lane')laneFields();});
  var search=document.getElementById('reposearch'), empty=document.getElementById('repoempty');
  var modal=document.getElementById('repomodal'), bulkbar=document.getElementById('bulkbar'), bulkcount=document.getElementById('bulkcount');
  var rows=listEl?[].slice.call(listEl.querySelectorAll('.repolistrow')):[];
  var pager=document.getElementById('repopager'),pgprev=document.getElementById('pgprev'),pgnext=document.getElementById('pgnext'),pgrange=document.getElementById('pgrange');
  var PS=25,page=0,cat='all',filtered=rows.slice();
  function post(u,d){var b=Object.keys(d).map(function(k){return encodeURIComponent(k)+'='+encodeURIComponent(d[k]);}).join('&');return fetch(u,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Requested-With':'fetch'},body:b});}
  function visible(){return rows.filter(function(r){return r.style.display!=='none';});}
  function render(){
    var pages=Math.max(1,Math.ceil(filtered.length/PS));if(page>=pages)page=pages-1;if(page<0)page=0;
    var start=page*PS,end=Math.min(start+PS,filtered.length),set={};
    filtered.slice(start,end).forEach(function(r){set[r.getAttribute('data-repo')]=1;});
    rows.forEach(function(r){r.style.display=set[r.getAttribute('data-repo')]?'':'none';});
    if(empty)empty.hidden=filtered.length>0;
    if(pager){pgrange.textContent=(filtered.length?start+1:0)+'\\u2013'+end+' of '+filtered.length;pgprev.disabled=page<=0;pgnext.disabled=page>=pages-1;}
  }
  function applyFilter(){var q=(search&&search.value||'').toLowerCase().trim();
    filtered=rows.filter(function(r){
      if(cat!=='all'&&r.getAttribute('data-cat')!==cat)return false;
      return !q||(r.getAttribute('data-name')||'').indexOf(q)>=0;});
    page=0;render();}
  if(pgprev)pgprev.addEventListener('click',function(){page--;render();});
  if(pgnext)pgnext.addEventListener('click',function(){page++;render();});
  [].slice.call(document.querySelectorAll('.repocat')).forEach(function(c){
    c.addEventListener('click',function(){
      cat=c.getAttribute('data-cat');
      [].slice.call(document.querySelectorAll('.repocat')).forEach(function(o){o.classList.toggle('on',o===c);});
      applyFilter();});});
  [].slice.call(document.querySelectorAll('input[name=perpage]')).forEach(function(r){
    r.addEventListener('change',function(){PS=parseInt(r.value,10)||25;page=0;render();});});
  function selected(){return rows.filter(function(r){var c=r.querySelector('.repocheck');return c&&c.checked;});}
  function updateBulk(){if(!bulkbar)return;var s=selected();if(s.length){bulkbar.hidden=false;bulkcount.textContent=s.length+' selected';}else bulkbar.hidden=true;}
  function setRowEnabled(row,en){row.classList.toggle('off',!en);var b=row.querySelector('.rtoggle');b.textContent=en?'Disable':'Enable';b.setAttribute('data-enabled',en?'true':'false');var p=row.querySelector('.rlpill');if(p){var c=row.getAttribute('data-custom')==='1';p.className='pill rlpill '+(en?(c?'ok':'dim'):'bad');p.innerHTML='<span class="dot"></span>'+(en?(c?'Custom':'Default'):'Off');}row.setAttribute('data-cat',en?(row.getAttribute('data-custom')==='1'?'custom':'default'):'off');}
  if(search)search.addEventListener('input',applyFilter);
  if(listEl){
    listEl.addEventListener('change',function(e){if(e.target.classList.contains('repocheck'))updateBulk();});
    listEl.addEventListener('click',function(e){
      var t=e.target,row=t.closest&&t.closest('.repolistrow');if(!row)return;
      if(t.classList.contains('rtoggle')){var cur=t.getAttribute('data-enabled')==='true',nx=!cur;setRowEnabled(row,nx);post('/app/api/repo/enabled',{repo:row.getAttribute('data-repo'),enabled:nx?'true':'false'}).catch(function(){setRowEnabled(row,cur);});}
      else if(t.classList.contains('rconfigure')){openModal(row.getAttribute('data-repo'));}
    });
  }
  var selectall=document.getElementById('selectall');
  if(selectall)selectall.addEventListener('click',function(){var v=visible(),all=v.length&&v.every(function(r){var c=r.querySelector('.repocheck');return c&&c.checked;});v.forEach(function(r){var c=r.querySelector('.repocheck');if(c)c.checked=!all;});updateBulk();});
  function bulkSet(en){var s=selected();if(!s.length)return;var repos=s.map(function(r){return r.getAttribute('data-repo');});s.forEach(function(r){setRowEnabled(r,en);var c=r.querySelector('.repocheck');if(c)c.checked=false;});updateBulk();post('/app/api/repo/bulk-enabled',{repos:repos.join(','),enabled:en?'true':'false'});}
  var be=document.getElementById('bulkenable'),bd=document.getElementById('bulkdisable'),bcl=document.getElementById('bulkclear');
  if(be)be.addEventListener('click',function(){bulkSet(true);});
  if(bd)bd.addEventListener('click',function(){bulkSet(false);});
  if(bcl)bcl.addEventListener('click',function(){rows.forEach(function(r){var c=r.querySelector('.repocheck');if(c)c.checked=false;});updateBulk();});
  // A select announces the write so the styled listbox beside it re-reads the
  // value; the lane field's own change handler is idempotent.
  function setv(id,v){var el=document.getElementById(id);if(!el)return;el.value=v||'';if(el.tagName==='SELECT')el.dispatchEvent(new Event('change',{bubbles:true}));}
  function laneFields(){var lane=(document.getElementById('f_lane')||{}).value||(window.__accountLane||'claude');var codex=lane==='codex';
    var show=function(id,on){var el=document.getElementById(id);if(el)el.hidden=!on;};
    // Only the active lane's model is shown, so a Claude id can never be saved
    // against a codex repo (or the reverse).
    show('fw_model',!codex);show('fw_codexmodel',codex);show('fw_effort',codex);}
  function openModal(repo){var s=S[repo]||{};setv('f_repo',repo);var fr=document.getElementById('f_repo');fr.readOnly=!!repo;setv('f_model',s.model);setv('f_codexmodel',s.codexModel);setv('f_env',s.env);setv('f_slugs',s.slugs);setv('f_autobuild',s.autoBuild);setv('f_lane',s.lane);setv('f_effort',s.effort);laneFields();document.getElementById('modaltitle').textContent=repo?'Configure '+repo:'Add a repository';modal.hidden=false;}
  function closeModal(){modal.hidden=true;}
  var mc=document.getElementById('modalclose'),mx=document.getElementById('modalcancel'),ar=document.getElementById('addrepo');
  if(mc)mc.addEventListener('click',closeModal);if(mx)mx.addEventListener('click',closeModal);
  if(modal)modal.addEventListener('click',function(e){if(e.target===modal)closeModal();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&modal&&!modal.hidden)closeModal();});
  if(ar)ar.addEventListener('click',function(){openModal('');});
  var form=document.getElementById('repoform');
  if(form)form.addEventListener('submit',function(e){e.preventDefault();var d={};['repo','model','codexModel','lane','effort','env','triggerSlugs','autoBuild'].forEach(function(k){var el=form.querySelector('[name='+k+']');if(el)d[k]=el.value;});if((d.repo||'').indexOf('/')<0){document.getElementById('f_repo').focus();return;}var sv=document.getElementById('modalsave');sv.disabled=true;sv.textContent='Saving\\u2026';post('/app/api/repo',d).then(function(r){if(r.ok)location.reload();else{sv.disabled=false;sv.textContent='Save';}}).catch(function(){sv.disabled=false;sv.textContent='Save';});});
  applyFilter();
})();
</script>`;

  return `
  ${flash(url)}
  ${gateBanner}
  <div class="repogrid">
    <div class="repomain">
      ${listCard}
      ${list.length ? bulkbar : ''}
      <p class="footnote">quellbot only ever sees the repositories you pick. Anything left blank here inherits your account defaults.</p>
    </div>
    <div class="col">
      ${modelCard}
      ${glanceCard}
    </div>
  </div>
  ${modal}
  ${reposScript}`;
}

async function viewConnections(deps: DashboardDeps, login: string, url: URL): Promise<string> {
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  // Feature 009: a latched OAuth rejection is shown here, so a dead ChatGPT
  // connection is visible in the console instead of discovered on a failed run.
  const codexRejectedAt = deps.tenant.codexRejectedAt(login);
  // A freshly minted onboarding code, shown once after the POST redirect.
  const connectCode = (url.searchParams.get('code') ?? '').replace(/[^A-Z0-9-]/gi, '').slice(0, 16);
  const acct = deps.tenant.getAccount(login);
  const defaultLane = acct?.defaultLane === 'codex' ? 'codex' : 'claude';
  const codexModel = acct?.codexModel ?? '';
  const codexEffort = acct?.codexEffort ?? DEFAULT_CODEX_EFFORT;
  const claudeModel = deps.tenant.getAccountModel(login) ?? '';
  // "Codex default" plus the account's live OpenAI catalog (empty for a ChatGPT
  // token). No hardcoded model ids; a saved id the catalog no longer names is
  // appended by the form itself.
  const liveCodex = await deps.listCodexModels(login).catch((): ModelInfo[] => []);
  const codexChoices = [...laneStaticModels('codex')];
  // Append the live catalog (API-key accounts only), skipping ids the curated
  // list already names so the dropdown has no duplicates.
  for (const m of liveCodex) if (!codexChoices.some((c) => c.id === m.id)) codexChoices.push(m);
  const claudeChoices = await deps.listModels().catch((): ModelInfo[] => []);
  const lanes = deps.laneStatus(login);
  const mint = (label: string) => `<div class="formactions mt14"><form method="POST" action="/app/api/connect-code"><button class="btn btnp sm" type="submit">${label}</button></form></div>`;
  const copycmd = (id: string, cmd: string) =>
    `<div class="copycmd mt10"><code id="${id}">${cmd}</code><button class="btn btns sm" type="button" onclick="qbCopy('${id}',this)">${icon('copy', 14)}Copy</button></div>`;

  // Both lanes are one card with a segmented switch: the radios sit before the
  // panels so a sibling selector can show exactly one, with no script.
  const claudePane = `<div class="lanepane" id="pane-claude">
    ${cred ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(cred.kind)}</span><span class="mono sm dim">&bull;&bull;&bull;&bull;${escapeHtml(cred.lastFour.replace(/^…/, ''))}</span><span class="ml-a dim sm">${cred.kind === 'claude_oauth_token' ? 'Subscription · flat rate' : 'API key · metered'}</span></div>` : ''}
    <p class="sm">Run one command on the machine where you use Claude Code. It runs <code>claude setup-token</code> for you, you approve in the browser, and the token is connected automatically.</p>
    ${connectCode
      ? `${copycmd('cl-cmd', `npx quellbot-connect claude ${escapeHtml(connectCode)}`)}<p class="faint sm mt6">Valid for 10 minutes.</p>`
      : mint(cred ? 'Reconnect Claude' : 'Connect Claude')}
    <p class="testline mt10" id="claude-line"></p>
    <details class="mt18"><summary>Paste a token or API key instead</summary>
      <p class="faint sm mt10">Run <code>claude setup-token</code> and paste the <code>sk-ant-oat01-…</code> value, or paste an Anthropic API key. Stored encrypted; handed only to the ephemeral machine in your own Fly account, for the length of a run.</p>
      <form method="POST" action="/app/api/credential" class="mt10">
        <div class="row-cred">
          <div class="field"><label for="claude-kind">Credential type</label><select name="kind" id="claude-kind"><option value="claude_oauth_token">Subscription token (recommended)</option><option value="anthropic_api_key">API key</option></select></div>
          <div class="field"><label for="claude-secret">${cred ? 'Replace Claude OAuth token' : 'Claude OAuth token'}</label><input name="secret" id="claude-secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off" class="mono"></div>
        </div>
        <div class="formactions mt14">
          <button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button>
          <button class="btn btns sm" type="button" onclick="qbTest('claude')">Test connection</button>
          ${cred ? '<button class="btn btnd sm ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}
        </div>
      </form>
    </details>
  </div>`;

  const codexPane = `<div class="lanepane" id="pane-codex">
    ${codex ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(codex.kind)}</span><span class="mono sm dim">&bull;&bull;&bull;&bull;${escapeHtml(codex.lastFour.replace(/^…/, ''))}</span></div>` : ''}
    ${codexRejectedAt ? `<div class="banner bad"><div class="ico">${icon('circle-alert', 16)}</div><div class="msg">OpenAI rejected this ChatGPT connection on ${escapeHtml(codexRejectedAt.toISOString().slice(0, 10))}, so Codex runs are paused. ChatGPT sessions rotate and expire, so reconnect below to resume.</div></div>` : ''}
    <p class="sm">Run one command on the machine where you use Codex. It approves in your browser and connects this account. Nothing to paste back, and your own <code>codex</code> login is untouched.</p>
    ${connectCode
      ? `${copycmd('cc-cmd', `npx quellbot-connect codex ${escapeHtml(connectCode)}`)}
         <p class="faint sm mt6">Valid for 10 minutes. Swap <code>codex</code> for <code>claude</code> or <code>fly</code> to connect those with the same code.</p>
         <p class="faint sm mt6">On a ChatGPT subscription this uses device-code sign-in, which ChatGPT requires you to enable once under <a href="https://chatgpt.com/#settings/Security" target="_blank" rel="noopener">Settings &rarr; Security</a>. To skip it, set <code>OPENAI_API_KEY</code> before the command and it connects an API key instead.</p>`
      : mint(codex ? 'Reconnect Codex' : 'Connect Codex')}
    <p class="testline mt10" id="codex-line"></p>
    <details class="mt18"><summary>Use an OpenAI API key instead</summary>
      <p class="faint sm mt10">An API key is a plain secret with no session to expire, so pasting one here is fine. A <b>ChatGPT subscription</b> should use the command above: its credential rotates on every use, so a pasted copy goes stale.</p>
      <form method="POST" action="/app/api/codex" class="mt10">
        <input type="hidden" name="kind" value="openai_api_key">
        <div class="field"><label for="codex-secret">${codex ? 'Replace with an OpenAI API key' : 'OpenAI credential'}</label><input name="secret" id="codex-secret" type="password" placeholder="sk-..." autocomplete="off" class="mono"></div>
        <div class="formactions mt14"><button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button><button class="btn btns sm" type="button" onclick="qbTest('codex')">Test connection</button>${codex ? '<button class="btn btnd sm ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
      </form>
    </details>
  </div>`;

  const credCard = `<div class="card p0 credcard">
    <input type="radio" name="credlane" id="cl-claude" class="lanepick"${defaultLane === 'claude' ? ' checked' : ''}>
    <input type="radio" name="credlane" id="cl-codex" class="lanepick"${defaultLane === 'codex' ? ' checked' : ''}>
    <div class="conn-head">
      <div class="ico accent">${icon('key-round', 21)}</div>
      <div class="grow min0"><div class="cardtitle">Model credential</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">Verified live before it saves. Encrypted at rest; handed to a machine in your own cloud for one run.</p></div>
      <span class="lanetabs" role="group" aria-label="Model lane"><label for="cl-claude">Claude</label><label for="cl-codex">Codex</label><span class="ind"></span></span>
      <span class="pill ${cred ? 'ok' : ''} p-claude" id="claude-pill"><span class="dot"></span>${cred ? 'Connected' : 'Not connected'}</span>
      <span class="pill ${codex ? 'ok' : ''} p-codex" id="codex-pill"><span class="dot"></span>${codex ? 'Connected' : 'Not connected'}</span>
    </div>
    <div class="cardpad bt">${claudePane}${codexPane}</div>
  </div>`;

  const githubCard = `<div class="card p0">
    <div class="conn-head"><div class="ico">${icon('github', 21)}</div>
      <div class="grow min0"><div class="cardtitle">GitHub App</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">Install the quellbot App on the repositories it should work on. quellbot only ever sees the repos you pick here.</p></div>
      <span class="pill testing" id="github-pill"><span class="dot"></span>Checking&hellip;</span></div>
    <div class="cardfoot"><a class="btn btns sm" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${icon('settings', 15)}Manage installation</a><span class="testline" id="github-line">Checking your installations&hellip;</span></div>
  </div>`;

  const flyCard = `<div class="card p0">
    <div class="conn-head"><div class="ico">${icon('flydotio', 21)}</div>
      <div class="grow min0"><div class="cardtitle">Fly.io runner</div>
        <p class="dim mt6" style="margin:0;font-size:13.5px;line-height:1.6">App <code>${escapeHtml(fly ? fly.app : deps.flyDefaults.app || 'quellbot-sandbox')}</code>. Machines are created per run and destroyed when it ends.</p></div>
      <span class="pill ${fly ? 'ok' : 'warn'}" id="fly-pill"><span class="dot"></span>${fly ? 'Connected' : 'Required'}</span></div>
    <div class="cardpad bt">
      <div class="callout wide mb16"><b>Why an org token?</b><span>quellbot creates the sandbox app in your org and destroys each machine after about a minute. Your compute, your isolation.</span></div>
      <p class="sm">Run one command on a machine signed in to flyctl. It reads your token and connects this account.</p>
      ${connectCode
        ? `${copycmd('fly-cmd', `npx quellbot-connect fly ${escapeHtml(connectCode)}`)}<p class="faint sm mt6">Valid for 10 minutes.</p>`
        : mint(fly ? 'Reconnect Fly.io' : 'Connect Fly.io')}
      <details class="mt18"><summary>Paste a token instead</summary>
      <form method="POST" action="/app/api/fly" class="mt10">
        <div class="field"><label for="fly-token">Fly API token</label><input name="apiToken" id="fly-token" type="password" placeholder="FlyV1 …" autocomplete="off" class="mono"></div>
        <details class="mt14"><summary>Advanced - sandbox app &amp; image (optional)</summary>
          <div class="row2 mt12">
            <div class="field"><label for="fly-app">Sandbox app</label><input name="app" id="fly-app" placeholder="${escapeAttr(deps.flyDefaults.app || 'quellbot-sandbox')}" value="${fly ? escapeAttr(fly.app) : ''}" class="mono"></div>
            <div class="field"><label for="fly-image">Image ref</label><input name="image" id="fly-image" placeholder="uses deployment default" class="mono"></div>
          </div>
          <p class="faint sm mt6">Leave blank to use the deployment defaults.</p>
        </details>
        <div class="formactions mt18"><button class="btn btnp sm" type="submit">${icon('check', 15)}Verify &amp; save</button><button class="btn btns sm" type="button" onclick="qbTest('fly')">Test connection</button>${fly ? '<button class="btn btnd sm ml-a" type="submit" name="apiToken" value="" onclick="return confirm(&quot;Disconnect the Fly runner? Runs stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
      </form>
      </details>
      <p class="testline mt10" id="fly-line">${fly ? `Connected - app ${escapeHtml(fly.app)}, token ${escapeHtml(fly.lastFour)}` : ''}</p>
    </div>
  </div>`;

  // The same form the Repositories page shows, from one definition: the lane,
  // both catalogs and the codex effort are one setting with one writer, so
  // neither page can offer an answer the other does not have.
  const laneCard = `<div class="card">
    <div class="cardhead"><span class="cardtitle">Model lane ${hint('Which engine quellbot runs by default, and the model it uses on that engine. Any repository can override both under Repositories, Configure.')}</span></div>
    <p class="dim sm mb14 mw62">Codex also takes a reasoning effort: <b>low</b> is quick (3 min), <b>medium</b> is the default (10 min), and <b>high</b> and above are left to think for as long as they need.</p>
    ${modelDefaultsForm({
      idPrefix: 'lane', lane: defaultLane, lanes,
      claudeModel, claudeChoices,
      codexModel, codexChoices,
      codexEffort,
      to: '/app/connections', submitLabel: 'Save lane defaults',
    })}
    ${defaultLane === 'codex' && !codex ? '<p class="testline mt10 warn">Codex is your default lane but no Codex account is connected. Connect one above, or switch the default back to Claude.</p>' : ''}
  </div>`;

  // Two independent column stacks, not grid rows: a short card is followed
  // straight away by the next card in its own column, so neither column has to
  // wait on the other's height and neither ends in dead space. What quellbot
  // runs on goes left, what it reaches out to goes right, which is also the
  // pairing that leaves the two stacks closest in height. Collapsed to one
  // column the DOM order reads credential, lane, GitHub, Fly.
  return `
  ${flash(url)}
  <div class="conngrid">
    <div class="col">${credCard}${laneCard}</div>
    <div class="col">${githubCard}${flyCard}</div>
  </div>`;
}

/** One switch-first toggle row, optionally carrying a field under its description. */
function toggleRow(o: { name: string; on: boolean; label: string; desc: string; field?: string }): string {
  return `<div class="trow">
    <label class="toggle"><span class="sw"><input type="checkbox" name="${o.name}"${o.on ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></span>
      <span class="min0"><span class="lbl">${o.label}</span><span class="desc">${o.desc}</span></span></label>
    ${o.field ? `<div class="trowfield">${o.field}</div>` : ''}
  </div>`;
}

function viewTriggers(deps: DashboardDeps, login: string, url: URL): string {
  const t = deps.tenant.getAccountTriggers(login);
  const pr = deps.tenant.getPrReview(login);
  const ci = deps.tenant.getCiTriage(login);
  const saved = url.searchParams.get('saved') ? banner('ok', 'Saved. They apply from the next run.') : '';
  return `${saved}
  <div class="col">
    <div class="trigrid">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">What starts a run</span></div>
        <form method="POST" action="/app/api/triggers">
          ${toggleRow({
            name: 'slugOn', on: t.slugOn, label: 'Slug triggers on new issues',
            desc: 'A new issue whose title or body starts with one of your slugs below starts work. Off: nothing auto-starts, but <code>/build</code> still works.',
            field: `<div class="field"><label for="trig-slugs">Trigger slugs</label><textarea id="trig-slugs" name="slugs" rows="3" class="mono" placeholder="quell:">${escapeHtml(t.slugs.join('\n'))}</textarea><div class="hint">One per line. Anyone with write access can also comment <code>/build</code> on any issue.</div></div>`,
          })}
          ${toggleRow({
            name: 'autoBuild', on: t.autoBuild, label: 'Auto-build after planning',
            desc: 'Off: quellbot posts the plan and waits for a <code>/build</code> reply from someone with write access.',
          })}
          ${toggleRow({
            name: 'labelingOn', on: t.labelingOn, label: 'Triage labels on new issues',
            desc: 'Adds up to three labels from a fixed set (bug, enhancement, documentation, question, security, performance, needs-info). It only ever adds, and never closes an issue.',
          })}
          <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save defaults</button></div>
        </form>
      </div>
      <div class="col">
        <div class="card">
          <div class="cardhead"><span class="cardtitle">Pull request review</span></div>
          <form method="POST" action="/app/api/prreview">
            ${toggleRow({
              name: 'on', on: pr.on, label: 'Review every new pull request',
              desc: 'An advisory review comment, never an approval or a block. Off: quellbot only reviews its own PRs. Draft PRs stay quiet either way.',
              field: `<div class="field"><label for="pr-maxadds">Skip &amp; ask to split above</label><input id="pr-maxadds" class="mono" name="maxAdds" type="number" min="100" value="${escapeAttr(String(pr.maxAdds))}"><div class="hint">If additions exceed this, post a "break it apart" comment instead of reviewing.</div></div>`,
            })}
            <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save</button></div>
          </form>
        </div>
        <div class="card">
          <div class="cardhead"><span class="cardtitle">CI failure triage</span></div>
          <form method="POST" action="/app/api/ci">
            ${toggleRow({
              name: 'on', on: ci.on, label: 'Explain failed CI runs',
              desc: 'Reads the failed jobs and log tail and posts the likely cause and a fix to try, on the pull request or the commit. Advisory only, and successful runs are ignored.',
            })}
            <div class="formactions mt20"><button class="btn btnp sm" type="submit">Save</button></div>
          </form>
        </div>
      </div>
    </div>
    <div class="card bd"><div class="dim sm">These are your account defaults. Any repository can override them under <b>Repositories &rarr; Configure</b>.</div></div>
  </div>`;
}

/** One key/value line in the usage hero, with an optional explainer bubble. */
function usageRow(label: string, value: string, tip: string): string {
  return `<div class="usagerow"><span class="k">${label} ${hint(tip)}</span><span class="v">${value}</span></div>`;
}

function viewUsage(snap: Snapshot, url: URL): string {
  const pct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;
  const repos = snap.usage.byRepo.filter((r) => r.costCents > 0).slice(0, 6);
  const max = repos[0]?.costCents || 1;
  return `
  ${flash(url)}
  <div class="col">
    <div class="usagetop">
      <div class="card">
        <div class="kick">${snap.subsidized ? 'Usage this month' : 'Billed this month'}</div>
        <div class="row-c gap8" style="align-items:baseline;margin:12px 0 0"><span class="bignum-lg">${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)}</span><span class="dim" style="font-size:13px">${snap.subsidized ? 'subscription, not billed' : `of ${money(snap.monthlyCapCents)} cap`}</span></div>
        ${snap.subsidized
          ? `<div class="row-sb faint sm mt14"><span>${monthLabel()}</span><span>flat Claude subscription, no dollar cap</span></div>`
          : `<div style="margin:18px 0 9px">${track(pct, 'fill-accent', 'lg')}</div><div class="row-sb faint sm"><span>${monthLabel()}</span><span>${pct}% used</span></div>`}
        <div class="hair mt16 mb14"></div>
        <div class="col" style="gap:9px">
          ${usageRow(`Model ${snap.subsidized ? '(subscription)' : '(billed)'}`, money(snap.subsidized ? snap.subsidizedCents : snap.spendCents),
            'Everything that spends tokens counts toward the monthly cap: fixes, builds, reviews, replies and CI triage.')}
          ${usageRow('Fly infra (est)', usd(snap.infraUsd),
            "Estimated from machine seconds at Fly's list prices. Fly bills you directly, quellbot never marks it up.")}
        </div>
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">By repository</span></div>
        ${repos.length
          ? repos.map((r) => `<div class="mb15"><div class="row-sb sm mb7"><span class="mono">${escapeHtml(r.repo)}</span><span class="mono b">${money(r.costCents)}</span></div>${track(Math.round((r.costCents / max) * 100))}</div>`).join('')
          : emptyState('No spend yet', 'Costs appear here once runs complete.')}
      </div>
    </div>
    <div class="card">
      <div class="cardhead"><span class="cardtitle">Monthly cap</span></div>
      <div class="capsgrid">
        <div>
          <p class="dim" style="margin:0 0 14px;font-size:13px;line-height:1.6">The monthly cap covers every path that spends tokens: fixes, builds, reviews, CI triage and replies. Once you cross it, new work waits until the cap resets or you raise it. Blank the field to fall back to the deployment default.${snap.subsidized ? ' Your Claude subscription is a flat cost, so the monthly cap does not apply to it.' : ''}</p>
          ${snap.subsidized ? '' : `<div class="callout wide"><b>The monthly cap is a soft stop</b><span>It holds new work but cannot guarantee a hard dollar limit. For a real ceiling across <b>all</b> API spend, set a spend limit with your provider itself, <a href="https://console.anthropic.com/settings/limits" target="_blank" rel="noopener">Anthropic Console &rarr; Limits</a>, or <a href="https://platform.openai.com/settings/organization/limits" target="_blank" rel="noopener">OpenAI &rarr; Usage limits</a>.</span></div>`}
        </div>
        <form method="POST" action="/app/api/budget">
          <div class="field"><label for="cap-month">Monthly cap (USD)</label><input id="cap-month" name="monthlyCap" type="number" min="0" step="0.01" value="${(snap.monthlyCapCents / 100).toFixed(2)}" class="mono"><div class="hint">Soft stop, new work waits until it resets.</div></div>
          <div class="field mt14"><span class="fieldlabel">Max model calls / run</span><div class="roval">${snap.maxCalls}</div><div class="hint">A deployment safety limit, not a setting.</div></div>
          <div class="formactions mt16"><button class="btn btnp sm" type="submit">Save cap</button></div>
          <p class="faint" style="margin:12px 0 0;font-size:12.5px">You never size a ceiling for a single run. Every run is bounded by a deployment safety limit, and what each one actually cost is on its own card and run page.</p>
        </form>
      </div>
    </div>
  </div>`;
}

function viewAlerts(list: Alert[], url: URL): string {
  const meta: Record<string, [string, string]> = {
    credential_invalid: ['Token invalid', 'bad'],
    budget_cap_reached: ['Budget cap', 'warn'],
    rate_limited: ['Rate limited', 'warn'],
    run_failed: ['Run failed', 'dim'],
  };
  const row = (a: Alert): string => {
    const [label, tone] = meta[a.type] ?? ['Alert', 'dim'];
    const when = a.createdAt.toISOString().slice(0, 16).replace('T', ' ');
    const read = Boolean(a.readAt);
    const sub = [a.repo ? escapeHtml(a.repo) : '', `${when} UTC`].filter(Boolean).join(' · ');
    return `<div class="alertrow${read ? ' read' : ''}"><span class="pill ${tone}">${label}</span><div class="grow min0"><div class="t">${escapeHtml(a.message)}</div><div class="m">${sub}</div></div>${read ? '<span class="dim sm">dismissed</span>' : `<form method="POST" action="/app/api/alerts/dismiss" class="inl"><input type="hidden" name="id" value="${escapeAttr(a.id)}"><button class="btn btns sm" type="submit">Dismiss</button></form>`}</div>`;
  };
  const unread = list.some((a) => !a.readAt);
  return `${flash(url)}
  <div class="col">
    <div class="card">
      <div class="cardhead"><span class="cardtitle-lg">Alerts</span>${unread ? `<form method="POST" action="/app/api/alerts/dismiss-all"><button class="linkbtn" type="submit">Mark all read</button></form>` : ''}</div>
      <p class="dim mb14" style="margin:0 0 6px;font-size:13px">Health events for your account: dead tokens, budget caps, rate limits and failed runs. Only your account can see these.</p>
      ${list.length ? list.map(row).join('') : emptyState('No alerts', 'When a run stops or a cap is reached, it shows up here.')}
    </div>
  </div>`;
}

// ------------------------------- sign-in -------------------------------

/** One row of a NumberedSteps list; `last` drops the connecting stem. */
function numStep(n: number, title: string, detail: string, last = false): string {
  return `<div class="s"><div class="rail"><span class="n">${n}</span>${last ? '' : '<span class="stem"></span>'}</div><div class="b"><div class="t">${title}</div><div class="d">${detail}</div></div></div>`;
}

export function signinPage(deps: DashboardDeps, theme: 'dark' | 'light', next: string | null = null): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  // A visitor headed for checkout gets told sign-in leads straight there, so
  // the extra step reads as part of buying rather than as losing the thread.
  const buying = !!next && next.startsWith('/app/billing');
  const ghHref = `/auth/github${next ? `?next=${encodeURIComponent(next)}` : ''}`;
  const left = `<h1>${buying ? 'Sign in to continue to checkout' : 'Sign in to quellbot'}</h1>
    <p class="lead">${buying
      ? 'One GitHub sign-in and you go straight to secure checkout. New here? Signing in creates your account on the way.'
      : 'Signing in with GitHub creates your account. No password, no invitation to wait for.'}</p>
    ${misconfigured
      ? `<div class="card bad-note">This deployment hasn't finished OAuth setup yet - an operator must set the GitHub App client secret.</div>`
      : `<a class="ghbtn" href="${ghHref}">${icon('github', 20)} Continue with GitHub</a>`}
    <div class="hr-label"><span></span><span class="mono">What happens next</span><span></span></div>
    <div class="numsteps">
      ${numStep(1, 'Install the GitHub App', 'Pick the repositories quellbot may work on.')}
      ${numStep(2, 'Connect a model credential', 'Claude or Codex, your own account, verified live.')}
      ${buying
        ? numStep(3, 'Checkout', 'Handled by Dodo Payments, our merchant of record. Card details never touch quellbot.', true)
        : numStep(3, 'Connect your Fly.io account', 'Runs happen in an ephemeral machine you own.', true)}
    </div>`;
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title>${HEAD}</head><body>
<div class="signin">
  <div class="signin-left">
    <div class="signin-brand">${LOGO_LOCKUP(23, true)}</div>
    <button class="iconbtn signin-theme" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${icon('sun')}</span><span class="ic-moon">${icon('moon')}</span></button>
    <div class="signin-card">${left}</div>
  </div>
  <div class="signin-right">
    <div class="glow"></div>
    <div class="showcase">
      <div class="kick accent">Issue → pull request</div>
      <h2>The whole loop, on your own infrastructure.</h2>
      <p class="lead">Every model run happens in an ephemeral machine in your own cloud, with your own credential, and is destroyed when the run ends.</p>
      <div class="card sc-card p0">
        <div class="sc-bar"><span class="d"></span><span class="d"></span><span class="d"></span><span class="mono sm faint ml6">acme/api · issue #412</span></div>
        <div class="sc-body"><div class="pipe compact">
          <div class="pipe-s ok"><div class="pipe-rail"><span class="pipe-n">✓</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Triggered</div><div class="pipe-d">slug matched · issue #412</div></div></div>
          <div class="pipe-s active"><div class="pipe-rail"><span class="pipe-n">•</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Agent working</div><div class="pipe-d">in your Fly account</div></div></div>
          <div class="pipe-s pending"><div class="pipe-rail"><span class="pipe-n"></span></div><div class="pipe-b"><div class="pipe-t">Pull request opened</div><div class="pipe-d">you review and merge</div></div></div>
        </div></div>
      </div>
    </div>
  </div>
</div></body></html>`;
}

/**
 * Feature 007: the consent page. Shown once per Terms version, between a
 * successful sign-in and the app. `again` distinguishes a first acceptance from
 * a re-prompt after a version bump, so a returning user is told why they are
 * seeing this instead of assuming something broke.
 */
export function consentPage(theme: 'dark' | 'light', login: string, again: boolean, error = false): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Before you start · quellbot</title>${HEAD}
<style>
.consent-wrap{min-height:100vh;display:grid;place-items:center;padding:32px 20px;background:
  radial-gradient(900px 480px at 50% -10%, var(--accent-soft), transparent 60%), var(--bg)}
.consent{width:100%;max-width:560px}
.consent-brand{display:flex;align-items:center;gap:9px;justify-content:center;margin-bottom:26px}
.consent-card{background:var(--panel);border:1px solid var(--line);border-radius:20px;padding:34px 36px;box-shadow:0 30px 80px -40px rgba(0,0,0,.5)}
.consent h1{margin:0 0 8px;font-size:24px;font-weight:750;letter-spacing:-.03em}
.consent .lead{margin:0 0 22px;color:var(--dim);font-size:14.5px;line-height:1.65}
.cterm{display:flex;gap:12px;padding:13px 0;border-top:1px solid var(--line)}
.cterm:last-of-type{border-bottom:1px solid var(--line)}
.cterm .ic{flex:none;width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:var(--accent-soft);border:1px solid var(--accent-line);color:var(--accent-ink)}
.cterm .ic svg{width:15px;height:15px}
.cterm p{margin:0;font-size:13.5px;line-height:1.6;color:var(--dim)}
.cterm b{color:var(--ink);font-weight:600}
.agree{display:flex;gap:12px;align-items:flex-start;margin:22px 0 0;padding:15px 16px;border:1px solid var(--line2);border-radius:13px;background:var(--panel2);cursor:pointer;transition:border-color .15s ease, background .15s ease}
.agree:hover{border-color:var(--accent-line)}
.agree input[type="checkbox"]{appearance:auto;position:absolute;opacity:0;width:1px;height:1px;border:0}
.agree .box{flex:none;width:21px;height:21px;margin-top:1px;border-radius:7px;border:1.5px solid var(--line2);background:var(--bg);display:grid;place-items:center;transition:all .15s ease}
.agree .box svg{width:12px;height:12px;color:var(--on-accent);opacity:0;transform:scale(.4);transition:all .16s cubic-bezier(.2,.8,.2,1)}
.agree input:checked ~ .box{background:var(--accent);border-color:var(--accent)}
.agree input:checked ~ .box svg{opacity:1;transform:scale(1)}
.agree input:focus-visible ~ .box{outline:2px solid var(--accent-line);outline-offset:2px}
.agree .txt{font-size:13.5px;line-height:1.6;color:var(--dim)}
.agree .txt a{color:var(--accent-ink);text-decoration:none;border-bottom:1px solid var(--accent-line)}
.consent .actions{display:flex;align-items:center;gap:16px;margin-top:22px}
.consent .go{flex:1;text-align:center;padding:13px 20px;border:0;border-radius:12px;background:var(--accent);color:var(--on-accent);font:700 15px/1 var(--sans);cursor:pointer;transition:filter .15s ease}
.consent .go:hover{filter:brightness(1.08)}
.consent .bail{color:var(--faint);font-size:13px;text-decoration:none}
.consent .bail:hover{color:var(--dim)}
.consent .vers{margin-top:18px;text-align:center;font:500 11px/1 var(--mono);color:var(--faint);letter-spacing:.04em}
</style></head><body>
<div class="consent-wrap">
  <div class="consent">
    <div class="consent-brand">${LOGO(26)}<span style="font-size:18px;letter-spacing:-.03em"><b style="font-weight:800">quell</b><span style="color:var(--accent)">bot</span></span></div>
    <div class="consent-card">
      <h1>${again ? 'Our terms have changed' : 'One thing before you start'}</h1>
      <p class="lead">${again
        ? `We updated the Terms and Privacy Policy since you last agreed. Review and accept to keep using quellbot as <b style="color:var(--ink)">@${escapeHtml(login)}</b>.`
        : `Signed in as <b style="color:var(--ink)">@${escapeHtml(login)}</b>. The short version of what you are agreeing to:`}</p>

      <div class="cterm">
        <span class="ic"><svg viewBox="0 0 24 24" fill="none"><path d="M12 3l7 3v5c0 4.4-3 8.4-7 10-4-1.6-7-5.6-7-10V6l7-3z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg></span>
        <p><b>Your keys, your cloud.</b> You connect your own model credential and your own Fly.io account. We store them encrypted and hand them only to machines in your cloud, for the length of a run.</p>
      </div>
      <div class="cterm">
        <span class="ic"><svg viewBox="0 0 24 24" fill="none"><path d="M12 6v6l4 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8"/></svg></span>
        <p><b>Their bill is yours.</b> Model usage is billed by Anthropic or OpenAI directly to you. quellbot&rsquo;s budget cap is a soft stop, so set a hard limit with your provider too.</p>
      </div>
      <div class="cterm">
        <span class="ic"><svg viewBox="0 0 24 24" fill="none"><path d="M5 13l4 4L19 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <p><b>You approve everything.</b> quellbot opens pull requests and comments. It never merges and never touches your default branch.</p>
      </div>

      ${error ? `<div class="banner bad" style="margin-top:18px"><div class="msg">Tick the box to confirm you accept the Terms and Privacy Policy.</div></div>` : ''}

      <form method="POST" action="/app/consent">
        <label class="agree">
          <input type="checkbox" name="agree" value="yes" required>
          <span class="box"><svg viewBox="0 0 14 14" fill="none"><path d="M2.5 7.5l3 3 6-7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
          <span class="txt">I have read and accept the <a href="${TERMS_URL}" target="_blank" rel="noopener noreferrer">Terms of Service</a> and the <a href="${PRIVACY_URL}" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.</span>
        </label>
        <div class="actions">
          <button class="go" type="submit">Agree and continue</button>
          <a class="bail" href="/auth/logout">Cancel &amp; sign out</a>
        </div>
      </form>
      <div class="vers">TERMS ${escapeHtml(CURRENT_TERMS_VERSION)}</div>
    </div>
  </div>
</div></body></html>`;
}

/**
 * The banner shown when the plan gate is actually holding something back.
 *
 * The gate is deliberately silent on GitHub: a "your plan expired" comment on a
 * pull request is a bad way to find out, and on a private repo the whole team
 * would see it. That silence is only defensible if the console is loud, which
 * is this. Renders nothing when billing is off, when there is a plan, or when
 * the account has no private repos, so nobody is nagged about a limit they are
 * not hitting.
 */
function planGateBanner(deps: DashboardDeps, login: string, inst: InstallStatus): string {
  if (!deps.billing) return '';
  if (planForStatus(deps.tenant.subscriptionStatus(login)) === 'pro') return '';
  const gated = inst.privateRepos ?? [];
  if (!gated.length) return '';
  const shown = gated.slice(0, 3).map((r) => `<code>${escapeHtml(r)}</code>`).join(', ');
  const more = gated.length > 3 ? ` and ${gated.length - 3} more` : '';
  return `<div class="banner warn"><div class="msg">
    <b>${gated.length} private ${gated.length === 1 ? 'repository is' : 'repositories are'} being skipped.</b>
    quellbot is installed on ${shown}${more}, but private repositories need a plan, so nothing runs on them.
    Public repositories are unaffected and stay free.
    <a href="/app/billing">See plans &rarr;</a>
  </div></div>`;
}

function planLabel(deps: DashboardDeps, login: string): string {
  return planForStatus(deps.tenant.subscriptionStatus(login)) === 'pro' ? 'Pro' : 'Free';
}

/**
 * Get started: one guided path from a fresh account (or a fresh payment) to a
 * first run. Every step is computed from live state rather than stored
 * progress, so the page is always honest: connect Fly from your terminal and
 * the step reads done on the next load, no matter where you did it.
 */
function viewSetup(deps: DashboardDeps, login: string, snap: Snapshot, inst: InstallStatus, url: URL): string {
  const cred = deps.tenant.accountCredentialInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const brain = Boolean(cred || codex);
  const ran = snap.counts.all > 0;
  const pro = planForStatus(deps.tenant.subscriptionStatus(login)) === 'pro';
  const fromCheckout = url.searchParams.get('status') === 'success';
  const connectCode = (url.searchParams.get('code') ?? '').replace(/[^A-Z0-9-]/gi, '').slice(0, 16);
  // A Fly token that verifies but cannot launch machines comes back as
  // `partial`; the Fly step says so in place of the generic flash banner.
  const flyPartial = url.searchParams.get('fly') === 'partial';
  // Pressing "I posted it" reloads this page. Without a marker the reload looks
  // identical to the click doing nothing, which is what it did before.
  const checkedNoRun = url.searchParams.get('checked') === '1' && !ran;
  const states = [inst.installed, brain, Boolean(fly), ran];
  const done = states.filter(Boolean).length;
  const current = states.indexOf(false); // -1 when everything is done

  // One expanded step at a time: done steps collapse to a check and a fact,
  // the current step carries the action, later steps wait their turn.
  const step = (i: number, title: string, tip: string, doneLine: string, body: string): string => {
    const state = states[i] ? 'done' : i === current ? 'now' : 'todo';
    return `<div class="step ${state}">
      <span class="snum">${states[i] ? '&#10003;' : i + 1}</span>
      <div class="grow min0">
        <div class="stitle">${title} ${hint(tip)}</div>
        ${states[i] ? `<div class="sdone">${doneLine}</div>` : state === 'now' ? `<div class="sbody">${body}</div>` : `<div class="stodo">Unlocks after the step above.</div>`}
      </div>
    </div>`;
  };
  const mint = (label: string) => `<form method="POST" action="/app/api/connect-code" class="mt12"><input type="hidden" name="to" value="/app/setup"><button class="btn btns sm" type="submit">${label}</button></form>`;
  const copycmd = (id: string, cmd: string) =>
    `<div class="copycmd mt12"><code id="${id}">${cmd}</code><button class="btn btns sm" type="button" onclick="qbCopy('${id}',this)">${icon('copy', 14)}Copy</button></div>`;

  const privN = (inst.privateRepos ?? []).length;
  const repoN = (inst.repos ?? []).length;
  const install = step(0, 'Install the GitHub App',
    'quellbot only ever sees the repositories you pick, and you can change the set on GitHub at any time.',
    `${repoN} ${repoN === 1 ? 'repository' : 'repositories'} connected${privN ? ` &middot; ${privN} private` : ''}.`,
    `<p class="sbodyp">Pick the repositories quellbot may watch. ${pro ? 'Your plan covers <b>private repositories</b> too, personal and organization alike.' : 'Public repositories are free forever.'}</p>
     <a class="btn btnp sm mt12" href="${escapeAttr(deps.installUrl)}">${icon('github', 15)}Install on GitHub</a>`);

  const brainStep = step(1, 'Connect a model',
    'The command verifies your credential live against the provider, then stores it encrypted. It is handed to a machine in your own cloud for one run at a time.',
    cred && codex ? `Claude (${credLabel(cred.kind)}) and Codex (${credLabel(codex.kind)}) connected.`
      : cred ? `Claude connected (${credLabel(cred.kind)}).`
      : codex ? `Codex connected (${credLabel(codex.kind)}).` : '',
    `<p class="sbodyp">Claude or Codex, your own account. You pay your provider directly and quellbot never marks it up.</p>
     ${connectCode
      ? `<input type="radio" name="setuplane" id="sl-claude" class="lanepick" checked><input type="radio" name="setuplane" id="sl-codex" class="lanepick">
         <span class="lanetabs mt12" role="group" aria-label="Model lane"><label for="sl-claude">Claude</label><label for="sl-codex">Codex</label><span class="ind"></span></span>
         <div class="lanepane" id="pane-su-claude">${copycmd('su-claude', `npx quellbot-connect claude ${escapeHtml(connectCode)}`)}
           <p class="faint sm mt6">Run it where you're signed in to Claude. Valid for 10 minutes. Prefer pasting a key? <a href="/app/connections">Connections</a> has that too.</p></div>
         <div class="lanepane" id="pane-su-codex">${copycmd('su-codex', `npx quellbot-connect codex ${escapeHtml(connectCode)}`)}
           <p class="faint sm mt6">Run it where you're signed in to Codex. Valid for 10 minutes. Prefer pasting a key? <a href="/app/connections">Connections</a> has that too.</p></div>
         <a class="btn btnp sm mt12" href="/app/setup">I ran it &middot; verify</a>`
      : `${mint('Get the connect command')}<p class="faint sm mt8">Or paste a key on <a href="/app/connections">Connections</a>.</p>`}`);

  const frow = (n: number, text: string, action: string) =>
    `<div class="frow"><span class="n">${n}</span><span class="t">${text}</span>${action ? `<span class="a">${action}</span>` : ''}</div>`;
  const flyStep = step(2, 'Connect your Fly.io runner',
    'Why an org token? quellbot creates the sandbox app in your org and destroys each machine when the run ends. Your compute, your isolation.',
    fly ? `Connected &middot; sandbox app <code>${escapeHtml(fly.app)}</code>.` : '',
    `<p class="sbodyp">Your repository is only ever cloned into a throwaway machine in your own Fly.io account, and it is destroyed when the run ends.</p>
     ${frow(1, 'Create a free Fly.io account', `<a class="btn btns sm" href="https://fly.io/app/sign-up" target="_blank" rel="noopener">Create account${icon('external-link', 14)}</a>`)}
     ${frow(2, 'Create an access token named <code>quellbot</code>', `<a class="btn btns sm" href="https://fly.io/user/personal_access_tokens" target="_blank" rel="noopener">Open access tokens${icon('external-link', 14)}</a>`)}
     ${frow(3, 'Paste it here, verified live before anything is stored', '')}
     <form method="POST" action="/app/api/fly" class="flyrow">
       <input type="hidden" name="to" value="/app/setup">
       <input class="grow mono" type="password" name="apiToken" placeholder="FlyV1 …" autocomplete="off" aria-label="Fly API token">
       <button class="btn btnp sm" type="submit">Verify &amp; connect</button>
     </form>
     ${flyPartial ? `<div class="flywarn"><b>Token valid, but no payment method is linked.</b> Fly won't launch machines without a card on file. Add one under Fly &rarr; Billing, then verify again, nothing is stored until the check passes.</div>` : ''}
     <div class="hr-label tight"><span></span><span class="mono">Or with the Fly CLI</span><span></span></div>
     ${connectCode
       ? `${copycmd('su-fly', `npx quellbot-connect fly ${escapeHtml(connectCode)}`)}<p class="faint sm mt6">runs where flyctl is signed in &middot; valid for 10 minutes</p>`
       : mint('Get the connect command')}`);

  const runStep = step(3, 'Fire your first run',
    'Slug triggers work too: a new issue starting with one of your trigger slugs starts a run on its own.',
    `${humanCount(snap.counts.all, 'run')} so far. <a href="/app/runs">See runs</a>.`,
    `<p class="sbodyp">Open any issue on a connected repository and leave a comment that is exactly:</p>
     ${copycmd('su-build', '/build')}
     <p class="faint sm mt8">quellbot posts a plan, then a pull request. It never merges, you review everything.</p>
     <a class="btn btnp sm mt12" href="/app/setup?checked=1">I posted it</a>
     ${checkedNoRun ? `<div class="flywarn mt12"><b>No run has arrived yet.</b> quellbot normally picks a comment up within a few seconds. If nothing shows: the comment has to be exactly <code>/build</code>, you need write access on that repository, and the repository has to be one you enabled above. You do not have to wait here, the run appears on Overview whenever it lands.</div>` : ''}`);

  const allDone = current === -1;
  const activation = pro
    ? `<span class="pill ok"><span class="dot"></span>Pro active</span>`
    : `<span class="pill warn" id="plan-pill"><span class="dot"></span>Payment received &middot; activating&hellip;</span>`;
  const hero = fromCheckout
    ? `<div class="proclaim"><div class="grow min0"><h2>${pro ? "You're Pro. Let's put it to work." : 'Payment received. Activating Pro.'}</h2><p class="dim sm" style="margin:6px 0 0">Private repositories are unlocked for your whole account, personal and organization alike.</p></div>${activation}</div>${pro ? '' : PLAN_POLL}`
    : '';

  return `${planGateBanner(deps, login, inst)}${fromCheckout ? hero : flyPartial ? '' : flash(url)}
  <div class="ob">
    <div class="kick accent">Setup</div>
    <h1 class="obh1">${allDone ? 'All set.' : "Let's get your first run out."}</h1>
    <p class="oblead">Three connections, then one comment on an issue. Everything runs in your own accounts, quellbot keeps nothing but an encrypted credential.</p>
    <div class="obprog">${track(Math.round((done / states.length) * 100))}<span class="obprogn">${done} OF ${states.length} DONE</span></div>
    <div class="steps">${install}${brainStep}${flyStep}${runStep}</div>
    ${allDone ? `<div class="obdone"><div class="grow min0"><div class="obdone-t">Everything is connected.</div><div class="dim" style="margin-top:4px;font-size:13px">Watch the run land on Overview, the pull request arrives as a review request.</div></div><a class="btn btnp" href="/app">Open the console${icon('arrow-right', 15)}</a></div>`
      : `<p class="faint sm" style="margin:18px 0 0;text-align:center">You can leave this at any time. <a href="/app">Open the console</a> and finish the rest whenever you like.</p>`}
  </div>`;
}

/** Poll the plan state after checkout until the webhook flips it to Pro. */
const PLAN_POLL = `<script>(function(){var p=document.getElementById('plan-pill');if(!p)return;var n=0,t=setInterval(function(){if(++n>45){clearInterval(t);p.className='pill warn';p.innerHTML='<span class=\\"dot\\"></span>Not active yet. Email support@quellbot.dev';return;}fetch('/app/api/plan-state',{headers:{'x-requested-with':'fetch'}}).then(function(r){return r.json()}).then(function(d){if(d&&d.plan==='pro'){clearInterval(t);p.className='pill ok';p.innerHTML='<span class=\\"dot\\"></span>Pro active';}}).catch(function(){});},2000);})();</script>`;

/**
 * Plan & billing.
 *
 * The framing is deliberate: quellbot charges for the product, not for compute,
 * because the user is already paying their own model and infrastructure bills.
 * Saying so plainly is what makes an unlimited-runs plan believable rather than
 * suspicious.
 */
function viewBilling(deps: DashboardDeps, login: string, isAdmin: boolean, url: URL): string {
  const billing = deps.billing;
  // Deleting the account is an account-lifecycle action, not a billing one, so
  // it is built before the billing bail-out and shown either way. A deployment
  // with no payment provider still has accounts, and they still have to be
  // deletable.
  const deleteCard = `<div class="card" id="delete-account">
    <div class="cardhead"><span class="cardtitle">Delete account</span></div>
    <p class="dim sm mw62" style="margin:0 0 12px">Disconnects every credential and runner immediately and schedules the account, its run history, and activity for removal. Uninstall the GitHub App separately to revoke repository access. Signing in again before the purge cancels it. A Pro subscription is cancelled with the account: it stops renewing, and the plan runs to the end of the period you already paid for.</p>
    <form class="mw62" method="POST" action="/app/api/account/delete" onsubmit="return confirm(&quot;Delete this account? Credentials are removed now and the account is purged later.&quot;)">
      <div class="field"><label for="del-confirm">Type <span class="mono">${escapeHtml(login)}</span> to confirm</label><input id="del-confirm" name="confirm" autocomplete="off" class="mono" required></div>
      <div class="formactions mt12"><button class="btn btnd sm" type="submit">Delete my account</button></div>
    </form>
  </div>`;
  if (!billing) return `${flash(url)}<div class="col"><div class="card"><p class="dim">Billing is not configured on this deployment.</p></div>${deleteCard}</div>`;
  const status = deps.tenant.subscriptionStatus(login);
  const plan = planForStatus(status);
  const acct = deps.tenant.getAccount(login);
  const renews = acct?.subscriptionRenewsAt;
  const yearly = acct?.planId === 'pro-yearly';
  const attention = planNeedsAttention(status);
  const pro = plan === 'pro';
  // An in-memory account has no real creation date, so the row is only shown
  // once the store has one to show.
  const since = acct && acct.createdAt.getTime() > 0 ? acct.createdAt.toISOString().slice(0, 10) : '';
  let host = deps.publicUrl;
  try { host = new URL(deps.publicUrl).host; } catch { /* a malformed public URL is not worth a 500 */ }

  const planRow = (text: string) => `<div class="planrow"><span class="tick">&#10003;</span><span>${text}</span></div>`;
  const kv = (k: string, v: string) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;

  const accountCard = `<div class="card p0">
    <div class="row-c gap12" style="padding:20px 22px">
      <span class="avatar">${escapeHtml(initials(login))}</span>
      <span class="grow min0"><span class="acctname block">@${escapeHtml(login)}</span><span class="acctsub block">${isAdmin ? 'Admin' : 'Member'} &middot; signed in with GitHub</span></span>
      <span class="pill ${pro ? 'ok' : 'dim'}">${pro ? 'Pro' : 'Free'}</span>
    </div>
    <div class="acctkv">
      ${kv('GitHub', '@' + escapeHtml(login))}
      ${since ? kv('Member since', escapeHtml(since)) : ''}
      ${kv('Deployment', escapeHtml(host))}
      ${acct?.email ? kv('Email alerts', escapeHtml(acct.email)) : ''}
    </div>
    <div class="cardfoot">
      <a class="btn btns sm" href="https://github.com/settings/profile" target="_blank" rel="noopener">Manage on GitHub${icon('external-link', 14)}</a>
      <span class="grow"></span>
      <a class="btn btng sm" href="/auth/logout">Sign out</a>
    </div>
  </div>`;

  const planCards = pro
    ? `<div class="card">
        <div class="row-c gap12" style="align-items:flex-start">
          <div class="grow min0">
            <div class="kick">Current plan</div>
            <div class="row-c gap8" style="align-items:baseline;margin-top:12px"><span class="statnum">Pro</span><span class="dim" style="font-size:13px">${escapeHtml(yearly ? billing.yearlyLabel : billing.proLabel)}</span></div>
            ${renews ? `<div class="faint" style="margin-top:10px;font-size:12.5px">${status === 'cancelled' ? 'Access ends' : 'Renews'} ${escapeHtml(renews.toISOString().slice(0, 10))} &middot; handled by Dodo Payments, our merchant of record</div>` : ''}
          </div>
          <a class="btn btns sm" href="/app/billing/portal">Manage subscription</a>
        </div>
        <div class="hair mt16 mb14"></div>
        <div class="col" style="gap:9px">
          ${planRow('<b>Private repositories</b>, personal and organization alike')}
          ${planRow('Unlimited runs. No seats, no metering, no credits')}
          ${planRow('Feedback from the console answered within <b>24 hours</b>')}
        </div>
      </div>`
    : `<div class="card">
        <div class="kick">Current plan</div>
        <div class="row-c gap8" style="align-items:baseline;margin-top:12px"><span class="statnum">Free</span><span class="dim" style="font-size:13px">public repositories, unlimited, forever</span></div>
        <p class="dim" style="margin:10px 0 0;font-size:13px;line-height:1.6">Everything quellbot does is included on public repos, on your own credential and your own Fly. Pro adds <b>private repositories</b>, personal and organization alike, at one flat price.</p>
      </div>
      <div class="plangrid">
        <div class="card accentline">
          <div class="kick accent">Pro</div>
          <div class="planprice">${escapeHtml(billing.proLabel)}</div>
          <p class="dim" style="margin:0 0 14px;font-size:13px">Flat. Your whole account, your whole org. No seats.</p>
          <div class="col" style="gap:9px;margin-bottom:18px">
            ${planRow('<b>Private repositories</b>, personal and organization')}
            ${planRow('Unlimited runs, no metering')}
            ${planRow('Feedback answered within 24 hours')}
          </div>
          <a class="btn btnp sm" href="/app/billing/checkout?period=monthly">Upgrade to Pro</a>
        </div>
        <div class="card">
          <div class="kick">Pro yearly</div>
          <div class="planprice">${escapeHtml(billing.yearlyLabel)}</div>
          <p class="dim" style="margin:0 0 14px;font-size:13px">The same Pro, paid yearly. <b>Two months free.</b></p>
          <div class="col" style="gap:9px;margin-bottom:18px">
            ${planRow('Everything in Pro')}
            ${planRow('One charge, one receipt')}
            ${planRow('Launch price locked in')}
          </div>
          <a class="btn btns sm" href="/app/billing/checkout?period=yearly">Get two months free</a>
        </div>
      </div>`;

  return `
  ${flash(url)}
  <div class="col">
    ${attention ? `<div class="banner bad"><div class="ico">${icon('circle-alert', 16)}</div><div class="msg">Your last payment did not go through, so the subscription is on hold. Private repositories keep working while the card is retried. Update your payment method to clear it.</div></div>` : ''}
    ${status === 'cancelled' ? `<div class="banner"><div class="msg">Cancelled. Private repositories keep working until ${renews ? escapeHtml(renews.toISOString().slice(0, 10)) : 'the end of the paid period'}, then the account drops to Free. Nothing is deleted.</div></div>` : ''}
    <div class="profilegrid">
      <div class="col">${accountCard}</div>
      <div class="col">${planCards}</div>
    </div>
    <p class="footnote">There is no usage metering because there is nothing to meter: you connect <b>your own</b> model credential and <b>your own</b> Fly account, so every run is already billed to you by those providers at their prices. Payments are handled by <b>Dodo Payments</b>, our merchant of record; card details never reach quellbot. Cancel any time; full refund within 14 days of your first payment. <a href="https://quellbot.dev/refunds" target="_blank" rel="noopener">Refund policy</a>.</p>
    ${deleteCard}
  </div>`;
}

function minimalPage(title: string, body: string, theme: 'dark' | 'light'): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · quellbot</title>${HEAD}</head><body>
<div class="signin"><div class="signin-left"><div class="signin-brand">${LOGO_LOCKUP(23, true)}</div><div class="signin-card"><h1>${escapeHtml(title)}</h1><p class="lead">${body}</p><p class="dim sm mt14"><a href="/app">Back to the console</a> &middot; <a href="mailto:support@quellbot.dev">support@quellbot.dev</a></p></div></div><div class="signin-right"><div class="glow"></div></div></div></body></html>`;
}

// ------------------------------- shared bits -------------------------------

/*
 * The shared console UI kit. These are exported only so the operator views in
 * ./admin-views.ts render in the same design system rather than growing a
 * second one beside it, which is how /ops ended up with its own palette, its
 * own markup and an unescaped render. Not part of any public API.
 */
export function pill(status: string): string {
  const m = statusMeta(status);
  return `<span class="pill ${m.tone}${m.live ? ' live' : ''}"><span class="dot"></span>${m.label}</span>`;
}
function statusMeta(status: string): { label: string; tone: 'ok' | 'warn' | 'bad' | 'dim'; live: boolean } {
  const map: Record<string, { label: string; tone: 'ok' | 'warn' | 'bad' | 'dim'; live?: boolean }> = {
    queued: { label: 'Queued', tone: 'dim', live: true },
    preparing: { label: 'Preparing', tone: 'warn', live: true },
    running: { label: 'Running', tone: 'warn', live: true },
    policy_check: { label: 'Policy check', tone: 'warn', live: true },
    publishing: { label: 'Publishing', tone: 'warn', live: true },
    pr_opened: { label: 'PR opened', tone: 'ok' },
    review: { label: 'Reviewed', tone: 'ok' },
    ci_triage: { label: 'CI triage', tone: 'warn' },
    reply: { label: 'Replied', tone: 'dim' },
    hotfix: { label: 'Hotfix PR', tone: 'ok' },
    no_fix: { label: 'No fix', tone: 'dim' },
    policy_blocked: { label: 'Policy blocked', tone: 'bad' },
    budget_exceeded: { label: 'Budget exceeded', tone: 'bad' },
    crashed: { label: 'Crashed', tone: 'bad' },
    credential_invalid: { label: 'Credential invalid', tone: 'bad' },
    rate_limited: { label: 'Rate limited', tone: 'bad' },
    superseded: { label: 'Superseded', tone: 'dim' },
  };
  const m = map[status] ?? { label: status, tone: 'dim' as const };
  return { label: m.label, tone: m.tone, live: Boolean(m.live) };
}
function statusTone(status: string): 'ok' | 'warn' | 'bad' | 'dim' {
  return statusMeta(status).tone;
}
function isLive(status: string): boolean {
  return statusMeta(status).live;
}
function toneVar(t: 'ok' | 'warn' | 'bad' | 'dim'): string {
  return t === 'dim' ? 'var(--faint)' : `var(--${t})`;
}
export function emptyState(title: string, body: string): string {
  return `<div class="empty"><div class="t">${title}</div><div class="b">${body}</div></div>`;
}
function flash(url: URL): string {
  const q = url.searchParams;
  const msg = q.get('msg') ?? '';
  const m = escapeHtml(msg);
  if (q.get('claude') === 'ok') return banner('ok', `Claude connected. ${m}`);
  if (q.get('claude') === 'bad') return banner('bad', `Claude token not saved - ${m}`);
  if (q.get('claude') === 'cleared') return banner('', 'Claude credential disconnected.');
  if (q.get('fly') === 'ok') return banner('ok', `Fly.io connected. ${m}`);
  if (q.get('fly') === 'partial') return banner('warn', m);
  if (q.get('fly') === 'bad') return banner('bad', `Fly not saved - ${m}`);
  if (q.get('fly') === 'cleared') return banner('', 'Fly.io disconnected.');
  if (q.get('codex') === 'ok') return banner('ok', `Codex connected. ${m}`);
  if (q.get('codex') === 'bad') return banner('bad', `Codex key not saved - ${m}`);
  if (q.get('codex') === 'cleared') return banner('', 'Codex credential disconnected.');
  if (q.get('lane') === 'ok') return banner('ok', 'Model defaults saved.');
  if (q.get('repo') === 'ok') return banner('ok', 'Repository settings saved.');
  if (q.get('repo') === 'bad') return banner('bad', m);
  // Dodo appends status=success to the return URL. It is acknowledged, never
  // acted on: the plan is granted by the verified webhook, which may land a
  // moment after the redirect.
  if (q.get('status') === 'success') return banner('ok', 'Payment received. Your plan activates within a few seconds, refresh if it still says Free.');
  if (q.get('err') === 'billing_unavailable') return banner('bad', "Couldn't reach the payment provider. Try again in a moment.");
  if (q.get('err') === 'confirm_login') return banner('bad', 'Type your GitHub login exactly to confirm account deletion.');
  if (q.get('err') === 'cancel_failed') return banner('bad', 'Your subscription could not be cancelled, so the account was <b>not</b> deleted and nothing was disconnected. Try again in a moment, or email <a href="mailto:support@quellbot.dev">support@quellbot.dev</a> and we will cancel it and delete the account for you.');
  if (q.get('err') === 'no_subscription') return banner('warn', 'We could not find a billing record for this account. To cancel or change your plan, email <a href="mailto:support@quellbot.dev">support@quellbot.dev</a> and we will do it the same day.');
  return '';
}
function banner(tone: string, msg: string): string {
  return `<div class="banner ${tone}"><div class="msg">${msg}</div></div>`;
}

export function money(cents: number): string {
  return '$' + (Math.max(0, cents) / 100).toFixed(2);
}
/** Format a small USD amount, keeping sub-cent figures visible (Fly infra estimates). */
function usd(n: number): string {
  const v = Math.max(0, n);
  if (v > 0 && v < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}
export function rel(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 864e2) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 864e2)}d ago`;
}
export function dur(fromIso: string, toIso: string | null): string {
  const end = toIso ? Date.parse(toIso) : Date.now();
  const s = Math.max(0, (end - Date.parse(fromIso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
}
function initials(s: string): string {
  const base = s.replace(/@/g, '').split(/[^a-zA-Z0-9]/).filter(Boolean);
  return ((base[0]?.[0] ?? '') + (base[1]?.[0] ?? base[0]?.[1] ?? '')).toUpperCase() || s.slice(0, 2).toUpperCase();
}
export function humanCount(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
function monthLabel(): string {
  return new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
}
export function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
export function escapeAttr(s: string): string {
  return s.replace(/["'<>&]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}

// ------------------------------- brand + icons -------------------------------

/** The bare wordless mark. `draw` runs the stroke-on animation once. */
function LOGO(size: number, draw = false): string {
  return `<svg class="mark${draw ? ' draw' : ''}" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="M6 32H15L22 15 30 49 36 25 40 32H46" fill="none" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><rect x="50" y="25.5" width="7.5" height="13" rx="1.5"/></svg>`;
}

/** Mark plus wordmark, the lockup used in the rail and on the sign-in page. */
function LOGO_LOCKUP(size: number, draw = false): string {
  return `<span class="logo">${LOGO(size, draw)}<span class="word"><b>quell</b><span class="q">bot</span></span></span>`;
}

/**
 * Icon set. The stroke glyphs are Lucide (ISC) restroked to a uniform 1.7; the
 * three brand marks are Simple Icons (CC0) and are filled rather than stroked.
 * Colour comes from `currentColor`, so tint by setting `color` on the parent,
 * never by putting fill/stroke on the glyph.
 */
const ICONS: Record<string, { d: string; fill?: true }> = {
  activity: { d: `<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>` },
  'arrow-right': { d: `<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>` },
  bell: { d: `<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>` },
  book: { d: `<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>` },
  'chart-column': { d: `<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>` },
  check: { d: `<path d="M20 6 9 17l-5-5"/>` },
  'circle-alert': { d: `<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>` },
  'circle-check': { d: `<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>` },
  'circle-dollar-sign': { d: `<circle cx="12" cy="12" r="10"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 18V6"/>` },
  copy: { d: `<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>` },
  'external-link': { d: `<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>` },
  'git-pull-request': { d: `<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" x2="6" y1="9" y2="21"/>` },
  'key-round': { d: `<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>` },
  'layout-grid': { d: `<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>` },
  'link-2': { d: `<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>` },
  mail: { d: `<path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"/><rect x="2" y="4" width="20" height="16" rx="2"/>` },
  'message-square': { d: `<path d="M22 17a2 2 0 0 1-2 2H6l-4 4V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/>` },
  moon: { d: `<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>` },
  plus: { d: `<path d="M5 12h14"/><path d="M12 5v14"/>` },
  search: { d: `<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>` },
  settings: { d: `<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>` },
  sun: { d: `<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>` },
  terminal: { d: `<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>` },
  x: { d: `<path d="M18 6 6 18"/><path d="m6 6 12 12"/>` },
  zap: { d: `<path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z"/>` },
  github: { fill: true, d: `<title>GitHub</title><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>` },
  anthropic: { fill: true, d: `<title>Anthropic</title><path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/>` },
  flydotio: { fill: true, d: `<title>Fly.io</title><path d="M11.987 0c-2.45-.01-5.002.925-6.541 2.897-1.17 1.502-1.664 3.474-1.49 5.356.29 2.112 1.476 3.96 2.676 5.672a41.5 41.5 0 0 0 4.216 4.831c-1.063.832-1.943 2.286-1.357 3.644.821 2.32 4.665 2.05 5.122-.372.39-1.288-.694-2.533-1.428-3.309 2.388-2.431 4.706-5.036 6.17-8.145.595-1.32.902-2.802.614-4.24-.28-2.341-1.823-4.473-3.967-5.46C14.76.266 13.364.016 11.987 0m-.236 1.577v15.534C9.881 13.483 7.724 9.266 8.73 5.069c.35-1.539 1.253-3.309 3.02-3.492m1.996.04c1.534.357 3.031 1.096 3.906 2.48 1.3 1.93 1.318 4.55.1 6.521-1.268 2.395-3.06 4.463-4.916 6.415 1.472-2.974 3.074-6.106 3.182-9.5-.043-2.08-.438-4.612-2.272-5.916M11.97 20.103c.848.342 1.597 1.983.153 2.173-.664.15-1.367-.599-.995-1.222.213-.355.488-.73.842-.95"/>` },
};

function icon(name: string, size = 17, cls = ''): string {
  const i = ICONS[name];
  if (!i) return '';
  return `<svg data-icon="${name}"${i.fill ? ' data-fill' : ''} width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"${cls ? ` class="${cls}"` : ''}>${i.d}</svg>`;
}

// ------------------------------- styles -------------------------------

const HEAD = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath d='M6 32H15L22 15 30 49 36 25 40 32H46' fill='none' stroke='%23C6F232' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3Crect x='50' y='25.5' width='7.5' height='13' rx='1.5' fill='%23C6F232'/%3E%3C/svg%3E"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Geist:wght@300..800&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet"><style>${STYLE()}</style><script>function qbTheme(){var e=document.documentElement,n=e.getAttribute('data-theme')==='light'?'dark':'light';e.setAttribute('data-theme',n);try{localStorage.setItem('qb_theme',n);}catch(x){}document.cookie='qb_theme='+n+'; Path=/; Max-Age=31536000; SameSite=Lax';}</script>`;


function STYLE(): string {
  return `
*{box-sizing:border-box}
${TOKENS_CSS}
body{margin:0;background:var(--bg);color:var(--ink);font:var(--type-body);letter-spacing:var(--ls-body);-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
.mono{font-family:var(--mono)}.b{font-weight:600}.dim{color:var(--dim)}.faint{color:var(--faint)}
.sm{font-size:12.5px}.grow{flex:1}.min0{min-width:0}.ml-a{margin-left:auto}.ib{display:inline-block}.block{display:block}.tar{text-align:right}.inl{display:inline}
.mt3{margin-top:3px}.mt4{margin-top:4px}.mt5{margin-top:5px}.mt7{margin-top:7px}.mt10{margin-top:10px}.mt12{margin-top:12px}.mt13{margin-top:13px}.mt14{margin-top:14px}.mt16{margin-top:16px}.mt18{margin-top:18px}.mt20{margin-top:20px}.mt22{margin-top:22px}
.mb6{margin-bottom:6px}
.mt6{margin-top:6px}
.mb7{margin-bottom:7px}.mb12{margin-bottom:12px}.mb14{margin-bottom:14px}.mb15{margin-bottom:15px}.mb16{margin-bottom:16px}.mb18{margin-bottom:18px}
.mw62{max-width:62ch}.mw820{max-width:820px}.mw880{max-width:880px}.w60{width:60px}.ml6{margin-left:6px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.accent{color:var(--accent)}.ink{color:var(--ink)}
code{font-family:var(--mono);font-size:var(--fs-code);background:var(--panel2);border:1px solid var(--line);padding:2px 6px;border-radius:var(--r-md);color:var(--accent-ink)}
/* motion: a gentle content rise on load, physical hover lifts, spring toggles.
   The keyframes, the reduced-motion guard and ::selection ship in tokens.css. */
main{animation:qbrise var(--dur-5) var(--ease-out) both}

/* icons: Lucide stroked at a uniform 1.7, brand marks filled */
svg[data-icon]{flex:none;display:block;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
svg[data-icon][data-fill]{fill:currentColor;stroke:none;stroke-width:0}

/* shell */
.app{display:flex;min-height:100vh;background:var(--bg);color:var(--ink)}
.side{position:sticky;top:0;height:100vh;width:var(--shell-rail);flex:none;display:flex;flex-direction:column;padding:22px 14px 16px;border-right:1px solid var(--line);background:var(--bg2)}
.side-logo{padding:2px 10px 22px}
.logo{display:inline-flex;align-items:center;gap:9px;color:var(--ink)}
.logo .word{font-size:17px;letter-spacing:-.03em;white-space:nowrap}
.logo .word b{font-weight:800}
.logo .word .q{color:var(--accent)}
.nav{display:flex;flex-direction:column;gap:2px}
.navlink{display:flex;align-items:center;gap:11px;padding:9px 11px;border-radius:var(--r-lg);font-size:14px;font-weight:500;color:var(--dim);border:1px solid transparent;transition:var(--t-color),border-color var(--dur-1) var(--ease-out)}
.navlink svg{width:17px;height:17px;flex:none}
/* Only the label stretches. The count badge is a sibling span, so an
   unscoped rule here would out-specify its own flex:none and smear it across
   the row. */
.navlink>span:not(.navbadge){flex:1;min-width:0}
.navlink:hover{background:var(--panel);color:var(--ink)}
.navlink.on{background:var(--accent-soft);color:var(--ink);border-color:var(--accent-line)}
.navbadge{flex:none;margin-left:auto;font:600 11px/1 var(--mono);color:var(--warn);background:var(--warn-soft);border:1px solid var(--warn-line);padding:3px 7px;border-radius:var(--r-full)}
.navsect{font:var(--type-label);letter-spacing:var(--ls-wider);text-transform:uppercase;color:var(--faint);padding:14px 11px 8px;margin-top:var(--sp-3);border-top:1px solid var(--line)}
.side-foot{margin-top:auto;display:flex;flex-direction:column;gap:10px}
.spendcard{border:1px solid var(--line);border-radius:var(--r-xl);background:var(--panel);padding:12px 13px}
.spendtop{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
.spendtop>span:last-child{font-family:var(--mono);font-variant-numeric:tabular-nums}
.spendcard .track{margin:9px 0 7px}
.spendfoot{font-size:12px;color:var(--faint)}
.acct{display:flex;align-items:center;gap:9px;padding-top:11px;border-top:1px solid var(--line);color:inherit}
.acct-link{display:flex;align-items:center;gap:9px;flex:1;min-width:0;color:inherit}
.acct-id{min-width:0;flex:1}
.acct-login{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.acct-role{font-size:12px;color:var(--faint)}
.signout{flex:none;font-size:12.5px;color:var(--faint);cursor:pointer}
.signout:hover{color:var(--ink)}
.legalrow{display:flex;gap:8px;align-items:center;font-size:11.5px;color:var(--faint);padding-left:2px}
.legalrow a{color:var(--faint)}.legalrow a:hover{color:var(--dim)}

.main{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}
main{padding:34px 40px 96px;width:100%;max-width:calc(var(--content-max) + 80px)}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:14px;padding:14px 34px;border-bottom:1px solid var(--line);background:var(--glass);backdrop-filter:saturate(140%) blur(10px);-webkit-backdrop-filter:saturate(140%) blur(10px)}
.topbar h1{margin:0;font:var(--type-heading);letter-spacing:var(--ls-heading)}
.hsub{font-size:13px;color:var(--dim)}
.topdoc{font-size:13px;color:var(--dim);white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.topdoc:hover{color:var(--ink)}
.searchbox{display:flex;align-items:center;gap:var(--sp-2);border:1px solid var(--line);background:var(--panel);border-radius:var(--r-lg);padding:7px 10px;flex:0 1 230px;min-width:120px;color:var(--faint);font-size:13px;text-align:left;transition:var(--t-surface)}
.searchbox:hover,.searchbox:focus-within{border-color:var(--line2)}
/* Every checkbox in the console, drawn in our own tokens.
   appearance:none first, because the native control is painted by the OS and
   ignores the palette entirely: a stark white system square sat in every dark
   repository row. The two controls that already draw their own box, the switch
   toggle and the consent tick, opt out by naming the type in their own
   selector, which outranks this whatever the source order. */
input[type="checkbox"]{
  appearance:none;-webkit-appearance:none;position:relative;flex:none;margin:0;padding:0;
  width:17px;height:17px;border-radius:var(--r-sm);border:1px solid var(--line2);
  background:var(--panel2);color:var(--on-accent);cursor:pointer;
  display:inline-grid;place-items:center;
  transition:background var(--dur-2) var(--ease-out),border-color var(--dur-2) var(--ease-out)}
/* The target a thumb actually hits, without moving anything: the box stays
   17px so it sits right in a dense row, and the hit area around it clears the
   44px floor at every width. */
input[type="checkbox"]::before{content:"";position:absolute;top:50%;left:50%;width:44px;height:44px;transform:translate(-50%,-50%)}
/* A tick in two borders rather than an image, so it inherits the colour and
   costs no request. Drawn only when checked, so an empty box reads as empty. */
input[type="checkbox"]::after{content:"";width:5px;height:9px;margin-top:-2px;border:solid currentColor;border-width:0 2px 2px 0;opacity:0;transform:rotate(45deg) scale(.55);transition:opacity var(--dur-1) var(--ease-out),transform var(--dur-2) var(--ease-spring)}
input[type="checkbox"]:hover{border-color:var(--accent-line)}
input[type="checkbox"]:checked{background:var(--accent);border-color:var(--accent)}
input[type="checkbox"]:checked::after{opacity:1;transform:rotate(45deg) scale(1)}
input[type="checkbox"]:focus-visible{outline:none;border-color:var(--accent-line);box-shadow:var(--ring-focus)}
input[type="checkbox"]:disabled{cursor:not-allowed;opacity:.5}
input[type="checkbox"]:disabled:hover{border-color:var(--line2)}
.searchbox>input{flex:1;min-width:0;border:0;background:none;color:var(--ink);font:inherit;outline:none;padding:0}
.searchbox>input::placeholder{color:var(--faint)}
.searchbox>input::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
.searchbox>button{display:flex;border:0;background:none;color:var(--faint);cursor:pointer;padding:0}
.searchbox>button:hover{color:var(--ink)}
/* The run stream's pager: keyset paging, so it is Older/Newer, never page numbers. */
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.streamtools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.streamtools .chips{margin-bottom:0}
.repopick{display:flex;align-items:center;gap:6px;margin-left:auto}
.repopick select{font:500 13px/1 var(--sans);padding:7px 26px 7px 11px;border-radius:var(--r-full);border:1px solid var(--line);background:var(--panel);color:var(--dim);cursor:pointer;max-width:230px}
.repopick .qbsel{max-width:230px}
.repopick .qbsel-btn{font:500 13px/1 var(--sans);padding:8px 11px;border-radius:var(--r-full);border-color:var(--line);background:var(--panel);color:var(--dim)}
/* ---- operator console ----
   A table, not a feed: this surface exists to compare accounts against each
   other on the same axes, and a stack of prose rows makes you read every one to
   compare any two. Grid rather than <table> so a row can be one <a>. */
.admtools{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px}
.admtools .searchbox{flex:1 1 240px;max-width:340px}
.chips.inline{margin-bottom:0}
.chip.xs{padding:5px 10px;font-size:12px}
.admtable{overflow:hidden}
.admrow{position:relative;display:grid;grid-template-columns:minmax(0,2fr) 88px minmax(0,1.4fr) 96px 112px 104px 110px;align-items:center;gap:12px;padding:12px 20px;border-top:1px solid var(--line);color:inherit;transition:background var(--dur-1) var(--ease-out)}
.admrow:first-of-type{border-top:none}
.admrow:hover{background:var(--panel2)}
/* The stretched link: the anchor keeps its own role and its own focus, and its
   pseudo-element makes the whole row the click target. */
.admrow .rowlink::after{content:'';position:absolute;inset:0}
.admrow:has(.rowlink:focus-visible){background:var(--panel2);box-shadow:var(--ring-focus)}
.admhead{padding:10px 20px;border-top:none;background:var(--bg2);position:sticky;top:0;z-index:1}
.admth,.admth-h{font:600 var(--fs-label)/1 var(--mono);letter-spacing:var(--ls-wide);text-transform:uppercase;color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.admth-h>a{color:inherit}
a.admth-s{color:var(--faint);transition:var(--t-color)}
a.admth-s:hover{color:var(--ink)}
.admth-s.on{color:var(--accent)}
.admth .arrow{font-size:11px}
.admrow .c-n,.admrow .c-when{text-align:right}
.admrow .c-flags{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.admrow .who{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.admrow .sub{margin-top:3px;font-size:11.5px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.admrow .num{font:500 13.5px/1 var(--mono);font-variant-numeric:tabular-nums}
.admrow .c-when{font-size:12px;color:var(--faint);font-variant-numeric:tabular-nums}
.admrow .c-n .sub{text-align:right}
.admfoot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 20px;border-top:1px solid var(--line);background:var(--bg2)}
/* Bounded, so a card that fills up scrolls instead of pushing the page down
   forever. Same rule the Overview's waiting card follows. */
.admscroll{max-height:392px;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line2) transparent}
@media (max-width:1180px){
  /* Below this the seven columns stop lining up, so the row becomes a card:
     identity and flags on top, the numbers in a row under them. */
  .admhead{display:none}
  .admrow{grid-template-columns:1fr auto;gap:8px 12px;padding:14px 18px}
  .admrow .c-who{grid-column:1}
  .admrow .c-plan{grid-column:2;justify-self:end}
  .admrow .c-flags{grid-column:1/-1;justify-content:flex-start}
  .admrow .c-n,.admrow .c-when{grid-column:auto;text-align:left}
  .admrow .c-n .sub{text-align:left}
  .admrow .c-when::before{content:attr(data-l) ' ';color:var(--faint)}
}
.streampager{display:flex;align-items:center;gap:10px;margin-top:18px}
.streampager .pgnote{flex:1;text-align:center}
.streampager .off{visibility:hidden}
.kbd{font:500 11px/1 var(--mono);border:1px solid var(--line2);border-radius:var(--r-xs);padding:3px 5px;background:transparent;color:var(--faint)}
.iconbtn{position:relative;display:grid;place-items:center;width:36px;height:36px;flex:none;border-radius:var(--r-lg);border:1px solid var(--line);background:var(--panel);color:var(--dim);cursor:pointer;padding:0;transition:var(--t-surface),transform var(--dur-3) var(--ease-out)}
.iconbtn:hover{border-color:var(--line2);color:var(--ink)}
.iconbtn:active{transform:var(--press)}
.iconbtn.on{background:var(--accent-soft);border-color:var(--line2);color:var(--accent)}
.iconbtn svg{width:17px;height:17px}
.iconbtn .dot{position:absolute;top:7px;right:8px;width:7px;height:7px;border-radius:50%;background:var(--accent);border:2px solid var(--panel)}
.iconbtn .ic-sun,.iconbtn .ic-moon{display:inline-flex}
.iconbtn .ic-moon{display:none}
[data-theme="light"] .iconbtn .ic-sun{display:none}
[data-theme="light"] .iconbtn .ic-moon{display:inline-flex}

/* alerts popover */
.popover{position:absolute;top:var(--shell-topbar);right:34px;z-index:30;width:360px;border:1px solid var(--line2);border-radius:var(--r-2xl);background:var(--panel);box-shadow:var(--shadow-pop);overflow:hidden;transform-origin:top right;animation:qbrise var(--dur-3) var(--ease-out) both}
.popover[hidden]{display:none}
.popover-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 15px;border-bottom:1px solid var(--line);font-size:13.5px;font-weight:700}
.popover-head a,.popover-head button{font-size:12.5px}
.popoverrow{display:flex;gap:11px;align-items:center;padding:12px 15px;border-bottom:1px solid var(--line);background:transparent;transition:background var(--dur-1) var(--ease-out)}
.popoverrow:last-child{border-bottom:none}
.popoverrow:hover{background:var(--panel2)}
.popoverrow>svg{color:var(--warn)}
.popoverrow .t{font-size:13px;font-weight:600}
.popoverrow .m{font-size:12.5px;color:var(--faint);margin-top:2px}

/* pills */
.pill{display:inline-flex;align-items:center;gap:var(--sp-1-5);flex:none;white-space:nowrap;font:var(--type-pill);padding:var(--pad-pill);border-radius:var(--r-full);color:var(--faint);background:var(--panel2);border:1px solid var(--line2)}
.pill .dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.pill.ok{color:var(--ok);background:var(--ok-soft);border-color:var(--ok-line)}
.pill.warn{color:var(--warn);background:var(--warn-soft);border-color:var(--warn-line)}
.pill.bad{color:var(--bad);background:var(--bad-soft);border-color:var(--bad-line)}
.pill.dim{color:var(--faint);background:var(--panel2);border-color:var(--line2)}
.pill.accent,.pill.testing{color:var(--accent);background:var(--accent-soft);border-color:var(--accent-line)}
.pill.live .dot,.pill.testing .dot{animation:qbpulse 1.1s infinite}
.dot{width:8px;height:8px;border-radius:50%;flex:none}

/* cards */
.card{border:1px solid var(--line);background:var(--panel);border-radius:var(--r-3xl);padding:var(--pad-card);box-shadow:var(--shadow);transition:var(--t-lift)}
.card.p0{padding:0;overflow:hidden}
.card.bd{padding:var(--pad-card-dense)}
.card.lift:hover{transform:var(--lift-1);border-color:var(--accent-line);box-shadow:var(--shadow-lift)}
.card.accent{border-color:var(--accent-line);background:linear-gradient(135deg,var(--accent-soft),transparent 62%),var(--panel);box-shadow:0 0 0 1px var(--accent-soft),var(--shadow)}
.cardpad{padding:16px 20px}.bt{border-top:1px solid var(--line)}.bb{border-bottom:1px solid var(--line)}
.cardtitle{font:700 15px/1.3 var(--sans);letter-spacing:var(--ls-tight)}
.cardtitle-lg{font-size:16px;font-weight:700;letter-spacing:var(--ls-subhead)}
.cardhead{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);margin-bottom:var(--sp-4)}
.card.p0>.cardhead{padding:var(--sp-4) var(--sp-5);margin-bottom:0;border-bottom:1px solid var(--line)}
.cardhead .kick{margin-bottom:7px}
.cardhead>a{font-size:13px;color:var(--dim)}
.cardhead>a:hover{color:var(--ink)}
.cardfoot{padding:var(--sp-4-5) var(--sp-5-5);border-top:1px solid var(--line);background:var(--bg2);display:flex;align-items:center;gap:var(--sp-3);flex-wrap:wrap}
.col{display:flex;flex-direction:column;gap:16px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr));gap:16px;align-items:start}
.ov2{align-items:stretch}
.ov2>.card{display:flex;flex-direction:column}
.ov2 .empty{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:36px 20px}
.row-c{display:flex;align-items:center}.row-sb{display:flex;align-items:center;justify-content:space-between}
.gap7{gap:7px}.gap8{gap:8px}.gap10{gap:10px}.gap12{gap:12px}
.kick{font:var(--type-kicker);letter-spacing:var(--ls-wide);text-transform:uppercase;color:var(--faint)}
.kick.accent{color:var(--accent)}
.kick.dim{color:var(--dim)}
.bignum-lg{font:700 34px/1 var(--sans);letter-spacing:-.035em;font-variant-numeric:tabular-nums}

/* usage */
.usagetop{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:16px;align-items:stretch}
.usagetop>.card{display:flex;flex-direction:column}
.capsgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:20px;align-items:start}
.usagerow{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:13px}
.usagerow .k{color:var(--dim);display:inline-flex;align-items:center;gap:6px}
.usagerow .v{font:600 13px/1 var(--mono);font-variant-numeric:tabular-nums}

/* stat cards */
.statcard{border:1px solid var(--line);background:var(--panel);border-radius:var(--r-3xl);padding:var(--pad-card);box-shadow:var(--shadow);transition:var(--t-lift)}
.statcard:hover{border-color:var(--line2);box-shadow:var(--shadow-lift);transform:var(--lift-1)}
.statcard .kick{color:var(--faint)}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:16px}
.statrow{display:flex;align-items:baseline;flex-wrap:wrap;gap:var(--sp-2);margin-top:var(--sp-3)}
.statnum{font:var(--type-metric);letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.delta{font-size:12.5px}
.delta.ok{color:var(--ok)}.delta.warn{color:var(--warn)}.delta.bad{color:var(--bad)}.delta.accent{color:var(--accent)}
.statnote{margin-top:var(--sp-3);font-size:13px;color:var(--dim)}
.statchild{margin-top:var(--sp-3-5)}
.spark{display:flex;align-items:flex-end;gap:3px;height:30px}
.spark span{flex:1;border-radius:2px;min-height:8%;background:var(--panel3)}
.spark span.on{background:var(--accent)}

/* progress track */
.track{height:6px;border-radius:var(--r-full);background:var(--panel3);overflow:hidden}
.track.sm{height:4px}
.track.lg{height:10px}
.track>span{display:block;height:100%;border-radius:var(--r-full);transition:width var(--dur-7) var(--ease-out)}
.fill-accent{background:linear-gradient(90deg,var(--accent),var(--ph-400))}
.fill-ok{background:var(--ok)}
.fill-warn{background:var(--warn)}
.fill-bad{background:var(--bad)}

/* avatar */
.avatar{width:26px;height:26px;flex:none;display:grid;place-items:center;border-radius:var(--r-md);background:var(--accent-soft);border:1px solid var(--accent-line);color:var(--accent);font:700 11px/1 var(--mono);text-transform:uppercase}

/* empty state */
.empty{padding:var(--sp-10) var(--sp-5);text-align:center}
.empty .t{font:600 14.5px/1.4 var(--sans);color:var(--ink)}
.empty .b{margin:var(--sp-2) auto 0;font-size:13.5px;line-height:1.6;color:var(--dim);max-width:46ch;font-weight:400}
.empty .a{margin-top:var(--sp-4);display:flex;justify-content:center}

/* banner */
.banner{display:flex;align-items:center;gap:var(--sp-3);border:1px solid var(--line2);background:var(--panel2);color:var(--ink);border-radius:var(--r-xl);padding:12px 14px;font-size:14px;line-height:1.55;margin-bottom:16px}
.banner>.ico{width:auto;height:auto;flex:none;display:flex;background:none;border:0;border-radius:0;color:inherit}
.banner>.ico svg{width:16px;height:16px}
.banner>.msg{flex:1;min-width:0}
.banner.ok{border-color:var(--ok-line);background:var(--ok-soft);color:var(--ok)}
.banner.warn{border-color:var(--warn-line);background:var(--warn-soft);color:var(--warn)}
.banner.bad{border-color:var(--bad-line);background:var(--bad-soft);color:var(--bad)}
.banner.accent{border-color:var(--accent-line);background:var(--accent-soft);color:var(--accent)}
.banner code{background:rgba(0,0,0,.2);word-break:break-all}

/* callout */
.callout{display:flex;flex-wrap:wrap;gap:11px;border:1px solid var(--accent-line);background:var(--accent-soft);border-radius:var(--r-xl);padding:13px 16px;max-width:var(--prose-max)}
.callout>span{flex:1 1 220px;min-width:0}
.callout>b{color:var(--accent);font-weight:700;white-space:nowrap;font-size:14.5px}
.callout>span{font-size:14.5px;line-height:1.6;color:var(--ink)}
.callout.warn{border-color:var(--warn-line);background:var(--warn-soft)}
.callout.warn>b{color:var(--warn)}
.callout.neutral{border-color:var(--line2);background:var(--panel2)}
.callout.neutral>b{color:var(--ink)}
.callout.wide{max-width:none}

/* segmented control */
.seg{position:relative;display:inline-flex;padding:4px;background:var(--panel2);border:1px solid var(--line);border-radius:var(--r-xl)}
.seg input{position:absolute;opacity:0;width:0;height:0}
.seg .ind{position:absolute;z-index:0;top:4px;bottom:4px;left:4px;background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-lg);box-shadow:var(--shadow);transition:transform var(--dur-6) var(--ease-spring-soft)}
.seg label{position:relative;z-index:1;flex:1;white-space:nowrap;cursor:pointer;padding:9px 16px;border-radius:var(--r-lg);font:600 13.5px/1 var(--sans);color:var(--dim);margin-bottom:0;transition:color var(--dur-4) var(--ease-out);text-align:center}
.seg input:checked + label{color:var(--ink)}
.seg.sm label{padding:6px 12px;font:600 12.5px/1 var(--sans)}
.seg.n2 .ind{width:calc(50% - 4px)}
.seg.n2 input:nth-of-type(1):checked ~ .ind{transform:translateX(0)}
.seg.n2 input:nth-of-type(2):checked ~ .ind{transform:translateX(100%)}
.seg.n3 .ind{width:calc(33.3333% - 2.6667px)}
.seg.n3 input:nth-of-type(1):checked ~ .ind{transform:translateX(0)}
.seg.n3 input:nth-of-type(2):checked ~ .ind{transform:translateX(100%)}
.seg.n3 input:nth-of-type(3):checked ~ .ind{transform:translateX(200%)}

/* reference chip */
.refchip{display:inline-flex;flex-direction:column;gap:6px;padding:10px 13px;border:1px solid var(--line);border-radius:var(--r-2xl);background:var(--panel);text-decoration:none;transition:all var(--dur-1) var(--ease-out)}
a.refchip:hover{border-color:var(--accent-line);transform:translateY(-1px)}
.refchip .k{font:600 9.5px/1 var(--mono);letter-spacing:var(--ls-wide);text-transform:uppercase;color:var(--faint)}
a.refchip:hover .k{color:var(--accent)}
.refchip .v{display:inline-flex;align-items:center;gap:6px;font:500 12.5px/1 var(--mono);color:var(--ink)}
.refchip .v svg{width:12px;height:12px}
span.refchip{border-style:dashed;background:transparent}
span.refchip .v{color:var(--faint)}

/* hint bubble */
.hint-q{position:relative;display:inline-flex;vertical-align:middle}
.hint-q>.q{width:16px;height:16px;border-radius:var(--r-full);display:grid;place-items:center;cursor:help;border:1px solid var(--line2);color:var(--faint);background:transparent;font:600 10px/1 var(--mono);transition:all var(--dur-1) var(--ease-out)}
.hint-q:hover>.q,.hint-q:focus-within>.q{border-color:var(--accent-line);color:var(--accent);background:var(--accent-soft)}
.hint-q>.tip{position:absolute;bottom:calc(100% + 9px);left:50%;transform:translateX(-50%);z-index:70;width:260px;background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-2xl);box-shadow:var(--shadow-pop);padding:10px 12px;font:400 12.5px/1.55 var(--sans);color:var(--dim);letter-spacing:0;text-transform:none;white-space:normal;text-align:left;display:none;animation:qbrise var(--dur-1) var(--ease-out) both}
.hint-q:hover>.tip,.hint-q:focus-within>.tip{display:block}

/* copyable command */
.copycmd{display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap}
.copycmd>code{font:500 12.5px/1.5 var(--mono);background:var(--panel2);border:1px solid var(--line);border-radius:var(--r-lg);padding:8px 12px;color:var(--ink)}

/* numbered steps */
.numsteps{display:flex;flex-direction:column}
.numsteps .s{display:flex;gap:12px}
.numsteps .rail{display:flex;flex-direction:column;align-items:center;flex:none}
.numsteps .n{width:22px;height:22px;border-radius:50%;border:1px solid var(--line2);background:var(--panel2);display:grid;place-items:center;font:600 11px/1 var(--mono);color:var(--dim)}
.numsteps .stem{flex:1;width:1px;background:var(--line)}
.numsteps .b{padding-bottom:var(--sp-4);min-width:0;font-weight:400}
.numsteps .s:last-child .b{padding-bottom:0}
.numsteps .t{font-size:14px;font-weight:600}
.numsteps .d{margin-top:3px;font-size:13px;line-height:1.6;color:var(--dim)}

/* pipeline */
.pipe{display:flex;flex-direction:column}
.pipe-s{display:flex;gap:13px}
.pipe-rail{display:flex;flex-direction:column;align-items:center;flex:none}
.pipe-n{width:20px;height:20px;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono);background:var(--panel2);color:var(--faint);border:1px solid var(--line2)}
.pipe.compact .pipe-n{width:18px;height:18px}
.pipe-s.ok .pipe-n{background:var(--ok-soft);color:var(--ok);border-color:var(--ok-line)}
.pipe-s.active .pipe-n{background:var(--accent-soft);color:var(--accent);border-color:var(--accent-line);animation:qbpulse 1.1s infinite}
.pipe-s.bad .pipe-n{background:var(--bad-soft);color:var(--bad);border-color:var(--bad-line)}
.pipe-stem{flex:1;width:1px;background:var(--line);min-height:14px}
.pipe-b{padding-bottom:var(--sp-4);min-width:0}
.pipe-s:last-child .pipe-b{padding-bottom:0}
.pipe-t{font-size:14px;font-weight:600;letter-spacing:var(--ls-tight);color:var(--ink)}
.pipe-s.pending .pipe-t{color:var(--dim)}
.pipe-d{margin-top:3px;font-size:13px;line-height:1.55;color:var(--dim)}

/* overview */
.setupbar{display:flex;align-items:center;gap:16px;border:1px solid var(--accent-line);background:var(--accent-soft);border-radius:var(--r-3xl);padding:16px 18px;margin-bottom:22px}
.proclaim{display:flex;align-items:center;gap:16px;flex-wrap:wrap;border:1px solid var(--accent-line);background:linear-gradient(135deg,var(--accent-soft),transparent 62%);border-radius:var(--r-4xl);padding:20px 22px;margin-bottom:20px}
.proclaim h2{margin:0;font-size:19px;font-weight:750;letter-spacing:-.025em}
.ob{max-width:720px;margin:0 auto}
.obh1{margin:14px 0 8px;font:700 30px/1.15 var(--sans);letter-spacing:-.035em}
.oblead{margin:0 0 22px;font-size:14.5px;color:var(--dim);line-height:1.6;max-width:52ch}
.obprog{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.obprog>.track{flex:1}
.obprogn{flex:none;font:500 11px/1 var(--mono);letter-spacing:.07em;color:var(--faint);font-variant-numeric:tabular-nums}
.steps{display:flex;flex-direction:column;gap:12px}
.step{display:flex;gap:15px;align-items:flex-start;border:1px solid var(--line);border-radius:var(--r-3xl);background:var(--panel);padding:18px 20px;transition:opacity var(--dur-1) var(--ease-out)}
.step .snum{flex:none;width:26px;height:26px;border-radius:var(--r-full);border:1px solid var(--line2);background:var(--panel2);display:grid;place-items:center;font:600 12px/1 var(--mono);color:var(--faint)}
.step.done .snum{background:var(--ok-soft);border-color:var(--ok-line);color:var(--ok)}
.step.now{border-color:var(--accent-line);box-shadow:var(--shadow)}
.step.now .snum{background:var(--accent-soft);border-color:var(--accent-line);color:var(--accent)}
.step.todo{background:var(--bg2);opacity:.62}
.step .stitle{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:700;letter-spacing:-.015em}
.step .sdone{margin-top:4px;font-size:13px;color:var(--dim)}
.step .stodo{margin-top:4px;font-size:13px;color:var(--faint)}
.step .sbody{margin-top:6px}
.sbodyp{margin:0;font-size:13px;color:var(--dim);line-height:1.6}
#sl-claude:checked~#pane-su-codex,#sl-codex:checked~#pane-su-claude{display:none}
#sl-claude:checked~.lanetabs label[for=sl-claude],#sl-codex:checked~.lanetabs label[for=sl-codex]{color:var(--ink)}
#sl-codex:checked~.lanetabs .ind{transform:translateX(100%)}
.frow{display:flex;align-items:center;gap:11px;padding:7px 0}
.frow .n{width:20px;height:20px;flex:none;border-radius:var(--r-full);display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line2);font:600 10.5px/1 var(--mono);color:var(--dim)}
.frow .t{font-size:13px;color:var(--dim);line-height:1.5}
.frow .a{margin-left:auto;flex:none}
.flyrow{display:flex;gap:8px;margin-top:4px;align-items:center;flex-wrap:wrap}
.flywarn{margin-top:10px;padding:9px 11px;border:1px solid var(--warn-line);background:var(--warn-soft);border-radius:var(--r-lg);font-size:12.5px;line-height:1.55;color:var(--dim);animation:qbrise var(--dur-1) var(--ease-out) both}
.flywarn b{color:var(--warn)}
.obdone{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:18px;padding:18px 20px;border:1px solid var(--accent-line);border-radius:var(--r-3xl);background:var(--accent-soft);animation:qbrise var(--dur-5) var(--ease-out) both}
.obdone-t{font-size:15px;font-weight:700}
.setup-ico{width:38px;height:38px;flex:none;border-radius:var(--r-2xl);display:grid;place-items:center;background:var(--panel);border:1px solid var(--accent-line);color:var(--accent)}
.setup-ico svg{width:19px;height:19px}.setup-t{font-size:14.5px;font-weight:700}
/* Overview's two-column row. The activity feed is as long as the account is
   busy, so left in flow it runs past the short stack beside it and the row ends
   ragged, with dead space next to the overhang. While there are two columns the
   left cell is a positioning context and the card is lifted out of flow inside
   it: the row is then sized by the right column alone, and the card fills that
   exactly, scrolling its own list. Never a sliver, so the row keeps a floor.
   The query is on the grid, not the viewport, because auto-fit below drops to
   one column on container width; the rail turning horizontal under 860px widens
   the container, so a viewport breakpoint would fire on the wrong side of it.
   736px is 2 x 360 + the gap: the exact width at which a second column exists. */
.ovgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start;container-type:inline-size}
.actlist{scrollbar-width:thin;scrollbar-color:var(--line2) transparent}
@container (min-width:736px){
  .ovgrid>.ovcell:not(:only-child){position:relative;align-self:stretch;min-height:260px}
  .ovgrid>.ovcell:not(:only-child)>.actcard{position:absolute;inset:0;display:flex;flex-direction:column}
  .ovgrid>.ovcell:not(:only-child)>.actcard>.cardhead{flex:none}
  .ovgrid>.ovcell:not(:only-child)>.actcard>.actlist{flex:1;min-height:0;overflow-y:auto}
}
.cardnote{padding:11px 20px;border-top:1px solid var(--line);background:var(--bg2);font:400 11.5px/1.5 var(--mono);color:var(--faint)}
.conntile{display:flex;align-items:center;flex-wrap:wrap;gap:6px 9px;margin-top:2px}
.conntile .svc{display:flex;align-items:center;gap:5px}
.conntile .svc svg{width:15px;height:15px}
.conntile .svc .dot{width:5px;height:5px}
.conntile a{font:500 11.5px/1 var(--mono);color:var(--dim);margin-left:auto}
/* This card spans the full measure above the two-column row, so its height is
   the account's open pull requests times a row: five rows is already ~500px,
   and an account with twenty would push the whole rest of the Overview below
   the fold. The list is fetched bounded AND capped here, so the card keeps a
   ceiling whatever it is handed. Header and footer sit outside the scroller,
   which is what keeps the count and the "never merges" line in place while the
   rows move. Four and a half rows on purpose: the part-row is what says there
   is more below, and the count in the header says how much more. */
.waitcard{display:flex;flex-direction:column}
.waitcard>.cardhead,.waitcard>.cardnote{flex:none}
.waitlist{flex:1;min-height:0;overflow-y:auto;max-height:284px;scrollbar-width:thin;scrollbar-color:var(--line2) transparent}
.waitrow{display:flex;align-items:center;gap:13px;padding:13px 20px;border-top:1px solid var(--line);color:inherit}
.waitrow:first-of-type{border-top:none}
.waitrow:hover{background:var(--panel2)}
.waitrow>svg{width:16px;height:16px;color:var(--ok)}
.waitrow .t{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.waitrow .m{margin-top:4px;font:400 11.5px/1 var(--mono);color:var(--faint)}
.waitrow .age{font:400 11.5px/1 var(--mono);color:var(--faint);flex:none}
.waitrow .go{font:500 12px/1 var(--mono);color:var(--accent-ink);flex:none}
.actrow{display:flex;align-items:center;gap:14px;padding:var(--pad-row);border-bottom:1px solid var(--line);color:inherit;background:transparent;transition:background var(--dur-1) var(--ease-out)}
.actrow:last-child{border-bottom:none}.actrow:hover{background:var(--panel2)}
.actrow .t{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.actrow .m{margin-top:3px;font:400 12px/1 var(--mono);color:var(--faint);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.actrow .r{text-align:right;flex:none}
.actrow .cost{font:500 13.5px/1 var(--mono);font-variant-numeric:tabular-nums}
.actrow .when{margin-top:5px;font:400 12px/1 var(--mono);color:var(--faint)}
.spendlist{display:flex;flex-direction:column;gap:11px}
.spendlist .hd{display:flex;align-items:baseline;gap:10px;margin-bottom:6px}
.spendlist .nm{font:400 12px/1 var(--mono);color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.spendlist .amt{font:500 12px/1 var(--mono);font-variant-numeric:tabular-nums;margin-left:auto}
.spendlist .bar{display:block;height:6px;border-radius:var(--r-full);background:var(--panel3)}
.spendlist .bar.top{background:var(--accent)}
.spendlist .ft{display:flex;align-items:baseline;gap:10px;margin-top:5px;padding-top:12px;border-top:1px solid var(--line)}
.spendlist .ft .k{font:500 11px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint)}
.spendlist .ft .v{font:600 13px/1 var(--mono);font-variant-numeric:tabular-nums;margin-left:auto}
.lanerow{display:flex;align-items:center;gap:11px;padding:12px 0;border-top:1px solid var(--line)}
.lanerow:first-of-type{border-top:none}
.lanerow>svg{width:17px;height:17px}
.lanerow .nm{font-size:13.5px;font-weight:600}
.lanerow .badge{font:600 9.5px/1 var(--mono);letter-spacing:var(--ls-wide);text-transform:uppercase;color:var(--accent-ink);border:1px solid var(--accent-line);background:var(--accent-soft);border-radius:var(--r-xs);padding:3px 5px}
.lanerow .val{margin-top:4px;font:400 11.5px/1 var(--mono);color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lanerow .rt{flex:none;text-align:right;min-width:74px}
.lanerow .st{font:500 11.5px/1 var(--mono)}
.lanerow .st.ok{color:var(--ok)}.lanerow .st.warn{color:var(--warn)}
.lanerow .share{margin-top:5px;font:400 11px/1 var(--mono);color:var(--faint);font-variant-numeric:tabular-nums}
.laneadd{display:flex;align-items:center;gap:9px;margin-top:12px;padding-top:12px;border-top:1px solid var(--line);font:500 12.5px/1 var(--mono);color:var(--dim)}
.laneadd svg{width:14px;height:14px}
.laneadd:hover{color:var(--ink)}

/* runs */
.chips{display:flex;align-items:center;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.chip{font:500 13px/1 var(--sans);padding:7px 13px;border-radius:var(--r-full);border:1px solid var(--line);background:var(--panel);color:var(--dim);cursor:pointer;transition:var(--t-surface),color var(--dur-1) var(--ease-out)}
.chip:hover{color:var(--ink)}.chip.on{background:var(--accent-soft);border-color:var(--accent-line);color:var(--ink)}
.stream{display:flex;flex-direction:column;gap:12px}
.dayk{padding:10px 0 2px}.dayk:first-child{padding-top:0}
.scard{padding:18px 22px;gap:12px;color:inherit}
.scard:hover{border-color:var(--line2);transform:translateY(-1px)}
.scard.live{border-color:var(--accent-line)}
.scard-h{display:flex;align-items:center;gap:12px}.scard-h>span{white-space:nowrap}
.scard-t{font-size:16px;font-weight:600;letter-spacing:var(--ls-subhead);line-height:1.35}
.scard-f{display:flex;align-items:center;gap:16px;padding-top:2px}
.acc{color:var(--accent-ink)}.xs{font-size:12px}.lh{line-height:1.6}
.stages{display:flex;align-items:center;flex-wrap:wrap;row-gap:8px}
.stg{display:flex;align-items:center;gap:7px;font:500 12px/1 var(--mono);color:var(--faint);white-space:nowrap}
.stg i{width:14px;height:14px;border-radius:50%;border:1.5px solid var(--line2);display:inline-flex;align-items:center;justify-content:center;font:700 9px/1 var(--mono);font-style:normal}
.stg.done{color:var(--dim)}.stg.done i{border-color:var(--ok-line);background:var(--ok-soft);color:var(--ok)}
.stg.now{color:var(--ink)}.stg.now i{border-color:var(--accent);background:var(--accent);color:var(--on-accent);box-shadow:0 0 0 4px var(--accent-soft);animation:qbpulse 1.1s infinite}
.stg.stop{color:var(--bad)}.stg.stop i{border-color:var(--bad-line);background:var(--bad-soft);color:var(--bad)}
.stg-sep{width:28px;height:1px;background:var(--line2);margin:0 10px}.stg-sep.done{background:var(--ok-line)}

/* run detail */
.backlink{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--dim);text-decoration:none;transition:var(--t-color)}
.backlink:hover{color:var(--ink)}
.backlink .arr{transition:transform var(--dur-3) var(--ease-out)}
.backlink:hover .arr{transform:translateX(-2px)}
.runid{font:400 13px/1 var(--mono);color:var(--faint)}
.detail-title{margin:12px 0 6px;font:var(--type-title-4);letter-spacing:-.028em}
.detailsub{font:400 13px/1 var(--mono);color:var(--faint);margin-bottom:14px}
.refchips{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:22px}
.detailgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start}
.detailcol{display:flex;flex-direction:column;gap:16px;min-width:0}
.detailcol>.fill{flex:1;display:flex;flex-direction:column}
.detailcol>.fill .log{flex:1}
.log{margin:0;padding:14px 16px;background:var(--bg2);border:1px solid var(--line);border-radius:var(--r-xl);font:var(--type-log);color:var(--dim);white-space:pre-wrap;overflow-x:auto;tab-size:2}
.logline{white-space:pre-wrap}
.logline .t{color:var(--faint)}
.logline .m{color:var(--ink)}
.logline .m.ok{color:var(--ok)}.logline .m.bad{color:var(--bad)}
.filelist{display:flex;flex-direction:column;gap:7px;font:400 12.5px/1.6 var(--mono);color:var(--dim)}
.kv{display:flex;justify-content:space-between;gap:var(--sp-4);font-size:12.5px;color:var(--dim);padding:3px 0}
.kv>span:last-child{color:var(--ink);font-family:var(--mono);text-align:right;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kv.sans>span:last-child{font-family:inherit}
.checkrow{display:flex;align-items:center;gap:var(--sp-2-5);padding:8px 0;border-top:1px solid var(--line)}
.checkrow:first-of-type{border-top:none}
.checkg{width:16px;height:16px;flex:none;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono)}
.checkg.ok{background:var(--ok-soft);color:var(--ok)}
.checkg.bad{background:var(--bad-soft);color:var(--bad)}
.checkg.accent{background:var(--accent-soft);color:var(--accent)}
.checkg.dim{background:var(--panel2);color:var(--faint)}
.checkrow .lbl{flex:1;min-width:0;font-size:14px}
.checkrow .val{font-size:12.5px;color:var(--dim);font-family:var(--mono);white-space:nowrap}

/* repos */
.repogrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start}
.repomain{display:flex;flex-direction:column;gap:14px;min-width:0}
.repotools{padding:16px 18px;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:12px}
.repotools .chips{margin-bottom:0}
.repofilter{flex:1 1 200px;width:auto;min-width:0}
#repolist.repolist{max-height:52vh;overflow-y:auto;overflow-x:hidden}
.repolistrow{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px;padding:12px 18px;border-bottom:1px solid var(--line);background:transparent;transition:background var(--dur-1) var(--ease-out)}
.repolistrow:last-child{border-bottom:0}
.repolistrow:hover{background:var(--panel2)}
.repolistrow.off{opacity:.55}
.repolistrow.off .repo-name{text-decoration:line-through}
.repolistrow .repoico{color:var(--faint);flex:none;display:flex}
.repolistrow .nmcol{flex:1 1 260px;min-width:0}
.repo-name{font:600 13.5px/1.3 var(--mono);letter-spacing:-.01em;min-width:0;overflow-wrap:anywhere}
.rltags{margin-top:4px;font:400 12px/1 var(--mono);color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rlactions{margin-left:auto;flex:none;display:flex;align-items:center;gap:14px}
.rlstat{font-size:12.5px;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
.rlactions .links{display:flex;gap:12px;white-space:nowrap}
.repopager{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;padding:11px 18px;background:var(--bg2)}
.repopager .pgrange{font:500 12px/1 var(--mono);color:var(--faint);font-variant-numeric:tabular-nums}
.repopager .perlabel{font-size:12.5px;color:var(--dim);margin-left:auto}
.bulkbar{position:sticky;bottom:12px;z-index:5;display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;background:var(--panel);border:1px solid var(--accent-line);border-radius:var(--r-3xl);box-shadow:var(--shadow);animation:qbrise var(--dur-1) var(--ease-out) both}
.bulkbar[hidden]{display:none}
.bulkbar>span{font-size:13.5px;font-weight:600;font-variant-numeric:tabular-nums}
.footnote{margin:0;font-size:12.5px;color:var(--faint);line-height:1.6}
.roval{padding:10px 13px;border:1px dashed var(--line2);border-radius:var(--r-lg);background:transparent;color:var(--faint);font:500 13px/1 var(--mono)}
@media(max-width:720px){.rltags,.rlstat{display:none}}

/* modal */
.modal-backdrop{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:8vh 20px 20px}
.modal-backdrop[hidden]{display:none}
.modal{background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-3xl);box-shadow:var(--shadow-pop);width:100%;max-width:620px;max-height:84vh;overflow-y:auto;padding:24px 26px;animation:qbrise var(--dur-5) var(--ease-out) both}
.modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.modal-head>span{font-size:17px;font-weight:700;letter-spacing:var(--ls-subhead)}
.modal-lead{margin:6px 0 18px;font-size:13px;color:var(--dim);line-height:1.6}

/* forms */
label,.fieldlabel{display:block;font-size:12.5px;color:var(--dim);margin-bottom:6px;font-weight:500}
.hint{margin-top:6px;font-size:12.5px;color:var(--faint)}
.fielderr{margin-top:6px;font-size:12.5px;color:var(--bad)}
.field{min-width:0}
input,select,textarea{width:100%;background:var(--bg2);border:1px solid var(--line2);border-radius:var(--r-lg);color:var(--ink);padding:var(--pad-input);font:400 14px/1.5 var(--sans);outline:none;transition:border-color var(--dur-2) var(--ease-out),box-shadow var(--dur-2) var(--ease-out)}
select{appearance:none;-webkit-appearance:none;cursor:pointer;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;padding:10px 38px 10px 12px}
textarea{resize:vertical;line-height:1.6}
input.mono,textarea.mono,select.mono,input[type=password]{font:400 13px/1.5 var(--mono)}
input::placeholder,textarea::placeholder{color:var(--faint)}
input:focus,select:focus,textarea:focus{border-color:var(--accent-line);box-shadow:var(--ring-focus)}
input.invalid,select.invalid,textarea.invalid{border-color:var(--bad-line)}
input:disabled,select:disabled,textarea:disabled{opacity:.6}
/* One dropdown for the whole console. The native <select> is kept (it posts,
   and it is the whole control with JS off) but taken out of the visual flow;
   the button and the listbox beside it are what a sighted user sees, so the
   popup follows our palette instead of the operating system's. */
.qbsel{position:relative;min-width:0}
.qbsel-native{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;opacity:0;pointer-events:none}
.qbsel-btn{display:flex;align-items:center;gap:10px;width:100%;text-align:left;background:var(--bg2);border:1px solid var(--line2);border-radius:var(--r-lg);color:var(--ink);padding:var(--pad-input);font:400 14px/1.5 var(--sans);cursor:pointer;transition:border-color var(--dur-2) var(--ease-out),box-shadow var(--dur-2) var(--ease-out)}
.qbsel-btn.mono{font:400 13px/1.5 var(--mono)}
.qbsel-btn:hover{border-color:var(--line2)}
.qbsel-btn:focus-visible{border-color:var(--accent-line);box-shadow:var(--ring-focus)}
.qbsel-btn[aria-expanded=true]{border-color:var(--accent-line)}
.qbsel-btn:disabled{opacity:.6;cursor:not-allowed}
.qbsel-val{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qbsel-arr{flex:none;display:flex;color:var(--faint);transition:transform var(--dur-2) var(--ease-out)}
.qbsel-btn[aria-expanded=true] .qbsel-arr{transform:rotate(180deg)}
/* Fixed, because a card with overflow:hidden would clip an absolute popup; the
   script measures the button on open and flips the list above when the space
   below it is short. */
.qbsel-pop{position:fixed;z-index:70;display:block;margin:0;padding:5px;list-style:none;overflow-y:auto;overscroll-behavior:contain;background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-lg);box-shadow:var(--shadow-pop);animation:qbrise var(--dur-2) var(--ease-out) both}
.qbsel-pop[hidden]{display:none}
.qbsel-opt{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:var(--r-md);font:400 13.5px/1.45 var(--sans);color:var(--ink);cursor:pointer}
.qbsel-pop.mono .qbsel-opt{font:400 13px/1.45 var(--mono)}
.qbsel-otext{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qbsel-opt.at{background:var(--panel2)}
.qbsel-opt[aria-selected=true]{background:var(--accent-soft);color:var(--accent-ink)}
.qbsel-opt[aria-selected=true].at{box-shadow:inset 0 0 0 1px var(--accent-line)}
/* A lane with no credential is unselectable and says so, exactly as the
   disabled <option> under it does. */
.qbsel-opt[aria-disabled=true]{color:var(--faint);cursor:not-allowed;background:none;box-shadow:none}
@media(max-width:560px){.qbsel-opt{min-height:44px;padding:11px 12px;font-size:14px}}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.row-cred{display:grid;grid-template-columns:1fr 1.4fr;gap:14px}
.sectlabel{font:var(--type-label);letter-spacing:var(--ls-wider);text-transform:uppercase;color:var(--faint);margin-bottom:12px}
.formactions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
@media(max-width:620px){.row2,.row-cred{grid-template-columns:1fr}}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:var(--gap-inline);padding:var(--pad-btn);border-radius:var(--r-lg);font:var(--type-button);letter-spacing:var(--ls-body);white-space:nowrap;cursor:pointer;border:1px solid transparent;text-decoration:none;transition:var(--t-surface),transform var(--dur-6) var(--ease-spring),filter var(--dur-2) var(--ease-out)}
.btn svg{width:16px;height:16px}
.btn:hover{transform:var(--lift-btn)}
.btn:active{transform:var(--press)}
.btn:disabled,.btn[aria-disabled=true]{opacity:.45;cursor:not-allowed;transform:none}
.btn.full{display:flex;width:100%}
.btn.sm{padding:9px 15px;font:600 14px/1 var(--sans);border-radius:var(--r-lg)}
.btn.sm svg{width:15px;height:15px}
.btn.lg{padding:var(--pad-btn-lg);font:var(--type-button-lg);border-radius:var(--r-xl)}
.btn.lg svg{width:17px;height:17px}
.btnp{background:var(--accent);color:var(--on-accent);border-color:transparent}
.btnp:hover{filter:brightness(1.08);color:var(--on-accent)}
.btns{background:var(--panel2);color:var(--ink);border-color:var(--line2)}
.btns:hover{background:var(--panel3)}
.btng{background:transparent;color:var(--dim);border-color:transparent}
.btng:hover{background:var(--panel);color:var(--ink)}
.btnd{background:transparent;color:var(--bad);border-color:var(--bad-line)}
.btnd:hover{background:var(--bad-soft)}
.linkbtn{background:none;border:0;padding:0;cursor:pointer;font:inherit;font-size:12.5px;display:inline-flex;align-items:center;gap:5px;color:var(--dim);transition:color var(--dur-1) var(--ease-out)}
.linkbtn:hover{color:var(--ink)}
details>summary{cursor:pointer;color:var(--faint);font-size:13px;list-style:none}
details>summary::-webkit-details-marker{display:none}
.howto{margin:12px 0 0;padding-left:20px;color:var(--dim);font-size:13.5px;line-height:1.9}

/* connections: the grid holds two column stacks rather than loose cards, so a
   short card is followed by the next one in its own column instead of leaving
   a grid row's worth of dead space beside a taller neighbour. */
.conngrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start}
@media(max-width:860px){.conngrid{grid-template-columns:1fr}}
.conn-head{display:flex;align-items:flex-start;gap:15px;padding:20px 22px;flex-wrap:wrap}
.conn-head>.grow{flex:1 1 200px}
/* One credential card, two lanes: the radios drive which pane and which pill
   is visible, so the switch needs no script. */
.lanepick{position:absolute;opacity:0;width:0;height:0}
.lanetabs{position:relative;display:inline-flex;flex:none;padding:4px;background:var(--panel2);border:1px solid var(--line);border-radius:var(--r-xl)}
.lanetabs label{position:relative;z-index:1;flex:1;white-space:nowrap;cursor:pointer;margin-bottom:0;padding:7px 14px;border-radius:var(--r-lg);font:600 13px/1 var(--sans);color:var(--dim);text-align:center;transition:color var(--dur-4) var(--ease-out)}
.lanetabs .ind{position:absolute;z-index:0;top:4px;bottom:4px;left:4px;width:calc(50% - 4px);background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-lg);box-shadow:var(--shadow);transition:transform var(--dur-6) var(--ease-spring-soft)}
#cl-claude:checked~.conn-head .lanetabs label[for=cl-claude],#cl-codex:checked~.conn-head .lanetabs label[for=cl-codex]{color:var(--ink)}
#cl-codex:checked~.conn-head .lanetabs .ind{transform:translateX(100%)}
#cl-claude:checked~.conn-head .p-codex,#cl-claude:checked~.cardpad #pane-codex{display:none}
#cl-codex:checked~.conn-head .p-claude,#cl-codex:checked~.cardpad #pane-claude{display:none}
.ico{width:40px;height:40px;flex:none;border-radius:var(--r-xl);display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line);color:var(--ink)}
.ico.accent{background:var(--accent-soft);border-color:var(--accent-line);color:var(--accent)}
.ico svg{width:21px;height:21px}
.credchip{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--ok-line);background:var(--ok-soft);border-radius:var(--r-3xl);font-size:13.5px}
.testline{font-size:13px;color:var(--dim)}
.testline.ok{color:var(--ok)}.testline.bad{color:var(--bad)}

/* triggers */
.trigrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(360px,100%),1fr));gap:16px;align-items:start}
.trow{padding:16px 0;border-top:1px solid var(--line)}
.trow:first-of-type{border-top:none}
/* Nested field sits under the description, indented past the switch. */
.trowfield{margin:12px 0 0 58px;max-width:300px}
.toggle{display:flex;align-items:flex-start;gap:var(--sp-4);cursor:pointer;margin-bottom:0}
.toggle.disabled{cursor:not-allowed;opacity:.5}
.toggle .sw{flex:none;position:relative;margin-top:2px}
.toggle input[type="checkbox"]{appearance:auto;position:absolute;opacity:0;width:0;height:0;border:0}
.tracka{display:block;width:42px;height:24px;border-radius:var(--r-full);background:var(--panel3);border:1px solid var(--line2);position:relative;transition:background var(--dur-2) var(--ease-out),border-color var(--dur-2) var(--ease-out)}
.knoba{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--faint);transition:left var(--dur-4) var(--ease-spring),background var(--dur-2) var(--ease-out)}
.toggle input:checked + .tracka{background:var(--accent);border-color:var(--accent)}
.toggle input:checked + .tracka .knoba{left:20px;background:#fff}
.toggle input:focus-visible + .tracka{box-shadow:var(--ring-focus)}
.toggle .lbl{display:block;font-size:14px;font-weight:600;color:var(--ink)}
.toggle .desc{display:block;margin-top:3px;font-size:13px;line-height:1.55;color:var(--dim)}

/* profile & billing */
.profilegrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:16px;align-items:start}
.plangrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:16px;align-items:stretch}
.plangrid>.card{display:flex;flex-direction:column}
.plangrid>.card>a.btn{margin-top:auto;align-self:flex-start}
.card.accentline{border-color:var(--accent-line);box-shadow:0 0 0 1px var(--accent-soft),var(--shadow)}
.acctname{font-size:15px;font-weight:700}
.acctsub{margin-top:3px;font-size:12.5px;color:var(--faint)}
.acctkv{padding:0 22px 18px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr));gap:0 24px}
.planprice{margin:12px 0 6px;font:700 28px/1 var(--sans);letter-spacing:-.03em}
.planrow{display:flex;align-items:center;gap:11px;font-size:13px}
.planrow .tick{color:var(--ok);font:600 12px/1 var(--mono);flex:none}

/* alerts */
.alertrow{display:flex;align-items:center;gap:13px;padding:14px 0;border-bottom:1px solid var(--line);transition:opacity var(--dur-1) var(--ease-out)}
.alertrow:last-child{border-bottom:none}
.alertrow.read{opacity:.55}
.alertrow .t{font-size:13.5px;font-weight:600}
.alertrow .m{margin-top:4px;font:400 12px/1 var(--mono);color:var(--faint)}

/* sign-in */
.mark path{stroke:var(--accent)}.mark rect{fill:var(--accent);animation:qbblink 1.2s steps(1) infinite}
.mark.draw path{stroke-dasharray:120;animation:qbdraw 1.1s var(--ease-out) both}
.signin{min-height:100vh;display:grid;grid-template-columns:1fr 1fr;background:var(--bg);color:var(--ink)}
.signin-left{display:flex;flex-direction:column;justify-content:center;padding:48px 6vw;position:relative}
.signin-brand{position:absolute;top:34px;left:6vw}
.signin-theme{position:absolute;top:30px;right:34px;width:34px;height:34px}
.signin-card{max-width:400px;width:100%;margin:0 auto}
.signin-card h1{margin:0 0 10px;font:700 31px/1.15 var(--sans);letter-spacing:-.035em}
.signin-card .lead{margin:0 0 28px;font-size:15px;color:var(--dim);line-height:1.6}
.ghbtn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;background:var(--ink);color:var(--bg);border:0;border-radius:var(--r-xl);padding:14px;font:700 15px/1 var(--sans);cursor:pointer}
.ghbtn:hover{filter:brightness(.92);color:var(--bg)}.ghbtn svg{width:20px;height:20px}
.hr-label{display:flex;align-items:center;gap:12px;margin:26px 0}
.hr-label.tight{margin:16px 0 12px}
.hr-label>span:first-child,.hr-label>span:last-child{flex:1;height:1px;background:var(--line)}
.hr-label .mono{font:500 11px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--faint)}
.bad-note{border-color:var(--bad-line);background:var(--bad-soft);color:var(--bad);padding:14px 16px}
.signin-right{position:relative;overflow:hidden;border-left:1px solid var(--line);background:var(--bg2);display:flex;flex-direction:column;justify-content:center;padding:48px 5vw}
.glow{position:absolute;inset:0;background:radial-gradient(900px 480px at 70% 8%,var(--accent-soft),transparent 62%);pointer-events:none}
.showcase{position:relative;max-width:460px}
.showcase h2{margin:16px 0 14px;font:700 32px/1.15 var(--sans);letter-spacing:-.038em}
.showcase .lead{margin:0 0 30px;font-size:15px;color:var(--dim);line-height:1.65}
.sc-card{box-shadow:var(--shadow-pop)}
.sc-bar{display:flex;align-items:center;gap:8px;padding:12px 15px;border-bottom:1px solid var(--line);background:var(--panel2)}
.sc-bar .d{width:9px;height:9px;border-radius:50%;background:var(--line2)}
.sc-body{padding:16px 18px}
.hair{height:1px;background:var(--line)}
.sc-step{display:flex;align-items:center;gap:11px}
@media(max-width:900px){.signin{grid-template-columns:1fr}.signin-right{display:none}}

/* responsive shell */
@media(max-width:860px){
  .app{flex-direction:column}
  .side{position:static;height:auto;width:auto;flex-direction:row;align-items:center;gap:8px;overflow-x:auto;border-right:none;border-bottom:1px solid var(--line);padding:12px 14px}
  .side-logo{padding:0 6px 0 2px}.spendcard,.legalrow,.acct-id{display:none}.side-foot{margin-left:auto;flex:none}.acct{border-top:none;padding-top:0;gap:10px}
  .nav{flex-direction:row;gap:4px}.navlink span:not(.navbadge),.navsect{display:none}.navlink{padding:9px}
  .navbadge{margin-left:6px;padding:2px 5px}
  main{padding:22px 18px 70px}.topbar{padding:14px 18px;flex-wrap:wrap;row-gap:10px}.topbar .searchbox{display:none}.popover{right:18px;left:18px;width:auto}
}
@media(max-width:1100px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:860px){
  .scard{padding:16px 16px}.scard-h,.scard-f{flex-wrap:wrap;row-gap:6px}.stg-sep{width:14px;margin:0 6px}
  .setupbar,.obdone{flex-direction:column;align-items:flex-start}
  .repopager .perlabel{margin-left:0}
  .trowfield{margin-left:0}
  .repolistrow .nmcol{flex:1 1 140px}
  .rlactions{margin-left:0}
}
@media(max-width:520px){.stats{grid-template-columns:1fr}}
@media(max-width:560px){.hsub{display:none}}
/* Phone: nothing that carries a word drops below 12px. Single-glyph chips
   (pipeline nodes, check marks, the hint's question mark) keep their size,
   since they are icons drawn with a character rather than text to read. */
@media(max-width:560px){
  .kick,.sectlabel,.hr-label .mono,.obprogn,.spendlist .ft .k,.lanerow .badge,.refchip .k,.dayk,.navbadge,.kbd,.avatar,.cardnote,.conntile a{font-size:12px}
  .pill,.legalrow,.xs,.waitrow .m,.waitrow .age,.waitrow .go,.actrow .m,.actrow .when,.lanerow .val,.lanerow .st,.lanerow .share,.spendlist .nm,.spendlist .amt,.stg,.rltags,.repopager .pgrange{font-size:12px}
}
/* feedback widget. The button floats over the page rather than living in the
   nav, because the moment someone wants to report something is the moment they
   are looking at it. Both it and the panel stand down entirely while a modal is
   open: nothing of ours belongs on top of a dialog. */
.fab{position:fixed;right:20px;bottom:20px;z-index:55;display:inline-flex;align-items:center;gap:8px;padding:11px 16px;border-radius:var(--r-full);border:1px solid var(--line2);background:var(--panel);color:var(--ink);font:var(--type-button);letter-spacing:var(--ls-body);cursor:pointer;box-shadow:var(--shadow-pop);transition:var(--t-lift)}
.fab:hover{transform:var(--lift-btn);border-color:var(--accent-line);color:var(--accent-ink)}
.fab[hidden]{display:none}
.fbpanel{position:fixed;right:20px;bottom:20px;z-index:56;width:min(380px,calc(100vw - 32px));max-height:min(660px,calc(100vh - 40px));display:flex;flex-direction:column;overflow:hidden;background:var(--panel);border:1px solid var(--line2);border-radius:var(--r-4xl);box-shadow:var(--shadow-pop);animation:qbrise var(--dur-5) var(--ease-out) both}
.fbpanel[hidden]{display:none}
body:has(#fbpanel:not([hidden])) .fab{display:none}
body:has(.modal-backdrop:not([hidden])) .fab,body:has(.modal-backdrop:not([hidden])) .fbpanel{display:none}
.fbhead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px;border-bottom:1px solid var(--line);font-size:14px;font-weight:700;letter-spacing:var(--ls-subhead);flex:none}
.fbform{display:flex;flex-direction:column;min-height:0}
.fbform[hidden],.fbstate[hidden]{display:none}
.fbbody{padding:16px;overflow-y:auto;display:flex;flex-direction:column;gap:14px;min-height:0}
.fbdrop{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
/* Clipped, not display:none: the input stays in the tab order so the label
   beside it is reachable by keyboard, and the ring moves onto that label. */
.fbdrop input[type=file]{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);border:0}
.fbdrop:focus-within label[for=fbfile]{box-shadow:var(--ring-focus)}
.fbhint{font-size:12.5px;color:var(--faint);flex:1;min-width:130px}
.fbfiles{list-style:none;margin:9px 0 0;padding:0;display:flex;flex-direction:column;gap:6px}
.fbfiles li{display:flex;align-items:center;gap:10px;padding:7px 10px;border:1px solid var(--line);border-radius:var(--r-lg);background:var(--panel2)}
.fbfname{flex:1;min-width:0;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fbfsize{font-size:12px;color:var(--faint);white-space:nowrap}
.fbnote,.fbpromise{margin:0;font-size:12.5px;line-height:1.6;color:var(--faint)}
.fbpromise{color:var(--dim);border-left:2px solid var(--accent-line);padding-left:10px}
.fberr{margin:0;font-size:12.5px;line-height:1.55;color:var(--bad)}
.fberr[hidden]{display:none}
.fbfoot{display:flex;gap:8px;padding:13px 16px;border-top:1px solid var(--line);background:var(--bg2);flex:none}
.fbstate{padding:24px 18px 0;text-align:center;display:flex;flex-direction:column;gap:8px}
.fbstate .fbfoot{margin:16px -18px 0;justify-content:center}
.fbmark{display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:var(--r-full);margin:0 auto 2px}
.fbmark.ok{background:var(--ok-soft);color:var(--ok)}
.fbmark.bad{background:var(--bad-soft);color:var(--bad)}
.fbstate-t{margin:0;font-size:15px;font-weight:700;letter-spacing:var(--ls-subhead)}
.fbstate-p{margin:0;font-size:12.5px;line-height:1.6;color:var(--dim)}
.fbstate-p a,.fbnote a{color:var(--accent-ink);text-decoration:underline;text-underline-offset:2px}
@media(max-width:560px){
  .fab{right:14px;bottom:14px;padding:11px 14px}
  .fbpanel{right:12px;left:12px;bottom:12px;width:auto;max-height:calc(100vh - 24px);border-radius:var(--r-3xl)}
}
`;
}
