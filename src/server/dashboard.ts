/**
 * The quellbot console. A faithful implementation of the Claude Design system
 * in `design/DESIGN.md` (source of truth): a 262px sidebar + blurred header
 * shell with Overview, Runs, Run detail, Repositories, Connections, Usage,
 * Alerts, and Team & invites views, dark + light themes, Geist type.
 *
 * Server-rendered (raw node:http, zero deps). Real data comes from `deps.data`
 * (runs, spend, counters); connections are verified live against the provider
 * APIs ("test on connect"). Invitation-gated GitHub OAuth sign-in.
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
import { laneStaticModels, laneEfforts } from '../shared/lane.ts';
import { CURRENT_TERMS_VERSION, TERMS_URL, PRIVACY_URL, needsConsent } from '../shared/terms.ts';
import { readCappedBody } from './body.ts';
import { planForStatus, planNeedsAttention } from '../tenant/plan.ts';
import type { TenantStore, RepoSettings } from '../tenant/store.ts';
import { DEFAULT_ACCOUNT_TRIGGERS } from '../tenant/store.ts';
import type { Alert, AlertStore } from '../ports/index.ts';
import type { Mailer } from '../shared/email.ts';
import type { ModelInfo } from '../shared/models.ts';
import type { CredentialKind } from '../domain/types.ts';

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
  subPhase?: string | null;
  kind?: string;   // review | ci_triage | reply | hotfix; absent = a fix run
  url?: string;    // external link (GitHub PR/commit) for non-fix activity
}

export interface RunDetail extends RunRow {
  events: Array<{ ts: string; kind: string; detail: Record<string, unknown> }>;
  policyVerdict: unknown;
  report: unknown;
  budgetCents: number;
  baseBranch: string;
  branchName: string | null;
  infraUsd?: number;      // estimated Fly infra cost for this run
  subsidized?: boolean;   // model cost was covered by a flat subscription
}

export interface Snapshot {
  runs: RunRow[];
  spendCents: number;        // billed model spend this month (the capped figure)
  monthlyCapCents: number;
  perRunCapCents: number;
  maxCalls: number;
  subsidized: boolean;       // account pays a flat Claude subscription (OAuth), not metered API
  subsidizedCents: number;   // model cost this month when subsidized: shown for visibility, never capped
  infraUsd: number;          // estimated Fly infra cost this month (est, not billed by quellbot)
}

export interface DashboardData {
  snapshot(login: string, isAdmin: boolean): Promise<Snapshot>;
  run(login: string, isAdmin: boolean, id: string): Promise<RunDetail | null>;
}

export interface DashboardDeps {
  tenant: TenantStore;
  mailer: Mailer;
  data: DashboardData;
  alerts: AlertStore;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  publicUrl: string;
  installUrl: string;
  adminLogins: Set<string>;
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
  openSignup: boolean;
  /** Called once when sign-in creates a brand-new account (welcome mail). */
  onAccountCreated?: (login: string) => void;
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
const INVITE = 'qb_invite';
const THEME = 'qb_theme';
/** Where to land after sign-in; set by /auth/github?next=, honored once. */
const NEXT = 'qb_next';

type View = 'overview' | 'setup' | 'runs' | 'run' | 'repos' | 'conn' | 'triggers' | 'usage' | 'billing' | 'alerts' | 'invites';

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
    const invite = url.searchParams.get('invite');
    if (invite) setCookies.push(cookie(INVITE, invite, 600));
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
      html(res, 400, signinPage(deps, themeCookie(req), 'signin', null));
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

      let inviteEmail: string | null = null;
      const inviteTok = jar[INVITE];
      if (inviteTok) {
        const email = verifyCookie(inviteTok, deps.sessionSecret + ':invite');
        if (email && deps.tenant.isEmailInvitePending(email)) inviteEmail = email;
      }
      const isAdmin = deps.adminLogins.has(login.toLowerCase());
      if (!isAdmin && !deps.openSignup && !deps.tenant.isInvited(login) && !inviteEmail) {
        html(res, 403, signinPage(deps, themeCookie(req), 'denied', login));
        return true;
      }
      if (inviteEmail) deps.tenant.acceptEmailInvite(inviteEmail, login);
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
        `${INVITE}=; Path=/; Max-Age=0`,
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
    let postBody: Record<string, string> = {};
    if (req.method === 'POST') {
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
    const sessionUser = sessionLogin(req, deps.sessionSecret);
    const login = sessionUser && !deps.tenant.isDeleted(sessionUser) ? sessionUser : null;
    if (!login) {
      // Remember where the visitor was headed (a pricing CTA deep-links to
      // /app/billing/checkout) so the GitHub button resumes there instead of
      // dumping a would-be buyer on the overview to hunt for the page again.
      const wanted = req.method === 'GET' ? safeAppPath(url.pathname + url.search) : null;
      html(res, 200, signinPage(deps, theme, url.searchParams.get('denied') ? 'denied' : 'signin', null, wanted));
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

    const isAdmin = deps.adminLogins.has(login.toLowerCase()) || deps.tenant.isAdmin(login);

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
    if (req.method === 'POST' && path === '/app/api/lane') {
      const body = postBody;
      const lane = body['defaultLane'] === 'codex' ? 'codex' : 'claude';
      deps.tenant.setDefaultLane(login, lane);
      deps.tenant.setCodexDefaults(login, (body['codexModel'] ?? '').trim() || null, (body['codexEffort'] ?? '').trim() || null);
      redirect(res, '/app/connections?lane=ok');
      return true;
    }
    if (path === '/app/api/account/delete' && req.method === 'POST') {
      const body = postBody;
      if ((body['confirm'] ?? '').trim().toLowerCase() !== login.toLowerCase()) {
        redirect(res, '/app/connections?err=confirm_login');
        return true;
      }
      deps.tenant.softDeleteAccount(login);
      deps.log?.(`[account] @${login} requested deletion; secrets cleared, purge scheduled`);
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
        const budget = body['budgetCents'];
        if (budget) patch['budgetCents'] = Number.parseInt(budget, 10) || 0;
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
    if (req.method === 'POST' && path === '/app/api/model') {
      const body = postBody;
      deps.tenant.setAccountModel(login, (body['model'] ?? '').trim() || null);
      redirect(res, '/app/repositories?model=ok');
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
      const patch: { monthlyCapCents?: number | null; perRunCapCents?: number | null } = {};
      const m = toCents(body['monthlyCap']); if (m !== undefined) patch.monthlyCapCents = m;
      const r = toCents(body['perRunCap']); if (r !== undefined) patch.perRunCapCents = r;
      deps.tenant.setBudget(login, patch);
      redirect(res, '/app/usage?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/alerts/dismiss') {
      const body = postBody;
      const id = (body['id'] ?? '').trim();
      if (id) await deps.alerts.dismiss(login, id); // account-scoped inside the store
      redirect(res, '/app/alerts');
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
    if (req.method === 'POST' && path === '/app/api/invite') {
      if (!isAdmin) return json(res, 403, { error: 'admin_only' }), true;
      const body = postBody;
      const email = (body['email'] ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        redirect(res, '/app/invitations?invite=bad&msg=' + encodeURIComponent('Enter a valid email.'));
        return true;
      }
      deps.tenant.createEmailInvite(email, login);
      const token = signCookie(email, deps.sessionSecret + ':invite');
      const inviteUrl = `${deps.publicUrl}/auth/github?invite=${encodeURIComponent(token)}`;
      const sent = deps.mailer.configured ? await deps.mailer.sendInvite(email, inviteUrl, login) : { ok: false, error: 'email_not_configured' };
      if (sent.ok) redirect(res, '/app/invitations?invite=sent&msg=' + encodeURIComponent(email));
      else redirect(res, '/app/invitations?invite=link&msg=' + encodeURIComponent(inviteUrl));
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/invite/revoke') {
      if (!isAdmin) return json(res, 403, { error: 'admin_only' }), true;
      const body = postBody;
      const em = body['email'];
      if (em) deps.tenant.revokeEmailInvite(em);
      redirect(res, '/app/invitations');
      return true;
    }

    // views
    let view: View = 'overview';
    let runId: string | null = null;
    if (path === '/app/runs') view = 'runs';
    else if (path.startsWith('/app/run/')) { view = 'run'; runId = decodeURIComponent(path.slice('/app/run/'.length)); }
    else if (path === '/app/repositories') view = 'repos';
    else if (path === '/app/connections') view = 'conn';
    else if (path === '/app/triggers') view = 'triggers';
    else if (path === '/app/usage') view = 'usage';
    else if (path === '/app/billing') view = 'billing';
    else if (path === '/app/alerts') view = 'alerts';
    else if (path === '/app/setup') view = 'setup';
    else if (path === '/app/invitations') view = 'invites';
    else if (path !== '/app') { redirect(res, '/app'); return true; }
    if (view === 'invites' && !isAdmin) { redirect(res, '/app'); return true; }

    html(res, 200, await renderConsole(view, { login, isAdmin, theme, deps, url, runId }));
    return true;
  }

  return false;
}

// ------------------------------- console render -------------------------------

interface Ctx {
  login: string;
  isAdmin: boolean;
  theme: 'dark' | 'light';
  deps: DashboardDeps;
  url: URL;
  runId: string | null;
}

export async function renderConsole(view: View, ctx: Ctx): Promise<string> {
  const { deps, login, isAdmin } = ctx;
  const snap = await deps.data.snapshot(login, isAdmin);
  const activeCount = snap.runs.filter((r) => isLive(r.status)).length;
  const unread = await deps.alerts.unreadCount(login).catch(() => 0);

  let body = '';
  if (view === 'run' && ctx.runId) {
    const detail = await deps.data.run(login, isAdmin, ctx.runId);
    body = detail ? viewRunDetail(detail) : `<a href="/app/runs" class="backlink">← Runs</a><div class="card"><div class="b">Run not found</div><p class="dim sm mt6">It may belong to another account, or it was a review, CI triage, or reply, which live on GitHub rather than here.</p></div>`;
  } else if (view === 'runs') body = viewRuns(snap, ctx.url);
  else if (view === 'repos') {
    const [inst, models] = await Promise.all([
      deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' })),
      deps.listModels().catch((): ModelInfo[] => []),
    ]);
    body = viewRepos(deps, login, ctx.url, snap, inst, models);
  } else if (view === 'conn') body = await viewConnections(deps, login, ctx.url);
  else if (view === 'triggers') body = viewTriggers(deps, login, ctx.url);
  else if (view === 'usage') body = viewUsage(snap, ctx.url);
  else if (view === 'billing') body = viewBilling(deps, login, ctx.url);
  else if (view === 'alerts') body = viewAlerts(await deps.alerts.list(login).catch(() => []), ctx.url);
  else if (view === 'invites') body = viewInvites(deps, ctx.url);
  else if (view === 'setup') {
    const inst = await deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewSetup(deps, login, snap, inst, ctx.url);
  } else {
    const inst = await deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewOverview(deps, login, snap, inst, ctx.url);
  }

  const titles: Record<View, [string, string]> = {
    overview: ['Overview', `${activeCount} active · ${humanCount(snap.runs.length, 'run')}`],
    runs: ['Runs', `${activeCount} active · ${humanCount(snap.runs.length, 'run')}`],
    run: ['Run detail', ''],
    repos: ['Repositories', humanCount(deps.tenant.listRepoSettingsForAccount(login).length, 'override')],
    conn: ['Connections', 'verified live'],
    triggers: ['Triggers', 'account defaults'],
    usage: ['Usage & budget', monthLabel()],
    billing: ['Plan & billing', planLabel(deps, login)],
    alerts: ['Alerts', ''],
    setup: ['Get started', 'first run in minutes'],
    invites: ['Invitations', humanCount(deps.tenant.listEmailInvites().length, 'invite')],
  };
  const [title, sub] = titles[view];
  return shell({ view, title, sub, ctx, activeCount, snap, body, unread });
}

function shell(o: { view: View; title: string; sub: string; ctx: Ctx; activeCount: number; snap: Snapshot; body: string; unread: number }): string {
  const { ctx, snap } = o;
  const { login, isAdmin, theme } = ctx;
  // "Get started" leads the nav until the account can actually run something:
  // a model, a runner, and at least one run. Cheap tenant reads only; the live
  // GitHub install check stays on the setup page itself.
  const setupOpen =
    (!ctx.deps.tenant.accountCredentialInfo(login) && !ctx.deps.tenant.accountCodexCredentialInfo(login)) ||
    !ctx.deps.tenant.accountFlyInfo(login) || snap.runs.length === 0;
  const spendPct = o.snap.monthlyCapCents > 0 ? Math.min(100, Math.round((o.snap.spendCents / o.snap.monthlyCapCents) * 100)) : 0;
  const nav = (v: View | 'run', href: string, label: string, icon: string, extra = '') => {
    const on = o.view === v || (v === 'runs' && o.view === 'run');
    return `<a href="${href}" class="navlink${on ? ' on' : ''}" aria-label="${label}"${on ? ' aria-current="page"' : ''}>${icon}<span>${label}</span>${extra}</a>`;
  };
  const recent = snap.runs.slice(0, 3);
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot · ${escapeHtml(o.title)}</title>${HEAD}</head><body>
<div class="app">
  <aside class="side">
    <div class="side-logo">${LOGO(26)}<span><b>quell</b><span class="q">bot</span></span></div>
    <nav class="nav">
      ${setupOpen ? nav('setup', '/app/setup', 'Get started', NAV.setup) : ''}
      ${nav('overview', '/app', 'Overview', NAV.overview)}
      ${nav('runs', '/app/runs', 'Runs', NAV.runs, o.activeCount ? `<span class="navbadge">${o.activeCount}</span>` : '')}
      ${nav('repos', '/app/repositories', 'Repositories', NAV.repos)}
      ${nav('usage', '/app/usage', 'Usage & budget', NAV.usage)}
      ${ctx.deps.billing ? nav('billing', '/app/billing', 'Plan & billing', NAV.billing) : ''}
      <div class="navdiv"></div>
      <div class="navsect">Settings</div>
      ${nav('conn', '/app/connections', 'Connections', NAV.conn)}
      ${nav('triggers', '/app/triggers', 'Triggers', NAV.triggers)}
      ${nav('alerts', '/app/alerts', 'Alerts', NAV.alerts, o.unread ? `<span class="navbadge">${o.unread}</span>` : '')}
      ${isAdmin ? nav('invites', '/app/invitations', 'Invitations', NAV.invites) : ''}
    </nav>
    <div class="side-foot">
      <div class="spendcard">
        <div class="spendtop"><span class="dim">This month</span><span class="mono">${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)}</span></div>
        ${snap.subsidized
          ? `<div class="faint sm mt4">subscription · not billed</div>`
          : `<div class="track"><span style="width:${spendPct}%" class="fill-accent"></span></div><div class="faint sm">${spendPct}% of ${money(snap.monthlyCapCents)} monthly cap</div>`}
      </div>
      <div class="acct">
        <div class="avatar">${escapeHtml(initials(login))}</div>
        <div class="acct-id"><div class="acct-login">@${escapeHtml(login)}</div><div class="faint sm">${isAdmin ? 'Admin' : 'Member'}</div></div>
        <a href="/auth/logout" class="faint sm signout">Sign out</a>
      </div>
      <div class="legalrow"><a href="https://quellbot.dev/privacy" target="_blank" rel="noopener">Privacy</a><span>·</span><a href="https://quellbot.dev/terms" target="_blank" rel="noopener">Terms</a><span>·</span><a href="https://quellbot.dev/refunds" target="_blank" rel="noopener">Refunds</a><span>·</span><a href="mailto:support@quellbot.dev">Support</a></div>
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1>${escapeHtml(o.title)}</h1>${o.sub ? `<span class="faint hsub">${escapeHtml(o.sub)}</span>` : ''}
      <div class="grow"></div>
      <button class="iconbtn" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${ICON.sun}</span><span class="ic-moon">${ICON.moon}</span></button>
      <button class="iconbtn" id="bell" onclick="qbBell()" title="Recent activity"><span class="belldot"></span>${ICON.bell}</button>
      <a class="topdoc" href="https://quellbot.dev" target="_blank" rel="noopener">Docs ↗</a>
    </header>
    <div class="notifpop" id="notifpop" hidden>
      <div class="notifhead"><span>Recent activity</span><a href="/app/runs" class="faint sm">All runs</a></div>
      ${recent.length ? recent.map((r) => `<a href="${r.url ? escapeAttr(r.url) : `/app/run/${encodeURIComponent(r.id)}`}"${r.url ? ' target="_blank" rel="noopener"' : ''} class="notifrow"><span class="dot" style="background:${toneVar(statusTone(r.status))}"></span><div><div class="notiftitle">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</div><div class="faint sm mono">${escapeHtml(r.repo)}#${r.issue} · ${rel(r.createdAt)}</div></div></a>`).join('') : `<div class="notifrow faint sm">No activity yet.</div>`}
    </div>
    <main>${o.body}</main>
  </div>
</div>
<script>
function qbBell(){var p=document.getElementById('notifpop');if(p)p.hidden=!p.hidden;}
document.addEventListener('click',function(e){var p=document.getElementById('notifpop'),b=document.getElementById('bell');if(p&&!p.hidden&&!p.contains(e.target)&&b&&!b.contains(e.target))p.hidden=true;});
function qbCopy(id,btn){var el=document.getElementById(id);if(!el)return;var t=el.textContent||'';
  var done=function(){var o=btn.textContent;btn.textContent='Copied';setTimeout(function(){btn.textContent=o;},1400);};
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
</body></html>`;
}

// ------------------------------- views -------------------------------

function viewOverview(deps: DashboardDeps, login: string, snap: Snapshot, inst: InstallStatus, url: URL): string {
  const cred = deps.tenant.accountCredentialInfo(login) ?? deps.tenant.accountCodexCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const missing: string[] = [];
  // Installing the App is a separate GitHub flow from OAuth sign-in; without it
  // no repos are connected and nothing ever runs, so surface it first.
  if (!inst.installed) missing.push('install the GitHub App');
  if (!cred) missing.push('connect a model credential');
  if (!fly) missing.push('connect a Fly.io runner');
  const missingText = missing.length === 2 ? missing.join(' and ') : missing.join(', ');
  const setup = missing.length
    ? `<div class="setupbar">
        <div class="setup-ico">${ICON.spark}</div>
        <div class="grow"><div class="setup-t">Finish setting up quellbot</div><div class="dim sm">${missing.length} step${missing.length === 1 ? '' : 's'} left: ${missingText}.</div></div>
        <a class="btn btnp" href="/app/setup">Open setup</a>
      </div>` : '';
  return `${planGateBanner(deps, login, inst)}${setup}${viewStream(snap, url)}`;
}

function viewRuns(snap: Snapshot, url: URL): string {
  return viewStream(snap, url);
}

/** The run stream: every card is one thing quellbot produced. */
function viewStream(snap: Snapshot, url: URL): string {
  const filter = url.searchParams.get('filter') ?? 'all';
  const isFix = (r: RunRow) => !r.kind || r.kind === 'hotfix';
  const blocked = (r: RunRow) => r.status === 'policy_blocked' || r.status === 'budget_exceeded' || r.status === 'crashed' || r.status === 'credential_invalid' || r.status === 'rate_limited';
  const FILTERS: Array<[string, string, (r: RunRow) => boolean]> = [
    ['all', 'All', () => true],
    ['active', 'Active', (r) => isLive(r.status)],
    ['fixes', 'Fixes', isFix],
    ['reviews', 'Reviews', (r) => r.kind === 'review'],
    ['ci', 'CI triage', (r) => r.kind === 'ci_triage'],
    ['replies', 'Replies', (r) => r.kind === 'reply'],
    ['blocked', 'Blocked', blocked],
  ];
  const pick = FILTERS.find(([id]) => id === filter) ?? FILTERS[0]!;
  const rows = snap.runs.filter(pick[2]);
  const chips = FILTERS.map(([id, label, fn]) => {
    const n = snap.runs.filter(fn).length;
    if (id !== 'all' && n === 0 && filter !== id) return '';
    return `<a href="/app/runs${id === 'all' ? '' : '?filter=' + id}" class="chip${filter === id ? ' on' : ''}">${label}${n ? ` <span class="mono sm faint">${n}</span>` : ''}</a>`;
  }).join('');

  // Group by day so the stream reads as a log, not a table.
  const now = Date.now();
  // Calendar days (UTC), not elapsed 24h windows: a run at 23:30 yesterday is
  // "Yesterday" at 00:30 today.
  const utcDay = (ms: number) => { const x = new Date(ms); return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()); };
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
  const body = rows.length
    ? groups.map(([day, list]) => `<div class="dayk kick">${day}</div>${list.map((r) => streamCard(r, snap)).join('')}`).join('')
    : `<div class="card"><div class="empty"><div class="b sm2">${snap.runs.length ? 'Nothing matches this filter' : 'Nothing yet'}</div><div class="dim sm mt4">${snap.runs.length ? 'Try another filter.' : 'Trigger an issue in an installed repository, or mention quellbot on a pull request. Every run lands here as it happens.'}</div></div></div>`;
  return `<div class="chips">${chips}</div><div class="stream">${body}</div>`;
}

function streamCard(r: RunRow, snap: Snapshot): string {
  const fix = !r.kind || r.kind === 'hotfix';
  const href = r.url ? escapeAttr(r.url) : `/app/run/${encodeURIComponent(r.id)}`;
  const ext = r.url ? ' target="_blank" rel="noopener"' : '';
  const kind = ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply', hotfix: 'Hotfix' } as Record<string, string>)[r.kind ?? ''] ?? 'Fix';
  const ref = r.issue ? `${escapeHtml(r.repo)}#${r.issue}` : escapeHtml(r.repo);
  const title = escapeHtml(r.title || 'Run ' + r.id.slice(0, 8));
  const live = isLive(r.status);
  let mid = '';
  let foot = '';
  if (fix) {
    mid = stageStrip(r.status);
    const cap = snap.perRunCapCents > 0 && !snap.subsidized ? ` <span class="faint">of ${money(snap.perRunCapCents)}</span>` : '';
    const tail = r.prNumber
      ? `<span class="acc">Pull request #${r.prNumber} ↗</span>`
      : live ? `<span class="faint">${r.subPhase ? escapeHtml(r.subPhase) : 'alive'} ${dur(r.createdAt, null)}</span>`
      : statusTone(r.status) === 'bad' ? `<span class="bad">${escapeHtml(statusMeta(r.status).label)}</span>` : '';
    foot = `<span class="dim">${escapeHtml(r.model.replace('claude-', ''))}</span><span class="dim">${money(r.costCents)}${cap}</span>${r.finishedAt ? `<span class="dim">${dur(r.createdAt, r.finishedAt)}</span>` : ''}<span class="grow"></span>${tail}`;
  } else {
    const where = r.kind === 'review' ? 'posted as a PR review · advisory' : r.kind === 'ci_triage' ? 'comment on the failing check' : r.kind === 'reply' ? 'reply on the thread' : '';
    foot = `<span class="dim">${where}</span>${r.costCents ? `<span class="dim">${money(r.costCents)}</span>` : ''}<span class="grow"></span>${r.url ? '<span class="acc">Open on GitHub ↗</span>' : ''}`;
  }
  return `<a href="${href}"${ext} class="card scard${live ? ' live' : ''}">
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

function viewRunDetail(r: RunDetail): string {
  const events = r.events.slice(-40);
  const pct = r.budgetCents > 0 ? Math.min(100, Math.round((r.costCents / r.budgetCents) * 100)) : 0;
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
  return `
  <a href="/app/runs" class="backlink">← Runs</a>
  <div class="detailhead">
    <div class="grow min0">
      <div class="row-c gap10">${pill(r.status)}<span class="kick accent">${kind}</span><span class="mono sm faint">${escapeHtml(r.id.slice(0, 14))}</span></div>
      <h2 class="detail-title">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</h2>
      <div class="mono sm dim">${escapeHtml(r.repo)}${r.issue ? '#' + r.issue : ''} · started ${rel(r.createdAt)} · ${when} · ${escapeHtml(r.model.replace('claude-', ''))}</div>
    </div>
    ${r.prNumber ? `<a class="btn btnp" href="https://github.com/${escapeAttr(r.repo)}/pull/${r.prNumber}" target="_blank" rel="noopener">${ICON.gh} Pull request #${r.prNumber}</a>` : ''}
  </div>
  <div class="detailgrid">
    <div class="detailcol">
      <div class="card">${stageStrip(r.status)}</div>
      <div class="card fill">
        <div class="row-c mb14"><span class="cardtitle">Timeline</span><span class="grow"></span><span class="mono xs faint">what left the sandbox, nothing else</span></div>
        <div class="log">${log}</div>
      </div>
      ${summary ? `<div class="card"><div class="cardtitle mb10">What quellbot wrote in the PR</div><div class="dim sm lh">${escapeHtml(summary)}</div></div>` : ''}
    </div>
    <div class="detailcol">
      <div class="card">
        <div class="kick">Cost</div>
        <div class="bignum mt8">${money(r.costCents)}<span class="dim sm nrm"> ${r.subsidized ? 'subscription' : `of ${money(r.budgetCents)} run cap`}</span></div>
        ${r.subsidized ? '' : `<div class="track mt10"><span style="width:${pct}%" class="fill-accent"></span></div>`}
        <div class="kv mt13"><span class="dim">Model</span><span class="mono">${escapeHtml(r.model.replace('claude-', ''))}</span></div>
        ${r.infraUsd ? `<div class="kv mt7"><span class="dim">Fly infra</span><span class="mono">${usd(r.infraUsd)} <span class="faint">est</span></span></div>` : ''}
        <div class="kv mt7"><span class="dim">Branch</span><span class="mono">${escapeHtml(r.branchName || '-')}</span></div>
        <div class="kv mt7"><span class="dim">Base</span><span class="mono">${escapeHtml(r.baseBranch || '-')}</span></div>
      </div>
      <div class="card">
        <div class="row-c mb8"><span class="cardtitle">Policy gate</span><span class="grow"></span>${gatePill}</div>
        <div class="dim sm mb8">Deterministic checks on the diff, before any push.</div>
        ${(pv.reasons ?? []).length ? (pv.reasons ?? []).slice(0, 6).map((x) => checkRow(x, '', 'bad')).join('') : gateOk ? checkRow('No default-branch, workflow, or hard-denied path edits', '', 'ok') + checkRow('Diff within the configured limits', '', 'ok') : checkRow('Runs once the agent returns a diff', '', 'dim')}
      </div>
      ${files.length ? `<div class="card fill"><div class="row-c mb12"><span class="cardtitle">Changed files</span><span class="grow"></span><span class="mono xs faint">${files.length}</span></div><div class="filelist">${files.map((f) => `<span class="mono sm">${escapeHtml(f)}</span>`).join('')}</div></div>` : ''}
    </div>
  </div>`;
}
function checkRow(name: string, val: string, tone: string): string {
  const glyph = tone === 'ok' ? '✓' : tone === 'bad' ? '!' : '';
  return `<div class="checkrow"><span class="checkg ${tone}">${glyph}</span><span class="grow sm2">${escapeHtml(name)}</span>${val ? `<span class="mono sm faint">${escapeHtml(val)}</span>` : ''}</div>`;
}

function viewRepos(deps: DashboardDeps, login: string, url: URL, snap: Snapshot, inst: InstallStatus, models: ModelInfo[]): string {
  const gateBanner = planGateBanner(deps, login, inst);
  const overrides = deps.tenant.listRepoSettingsForAccount(login);
  const names = new Set<string>();
  (inst.repos ?? []).forEach((n) => names.add(n));
  overrides.forEach((o) => names.add(o.repo));
  const list = [...names];
  const curModel = deps.tenant.getAccountModel(login) ?? '';
  const accountLane = deps.tenant.getAccount(login)?.defaultLane === 'codex' ? 'codex' : 'claude';
  // A repo cannot be pointed at a lane the account has not connected.
  const repoLanes = deps.laneStatus(login);
  const optsFrom = (choices: ModelInfo[]) => (selected: string, inheritLabel: string) =>
    `<option value=""${selected ? '' : ' selected'}>${inheritLabel}</option>` +
    choices.map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`).join('');
  const modelOpts = optsFrom(models);
  // The codex lane has its own catalog, so a repo pinned to codex is offered
  // codex models and never a Claude id it would choke on.
  const codexModelOpts = optsFrom(laneStaticModels('codex').filter((m) => m.id));
  const defaultCard = `<div class="card">
    <div class="row-c gap10"><div class="cardtitle">Default model</div><span class="dim sm ml-a">applies to all your repos</span></div>
    <p class="dim sm mt4 mw62">The model quellbot runs unless a repository overrides it. This list is fetched live from Anthropic and cached, so new models show up on their own.</p>
    <form method="POST" action="/app/api/model" class="modelform mt14"><select name="model" class="grow">${modelOpts(curModel, 'Platform default')}</select><button class="btn btnp" type="submit">Save</button></form>
  </div>`;

  const settingsMap: Record<string, { model: string; codexModel: string; budgetCents: string; slugs: string; autoBuild: string; env: string; lane: string; effort: string; enabled: boolean }> = {};
  const rows = list.map((name) => {
    const s = deps.tenant.getRepoSettings(name);
    const rr = snap.runs.filter((r) => r.repo.toLowerCase() === name.toLowerCase());
    const prs = rr.filter((r) => r.prNumber).length;
    const spend = rr.reduce((a, r) => a + r.costCents, 0);
    const custom = Boolean(s.modelTier || s.budgetCents || s.trigger || s.credential || s.fly || s.env || s.model);
    const enabled = s.enabled !== false;
    settingsMap[name] = {
      model: s.model ?? '', budgetCents: s.budgetCents != null ? String(s.budgetCents) : '',
      slugs: (s.trigger?.slugs ?? []).join('\n'),
      autoBuild: s.autoBuild === undefined ? '' : s.autoBuild ? 'on' : 'off',
      env: s.env ? Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join('\n') : '',
      codexModel: s.codexModel ?? '',
      lane: s.lane ?? '', effort: s.effort ?? '', enabled,
    };
    const tags: string[] = [];
    // Tag the lane and the model that lane will actually use, so the row never
    // advertises a model the repo would not run.
    const rowLane = s.lane ?? accountLane;
    if (s.lane) tags.push(s.lane);
    const laneModel = rowLane === 'codex' ? s.codexModel : s.model;
    if (laneModel) tags.push(laneModel.replace('claude-', '')); else if (rowLane !== 'codex' && s.modelTier) tags.push(s.modelTier);
    if (s.budgetCents) tags.push(`${s.budgetCents}¢/run`);
    if (s.trigger?.slugs?.length) tags.push(`slugs:${s.trigger.slugs.join(' ')}`);
    if (s.autoBuild !== undefined) tags.push(s.autoBuild ? 'auto-build' : 'approve-first');
    if (s.credential) tags.push('repo-token');
    if (s.fly) tags.push('own-fly');
    if (!tags.length) tags.push('inherits defaults');
    const pillCls = enabled ? (custom ? 'ok' : 'dim') : 'bad';
    const pillTxt = enabled ? (custom ? 'Custom' : 'Default') : 'Off';
    const stat = rr.length ? `${rr.length} run${rr.length === 1 ? '' : 's'} · ${prs} PR${prs === 1 ? '' : 's'} · ${money(spend)}` : 'no runs yet';
    return `<div class="repolistrow${enabled ? '' : ' off'}" data-name="${escapeAttr(name.toLowerCase())}" data-repo="${escapeAttr(name)}" data-custom="${custom ? '1' : '0'}">
      <input type="checkbox" class="repocheck" aria-label="Select ${escapeAttr(name)}">
      <span class="repoico">${ICON.repoSm}</span>
      <div class="grow min0">
        <div class="row-c gap8"><span class="mono b repo-name">${escapeHtml(name)}</span></div>
        <div class="rltags dim sm mt3">${tags.map((t) => escapeHtml(t)).join(' · ')}</div>
      </div>
      <span class="pill ${pillCls} rlpill"><span class="dot"></span>${pillTxt}</span>
      <span class="dim sm rlstat">${stat}</span>
      <span class="rlactions row-c gap12">
        <button type="button" class="linkbtn dim sm rtoggle" data-enabled="${enabled ? 'true' : 'false'}">${enabled ? 'Disable' : 'Enable'}</button>
        <button type="button" class="linkbtn dim sm rconfigure">Configure</button>
      </span>
    </div>`;
  }).join('');

  const cardsBlock = list.length
    ? `<div class="card p0 repolist" id="repolist">${rows}</div>`
    : inst.installed === false
      ? `<div class="card"><div class="conn-head" style="padding:0"><div class="ico">${ICON.gh}</div><div class="grow min0"><div class="cardtitle">No repositories yet</div><p class="dim sm mt3">${escapeHtml(inst.detail || 'Install the quellbot App on your repositories to see them here.')}</p><p class="faint sm mt3">quellbot currently binds to the account you sign in as; team/org installs are not yet reflected here.</p></div><a class="btn btnp" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">Install on GitHub ↗</a></div></div>`
      : '';

  const toolbar = list.length
    ? `<div class="card"><div class="row-c gap10"><div class="cardtitle">Your repositories</div><span class="dim sm ml6">recently active first</span><span id="repoinfo" class="dim sm ml-a"></span></div>
      <div class="row-c gap10 mt12"><input id="reposearch" placeholder="Filter by name…" autocomplete="off" style="flex:1;min-width:0;padding:10px 12px;border:1px solid var(--line2);background:var(--panel2);border-radius:9px;color:var(--ink);font:inherit"><button id="selectall" class="btn btns" type="button">Select all</button><button id="addrepo" class="btn btnp" type="button">Add repository</button></div></div>`
    : `<div class="row-c mb14"><div class="cardtitle">Repositories</div><span class="ml-a"></span><button id="addrepo" class="btn btnp" type="button">Add repository</button></div>`;

  const bulkbar = `<div class="bulkbar" id="bulkbar" hidden><span id="bulkcount">0 selected</span><div class="ml-a row-c gap10"><button class="btn btns" id="bulkenable" type="button">Enable</button><button class="btn btns" id="bulkdisable" type="button">Disable</button><button class="linkbtn dim sm" id="bulkclear" type="button">Clear</button></div></div>`;

  const modal = `<div class="modal-backdrop" id="repomodal" hidden>
    <div class="modal">
      <div class="modal-head"><span id="modaltitle" class="cardtitle-lg">Configure repository</span><button type="button" class="modal-x" id="modalclose" aria-label="Close">&times;</button></div>
      <p class="dim sm mt4">Override the model, budget, or trigger words for one repo. Blank fields inherit your account defaults.</p>
      <form id="repoform">
        <div class="field mt16"><label>Repository <span class="faint">(owner/repo)</span></label><input name="repo" id="f_repo" placeholder="acme/api" required></div>
        <div class="row3 mt14">
          <div class="field"><label>Lane</label><select name="lane" id="f_lane"><option value="">Inherit account default</option><option value="claude"${repoLanes.claude ? '' : ' disabled'}>Claude${repoLanes.claude ? '' : ' - not connected'}</option><option value="codex"${repoLanes.codex ? '' : ' disabled'}>Codex${repoLanes.codex ? '' : ' - not connected'}</option></select></div>
          <div class="field" id="fw_model"><label>Model <span class="faint">(Claude)</span></label><select name="model" id="f_model">${modelOpts('', 'Inherit account default')}</select></div>
          <div class="field" id="fw_codexmodel" hidden><label>Model <span class="faint">(Codex)</span></label><select name="codexModel" id="f_codexmodel">${codexModelOpts('', 'Inherit account default')}</select></div>
          <div class="field" id="fw_effort" hidden><label>Codex effort</label><select name="effort" id="f_effort"><option value="">Inherit</option>${laneEfforts('codex').map((e) => `<option value="${e}">${e}</option>`).join('')}</select></div>
        </div>
        <div class="field mt14"><label>Per-run budget <span class="faint">(cents)</span></label><input name="budgetCents" id="f_budget" type="number" placeholder="inherit" class="mono"></div>
        <div class="field mt14"><label>Extra run env <span class="faint">(KEY=value per line)</span></label><input name="env" id="f_env" placeholder="NODE_ENV=test" class="mono"></div>
        <div class="sectlabel mt18">Issues</div>
        <div class="row2">
          <div class="field"><label>Opening slugs <span class="faint">(one per line, blank inherits)</span></label><textarea name="triggerSlugs" id="f_slugs" rows="3" placeholder="quell:" class="mono"></textarea></div>
          <div class="field"><label>Auto-build</label><select name="autoBuild" id="f_autobuild"><option value="">Inherit account default</option><option value="on">Yes, build after planning</option><option value="off">No, wait for /build</option></select></div>
        </div>
        <div class="formactions mt20"><button class="btn btnp" type="submit" id="modalsave">Save</button><button type="button" class="btn btns" id="modalcancel">Cancel</button></div>
      </form>
    </div>
  </div>`;
  const reposScript = `<script>window.__accountLane=${JSON.stringify(accountLane)};window.__repoSettings=${JSON.stringify(settingsMap).split('<').join('\\u003c')};
(function(){
  var S=window.__repoSettings||{}, listEl=document.getElementById('repolist');
  document.addEventListener('change',function(e){if(e.target&&e.target.id==='f_lane')laneFields();});
  var search=document.getElementById('reposearch'), info=document.getElementById('repoinfo');
  var modal=document.getElementById('repomodal'), bulkbar=document.getElementById('bulkbar'), bulkcount=document.getElementById('bulkcount');
  var rows=listEl?[].slice.call(listEl.querySelectorAll('.repolistrow')):[];
  var pager=document.getElementById('repopager'),pgprev=document.getElementById('pgprev'),pgnext=document.getElementById('pgnext'),pgrange=document.getElementById('pgrange');
  var PS=20,page=0,filtered=rows.slice();
  function post(u,d){var b=Object.keys(d).map(function(k){return encodeURIComponent(k)+'='+encodeURIComponent(d[k]);}).join('&');return fetch(u,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','X-Requested-With':'fetch'},body:b});}
  function visible(){return rows.filter(function(r){return r.style.display!=='none';});}
  function render(){
    var pages=Math.max(1,Math.ceil(filtered.length/PS));if(page>=pages)page=pages-1;if(page<0)page=0;
    var start=page*PS,end=Math.min(start+PS,filtered.length),set={};
    filtered.slice(start,end).forEach(function(r){set[r.getAttribute('data-repo')]=1;});
    rows.forEach(function(r){r.style.display=set[r.getAttribute('data-repo')]?'':'none';});
    if(info)info.textContent=filtered.length+(filtered.length===1?' repository':' repositories');
    if(pager){var many=filtered.length>PS;pager.hidden=!many;if(many){pgrange.textContent=(filtered.length?start+1:0)+'\\u2013'+end+' of '+filtered.length;pgprev.disabled=page<=0;pgnext.disabled=page>=pages-1;}}
  }
  function applyFilter(){var q=(search&&search.value||'').toLowerCase().trim();filtered=rows.filter(function(r){return !q||(r.getAttribute('data-name')||'').indexOf(q)>=0;});page=0;render();}
  if(pgprev)pgprev.addEventListener('click',function(){page--;render();});
  if(pgnext)pgnext.addEventListener('click',function(){page++;render();});
  function selected(){return rows.filter(function(r){var c=r.querySelector('.repocheck');return c&&c.checked;});}
  function updateBulk(){if(!bulkbar)return;var s=selected();if(s.length){bulkbar.hidden=false;bulkcount.textContent=s.length+' selected';}else bulkbar.hidden=true;}
  function setRowEnabled(row,en){row.classList.toggle('off',!en);var b=row.querySelector('.rtoggle');b.textContent=en?'Disable':'Enable';b.setAttribute('data-enabled',en?'true':'false');var p=row.querySelector('.rlpill');if(p){var c=row.getAttribute('data-custom')==='1';p.className='pill rlpill '+(en?(c?'ok':'dim'):'bad');p.innerHTML='<span class="dot"></span>'+(en?(c?'Custom':'Default'):'Off');}}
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
  function setv(id,v){var el=document.getElementById(id);if(el)el.value=v||'';}
  function laneFields(){var lane=(document.getElementById('f_lane')||{}).value||(window.__accountLane||'claude');var codex=lane==='codex';
    var show=function(id,on){var el=document.getElementById(id);if(el)el.hidden=!on;};
    // Only the active lane's model is shown, so a Claude id can never be saved
    // against a codex repo (or the reverse).
    show('fw_model',!codex);show('fw_codexmodel',codex);show('fw_effort',codex);}
  function openModal(repo){var s=S[repo]||{};setv('f_repo',repo);var fr=document.getElementById('f_repo');fr.readOnly=!!repo;setv('f_model',s.model);setv('f_codexmodel',s.codexModel);setv('f_budget',s.budgetCents);setv('f_env',s.env);setv('f_slugs',s.slugs);setv('f_autobuild',s.autoBuild);setv('f_lane',s.lane);setv('f_effort',s.effort);laneFields();document.getElementById('modaltitle').textContent=repo?'Configure '+repo:'Add a repository';modal.hidden=false;}
  function closeModal(){modal.hidden=true;}
  var mc=document.getElementById('modalclose'),mx=document.getElementById('modalcancel'),ar=document.getElementById('addrepo');
  if(mc)mc.addEventListener('click',closeModal);if(mx)mx.addEventListener('click',closeModal);
  if(modal)modal.addEventListener('click',function(e){if(e.target===modal)closeModal();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&modal&&!modal.hidden)closeModal();});
  if(ar)ar.addEventListener('click',function(){openModal('');});
  var form=document.getElementById('repoform');
  if(form)form.addEventListener('submit',function(e){e.preventDefault();var d={};['repo','model','codexModel','lane','effort','budgetCents','env','triggerSlugs','autoBuild'].forEach(function(k){var el=form.querySelector('[name='+k+']');if(el)d[k]=el.value;});if((d.repo||'').indexOf('/')<0){document.getElementById('f_repo').focus();return;}var sv=document.getElementById('modalsave');sv.disabled=true;sv.textContent='Saving\\u2026';post('/app/api/repo',d).then(function(r){if(r.ok)location.reload();else{sv.disabled=false;sv.textContent='Save';}}).catch(function(){sv.disabled=false;sv.textContent='Save';});});
  applyFilter();
})();
</script>`;

  return `
  ${flash(url)}
  ${gateBanner}
  <style>
#repolist.repolist{max-height:52vh;overflow-y:auto;overflow-x:hidden}
.repolistrow{display:flex;align-items:center;gap:12px;padding:13px 16px;border-bottom:1px solid var(--line);transition:background .14s ease}
.repolistrow:last-child{border-bottom:0}
.repolistrow:hover{background:var(--panel2)}
.repolistrow .repoico{color:var(--faint);flex:none;display:flex}
.repolistrow .repo-name{font-size:13.5px;letter-spacing:-.01em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.repolistrow .rltags{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.repolistrow .rlpill{flex:none}
.repolistrow .rlstat{flex:none;font-variant-numeric:tabular-nums}
.repolistrow .rlactions{flex:none}
.repopager{display:flex;align-items:center;justify-content:flex-end;gap:14px;margin-top:12px;font-size:13px}
.repopager[hidden]{display:none}
.repopager .pgbtn{background:var(--panel2);border:1px solid var(--line2);border-radius:8px;color:var(--ink);cursor:pointer;font:inherit;padding:6px 12px}
.repopager .pgbtn:disabled{opacity:.4;cursor:default}
.repopager .pgrange{color:var(--dim);font-variant-numeric:tabular-nums}
.repolistrow.off{opacity:.55}
.repolistrow.off .repo-name{text-decoration:line-through}
.repocheck{flex:none;width:15px;height:15px;accent-color:var(--accent);cursor:pointer}
.linkbtn{background:none;border:0;cursor:pointer;font:inherit;padding:0}
.linkbtn:hover{color:var(--ink)}
.bulkbar{position:sticky;bottom:12px;z-index:5;display:flex;align-items:center;gap:12px;padding:12px 16px;margin-top:12px;background:var(--panel);border:1px solid var(--accent-line);border-radius:12px;box-shadow:var(--shadow)}
.bulkbar[hidden]{display:none}
.bulkbar>span{font-weight:600;font-size:13.5px}
.modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;z-index:60;padding:8vh 20px 20px}
.modal-backdrop[hidden]{display:none}
.modal{background:var(--panel);border:1px solid var(--line2);border-radius:16px;padding:24px 26px;width:100%;max-width:620px;max-height:84vh;overflow-y:auto;box-shadow:0 30px 80px -30px rgba(0,0,0,.8)}
.modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px}
.modal-x{background:none;border:0;color:var(--dim);font-size:26px;line-height:1;cursor:pointer;padding:0 4px}
.modal-x:hover{color:var(--ink)}
.ml6{margin-left:6px}
.roval{padding:11px 13px;border:1px dashed var(--line2);border-radius:9px;background:transparent;color:var(--faint)}
@media(max-width:720px){.repolistrow .rltags,.repolistrow .rlstat{display:none}}
</style>
  <div class="col">
  ${defaultCard}
  ${toolbar}
  ${cardsBlock}
  ${list.length ? '<div class="repopager" id="repopager" hidden><button type="button" class="pgbtn" id="pgprev">← Prev</button><span class="pgrange" id="pgrange"></span><button type="button" class="pgbtn" id="pgnext">Next →</button></div>' : ''}
  ${bulkbar}
  ${modal}
  ${reposScript}
  </div>`;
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
  const codexEffort = acct?.codexEffort ?? 'medium';
  // "Codex default" plus the account's live OpenAI catalog (empty for a ChatGPT
  // token). No hardcoded model ids. Include the saved id if a live fetch missed it.
  const liveCodex = await deps.listCodexModels(login).catch((): ModelInfo[] => []);
  const codexChoices = [...laneStaticModels('codex')];
  // Append the live catalog (API-key accounts only), skipping ids the curated
  // list already names so the dropdown has no duplicates.
  for (const m of liveCodex) if (!codexChoices.some((c) => c.id === m.id)) codexChoices.push(m);
  if (codexModel && !codexChoices.some((m) => m.id === codexModel)) codexChoices.push({ id: codexModel, name: `${codexModel} (saved)` });
  const codexModelOpts = codexChoices.map((m) => `<option value="${escapeAttr(m.id)}"${codexModel === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`).join('');
  const codexEffortOpts = laneEfforts('codex').map((e) => `<option value="${e}"${codexEffort === e ? ' selected' : ''}>${e}</option>`).join('');
  const lanes = deps.laneStatus(login);
  // A lane with no credential cannot run, so it is not selectable. The one
  // already saved stays selectable so we never silently rewrite the config.
  const laneOpt = (v: 'claude' | 'codex', label: string) => {
    const ready = lanes[v] || defaultLane === v;
    return `<option value="${v}"${defaultLane === v ? ' selected' : ''}${ready ? '' : ' disabled'}>${label}${lanes[v] ? '' : ' - not connected'}</option>`;
  };
  // Infra card (where fixes run). Rendered after the two model-lane cards so the
  // brains (Claude, Codex) sit together and the machine that runs them follows.
  const flyCard = `
    <div class="card p0">
      <div class="conn-head"><div class="ico">${ICON.fly}</div><div class="grow min0"><div class="cardtitle">Fly.io <span class="warn nrm sm">· required</span></div><p class="dim sm mt3">Fixes run in your own ephemeral Fly Machines. Just paste your Fly API token - the sandbox app and image default automatically (override under Advanced).</p></div>
        <span class="pill ${fly ? 'ok' : 'warn'}" id="fly-pill"><span class="dot"></span>${fly ? 'Connected' : 'Required'}</span></div>
      <div class="cardpad bt">
        <p class="sm">Run one command on a machine signed in to flyctl. It reads your token and connects this account.</p>
        ${connectCode ? `
          <p class="mt10"><code id="fly-cmd">npx quellbot-connect fly ${escapeHtml(connectCode)}</code>
             <button class="btn btns ml8" type="button" onclick="qbCopy('fly-cmd',this)">Copy</button></p>
          <p class="faint sm mt6">Valid for 10 minutes.</p>
        ` : `<div class="formactions mt14"><form method="POST" action="/app/api/connect-code"><button class="btn btnp" type="submit">${fly ? 'Reconnect Fly.io' : 'Connect Fly.io'}</button></form></div>`}

        <details class="mt18"><summary>Paste a token instead</summary>
        <form method="POST" action="/app/api/fly" class="mt10">
          <label>Fly API token</label><input name="apiToken" id="fly-token" type="password" placeholder="fm2_…" autocomplete="off" class="mono">
          <details class="mt14"><summary>Advanced - sandbox app &amp; image (optional)</summary>
            <div class="row2 mt12">
              <div class="field"><label>Sandbox app</label><input name="app" id="fly-app" placeholder="${escapeAttr(deps.flyDefaults.app || 'quellbot-sandbox')}" value="${fly ? escapeAttr(fly.app) : ''}" class="mono"></div>
              <div class="field"><label>Image ref</label><input name="image" placeholder="uses deployment default" class="mono"></div>
            </div>
            <p class="faint sm mt6">Leave blank to use the deployment defaults.</p>
          </details>
          <div class="formactions mt18"><button class="btn btnp" type="submit">Verify &amp; save</button><button class="btn btns" type="button" onclick="qbTest('fly')">Test connection</button>${fly ? '<button class="btn btnd ml-a" type="submit" name="apiToken" value="" onclick="return confirm(&quot;Disconnect the Fly runner? Runs stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
        </form>
        </details>
        <p class="testline mt10" id="fly-line">${fly ? `Connected - app ${escapeHtml(fly.app)}, token ${escapeHtml(fly.lastFour)}` : ''}</p>
      </div>
    </div>`;
  return `
  ${flash(url)}
  <div class="col">
    <div class="card p0">
      <div class="conn-head"><div class="ico">${ICON.gh}</div><div class="grow min0"><div class="cardtitle">GitHub</div><p class="dim sm mt3">Install the quellbot App on the repositories it should fix.</p></div>
        <span class="pill testing" id="github-pill"><span class="dot"></span>Checking…</span></div>
      <div class="conn-foot"><a class="btn btns" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">Manage on GitHub ↗</a><span class="testline" id="github-line">Checking your installations…</span></div>
    </div>

    <div class="card p0">
      <div class="conn-head"><div class="ico accent">${ICON.claude}</div><div class="grow min0"><div class="cardtitle">Claude</div><p class="dim sm mt3">The agent that reads the issue and writes the fix.</p></div>
        <span class="pill ${cred ? 'ok' : ''}" id="claude-pill"><span class="dot"></span>${cred ? 'Connected' : 'Not connected'}</span></div>
      <div class="cardpad bt">
        ${cred ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(cred.kind)}</span><span class="mono sm dim">••••${escapeHtml(cred.lastFour.replace(/^…/, ''))}</span><span class="ml-a dim sm">${cred.kind === 'claude_oauth_token' ? 'Subscription · flat rate' : 'API key · metered'}</span></div>` : ''}

        <p class="sm">Run one command on the machine where you use Claude Code. It runs <code>claude setup-token</code> for you, you approve in the browser, and the token is connected automatically.</p>
        ${connectCode ? `
          <p class="mt10"><code id="cl-cmd">npx quellbot-connect claude ${escapeHtml(connectCode)}</code>
             <button class="btn btns ml8" type="button" onclick="qbCopy('cl-cmd',this)">Copy</button></p>
          <p class="faint sm mt6">Valid for 10 minutes.</p>
        ` : `<div class="formactions mt14"><form method="POST" action="/app/api/connect-code"><button class="btn btnp" type="submit">${cred ? 'Reconnect Claude' : 'Connect Claude'}</button></form></div>`}
        <p class="testline mt10" id="claude-line"></p>

        <details class="mt18"><summary>Paste a token or API key instead</summary>
          <p class="faint sm mt10">Run <code>claude setup-token</code> and paste the <code>sk-ant-oat01-…</code> value, or paste an Anthropic API key. Stored encrypted; handed only to the ephemeral machine in your own Fly account, for the length of a run.</p>
          <form method="POST" action="/app/api/credential" class="mt10">
            <div class="row-cred">
              <div class="field"><label>Credential type</label><select name="kind" id="claude-kind"><option value="claude_oauth_token">Claude subscription token</option><option value="anthropic_api_key">Anthropic API key</option></select></div>
              <div class="field"><label>${cred ? 'Replace token or key' : 'Token or key'}</label><input name="secret" id="claude-secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off" class="mono"></div>
            </div>
            <div class="formactions mt14">
              <button class="btn btnp" type="submit">Verify &amp; save</button>
              <button class="btn btns" type="button" onclick="qbTest('claude')">Test connection</button>
              ${cred ? '<button class="btn btnd ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}
            </div>
          </form>
        </details>
      </div>
    </div>

    <div class="card p0">
      <div class="conn-head"><div class="ico">${ICON.spark ?? ''}</div><div class="grow min0"><div class="cardtitle">Codex <span class="dim nrm sm">· OpenAI</span></div><p class="dim sm mt3">A second model lane: run reviews, CI triage, and replies on Codex instead of Claude.</p></div>
        <span class="pill ${codex ? 'ok' : ''}" id="codex-pill"><span class="dot"></span>${codex ? 'Connected' : 'Not connected'}</span></div>
      <div class="cardpad bt">
        ${codex ? `<div class="credchip mb18"><span class="mono sm ok">${escapeHtml(codex.kind)}</span><span class="mono sm dim">••••${escapeHtml(codex.lastFour.replace(/^…/, ''))}</span></div>` : ''}
        ${codexRejectedAt ? `<div class="banner bad">OpenAI rejected this ChatGPT connection on ${escapeHtml(codexRejectedAt.toISOString().slice(0, 10))}, so Codex runs are paused. ChatGPT sessions rotate and expire, so reconnect below to resume.</div>` : ''}

        <p class="sm">Run one command on the machine where you use Codex. It approves in your browser and connects this account. Nothing to paste back, and your own <code>codex</code> login is untouched.</p>
        ${connectCode ? `
          <p class="mt10"><code id="cc-cmd">npx quellbot-connect codex ${escapeHtml(connectCode)}</code>
             <button class="btn btns ml8" type="button" onclick="qbCopy('cc-cmd',this)">Copy</button></p>
          <p class="faint sm mt6">Valid for 10 minutes. Swap <code>codex</code> for <code>claude</code> or <code>fly</code> to connect those with the same code.</p>
          <p class="faint sm mt6">On a ChatGPT subscription this uses device-code sign-in, which ChatGPT requires you to enable once under <a href="https://chatgpt.com/#settings/Security" target="_blank" rel="noopener">Settings &rarr; Security</a>. To skip it, set <code>OPENAI_API_KEY</code> before the command and it connects an API key instead.</p>
        ` : `<div class="formactions mt14"><form method="POST" action="/app/api/connect-code"><button class="btn btnp" type="submit">${codex ? 'Reconnect Codex' : 'Connect Codex'}</button></form></div>`}
        <p class="testline mt10" id="codex-line"></p>

        <details class="mt18"><summary>Use an OpenAI API key instead</summary>
          <p class="faint sm mt10">An API key is a plain secret with no session to expire, so pasting one here is fine. A <b>ChatGPT subscription</b> should use the command above: its credential rotates on every use, so a pasted copy goes stale.</p>
          <form method="POST" action="/app/api/codex" class="mt10">
            <input type="hidden" name="kind" value="openai_api_key">
            <div class="field"><label>${codex ? 'Replace with an API key' : 'OpenAI API key'}</label><input name="secret" id="codex-secret" type="password" placeholder="sk-..." autocomplete="off" class="mono"></div>
            <div class="formactions mt14"><button class="btn btnp" type="submit">Verify &amp; save</button><button class="btn btns" type="button" onclick="qbTest('codex')">Test connection</button>${codex ? '<button class="btn btnd ml-a" type="submit" name="secret" value="" onclick="return confirm(&quot;Disconnect this credential? Runs on this lane stop until you connect one again.&quot;)">Disconnect</button>' : ''}</div>
          </form>
        </details>
      </div>
    </div>

    <div class="card">
      <div class="cardtitle-lg">Model lane</div>
      <p class="dim sm mt4 mw62">Which engine quellbot runs by default. Any repository can override this under <b>Repositories → Configure</b>. Codex also takes a reasoning effort: <b>low</b> is quick (3 min), <b>medium</b> is the default (10 min), and <b>high</b> and above are left to think for as long as they need.</p>
      <form method="POST" action="/app/api/lane">
        <div class="row3 mt16">
          <div class="field"><label>Default lane</label><select name="defaultLane">${laneOpt('claude', 'Claude (Anthropic)')}${laneOpt('codex', 'Codex (OpenAI)')}</select></div>
          <div class="field"><label>Codex model</label><select name="codexModel">${codexModelOpts}</select></div>
          <div class="field"><label>Codex effort</label><select name="codexEffort">${codexEffortOpts}</select></div>
        </div>
        <div class="formactions mt16"><button class="btn btnp" type="submit">Save lane defaults</button></div>
      </form>
      ${defaultLane === 'codex' && !codex ? '<p class="testline mt10 warn">Codex is your default lane but no Codex account is connected. Connect one above, or switch the default back to Claude.</p>' : ''}
    </div>
    ${flyCard}
    <div class="card" id="delete-account">
      <div class="cardtitle">Delete account</div>
      <p class="dim sm mt6">Disconnects every credential and runner immediately and schedules the account, its run history, and activity for removal. Uninstall the GitHub App separately to revoke repository access. Signing in again before the purge cancels it. A Pro subscription is not cancelled by this; cancel it from Plan &amp; billing first.</p>
      <form method="POST" action="/app/api/account/delete" class="mt12" onsubmit="return confirm(&quot;Delete this account? Credentials are removed now and the account is purged later.&quot;)">
        <div class="field"><label for="del-confirm">Type <span class="mono">${escapeHtml(login)}</span> to confirm</label><input id="del-confirm" name="confirm" autocomplete="off" class="mono" required></div>
        <div class="formactions mt12"><button class="btn btnd" type="submit">Delete my account</button></div>
      </form>
    </div>
  </div>`;
}

function viewTriggers(deps: DashboardDeps, login: string, url: URL): string {
  const t = deps.tenant.getAccountTriggers(login);
  const pr = deps.tenant.getPrReview(login);
  const ci = deps.tenant.getCiTriage(login);
  const saved = url.searchParams.get('saved') ? banner('ok', 'Saved.') : '';
  const row = (name: string, desc: string, onName: string, onVal: boolean, valName: string, valVal: string) => `
    <div class="trow">
      <div class="grow min0"><div class="b sm2">${name}</div><div class="dim sm mt2">${desc}</div>
        <input class="triginput mono" name="${valName}" value="${escapeAttr(valVal)}" autocomplete="off"></div>
      <label class="toggle"><input type="checkbox" name="${onName}"${onVal ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></label>
    </div>`;
  return `${saved}
  <div class="col">
    <div class="card">
      <div class="cardtitle-lg">Your trigger defaults</div>
      <p class="dim sm mt4 mb6 mw62">These apply to every repository on your account. Per-repo overrides win over them.</p>
      <form method="POST" action="/app/api/triggers">
        <div class="field">
          <label><input type="checkbox" name="slugOn" ${t.slugOn ? 'checked' : ''}> Auto-start work from a new issue</label>
          <p class="faint sm mt6">One slug per line. A NEW issue whose title or body starts with one of these is planned automatically. This is the <b>only</b> thing that starts work on its own. Anyone with write access can also comment <code>/build</code> on any issue.</p>
          <textarea name="slugs" rows="3" class="mono" placeholder="quell:">${escapeHtml(t.slugs.join('\n'))}</textarea>
        </div>
        <div class="hair mt16 mb14"></div>
        <div class="field">
          <label><input type="checkbox" name="autoBuild" ${t.autoBuild ? 'checked' : ''}> Build automatically after planning</label>
          <p class="faint sm mt6">quellbot always posts a plan first. With this on it then implements the plan and opens a pull request, and you approve by reviewing that pull request. Turn it off to make it post the plan and <b>wait</b> until someone replies <code>/build</code>.</p>
        </div>
        <div class="hair mt16 mb14"></div>
        <div class="field">
          <label><input type="checkbox" name="labelingOn" ${t.labelingOn ? 'checked' : ''}> Label new issues</label>
          <p class="faint sm mt6">Applies up to three labels from a fixed set (bug, enhancement, documentation, question, security, performance, needs-info), creating any that are missing. Only ever adds: it never removes your labels and never closes an issue.</p>
        </div>
        <div class="formactions mt20"><button class="btn btnp" type="submit">Save defaults</button></div>
      </form>
    </div>
    <div class="card">
      <div class="cardtitle-lg">Pull request review</div>
      <p class="dim sm mt4 mb6 mw62">When a new pull request opens on your repos, quellbot posts a Claude code review. Very large PRs get a "please split this" comment instead of a review. It never approves or blocks - a human still decides.</p>
      <form method="POST" action="/app/api/prreview">
        <div class="trow">
          <div class="grow min0"><div class="b sm2">Review new pull requests</div><div class="dim sm mt2">Advisory review comment on every newly opened PR (skips quellbot's own fix PRs and other bots).</div></div>
          <label class="toggle"><input type="checkbox" name="on"${pr.on ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></label>
        </div>
        <div class="trow">
          <div class="grow min0"><div class="b sm2">Skip &amp; ask to split above</div><div class="dim sm mt2">If additions exceed this, post a "break it apart" comment instead of reviewing.</div>
            <input class="triginput mono" name="maxAdds" type="number" min="100" value="${pr.maxAdds}"></div>
        </div>
        <div class="formactions mt20"><button class="btn btnp" type="submit">Save</button></div>
      </form>
    </div>
    <div class="card">
      <div class="cardtitle-lg">CI failure triage</div>
      <p class="dim sm mt4 mb6 mw62">When a GitHub Actions workflow fails, quellbot reads the failed jobs and log tail and posts a short explanation of the likely cause and a fix to try. On a PR it comments on the PR; on a plain push it comments on the commit. Advisory only.</p>
      <form method="POST" action="/app/api/ci">
        <div class="trow">
          <div class="grow min0"><div class="b sm2">Explain failed CI runs</div><div class="dim sm mt2">Only runs when a workflow actually fails. Successful runs are ignored.</div></div>
          <label class="toggle"><input type="checkbox" name="on"${ci.on ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></label>
        </div>
        <div class="formactions mt20"><button class="btn btnp" type="submit">Save</button></div>
      </form>
    </div>
    <div class="card soft"><div class="dim sm">These are your account defaults. Any repository can override them under <b>Repositories → Configure</b>.</div></div>
  </div>`;
}

function viewUsage(snap: Snapshot, url: URL): string {
  const pct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;
  const byRepo = new Map<string, number>();
  for (const r of snap.runs) byRepo.set(r.repo, (byRepo.get(r.repo) ?? 0) + r.costCents);
  const repos = [...byRepo.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const max = repos[0]?.[1] || 1;
  return `
  ${flash(url)}
  <div class="col">
    <div class="card">
      <div class="row-end">
        <div>
          <div class="kick">${snap.subsidized ? 'Usage this month' : 'Billed this month'}</div>
          <div class="bignum mt10">${snap.subsidized ? money(snap.subsidizedCents) : money(snap.spendCents)}<span class="dim nrm sm"> ${snap.subsidized ? 'subscription, not billed' : `of ${money(snap.monthlyCapCents)} cap`}</span></div>
        </div>
      </div>
      ${snap.subsidized
        ? `<div class="row-sb faint sm mt14"><span>${monthLabel()}</span><span>flat Claude subscription, no dollar cap</span></div>`
        : `<div class="track lg mt18"><span style="width:${pct}%" class="fill-accent"></span></div><div class="row-sb faint sm mt9"><span>${monthLabel()}</span><span>${pct}% used</span></div>`}
      <div class="hair mt16 mb14"></div>
      <div class="col" style="gap:9px">
        <div class="row-sb sm"><span class="dim">Model ${snap.subsidized ? '(subscription)' : '(billed)'}</span><span class="mono b">${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)} <span class="faint nrm">${snap.subsidized ? 'not billed' : 'counts to cap'}</span></span></div>
        <div class="row-sb sm"><span class="dim">Fly infra</span><span class="mono b">${usd(snap.infraUsd)} <span class="faint nrm">est</span></span></div>
      </div>
    </div>
    <div class="card">
      <div class="cardtitle mb16">By repository</div>
      ${repos.length ? repos.map(([name, cents]) => `<div class="mb15"><div class="row-sb sm mb7"><span class="mono">${escapeHtml(name)}</span><span class="mono b">${money(cents)}</span></div><div class="track"><span style="width:${Math.round((cents / max) * 100)}%" class="fill-accent"></span></div></div>`).join('') : emptyState('No spend yet', 'Costs appear here once runs complete.')}
    </div>
    <div class="card">
      <div class="cardtitle">Budget caps</div>
      <p class="dim sm mt4 mb14">The <b>per-run cap</b> is hard: the gateway enforces it with an atomic debit mid-run. The <b>monthly cap</b> covers every path that spends tokens, fixes, builds, reviews, replies, and CI triage all count toward it; once you cross it, new work waits until the cap resets or you raise it. Blank a field to fall back to the deployment default.${snap.subsidized ? ' Your Claude subscription is a flat cost, so the monthly cap does not apply to it; the per-run cap still bounds each run.' : ''}</p>
      ${snap.subsidized ? '' : `<div class="banner">quellbot's monthly cap is a soft stop, it holds new work but cannot guarantee a hard dollar limit. For a real ceiling across <b>all</b> API spend, set a spend limit with your provider itself: <a href="https://console.anthropic.com/settings/limits" target="_blank" rel="noopener">Anthropic Console → Limits</a> or <a href="https://platform.openai.com/settings/organization/limits" target="_blank" rel="noopener">OpenAI → Usage limits</a>.</div>`}
      <form method="POST" action="/app/api/budget">
        <div class="row3">
          <div class="field"><label>Monthly cap <span class="faint">(USD)</span></label><input name="monthlyCap" type="number" min="0" step="0.01" value="${(snap.monthlyCapCents / 100).toFixed(2)}" class="mono"></div>
          <div class="field"><label>Per-run cap <span class="faint">(USD)</span></label><input name="perRunCap" type="number" min="0" step="0.01" value="${(snap.perRunCapCents / 100).toFixed(2)}" class="mono"></div>
          <div class="field"><label>Max model calls / run <span class="faint">(deployment)</span></label><div class="roval mono">${snap.maxCalls}</div></div>
        </div>
        <div class="formactions mt16"><button class="btn btnp" type="submit">Save caps</button></div>
      </form>
      <p class="faint sm mt12">A per-repo per-run budget (Repositories, Configure) still wins for that repo. Max calls per run is set per deployment.</p>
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
    const sub = [a.repo ? escapeHtml(a.repo) : '', `${when} UTC`].filter(Boolean).join(' \u00b7 ');
    return `<div class="arow${read ? ' read' : ''}"><span class="apill ${tone}">${label}</span><div class="grow min0"><div class="sm2">${escapeHtml(a.message)}</div><div class="faint sm mt2 mono">${sub}</div></div>${read ? '<span class="dim sm">dismissed</span>' : `<form method="POST" action="/app/api/alerts/dismiss" style="display:inline"><input type="hidden" name="id" value="${escapeAttr(a.id)}"><button class="btn btns" type="submit">Dismiss</button></form>`}</div>`;
  };
  return `${flash(url)}
  <style>.arow{display:flex;align-items:center;gap:13px;padding:14px 0;border-top:1px solid var(--line)}.arow:first-of-type{border-top:none}.arow.read{opacity:.55}.apill{flex:none;font:700 10px/1 var(--mono);letter-spacing:.04em;text-transform:uppercase;padding:5px 8px;border-radius:6px;background:var(--panel2);border:1px solid var(--line2);color:var(--dim)}.apill.bad{color:#e5484d;border-color:#e5484d}.apill.warn{color:var(--warn);border-color:var(--warn)}</style>
  <div class="col">
    <div class="card">
      <div class="cardtitle-lg">Alerts</div>
      <p class="dim sm mt4 mb14">Health events for your account: dead tokens, budget caps, rate limits, and failed runs. Only your account can see these.</p>
      ${list.length ? list.map(row).join('') : emptyState('No alerts', 'When a run stops or a cap is reached, it shows up here.')}
    </div>
  </div>`;
}

function viewInvites(deps: DashboardDeps, url: URL): string {
  const invites = deps.tenant.listEmailInvites();
  const rows = invites.map((i) => {
    const tone = i.status === 'accepted' ? 'ok' : i.status === 'pending' ? 'warn' : 'dim';
    return `<div class="person"><div class="avatar sm">${escapeHtml(initials(i.email))}</div><div class="grow min0"><div class="b sm2">${escapeHtml(i.email)}</div><div class="faint sm mono mt3">${i.githubLogin ? '@' + escapeHtml(i.githubLogin) : 'invited ' + rel(i.createdAt.toISOString())}</div></div><span class="pill ${tone}">${i.status}</span>${i.status === 'pending' ? `<form method="POST" action="/app/api/invite/revoke" class="inl"><input type="hidden" name="email" value="${escapeAttr(i.email)}"><button class="linkbad" type="submit">Revoke</button></form>` : '<span class="w60"></span>'}</div>`;
  }).join('');
  return `${flash(url)}
  <div class="col">
    <div class="card">
      <div class="cardtitle-lg">Invite a teammate</div>
      <p class="dim sm mt4 mb18">quellbot is invitation-only. They accept by signing in with GitHub${deps.mailer.configured ? '.' : ' <span class="warn">(email not configured - you\'ll get a link to share).</span>'}</p>
      <form method="POST" action="/app/api/invite" class="inviteform">
        <div class="field grow"><label>Email address</label><input name="email" type="email" placeholder="teammate@company.com" required></div>
        <button class="btn btnp" type="submit">Send invitation</button>
      </form>
    </div>
    <div class="card p0">
      <div class="cardpad bb cardtitle">People &amp; invitations</div>
      ${invites.length ? rows : `<div class="cardpad">${emptyState('No invitations yet', 'Invite a teammate by email above.')}</div>`}
    </div>
  </div>`;
}

// ------------------------------- sign-in -------------------------------

export function signinPage(deps: DashboardDeps, theme: 'dark' | 'light', state: 'signin' | 'invite' | 'denied', login: string | null, next: string | null = null): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  // A visitor headed for checkout gets told sign-in leads straight there, so
  // the extra step reads as part of buying rather than as losing the thread.
  const buying = !!next && next.startsWith('/app/billing');
  const ghHref = `/auth/github${next ? `?next=${encodeURIComponent(next)}` : ''}`;
  const left = state === 'denied'
    ? `<div class="deny-ico">${ICON.warn}</div>
       <h1>${login ? '@' + escapeHtml(login) : 'This account'} isn't on the invite list</h1>
       <p class="lead">This is an invitation-only deployment. An admin has to add your GitHub account before you can sign in.</p>
       <div class="card bd"><div class="dim sm">Ask for an invite at <a href="mailto:support@quellbot.dev">support@quellbot.dev</a>, then return here.</div></div>
       <a class="btn btns mt22" href="https://github.com/logout" rel="noopener">Sign out of GitHub and try another account</a>`
    : `<h1>${buying ? 'Sign in to continue to checkout' : 'Sign in to quellbot'}</h1>
       <p class="lead">${buying
        ? 'One GitHub sign-in and you go straight to secure checkout. New here? Signing in creates your account on the way.'
        : 'Signing in with GitHub creates your account. No password, no invitation to wait for.'}</p>
       ${misconfigured
        ? `<div class="card bad-note">This deployment hasn't finished OAuth setup yet - an operator must set the GitHub App client secret.</div>`
        : `<a class="ghbtn" href="${ghHref}">${ICON.gh} Continue with GitHub</a>`}
       <div class="hr-label"><span></span><span class="mono">What happens next</span><span></span></div>
       <div class="col gap12">
         <div class="wn"><span class="fnum sm">1</span><span class="dim sm"><b class="ink">Install the GitHub App</b> and pick the repositories quellbot may work on.</span></div>
         <div class="wn"><span class="fnum sm">2</span><span class="dim sm"><b class="ink">Connect a model credential</b>: Claude or Codex, your own account, verified live.</span></div>
         <div class="wn"><span class="fnum sm">3</span><span class="dim sm">${buying
          ? '<b class="ink">Checkout</b>, handled by Dodo Payments, our merchant of record. Card details never touch quellbot.'
          : '<b class="ink">Connect your Fly.io account</b>. Runs happen in an ephemeral machine you own.'}</span></div>
       </div>`;
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title>${HEAD}</head><body>
<div class="signin">
  <div class="signin-left">
    <div class="signin-brand">${LOGO(24).replace('class="mark"', 'class="mark draw"')}<span><b>quell</b><span class="q">bot</span></span></div>
    <button class="iconbtn signin-theme" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${ICON.sun}</span><span class="ic-moon">${ICON.moon}</span></button>
    <div class="signin-card">${left}</div>
  </div>
  <div class="signin-right">
    <div class="glow"></div>
    <div class="showcase">
      <div class="kick">Issue → pull request</div>
      <h2>The whole loop, on your own infrastructure.</h2>
      <p class="lead">Every model run happens in an ephemeral machine in your own cloud, with your own credential, and is destroyed when the run ends.</p>
      <div class="card sc-card p0">
        <div class="sc-bar"><span class="d"></span><span class="d"></span><span class="d"></span><span class="mono sm faint ml6">acme/api · issue #412</span></div>
        <div class="sc-body"><div class="pipe">
          <div class="pipe-s ok"><div class="pipe-rail"><span class="pipe-n">✓</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Triggered</div><div class="pipe-d">quell: budget debit races</div></div></div>
          <div class="pipe-s active"><div class="pipe-rail"><span class="pipe-n">•</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Agent working</div><div class="pipe-d">in your Fly account</div></div></div>
          <div class="pipe-s pending"><div class="pipe-rail"><span class="pipe-n"></span></div><div class="pipe-b"><div class="pipe-t">Pull request opened</div><div class="pipe-d">you review and merge</div></div></div>
        </div></div>
      </div>
      <div class="sc-stats"><div><div class="scn">~60s</div><div class="dim sm mt5">per run</div></div><div><div class="scn">0</div><div class="dim sm mt5">merges by quellbot</div></div><div><div class="scn">$0</div><div class="dim sm mt5">for public repos</div></div></div>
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
.agree input{position:absolute;opacity:0;width:1px;height:1px}
.agree .box{flex:none;width:21px;height:21px;margin-top:1px;border-radius:7px;border:1.5px solid var(--line2);background:var(--bg);display:grid;place-items:center;transition:all .15s ease}
.agree .box svg{width:12px;height:12px;color:#fff;opacity:0;transform:scale(.4);transition:all .16s cubic-bezier(.2,.8,.2,1)}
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

      ${error ? `<div class="banner bad" style="margin-top:18px">Tick the box to confirm you accept the Terms and Privacy Policy.</div>` : ''}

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
  return `<div class="banner warn">
    <b>${gated.length} private ${gated.length === 1 ? 'repository is' : 'repositories are'} being skipped.</b>
    quellbot is installed on ${shown}${more}, but private repositories need a plan, so nothing runs on them.
    Public repositories are unaffected and stay free.
    <a href="/app/billing">See plans &rarr;</a>
  </div>`;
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
  const ran = snap.runs.length > 0;
  const pro = planForStatus(deps.tenant.subscriptionStatus(login)) === 'pro';
  const fromCheckout = url.searchParams.get('status') === 'success';
  const connectCode = (url.searchParams.get('code') ?? '').replace(/[^A-Z0-9-]/gi, '').slice(0, 16);
  const states = [inst.installed, brain, Boolean(fly), ran];
  const done = states.filter(Boolean).length;
  const current = states.indexOf(false); // -1 when everything is done

  // One expanded step at a time: done steps collapse to a check and a fact,
  // the current step carries the action, later steps wait their turn.
  const step = (i: number, title: string, doneLine: string, body: string): string => {
    const state = states[i] ? 'done' : i === current ? 'now' : 'todo';
    return `<div class="step ${state}">
      <span class="snum">${states[i] ? '&#10003;' : i + 1}</span>
      <div class="grow min0">
        <div class="stitle">${title}</div>
        ${states[i] ? `<div class="dim sm mt3">${doneLine}</div>` : state === 'now' ? body : `<div class="faint sm mt3">Unlocks after the step above.</div>`}
      </div>
    </div>`;
  };
  const mint = (label: string) => `<form method="POST" action="/app/api/connect-code" class="mt10"><input type="hidden" name="to" value="/app/setup"><button class="btn btns" type="submit">${label}</button></form>`;

  const privN = (inst.privateRepos ?? []).length;
  const repoN = (inst.repos ?? []).length;
  const install = step(0, 'Install the GitHub App',
    `${repoN} ${repoN === 1 ? 'repository' : 'repositories'} connected${privN ? `, ${privN} private` : ''}.`,
    `<p class="dim sm mt3 mw62">Pick the repositories quellbot should watch. ${pro ? 'Your plan covers <b>private repositories</b> too, personal and organization alike.' : 'Public repositories are free forever.'}</p>
     <div class="mt12"><a class="btn btnp" href="${escapeAttr(deps.installUrl)}">Install on GitHub</a></div>`);

  const brainStep = step(1, 'Connect a model',
    cred && codex ? 'Claude and Codex connected.' : cred ? `Claude connected (${escapeHtml(cred.kind)}).` : codex ? `Codex connected (${escapeHtml(codex.kind)}).` : '',
    `<p class="dim sm mt3 mw62">Connect Claude or Codex. It is your own credential: you pay your provider directly and quellbot never marks it up.</p>
     ${connectCode
      ? `<p class="mt10"><code id="su-claude">npx quellbot-connect claude ${escapeHtml(connectCode)}</code><button class="btn btns ml8" type="button" onclick="qbCopy('su-claude',this)">Copy</button></p>
         <p class="faint sm mt6">Valid for 10 minutes. Using Codex or an API key instead? <a href="/app/connections">Open Connections</a>.</p>`
      : `${mint('Get the connect command')}<p class="faint sm mt8">Or paste a key on <a href="/app/connections">Connections</a>.</p>`}`);

  const flyStep = step(2, 'Connect your Fly.io runner',
    fly ? `Connected, sandbox app <code>${escapeHtml(fly.app)}</code>.` : '',
    `<p class="dim sm mt3 mw62">Every run happens in a throwaway machine in <b>your own</b> Fly.io account, never on our servers. Two ways to connect it:</p>
    <div class="setuplanes">
      <div class="lane"><div class="lt">In the browser</div>
        <div class="col gap12">
          <div class="wn"><span class="fnum sm">1</span><span class="dim sm"><a href="https://fly.io/app/sign-up" target="_blank" rel="noopener">Create a free Fly.io account</a> if you don't have one.</span></div>
          <div class="wn"><span class="fnum sm">2</span><span class="dim sm">Open <a href="https://fly.io/user/personal_access_tokens" target="_blank" rel="noopener">Account &rarr; Access Tokens</a> and create one named <code>quellbot</code>.</span></div>
          <div class="wn"><span class="fnum sm">3</span><span class="dim sm">Paste it here:</span></div>
        </div>
        <form method="POST" action="/app/api/fly" class="mt10 row-c gap8">
          <input type="hidden" name="to" value="/app/setup">
          <input class="grow" type="password" name="apiToken" placeholder="FlyV1 ..." autocomplete="off">
          <button class="btn btnp" type="submit">Connect</button>
        </form></div>
      <div class="lane"><div class="lt">With the Fly CLI</div>
        <p class="dim sm" style="margin:0 0 10px">Signed in to <code>flyctl</code> on your machine? One command connects it:</p>
        ${connectCode
          ? `<p><code id="su-fly">npx quellbot-connect fly ${escapeHtml(connectCode)}</code><button class="btn btns ml8" type="button" onclick="qbCopy('su-fly',this)">Copy</button></p><p class="faint sm mt6">Valid for 10 minutes.</p>`
          : mint('Get the connect command')}</div>
    </div>`);

  const runStep = step(3, 'Fire your first run',
    `${humanCount(snap.runs.length, 'run')} so far. <a href="/app/runs">See runs</a>.`,
    `<p class="dim sm mt3 mw62">Open any issue on a connected repository and leave a comment that is exactly:</p>
     <p class="mt8"><code id="su-build">/build</code><button class="btn btns ml8" type="button" onclick="qbCopy('su-build',this)">Copy</button></p>
     <p class="faint sm mt8">quellbot posts a plan, then a pull request. It never merges; you review everything. PR review and CI triage start working on their own.</p>`);

  const allDone = current === -1;
  const pill = pro
    ? `<span class="pill ok"><span class="dot"></span>Pro active</span>`
    : `<span class="pill warn" id="plan-pill"><span class="dot"></span>Payment received &middot; activating&hellip;</span>`;
  const hero = fromCheckout
    ? `<div class="proclaim"><div class="grow min0"><h2>${pro ? "You're Pro. Let's put it to work." : 'Payment received. Activating Pro.'}</h2><p class="dim sm" style="margin:6px 0 0">Private repositories are unlocked for your whole account, personal and organization alike.</p></div>${pill}</div>${pro ? '' : PLAN_POLL}`
    : '';

  return `${planGateBanner(deps, login, inst)}${fromCheckout ? hero : flash(url)}
  <div class="card" style="margin-bottom:14px">
    <div class="kick">Setup</div>
    <div class="bignum mt10">${allDone ? 'All set.' : `${done} of ${states.length} done`}</div>
    <div class="track"><span style="width:${Math.round((done / states.length) * 100)}%" class="fill-accent"></span></div>
    ${allDone ? `<p class="dim sm" style="margin:6px 0 0">Everything is connected and your first run is in. <a href="/app">Go to the overview</a>.</p>` : ''}
  </div>
  <div class="steps">${install}${brainStep}${flyStep}${runStep}</div>`;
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
function viewBilling(deps: DashboardDeps, login: string, url: URL): string {
  const billing = deps.billing;
  if (!billing) return `<div class="card"><p class="dim">Billing is not configured on this deployment.</p></div>`;
  const status = deps.tenant.subscriptionStatus(login);
  const plan = planForStatus(status);
  const acct = deps.tenant.getAccount(login);
  const renews = acct?.subscriptionRenewsAt;
  const yearly = acct?.planId === 'pro-yearly';
  const attention = planNeedsAttention(status);

  const row = (text: string) =>
    `<div class="row-c gap11"><span class="checkg ok">✓</span><span class="sm">${text}</span></div>`;

  if (plan === 'pro') {
    return `
  ${flash(url)}
  <div class="col">
    ${attention ? `<div class="banner bad">Your last payment did not go through, so the subscription is on hold. Private repositories keep working while the card is retried. Update your payment method to clear it.</div>` : ''}
    ${status === 'cancelled' ? `<div class="banner">Cancelled. Private repositories keep working until ${renews ? escapeHtml(renews.toISOString().slice(0, 10)) : 'the end of the paid period'}, then the account drops to Free. Nothing is deleted.</div>` : ''}
    <div class="card">
      <div class="row-end">
        <div>
          <div class="kick">Current plan</div>
          <div class="bignum mt10">Pro<span class="dim nrm sm"> ${yearly ? billing.yearlyLabel : billing.proLabel}${yearly ? ' · yearly' : ''}</span></div>
        </div>
        <a class="btn btns" href="/app/billing/portal">Manage subscription</a>
      </div>
      ${renews ? `<div class="faint sm mt14">${status === 'cancelled' ? 'Access ends' : 'Renews'} ${escapeHtml(renews.toISOString().slice(0, 10))}</div>` : ''}
      <div class="hair mt16 mb14"></div>
      <div class="col" style="gap:9px">
        ${row('<b>Private repositories</b>, personal and organization alike')}
        ${row('Unlimited runs. No seats, no metering, no credits')}
        ${row('Support: <a href="mailto:support@quellbot.dev">support@quellbot.dev</a>')}
      </div>
    </div>
  </div>`;
  }

  return `
  ${flash(url)}
  <div class="col">
    <div class="card">
      <div class="kick">Current plan</div>
      <div class="bignum mt10">Free<span class="dim nrm sm"> public repositories, unlimited, forever</span></div>
      <p class="dim sm mt10 mw62">Everything quellbot does is included on public repos: plan-and-build from issues, PR review, CI triage, and @mention replies, on your own credential and your own Fly. Pro adds <b>private repositories</b>, for personal accounts and GitHub organizations alike, at one flat price.</p>
    </div>

    <div class="row2" style="align-items:stretch">
      <div class="card" style="border-color:var(--accent-line);box-shadow:0 0 0 1px var(--accent-soft)">
        <div class="kick" style="color:var(--accent-ink)">Pro</div>
        <div class="bignum mt10">${escapeHtml(billing.proLabel)}</div>
        <p class="dim sm mt6 mb14">Flat. Your whole account, your whole org. No seats.</p>
        <div class="col" style="gap:9px">
          ${row('<b>Private repositories</b>, personal and organization')}
          ${row('Unlimited runs, no metering, ever')}
          ${row('Cancel any time; access runs to the end of the period')}
        </div>
        <div class="mt18"><a class="btn btnp" href="/app/billing/checkout?period=monthly">Upgrade to Pro</a></div>
        <p class="faint sm mt10">USD. Renews automatically at ${escapeHtml(billing.proLabel)} until you cancel.</p>
      </div>
      <div class="card">
        <div class="kick">Pro yearly</div>
        <div class="bignum mt10">${escapeHtml(billing.yearlyLabel)}</div>
        <p class="dim sm mt6 mb14">The same Pro, paid once a year. <b>Two months free.</b></p>
        <div class="col" style="gap:9px">
          ${row('Everything in Pro, identical product')}
          ${row('One charge, one receipt, easy to expense')}
          ${row('Cancel any time; access runs to the end of the year')}
        </div>
        <div class="mt18"><a class="btn btns" href="/app/billing/checkout?period=yearly">Get 2 months free</a></div>
        <p class="faint sm mt10">USD. Renews automatically at ${escapeHtml(billing.yearlyLabel)} until you cancel.</p>
      </div>
    </div>

    <p class="faint sm">There is no usage metering because there is nothing for us to meter: you connect <b>your own</b> model credential and <b>your own</b> Fly account, so every run is already billed to you by those providers at their prices. Payments are handled by <b>Dodo Payments</b>, our merchant of record; card details never reach quellbot. Cancel any time from Manage subscription; full refund within 14 days of your first payment. <a href="https://quellbot.dev/refunds" target="_blank" rel="noopener">Refund policy</a>.</p>
  </div>`;
}

function minimalPage(title: string, body: string, theme: 'dark' | 'light'): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · quellbot</title>${HEAD}</head><body>
<div class="signin"><div class="signin-left"><div class="signin-brand">${LOGO(24).replace('class="mark"', 'class="mark draw"')}<span><b>quell</b><span class="q">bot</span></span></div><div class="signin-card"><h1>${escapeHtml(title)}</h1><p class="lead">${body}</p><p class="dim sm mt14"><a href="/app">Back to the console</a> &middot; <a href="mailto:support@quellbot.dev">support@quellbot.dev</a></p></div></div><div class="signin-right"><div class="glow"></div></div></div></body></html>`;
}

// ------------------------------- shared bits -------------------------------

function pill(status: string): string {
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
function emptyState(title: string, body: string): string {
  return `<div class="empty"><div class="b sm2">${title}</div><div class="dim sm mt4">${body}</div></div>`;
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
  if (q.get('lane') === 'ok') return banner('ok', 'Model lane defaults saved.');
  if (q.get('repo') === 'ok') return banner('ok', 'Repository settings saved.');
  if (q.get('model') === 'ok') return banner('ok', 'Default model saved.');
  if (q.get('repo') === 'bad') return banner('bad', m);
  if (q.get('invite') === 'sent') return banner('ok', `Invitation emailed to ${m}.`);
  if (q.get('invite') === 'link') return banner('warn', `Invite created. Email isn't configured, so share this link:<br><code>${m}</code>`);
  if (q.get('invite') === 'bad') return banner('bad', m);
  // Dodo appends status=success to the return URL. It is acknowledged, never
  // acted on: the plan is granted by the verified webhook, which may land a
  // moment after the redirect.
  if (q.get('status') === 'success') return banner('ok', 'Payment received. Your plan activates within a few seconds, refresh if it still says Free.');
  if (q.get('err') === 'billing_unavailable') return banner('bad', "Couldn't reach the payment provider. Try again in a moment.");
  if (q.get('err') === 'confirm_login') return banner('bad', 'Type your GitHub login exactly to confirm account deletion.');
  if (q.get('err') === 'no_subscription') return banner('warn', 'We could not find a billing record for this account. To cancel or change your plan, email <a href="mailto:support@quellbot.dev">support@quellbot.dev</a> and we will do it the same day.');
  return '';
}
function banner(tone: string, msg: string): string {
  return `<div class="banner ${tone}">${msg}</div>`;
}

function money(cents: number): string {
  return '$' + (Math.max(0, cents) / 100).toFixed(2);
}
/** Format a small USD amount, keeping sub-cent figures visible (Fly infra estimates). */
function usd(n: number): string {
  const v = Math.max(0, n);
  if (v > 0 && v < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}
function rel(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 864e2) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 864e2)}d ago`;
}
function dur(fromIso: string, toIso: string | null): string {
  const end = toIso ? Date.parse(toIso) : Date.now();
  const s = Math.max(0, (end - Date.parse(fromIso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
}
function initials(s: string): string {
  const base = s.replace(/@/g, '').split(/[^a-zA-Z0-9]/).filter(Boolean);
  return ((base[0]?.[0] ?? '') + (base[1]?.[0] ?? base[0]?.[1] ?? '')).toUpperCase() || s.slice(0, 2).toUpperCase();
}
function humanCount(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
function monthLabel(): string {
  return new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
}
function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
function escapeAttr(s: string): string {
  return s.replace(/["'<>&]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}

// ------------------------------- brand + icons -------------------------------

function LOGO(size: number): string {
  return `<svg class="mark" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="M6 32H15L22 15 30 49 36 25 40 32H46" fill="none" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><rect x="50" y="25.5" width="7.5" height="13" rx="1.5"/></svg>`;
}
const ICON = {
  gh: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.58 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49l-.01-1.9c-2.78.62-3.37-1.2-3.37-1.2-.46-1.18-1.11-1.5-1.11-1.5-.9-.63.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.36-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05a9.3 9.3 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.8-4.57 5.06.36.32.68.94.68 1.9l-.01 2.82c0 .27.18.59.69.49A10.02 10.02 0 0 0 22 12.25C22 6.58 17.52 2 12 2Z"/></svg>`,
  claude: `<svg viewBox="0 0 24 24" fill="none"><path d="M12 2v20M2 12h20M5 5l14 14M19 5 5 19" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  fly: `<svg viewBox="0 0 24 24" fill="none"><path d="M4 16c3 0 4-9 8-9s5 9 8 9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="9.5" r="2.2" fill="currentColor"/><path d="M6 20h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  repoSm: `<svg viewBox="0 0 24 24" fill="none" width="17" height="17" class="repoico"><path d="M6 3h11a2 2 0 012 2v15l-3-2-3 2-3-2-3 2V5a2 2 0 011-1.7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  spark: `<svg viewBox="0 0 24 24" fill="none"><path d="M12 3l2.4 5 5.6.8-4 3.9 1 5.5-5-2.6-5 2.6 1-5.5-4-3.9 5.6-.8z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  sun: `<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="4.2" stroke="currentColor" stroke-width="1.7"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" fill="none"><path d="M20 14.5A8 8 0 019.5 4 7 7 0 1020 14.5z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>`,
  bell: `<svg viewBox="0 0 24 24" fill="none"><path d="M18 15V10a6 6 0 10-12 0v5l-1.6 2.4A.6.6 0 004.9 19h14.2a.6.6 0 00.5-1.6L18 15zM10 21.5a2.4 2.4 0 004 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" fill="none"><path d="M12 8v5M12 16.5v.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/></svg>`,
};
const NAV = {
  overview: `<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="14" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/></svg>`,
  runs: `<svg viewBox="0 0 24 24" fill="none"><path d="M3 12h3.5l2.2-6 3.4 12 2.6-8 1.6 2H21" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  repos: `<svg viewBox="0 0 24 24" fill="none"><path d="M6 3h11a2 2 0 012 2v15l-3-2-3 2-3-2-3 2V5a2 2 0 011-1.7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  usage: `<svg viewBox="0 0 24 24" fill="none"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  conn: `<svg viewBox="0 0 24 24" fill="none"><path d="M9 15l6-6M8 12l-2 2a3 3 0 104 4l2-2M16 12l2-2a3 3 0 10-4-4l-2 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  triggers: `<svg viewBox="0 0 24 24" fill="none"><path d="M13 2 4 14h7l-1 8 9-12h-7z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  alerts: `<svg viewBox="0 0 24 24" fill="none"><path d="M18 15V10a6 6 0 10-12 0v5l-1.6 2.4A.6.6 0 004.9 19h14.2a.6.6 0 00.5-1.6L18 15zM10 21.5a2.4 2.4 0 004 0" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  invites: `<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M4 7l8 6 8-6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  billing: `<svg viewBox="0 0 24 24" fill="none"><rect x="2.5" y="5" width="19" height="14" rx="2.5" stroke="currentColor" stroke-width="1.6"/><path d="M2.5 10h19M6 15h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
  setup: `<svg viewBox="0 0 24 24" fill="none"><path d="M5 21V4a1 1 0 011-1h11.3a.6.6 0 01.5.9L15 9l2.8 4.1a.6.6 0 01-.5.9H6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

// ------------------------------- styles -------------------------------

const HEAD = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath d='M6 32H15L22 15 30 49 36 25 40 32H46' fill='none' stroke='%23C6F232' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3Crect x='50' y='25.5' width='7.5' height='13' rx='1.5' fill='%23C6F232'/%3E%3C/svg%3E"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Geist:wght@300..800&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet"><style>${STYLE()}</style><script>function qbTheme(){var e=document.documentElement,n=e.getAttribute('data-theme')==='light'?'dark':'light';e.setAttribute('data-theme',n);try{localStorage.setItem('qb_theme',n);}catch(x){}document.cookie='qb_theme='+n+'; Path=/; Max-Age=31536000; SameSite=Lax';}</script>`;


function STYLE(): string {
  return `
*{box-sizing:border-box}
${TOKENS_CSS}
body{margin:0;background:var(--bg);color:var(--ink);font:400 15px/1.6 var(--sans);letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
::selection{background:var(--accent-soft)}
.mono{font-family:var(--mono)}.b{font-weight:600}.nrm{font-weight:400}.dim{color:var(--dim)}.faint{color:var(--faint)}
.sm{font-size:12.5px}.sm2{font-size:13.5px}.grow{flex:1}.min0{min-width:0}.ml-a{margin-left:auto}.ib{display:inline-block}.block{display:block}.tar{text-align:right}.inl{display:inline}
.mt2{margin-top:2px}.mt3{margin-top:3px}.mt4{margin-top:4px}.mt5{margin-top:5px}.mt7{margin-top:7px}.mt9{margin-top:9px}.mt10{margin-top:10px}.mt12{margin-top:12px}.mt13{margin-top:13px}.mt14{margin-top:14px}.mt16{margin-top:16px}.mt18{margin-top:18px}.mt20{margin-top:20px}.mt22{margin-top:22px}
.mb6{margin-bottom:6px}
.mt6{margin-top:6px}
.ml8{margin-left:8px}.mb7{margin-bottom:7px}.mb12{margin-bottom:12px}.mb14{margin-bottom:14px}.mb15{margin-bottom:15px}.mb16{margin-bottom:16px}.mb18{margin-bottom:18px}
.mw62{max-width:62ch}.mw820{max-width:820px}.mw880{max-width:880px}.w60{width:60px}.ml6{margin-left:6px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.accent{color:var(--accent)}.ink{color:var(--ink)}
code{font-family:var(--mono);font-size:12px;background:var(--panel2);border:1px solid var(--line);padding:2px 6px;border-radius:6px;color:var(--accent-ink)}
@keyframes qbpulse{0%,100%{opacity:1}50%{opacity:.2}}
@keyframes qbrise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
/* motion: a gentle content rise on load, physical hover lifts, spring toggles */
main{animation:qbrise .28s cubic-bezier(.2,.8,.2,1) both}
.card{transition:border-color .16s ease}
.tile{transition:border-color .16s ease,transform .16s cubic-bezier(.2,.8,.2,1),box-shadow .18s ease}
.tile:hover{transform:translateY(-2px)}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important;scroll-behavior:auto!important}}

/* shell */
.app{display:flex;min-height:100vh}
.side{position:sticky;top:0;height:100vh;width:262px;flex:none;display:flex;flex-direction:column;padding:22px 14px 16px;border-right:1px solid var(--line);background:var(--bg2)}
.side-logo{display:flex;align-items:center;gap:10px;padding:2px 10px 22px;font-size:17.5px;letter-spacing:-.03em}
.side-logo b{font-weight:800}.side-logo .q{color:var(--accent)}
.verchip{margin-left:auto;font:600 10px/1 var(--mono);letter-spacing:.06em;color:var(--faint);border:1px solid var(--line);padding:4px 6px;border-radius:6px}
.nav{display:flex;flex-direction:column;gap:2px}
.navlink{display:flex;align-items:center;gap:11px;padding:9px 11px;border-radius:10px;font-size:14px;font-weight:500;color:var(--dim);border:1px solid transparent;transition:background .12s,color .12s}
.navlink svg{width:17px;height:17px;flex:none}
.navlink:hover{background:var(--panel);color:var(--ink)}
.navlink.on{background:var(--accent-soft);color:var(--ink);border-color:var(--accent-line)}
.navbadge{margin-left:auto;font:600 11px/1 var(--mono);color:var(--warn);background:var(--warn-soft);border:1px solid var(--warn-line);padding:3px 7px;border-radius:999px}
.navdiv{height:1px;background:var(--line);margin:12px 11px}
.navsect{font:600 10.5px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);padding:4px 11px 8px}
.side-foot{margin-top:auto;display:flex;flex-direction:column;gap:10px}
.spendcard{border:1px solid var(--line);border-radius:12px;background:var(--panel);padding:12px 13px}
.spendtop{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px}
.track{height:6px;border-radius:999px;background:var(--panel3);overflow:hidden;margin:9px 0 7px}
.track.lg{height:10px}
.track>span{display:block;height:100%;border-radius:999px}
.fill-accent{background:var(--accent)}
.fill-ok{background:var(--ok)}
.acct{display:flex;align-items:center;gap:9px;padding-top:11px;border-top:1px solid var(--line)}
.avatar{width:26px;height:26px;flex:none;border-radius:8px;background:var(--accent-soft);border:1px solid var(--accent-line);display:grid;place-items:center;font:700 11px/1 var(--mono);color:var(--accent)}
.avatar.sm{width:32px;height:32px;border-radius:9px;background:var(--panel2);border-color:var(--line);color:var(--dim)}
.acct-id{min-width:0;flex:1}.acct-login{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.signout:hover{color:var(--ink)}
.legalrow{display:flex;gap:8px;align-items:center;font-size:11.5px;color:var(--faint);padding-left:2px}
.legalrow a{color:var(--faint)}.legalrow a:hover{color:var(--dim)}

.main{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:14px;padding:14px 34px;border-bottom:1px solid var(--line);background:var(--bg);backdrop-filter:saturate(140%) blur(10px)}
.topbar h1{margin:0;font-size:19px;font-weight:700;letter-spacing:-.024em}
.hsub{font-size:13px}
.search{display:flex;align-items:center;gap:8px;border:1px solid var(--line);background:var(--panel);border-radius:10px;padding:7px 10px;flex:0 1 230px;min-width:120px;color:var(--faint);font-size:13px}
.search span:first-of-type{flex:1}
.kbd{font:500 11px/1 var(--mono);border:1px solid var(--line2);border-radius:5px;padding:3px 5px}
.iconbtn{display:grid;place-items:center;width:36px;height:36px;flex:none;border-radius:10px;border:1px solid var(--line);background:var(--panel);color:var(--dim);cursor:pointer;position:relative}
.iconbtn:hover{color:var(--ink);border-color:var(--line2)}
.iconbtn svg{width:17px;height:17px}
.iconbtn .ic-sun,.iconbtn .ic-moon{display:inline-flex}
.iconbtn .ic-moon{display:none}
[data-theme="light"] .iconbtn .ic-sun{display:none}
[data-theme="light"] .iconbtn .ic-moon{display:inline-flex}

/* pills */
.pill{display:inline-flex;align-items:center;gap:6px;flex:none;white-space:nowrap;font:600 11.5px/1 var(--sans);padding:6px 10px;border-radius:999px;color:var(--faint);background:var(--panel2);border:1px solid var(--line2)}
.pill .dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{color:var(--ok);background:var(--ok-soft);border-color:var(--ok-line)}
.pill.warn{color:var(--warn);background:var(--warn-soft);border-color:var(--warn-line)}
.pill.bad{color:var(--bad);background:var(--bad-soft);border-color:var(--bad-line)}
.pill.dim{color:var(--faint);background:var(--panel2);border-color:var(--line2)}
.pill.testing{color:var(--accent);background:var(--accent-soft);border-color:var(--accent-line)}
.pill.live .dot,.pill.testing .dot{animation:qbpulse 1.1s infinite}
.dot{width:8px;height:8px;border-radius:50%;flex:none}

/* cards + generic */
.card{border:1px solid var(--line);background:var(--panel);border-radius:16px;padding:20px 22px;box-shadow:var(--shadow)}
.card.p0{padding:0;overflow:hidden}
.card.bd{padding:16px 18px}
.cardpad{padding:16px 20px}.bt{border-top:1px solid var(--line)}.bb{border-bottom:1px solid var(--line)}
.cardtitle{font-size:15px;font-weight:700;letter-spacing:-.015em}
.cardtitle-lg{font-size:16px;font-weight:700;letter-spacing:-.02em}
.cardrow{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--line)}
.col{display:flex;flex-direction:column;gap:16px}
.topdoc{font-size:13px;color:var(--dim);white-space:nowrap}.topdoc:hover{color:var(--ink)}
main{padding:34px 40px 96px;width:100%}
.notifpop{position:absolute;top:64px;right:34px;z-index:30;width:360px;border:1px solid var(--line2);border-radius:14px;background:var(--panel);box-shadow:var(--shadow);overflow:hidden;animation:qbrise .18s ease both}
.notifhead{display:flex;align-items:center;justify-content:space-between;padding:12px 15px;border-bottom:1px solid var(--line);font-size:13.5px;font-weight:700}
.notifrow{display:flex;gap:11px;align-items:center;padding:12px 15px;border-bottom:1px solid var(--line)}
.notifrow:hover{background:var(--panel2)}
.notiftitle{font-size:13px;font-weight:600}

/* pills */
.pill{display:inline-flex;align-items:center;gap:6px;flex:none;white-space:nowrap;font:600 11.5px/1 var(--sans);padding:6px 10px;border-radius:999px;color:var(--faint);background:var(--panel2);border:1px solid var(--line2)}
.pill .dot{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{color:var(--ok);background:var(--ok-soft);border-color:var(--ok-line)}
.pill.warn{color:var(--warn);background:var(--warn-soft);border-color:var(--warn-line)}
.pill.bad{color:var(--bad);background:var(--bad-soft);border-color:var(--bad-line)}
.pill.dim{color:var(--faint);background:var(--panel2);border-color:var(--line2)}
.pill.testing{color:var(--accent);background:var(--accent-soft);border-color:var(--accent-line)}
.pill.live .dot,.pill.testing .dot{animation:qbpulse 1.1s infinite}
.dot{width:8px;height:8px;border-radius:50%;flex:none}

/* cards + generic */
.card{border:1px solid var(--line);background:var(--panel);border-radius:16px;padding:20px 22px;box-shadow:var(--shadow)}
.card.p0{padding:0;overflow:hidden}
.card.bd{padding:16px 18px}
.cardpad{padding:16px 20px}.bt{border-top:1px solid var(--line)}.bb{border-bottom:1px solid var(--line)}
.cardtitle{font-size:15px;font-weight:700;letter-spacing:-.015em}
.cardtitle-lg{font-size:16px;font-weight:700;letter-spacing:-.02em}
.cardrow{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--line)}
.col{display:flex;flex-direction:column;gap:16px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px;align-items:start}
.ov2{align-items:stretch}
.ov2>.card{display:flex;flex-direction:column}
.ov2 .empty{flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:36px 20px}
.row-c{display:flex;align-items:center}.row-sb{display:flex;align-items:center;justify-content:space-between}.row-end{display:flex;align-items:flex-end;gap:16px}
.gap10{gap:10px}.gap11{gap:11px}.gap12{gap:12px}
.kick{font:600 11px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--faint)}
.bignum{font-size:26px;font-weight:700;letter-spacing:-.03em}
.empty{padding:40px 20px;text-align:center}
.banner{border:1px solid var(--line2);background:var(--panel2);border-radius:12px;padding:12px 14px;margin-bottom:16px;font-size:14px}
.banner.ok{border-color:var(--ok-line);background:var(--ok-soft);color:var(--ok)}
.banner.bad{border-color:var(--bad-line);background:var(--bad-soft);color:var(--bad)}
.banner.warn{border-color:var(--warn-line);background:var(--warn-soft);color:var(--warn)}
.banner code{background:rgba(0,0,0,.2);word-break:break-all}

/* overview */
.setupbar{display:flex;align-items:center;gap:16px;border:1px solid var(--accent-line);background:var(--accent-soft);border-radius:16px;padding:16px 18px;margin-bottom:22px}
.proclaim{display:flex;align-items:center;gap:16px;flex-wrap:wrap;border:1px solid var(--accent-line);background:linear-gradient(135deg,var(--accent-soft),transparent 62%);border-radius:18px;padding:20px 22px;margin-bottom:20px}
.proclaim h2{margin:0;font-size:19px;font-weight:750;letter-spacing:-.025em}
.steps{display:flex;flex-direction:column;gap:12px}
.step{display:flex;gap:14px;align-items:flex-start;border:1px solid var(--line);border-radius:16px;background:var(--panel);padding:16px 18px}
.step .snum{flex:none;width:26px;height:26px;border-radius:50%;border:1.5px solid var(--line2);display:grid;place-items:center;font:600 12px/1 var(--mono);color:var(--dim);margin-top:1px}
.step.done{opacity:.72}
.step.done .snum{background:var(--ok-soft);border-color:var(--ok-line);color:var(--ok)}
.step.now{border-color:var(--accent-line);box-shadow:0 0 0 1px var(--accent-soft)}
.step.now .snum{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.step.todo{opacity:.55}
.step .stitle{font-weight:650;letter-spacing:-.01em}
.setuplanes{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
@media (max-width:900px){.setuplanes{grid-template-columns:1fr}}
.lane{border:1px solid var(--line);border-radius:12px;padding:14px 15px;background:var(--panel2)}
.lane .lt{font:600 11px/1 var(--mono);letter-spacing:.07em;text-transform:uppercase;color:var(--faint);margin-bottom:9px}
.setup-ico{width:38px;height:38px;flex:none;border-radius:11px;display:grid;place-items:center;background:var(--panel);border:1px solid var(--accent-line);color:var(--accent)}
.setup-ico svg{width:19px;height:19px}.setup-t{font-size:14.5px;font-weight:700}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:16px}
.statrow{display:flex;align-items:baseline;gap:8px;margin-top:12px}
.statnum{font-size:30px;font-weight:700;letter-spacing:-.03em}
.delta{font-size:12.5px}.statnote{margin-top:12px}
.spark{display:flex;align-items:flex-end;gap:3px;height:30px;margin-top:14px}
.spark span{flex:1;border-radius:2px;background:var(--panel3);min-height:8%}
.mt15{margin-top:15px}
.actrow{display:flex;align-items:center;gap:14px;padding:14px 20px;border-bottom:1px solid var(--line);color:inherit}
.actrow:last-child{border-bottom:none}.actrow:hover{background:var(--panel2)}
.actrow-t{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sysrow{display:flex;align-items:center;gap:11px;padding:9px 0;border-top:1px solid var(--line)}
.sysrow:first-of-type{border-top:none}
.flow{display:flex;flex-direction:column}
.fstep{display:flex;gap:12px}
.fstep-rail{display:flex;flex-direction:column;align-items:center;flex:none}
.fnum{width:22px;height:22px;border-radius:50%;border:1px solid var(--line2);background:var(--panel2);display:grid;place-items:center;font:600 11px/1 var(--mono);color:var(--dim)}
.fnum.sm{width:18px;height:18px;font-size:10px}
.fstem{flex:1;width:1px;background:var(--line)}
.fbody{padding-bottom:16px}

/* runs */
.chips{display:flex;align-items:center;gap:8px;margin-bottom:16px;flex-wrap:wrap}
.chip{font-size:13px;font-weight:500;padding:7px 13px;border-radius:999px;border:1px solid var(--line);background:var(--panel);color:var(--dim)}
.chip:hover{color:var(--ink)}.chip.on{background:var(--accent-soft);border-color:var(--accent-line);color:var(--ink)}
.scrollx{overflow-x:auto}
.runhead,.runrow{display:grid;grid-template-columns:140px minmax(220px,2.4fr) 80px 80px 84px 110px;gap:14px;min-width:760px;align-items:center}
.runhead{padding:11px 20px;border-bottom:1px solid var(--line);background:var(--panel2);font:600 10.5px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--faint)}
.runrow{padding:14px 20px;border-bottom:1px solid var(--line);color:inherit}
.runrow:last-child{border-bottom:none}.runrow:hover{background:var(--panel2)}
.runrow-t{font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block}
.stream{display:flex;flex-direction:column;gap:12px}
.dayk{padding:10px 0 2px}.dayk:first-child{padding-top:0}
.scard{padding:18px 22px;gap:12px;color:inherit;transition:border-color .16s,transform .16s var(--ease-out)}
.scard:hover{border-color:var(--line2);transform:translateY(-1px)}
.scard.live{border-color:var(--accent-line)}
.scard-h{display:flex;align-items:center;gap:12px}.scard-h>span{white-space:nowrap}
.scard-t{font-size:16px;font-weight:600;letter-spacing:-.02em;line-height:1.35}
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
.backlink{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--dim);margin-bottom:16px}
.backlink:hover{color:var(--ink)}
.detailhead{display:flex;align-items:flex-start;gap:16px;margin-bottom:22px}
.detail-title{margin:12px 0 6px;font-size:28px;font-weight:700;letter-spacing:-.035em}
.detailgrid{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:20px;align-items:start}
@media(max-width:820px){.detailgrid{grid-template-columns:1fr}}
.detailcol{display:flex;flex-direction:column;gap:20px;min-width:0}
.detailcol>.fill{flex:1;display:flex;flex-direction:column}
.detailcol>.fill .log{flex:1}
.pipeline{display:flex;flex-direction:column}
.phase{display:flex;gap:13px}
.prail{display:flex;flex-direction:column;align-items:center;flex:none}
.pnode{width:20px;height:20px;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono);border:1px solid var(--line2);background:var(--panel2);color:var(--faint)}
.pnode.ok{background:var(--ok-soft);border-color:var(--ok-line);color:var(--ok)}
.pnode.accent{background:var(--accent-soft);border-color:var(--accent-line);color:var(--accent);animation:qbpulse 1.1s infinite}
.pnode.bad{background:var(--bad-soft);border-color:var(--bad-line);color:var(--bad)}
.pstem{flex:1;width:1px;background:var(--line);min-height:14px}
.pbody{padding-bottom:16px}
.log{padding:2px 0;font:400 12.5px/1.85 var(--mono);tab-size:2;color:var(--dim);background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.logline{white-space:pre-wrap}
.filelist{display:flex;flex-direction:column;gap:7px;color:var(--dim)}
.kv{display:flex;justify-content:space-between;font-size:12.5px;color:var(--dim)}
.checkrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line)}
.checkrow:first-of-type{border-top:none}
.checkg{width:16px;height:16px;flex:none;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono)}
.checkg.ok{background:var(--ok-soft);color:var(--ok)}.checkg.bad{background:var(--bad-soft);color:var(--bad)}.checkg.dim{background:var(--panel2);color:var(--faint)}.checkg.accent{background:var(--accent-soft);color:var(--accent)}

/* repos */
.repo-name{flex:1;min-width:0;font-size:14px;letter-spacing:-.01em;line-height:1.35}
.modelform{display:flex;gap:10px;align-items:center}.modelform select{flex:1}

/* forms */
label{display:block;font-size:12.5px;color:var(--dim);margin-bottom:6px;font-weight:500}
input,select,textarea{width:100%;background:var(--bg2);border:1px solid var(--line2);border-radius:10px;color:var(--ink);padding:10px 12px;font:400 14px/1.5 var(--sans);transition:border-color .15s,box-shadow .15s}
select{appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M6 9l6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;padding-right:38px}
input.mono,textarea.mono,input[type=password]{font:400 13px/1.5 var(--mono)}
input::placeholder,textarea::placeholder{color:var(--faint)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent-line);box-shadow:0 0 0 3px var(--accent-soft)}
input:disabled{color:var(--dim);opacity:1}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.row3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px}
.row-cred{display:grid;grid-template-columns:1fr 1.4fr;gap:14px}
.sectlabel{font:600 10.5px/1 var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);margin-bottom:12px}
.formactions{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.field{min-width:0}
@media(max-width:620px){.row2,.row3,.row-cred{grid-template-columns:1fr}}
.btn{display:inline-flex;align-items:center;gap:8px;border-radius:10px;padding:10px 16px;white-space:nowrap;font:600 13.5px/1 var(--sans);cursor:pointer;border:1px solid transparent}
.btn svg{width:16px;height:16px}
.btnp{background:var(--accent);color:var(--on-accent)}.btnp:hover{filter:brightness(1.08);color:var(--on-accent)}
.btns{background:var(--panel2);color:var(--ink);border-color:var(--line2)}.btns:hover{background:var(--panel3)}
.btnd{background:transparent;color:var(--bad);border-color:var(--bad-line)}.btnd:hover{background:var(--bad-soft)}
details>summary{cursor:pointer;color:var(--faint);font-size:13px;list-style:none}
details>summary::-webkit-details-marker{display:none}
.howto{margin:12px 0 0;padding-left:20px;color:var(--dim);font-size:13.5px;line-height:1.9}

/* connections */
.conn-head{display:flex;align-items:flex-start;gap:15px;padding:20px 22px}
.ico{width:40px;height:40px;flex:none;border-radius:11px;display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line);color:var(--ink)}
.ico.accent{color:var(--accent)}.ico svg{width:21px;height:21px}
.conn-foot{padding:18px 22px;border-top:1px solid var(--line);background:var(--bg2);display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.credchip{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--ok-line);background:var(--ok-soft);border-radius:12px;font-size:13.5px}
.testline{font-size:13px;color:var(--dim)}
.testline.ok{color:var(--ok)}.testline.bad{color:var(--bad)}

/* triggers */
.trow{display:flex;align-items:flex-start;gap:16px;padding:16px 0;border-top:1px solid var(--line)}
.trow:first-of-type{border-top:none}
.triginput{max-width:240px;margin-top:10px}
.toggle{flex:none;cursor:pointer;margin-top:2px;display:inline-block}
.toggle input{position:absolute;opacity:0;width:0;height:0}
.tracka{display:block;width:42px;height:24px;border-radius:999px;background:var(--panel3);border:1px solid var(--line2);position:relative;transition:background .16s,border-color .16s}
.knoba{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--faint);transition:left .24s cubic-bezier(.34,1.56,.64,1),background .16s}
.toggle input:checked + .tracka{background:var(--accent);border-color:var(--accent)}
.toggle input:checked + .tracka .knoba{left:20px;background:#fff}
.toggle input:focus-visible + .tracka{box-shadow:0 0 0 3px var(--accent-soft)}

/* alerts */
.alertrow{display:flex;align-items:center;gap:16px;padding:15px 0;border-top:1px solid var(--line)}
.switch{flex:none;width:42px;height:24px;border-radius:999px;background:var(--panel3);border:1px solid var(--line2);position:relative;transition:background .16s}
.switch.on{background:var(--accent);border-color:var(--accent)}
.switch .knob{position:absolute;top:2px;left:2px;width:18px;height:18px;border-radius:50%;background:var(--faint);transition:left .24s cubic-bezier(.34,1.56,.64,1),background .16s}
.switch.on .knob{left:20px;background:#fff}

/* team */
.person{display:flex;align-items:center;gap:14px;padding:14px 22px;border-bottom:1px solid var(--line)}
.person:last-child{border-bottom:none}
.inviteform{display:flex;gap:12px;align-items:flex-end}
.linkbad{background:none;border:none;color:var(--faint);font:400 12.5px/1 var(--sans);cursor:pointer;padding:0;width:60px;text-align:right}
.linkbad:hover{color:var(--bad)}

/* sign-in */
.mark path{stroke:var(--accent)}.mark rect{fill:var(--accent);animation:qbblink 1.2s steps(1) infinite}
.mark.draw path{stroke-dasharray:120;animation:qbdraw 1.1s var(--ease-out) both}
.pipe{display:flex;flex-direction:column}.pipe-s{display:flex;gap:13px}.pipe-rail{display:flex;flex-direction:column;align-items:center;flex:none}
.pipe-n{width:18px;height:18px;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono);background:var(--panel2);color:var(--faint);border:1px solid var(--line2)}
.pipe-s.ok .pipe-n{background:var(--ok-soft);color:var(--ok);border-color:var(--ok-line)}
.pipe-s.active .pipe-n{background:var(--accent-soft);color:var(--accent);border-color:var(--accent-line);animation:qbpulse 1.1s infinite}
.pipe-stem{flex:1;width:1px;background:var(--line);min-height:14px}.pipe-b{padding-bottom:16px;min-width:0}.pipe-s:last-child .pipe-b{padding-bottom:0}
.pipe-t{font-size:14px;font-weight:600;letter-spacing:-.015em}.pipe-s.pending .pipe-t{color:var(--dim)}.pipe-d{margin-top:3px;font-size:13px;line-height:1.55;color:var(--dim)}
.signin{min-height:100vh;display:grid;grid-template-columns:1fr 1fr}
.signin-left{display:flex;flex-direction:column;justify-content:center;padding:48px 6vw;position:relative}
.signin-brand{position:absolute;top:34px;left:6vw;display:flex;align-items:center;gap:10px;font-size:17px;letter-spacing:-.03em}
.signin-brand b{font-weight:800}.signin-brand .q{color:var(--accent)}
.signin-theme{position:absolute;top:30px;right:34px;width:34px;height:34px}
.signin-card{max-width:400px;width:100%;margin:0 auto}
.signin-card h1{margin:0 0 10px;font-size:31px;font-weight:700;letter-spacing:-.035em;line-height:1.15}
.signin-card .lead{margin:0 0 28px;font-size:15px;color:var(--dim);line-height:1.6}
.ghbtn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;background:var(--ink);color:var(--bg);border-radius:12px;padding:14px;font:700 15px/1 var(--sans)}
.ghbtn:hover{filter:brightness(.92);color:var(--bg)}.ghbtn svg{width:20px;height:20px}
.hr-label{display:flex;align-items:center;gap:12px;margin:26px 0}
.hr-label>span:first-child,.hr-label>span:last-child{flex:1;height:1px;background:var(--line)}
.hr-label .mono{font:500 11px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--faint)}
.wn{display:flex;gap:11px;align-items:flex-start}
.deny-ico{width:42px;height:42px;border-radius:12px;display:grid;place-items:center;background:var(--bad-soft);border:1px solid var(--bad-line);color:var(--bad);margin-bottom:18px}
.deny-ico svg{width:21px;height:21px}
.bad-note{border-color:var(--bad-line);background:var(--bad-soft);color:var(--bad);padding:14px 16px}
.signin-right{position:relative;overflow:hidden;border-left:1px solid var(--line);background:var(--bg2);display:flex;flex-direction:column;justify-content:center;padding:48px 5vw}
.glow{position:absolute;inset:0;background:radial-gradient(900px 480px at 70% 8%,var(--accent-soft),transparent 62%);pointer-events:none}
.showcase{position:relative;max-width:460px}
.showcase .kick{color:var(--accent);letter-spacing:.1em}
.showcase h2{margin:16px 0 14px;font-size:32px;font-weight:700;letter-spacing:-.038em;line-height:1.15}
.showcase .lead{margin:0 0 30px;font-size:15px;color:var(--dim);line-height:1.65}
.sc-card{box-shadow:0 24px 60px -40px rgba(0,0,0,.9)}
.sc-bar{display:flex;align-items:center;gap:8px;padding:12px 15px;border-bottom:1px solid var(--line);background:var(--panel2)}
.sc-bar .d{width:9px;height:9px;border-radius:50%;background:var(--line2)}
.sc-body{padding:16px 18px;display:flex;flex-direction:column;gap:14px}
.hair{height:1px;background:var(--line)}
.sc-step{display:flex;align-items:center;gap:11px}
.sc-stats{display:flex;gap:22px;margin-top:28px;flex-wrap:wrap}
.scn{white-space:nowrap;font:700 19px/1 var(--sans);letter-spacing:-.02em}
@media(max-width:900px){.signin{grid-template-columns:1fr}.signin-right{display:none}}

/* responsive shell */
@media(max-width:860px){
  .app{flex-direction:column}
  .side{position:static;height:auto;width:auto;flex-direction:row;align-items:center;gap:8px;overflow-x:auto;border-right:none;border-bottom:1px solid var(--line);padding:12px 14px}
  .side-logo{padding:0 6px 0 2px}.verchip,.spendcard,.legalrow,.acct-id{display:none}.side-foot{margin-left:auto;flex:none}.acct{border-top:none;padding-top:0;gap:10px}
  .nav{flex-direction:row;gap:4px}.navlink span,.navsect{display:none}.navdiv{display:none}.navlink{padding:9px}
  main{padding:22px 18px 70px}.topbar{padding:14px 18px}.search{display:none}.notifpop{right:18px;left:18px;width:auto}
}
@media(max-width:860px){.scard{padding:16px 16px}.scard-f{flex-wrap:wrap;row-gap:6px}.stg-sep{width:14px;margin:0 6px}.detailhead,.setupbar{flex-direction:column;align-items:flex-start}}
}
`;
}
