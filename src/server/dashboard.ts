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
import { signCookie, verifyCookie, generateToken, timingSafeEqualStr } from '../shared/crypto.ts';
import { verifyClaudeCredential, verifyFly } from '../shared/verify.ts';
import type { TenantStore, RepoSettings } from '../tenant/store.ts';
import type { Alert, AlertStore } from '../ports/index.ts';
import type { Mailer } from '../shared/email.ts';
import type { ModelInfo } from '../shared/models.ts';
import type { CredentialKind } from '../domain/types.ts';

export interface InstallStatus {
  installed: boolean;
  repoCount?: number;
  repos?: string[];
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
}

export interface RunDetail extends RunRow {
  events: Array<{ ts: string; kind: string; detail: Record<string, unknown> }>;
  policyVerdict: unknown;
  report: unknown;
  budgetCents: number;
  baseBranch: string;
  branchName: string | null;
}

export interface Snapshot {
  runs: RunRow[];
  spendCents: number;
  monthlyCapCents: number;
  perRunCapCents: number;
  maxCalls: number;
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
  flyDefaults: { app: string; image: string };
  openSignup: boolean;
  log?: (m: string) => void;
}

const COOKIE = 'qb_session';
const STATE = 'qb_state';
const INVITE = 'qb_invite';
const THEME = 'qb_theme';

type View = 'overview' | 'runs' | 'run' | 'repos' | 'conn' | 'triggers' | 'usage' | 'alerts' | 'invites';

// ------------------------------- plumbing -------------------------------

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers['cookie'] ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionLogin(req: IncomingMessage, sessionSecret: string): string | null {
  const c = cookies(req)[COOKIE];
  return c ? verifyCookie(c, sessionSecret) : null;
}

async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  return Object.fromEntries(params);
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
function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}
function themeCookie(req: IncomingMessage): 'dark' | 'light' {
  return cookies(req)[THEME] === 'light' ? 'light' : 'dark';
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
      html(res, 500, minimalPage('Not configured', 'This deployment is missing its GitHub OAuth credentials. An operator must set <code>GITHUB_APP_CLIENT_ID</code> and <code>GITHUB_OAUTH_CLIENT_SECRET</code>.', themeCookie(req)));
      return true;
    }
    const state = generateToken().slice(0, 24);
    const setCookies = [cookie(STATE, state, 600)];
    const invite = url.searchParams.get('invite');
    if (invite) setCookies.push(cookie(INVITE, invite, 600));
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', deps.clientId);
    authorize.searchParams.set('redirect_uri', `${deps.publicUrl}/auth/github/callback`);
    authorize.searchParams.set('state', state);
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
      const user = (await userRes.json()) as { login?: string };
      if (!user.login) throw new Error('no user');
      const login = user.login;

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
      deps.tenant.ensureAccount(login, isAdmin ? 'admin-seed' : 'oauth', isAdmin ? { role: 'admin' } : {});
      redirect(res, '/app', [
        cookie(COOKIE, signCookie(login, deps.sessionSecret), 604800),
        `${STATE}=; Path=/; Max-Age=0`,
        `${INVITE}=; Path=/; Max-Age=0`,
      ]);
    } catch (err) {
      deps.log?.(`[oauth] ${(err as Error).message}`);
      html(res, 502, minimalPage('Sign-in failed', 'Could not complete GitHub sign-in. Check the App OAuth config (client secret + callback URL).', themeCookie(req)));
    }
    return true;
  }

  if (path === '/auth/logout') {
    redirect(res, '/app', `${COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
    return true;
  }

  if (path === '/app' || path.startsWith('/app/')) {
    const theme = themeCookie(req);
    // Theme toggle works signed-in or out (the sign-in page has a toggle too).
    if (path === '/app/theme') {
      const to = url.searchParams.get('to') || '/app';
      const next = theme === 'dark' ? 'light' : 'dark';
      redirect(res, to.startsWith('/app') ? to : '/app', `${THEME}=${next}; SameSite=Lax; Path=/; Max-Age=31536000`);
      return true;
    }
    const login = sessionLogin(req, deps.sessionSecret);
    if (!login) {
      html(res, 200, signinPage(deps, theme, url.searchParams.get('denied') ? 'denied' : 'signin', null));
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
        const b = await readBody(req);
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
        const b = await readBody(req);
        apiToken = (b['apiToken'] ?? '').trim();
        app = (b['app'] ?? '').trim();
      }
      if (apiToken) return json(res, 200, await verifyFly(apiToken, app || undefined)), true;
      const f = deps.tenant.resolveFly(login, '');
      if (!f) return json(res, 200, { ok: false, detail: 'Enter a token above, or connect one, then test.' }), true;
      return json(res, 200, await verifyFly(f.apiToken, f.app)), true;
    }

    // connect actions
    if (req.method === 'POST' && path === '/app/api/credential') {
      const body = await readBody(req);
      const kind = (body['kind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
      const secret = (body['secret'] ?? '').trim();
      if (!secret) {
        deps.tenant.clearAccountCredential(login);
        redirect(res, '/app/connections?claude=cleared');
        return true;
      }
      const v = await verifyClaudeCredential(kind, secret);
      if (v.ok) deps.tenant.setAccountCredential(login, kind, secret);
      redirect(res, `/app/connections?claude=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(v.detail)}`);
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/fly') {
      const body = await readBody(req);
      const apiToken = (body['apiToken'] ?? '').trim();
      if (!apiToken) {
        deps.tenant.clearAccountFly(login);
        redirect(res, '/app/connections?fly=cleared');
        return true;
      }
      // Only the token is required; the sandbox app + image default (overridable).
      const app = (body['app'] ?? '').trim() || deps.flyDefaults.app;
      const image = (body['image'] ?? '').trim() || deps.flyDefaults.image;
      const v = await verifyFly(apiToken, app || undefined); // verify before saving
      if (v.ok && app && image) {
        deps.tenant.setAccountFly(login, apiToken, app, image);
        redirect(res, `/app/connections?fly=ok&msg=${encodeURIComponent(v.detail)}`);
      } else if (v.ok) {
        redirect(res, `/app/connections?fly=partial&msg=${encodeURIComponent('Token valid, but this deployment has no default sandbox image. Add an image ref under Advanced.')}`);
      } else {
        redirect(res, `/app/connections?fly=bad&msg=${encodeURIComponent(v.detail)}`);
      }
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/repo') {
      const body = await readBody(req);
      const repo = (body['repo'] ?? '').trim();
      if (repo.includes('/')) {
        const patch: Record<string, unknown> = { accountLogin: login };
        const model = (body['model'] ?? '').trim();
        patch['model'] = model || undefined; // '' = inherit account/platform default
        const budget = body['budgetCents'];
        if (budget) patch['budgetCents'] = Number.parseInt(budget, 10) || 0;
        const trigger: Record<string, string> = {};
        const tl = body['triggerLabel']?.trim();
        const ts = body['triggerSlug']?.trim();
        const tc = body['triggerCommand']?.trim();
        if (tl) trigger['label'] = tl;
        if (ts) trigger['slug'] = ts;
        if (tc) trigger['command'] = tc;
        if (Object.keys(trigger).length) patch['trigger'] = trigger;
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
        redirect(res, '/app/repositories?repo=ok');
      } else {
        redirect(res, '/app/repositories?repo=bad&msg=' + encodeURIComponent('Repository must be in owner/repo form.'));
      }
      return true;
    }

    if (req.method === 'POST' && path === '/app/api/repo/enabled') {
      const body = await readBody(req);
      const repo = (body['repo'] ?? '').trim();
      const enabled = body['enabled'] === 'true';
      if (repo.includes('/')) deps.tenant.setRepoSettings(repo, { enabled, accountLogin: login });
      redirect(res, '/app/repositories');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/model') {
      const body = await readBody(req);
      deps.tenant.setAccountModel(login, (body['model'] ?? '').trim() || null);
      redirect(res, '/app/repositories?model=ok');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/prreview') {
      const body = await readBody(req);
      const on = body['on'] === 'on';
      const maxAdds = Math.max(100, Number.parseInt(body['maxAdds'] ?? '', 10) || 7000);
      deps.tenant.setPrReview(login, on, maxAdds);
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/ci') {
      const body = await readBody(req);
      deps.tenant.setCiTriage(login, body['on'] === 'on');
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/budget') {
      const body = await readBody(req);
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
      const body = await readBody(req);
      const id = (body['id'] ?? '').trim();
      if (id) await deps.alerts.dismiss(login, id); // account-scoped inside the store
      redirect(res, '/app/alerts');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/triggers') {
      const body = await readBody(req);
      deps.tenant.setAccountTriggers(login, {
        labelOn: body['labelOn'] === 'on', label: (body['label'] ?? '').trim() || 'fix-me',
        slugOn: body['slugOn'] === 'on', slug: (body['slug'] ?? '').trim() || 'fix:',
        commandOn: body['commandOn'] === 'on', command: (body['command'] ?? '').trim() || '/fix',
      });
      redirect(res, '/app/triggers?saved=1');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/invite') {
      if (!isAdmin) return json(res, 403, { error: 'admin_only' }), true;
      const body = await readBody(req);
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
      const body = await readBody(req);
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
    else if (path === '/app/alerts') view = 'alerts';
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
    body = detail ? viewRunDetail(detail) : `<div class="card"><p class="dim">Run not found.</p></div>`;
  } else if (view === 'runs') body = viewRuns(snap, ctx.url);
  else if (view === 'repos') {
    const [inst, models] = await Promise.all([
      deps.verifyInstall(login).catch((): InstallStatus => ({ installed: false, repos: [], detail: '' })),
      deps.listModels().catch((): ModelInfo[] => []),
    ]);
    body = viewRepos(deps, login, ctx.url, snap, inst, models);
  } else if (view === 'conn') body = viewConnections(deps, login, ctx.url);
  else if (view === 'triggers') body = viewTriggers(deps, login, ctx.url);
  else if (view === 'usage') body = viewUsage(snap, ctx.url);
  else if (view === 'alerts') body = viewAlerts(await deps.alerts.list(login).catch(() => []), ctx.url);
  else if (view === 'invites') body = viewInvites(deps, ctx.url);
  else body = viewOverview(deps, login, snap);

  const titles: Record<View, [string, string]> = {
    overview: ['Overview', humanCount(snap.runs.length, 'run')],
    runs: ['Runs', `${activeCount} active`],
    run: ['Run detail', ''],
    repos: ['Repositories', humanCount(deps.tenant.listRepoSettingsForAccount(login).length, 'override')],
    conn: ['Connections', 'verified live'],
    triggers: ['Triggers', 'account defaults'],
    usage: ['Usage & budget', monthLabel()],
    alerts: ['Alerts', ''],
    invites: ['Team & invites', humanCount(deps.tenant.listEmailInvites().length, 'invite')],
  };
  const [title, sub] = titles[view];
  return shell({ view, title, sub, ctx, activeCount, snap, body, unread });
}

function shell(o: { view: View; title: string; sub: string; ctx: Ctx; activeCount: number; snap: Snapshot; body: string; unread: number }): string {
  const { ctx, snap } = o;
  const { login, isAdmin, theme } = ctx;
  const spendPct = o.snap.monthlyCapCents > 0 ? Math.min(100, Math.round((o.snap.spendCents / o.snap.monthlyCapCents) * 100)) : 0;
  const nav = (v: View | 'run', href: string, label: string, icon: string, extra = '') => {
    const on = o.view === v || (v === 'runs' && o.view === 'run');
    return `<a href="${href}" class="navlink${on ? ' on' : ''}">${icon}<span>${label}</span>${extra}</a>`;
  };
  const recent = snap.runs.slice(0, 3);
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot · ${escapeHtml(o.title)}</title>${HEAD}</head><body>
<div class="app">
  <aside class="side">
    <div class="side-logo">${LOGO(26)}<span><b>quell</b><span class="q">bot</span></span><span class="verchip">v0.1</span></div>
    <nav class="nav">
      ${nav('overview', '/app', 'Overview', NAV.overview)}
      ${nav('runs', '/app/runs', 'Runs', NAV.runs, o.activeCount ? `<span class="navbadge">${o.activeCount}</span>` : '')}
      ${nav('repos', '/app/repositories', 'Repositories', NAV.repos)}
      ${nav('usage', '/app/usage', 'Usage & budget', NAV.usage)}
      <div class="navdiv"></div>
      <div class="navsect">Settings</div>
      ${nav('conn', '/app/connections', 'Connections', NAV.conn)}
      ${nav('triggers', '/app/triggers', 'Triggers', NAV.triggers)}
      ${nav('alerts', '/app/alerts', 'Alerts', NAV.alerts, o.unread ? `<span class="navbadge">${o.unread}</span>` : '')}
      ${isAdmin ? nav('invites', '/app/invitations', 'Team & invites', NAV.invites) : ''}
    </nav>
    <div class="side-foot">
      <div class="spendcard">
        <div class="spendtop"><span class="dim">This month</span><span class="mono">${money(snap.spendCents)}</span></div>
        <div class="track"><span style="width:${spendPct}%" class="fill-accent"></span></div>
        <div class="faint sm">${spendPct}% of ${money(snap.monthlyCapCents)} monthly cap</div>
      </div>
      <div class="acct">
        <div class="avatar">${escapeHtml(initials(login))}</div>
        <div class="acct-id"><div class="acct-login">@${escapeHtml(login)}</div><div class="faint sm">${isAdmin ? 'Admin' : 'Member'}</div></div>
        <a href="/auth/logout" class="faint sm signout">Sign out</a>
      </div>
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1>${escapeHtml(o.title)}</h1>${o.sub ? `<span class="faint hsub">${escapeHtml(o.sub)}</span>` : ''}
      <div class="grow"></div>
      <div class="search"><svg viewBox="0 0 24 24" fill="none" width="15" height="15"><circle cx="11" cy="11" r="6.5" stroke="currentColor" stroke-width="1.7"/><path d="M16 16l4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><span>Search runs, repos…</span><span class="kbd">⌘K</span></div>
      <button class="iconbtn" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${ICON.sun}</span><span class="ic-moon">${ICON.moon}</span></button>
      <button class="iconbtn" id="bell" onclick="qbBell()" title="Recent activity"><span class="belldot"></span>${ICON.bell}</button>
      <a class="topdoc" href="https://quellbot.vercel.app" target="_blank" rel="noopener">Docs ↗</a>
    </header>
    <div class="notifpop" id="notifpop" hidden>
      <div class="notifhead"><span>Recent activity</span><a href="/app/runs" class="faint sm">All runs</a></div>
      ${recent.length ? recent.map((r) => `<a href="/app/run/${encodeURIComponent(r.id)}" class="notifrow"><span class="dot" style="background:${toneVar(statusTone(r.status))}"></span><div><div class="notiftitle">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</div><div class="faint sm mono">${escapeHtml(r.repo)}#${r.issue} · ${rel(r.createdAt)}</div></div></a>`).join('') : `<div class="notifrow faint sm">No activity yet.</div>`}
    </div>
    <main>${o.body}</main>
  </div>
</div>
<script>
function qbBell(){var p=document.getElementById('notifpop');if(p)p.hidden=!p.hidden;}
document.addEventListener('click',function(e){var p=document.getElementById('notifpop'),b=document.getElementById('bell');if(p&&!p.hidden&&!p.contains(e.target)&&b&&!b.contains(e.target))p.hidden=true;});
async function qbTest(kind){
  var pill=document.getElementById(kind+'-pill'),line=document.getElementById(kind+'-line'),prev=pill?pill.className:'';
  if(pill){pill.className='pill testing';pill.innerHTML='<span class="dot"></span>Testing…';}
  try{
    var opts={};
    if(kind==='claude'){var s=document.getElementById('claude-secret'),k=document.getElementById('claude-kind');if(s){var b=new URLSearchParams();b.set('secret',(s.value||'').trim());b.set('kind',k?k.value:'claude_oauth_token');opts={method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b.toString()};}}
    else if(kind==='fly'){var t=document.getElementById('fly-token'),a=document.getElementById('fly-app');if(t){var b2=new URLSearchParams();b2.set('apiToken',(t.value||'').trim());b2.set('app',a?(a.value||'').trim():'');opts={method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b2.toString()};}}
    var r=await fetch('/app/api/test/'+kind,opts),d=await r.json();
    if(pill){if(d.ok){pill.className='pill ok';pill.innerHTML='<span class="dot"></span>'+(kind==='github'?('Installed'+(d.repoCount?' · '+d.repoCount+' repos':'')):'Connected');}
      else{pill.className='pill '+(kind==='fly'?'warn':'bad');pill.innerHTML='<span class="dot"></span>'+(kind==='github'?'Not installed':(kind==='fly'?'Required':'Not connected'));}}
    if(line){line.className='testline '+(d.ok?'ok':(kind==='fly'?'':'bad'));line.textContent=d.detail||'';}
  }catch(e){if(pill)pill.className=prev;if(line)line.textContent='Test failed: '+e.message;}
}
window.addEventListener('DOMContentLoaded',function(){ if(document.getElementById('github-pill')) qbTest('github'); });
</script>
</body></html>`;
}

// ------------------------------- views -------------------------------

function viewOverview(deps: DashboardDeps, login: string, snap: Snapshot): string {
  const now = Date.now();
  const in30 = snap.runs.filter((r) => now - Date.parse(r.createdAt) < 30 * 864e5);
  const prs = in30.filter((r) => r.prNumber);
  const noFix = in30.filter((r) => r.status === 'no_fix').length;
  const blocked = in30.filter((r) => r.status === 'policy_blocked' || r.status === 'budget_exceeded').length;
  const successPct = in30.length ? Math.round((prs.length / in30.length) * 100) : 0;
  const spendPct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const setupLeft = (cred ? 0 : 1) + (fly ? 0 : 1) + 1; // claude, fly runner, first repo
  const recent = snap.runs.slice(0, 6);

  // Real 14-day sparkline from run timestamps.
  const days = 14;
  const buckets = new Array(days).fill(0) as number[];
  for (const r of in30) {
    const d = Math.floor((now - Date.parse(r.createdAt)) / 864e5);
    if (d >= 0 && d < days) buckets[days - 1 - d]! += 1;
  }
  const maxB = Math.max(1, ...buckets);
  const spark = `<div class="spark">${buckets.map((b, i) => `<span style="height:${Math.max(8, Math.round((b / maxB) * 100))}%${i >= days - 3 ? ';background:var(--accent)' : ''}"></span>`).join('')}</div>`;
  const last7 = in30.filter((r) => now - Date.parse(r.createdAt) < 7 * 864e5).length;

  const setup = (!cred || !fly)
    ? `<div class="setupbar">
        <div class="setup-ico">${ICON.spark}</div>
        <div class="grow"><div class="setup-t">Finish setting up quellbot</div><div class="dim sm">${setupLeft} step${setupLeft === 1 ? '' : 's'} left - connect a Claude credential, a Fly.io runner, and configure your first repository.</div></div>
        <a class="btn btnp" href="/app/connections">Open setup</a>
      </div>` : '';

  const statCard = (kick: string, num: string, sub: string, chart: string) =>
    `<div class="card stat"><div class="kick">${kick}</div><div class="statrow"><span class="statnum">${num}</span>${sub}</div>${chart}</div>`;

  return `${setup}
  <div class="stats">
    ${statCard('Runs · 30d', String(in30.length), last7 ? `<span class="delta ok">+${last7} · 7d</span>` : `<span class="delta dim">no activity</span>`, spark)}
    ${statCard('PRs opened', String(prs.length), `<span class="dim sm">of ${in30.length} runs</span>`, `<div class="dim sm statnote">${noFix} no-fix · ${blocked} blocked</div>`)}
    ${statCard('Success rate', successPct + '%', `<span class="ok sm">${prs.length} merged-ready</span>`, `<div class="track mt15"><span class="fill-ok" style="width:${successPct}%"></span></div>`)}
    ${statCard('Spend · 30d', money(snap.spendCents), `<span class="dim sm">of ${money(snap.monthlyCapCents)}</span>`, `<div class="track mt15"><span class="fill-accent" style="width:${spendPct}%"></span></div>`)}
  </div>
  <div class="grid2">
    <div class="card p0">
      <div class="cardrow"><div><div class="cardtitle">Live activity</div><div class="dim sm">Runs across your installed repositories</div></div><a href="/app/runs" class="dim sm">All runs →</a></div>
      ${recent.length ? recent.map(activityRow).join('') : emptyState('No runs yet', 'Open a <code>fix:</code> issue on an installed repo and it will appear here.')}
    </div>
    <div class="col">
      <div class="card">
        <div class="cardtitle mb14">System status</div>
        ${sysRow('GitHub App', 'Verified live', 'var(--ok)')}
        ${sysRow('Claude', cred ? `${cred.kind} · ${cred.lastFour}` : 'Not connected', cred ? 'var(--ok)' : 'var(--faint)')}
        ${sysRow('Fly.io runner', fly ? `app ${fly.app}` : 'Not connected - required', fly ? 'var(--ok)' : 'var(--warn)')}
        <a href="/app/connections" class="dim sm mt14 ib">Manage connections →</a>
      </div>
      <div class="card">
        <div class="cardtitle">How a fix happens</div>
        <div class="flow mt14">
          ${flowStep('1', 'Issue is triggered', 'A <code>fix:</code> slug, the <code>fix-me</code> label, or a <code>/fix</code> comment.', true)}
          ${flowStep('2', 'Agent works, credential-free', 'Claude Code runs in an isolated sandbox with deny-by-default egress.', true)}
          ${flowStep('3', 'Policy gate, then a PR', 'Never merges, never touches your default branch or CI.', false)}
        </div>
      </div>
    </div>
  </div>`;
}

function activityRow(r: RunRow): string {
  return `<a href="/app/run/${encodeURIComponent(r.id)}" class="actrow">
    ${pill(r.status)}
    <div class="grow min0"><div class="actrow-t">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</div><div class="faint sm mono mt3">${escapeHtml(r.repo)}#${r.issue} · ${escapeHtml(r.model)}</div></div>
    <div class="tar"><div class="mono b">${money(r.costCents)}</div><div class="faint sm mt4">${rel(r.createdAt)}</div></div>
  </a>`;
}
function sysRow(name: string, detail: string, color: string): string {
  return `<div class="sysrow"><span class="dot" style="background:${color}"></span><span class="grow b sm2">${escapeHtml(name)}</span><span class="dim sm tar">${escapeHtml(detail)}</span></div>`;
}
function flowStep(n: string, title: string, detail: string, stem: boolean): string {
  return `<div class="fstep"><div class="fstep-rail"><span class="fnum">${n}</span>${stem ? '<span class="fstem"></span>' : ''}</div><div class="fbody"><div class="b sm2">${title}</div><div class="dim sm mt2">${detail}</div></div></div>`;
}

function viewRuns(snap: Snapshot, url: URL): string {
  const filter = url.searchParams.get('filter') ?? 'all';
  const active = ['queued', 'preparing', 'running', 'policy_check', 'publishing'];
  const rows = snap.runs.filter((r) => {
    if (filter === 'active') return active.includes(r.status);
    if (filter === 'pr') return r.status === 'pr_opened';
    if (filter === 'blocked') return r.status === 'policy_blocked' || r.status === 'budget_exceeded';
    if (filter === 'nofix') return r.status === 'no_fix';
    return true;
  });
  const chip = (id: string, label: string, count: number) =>
    `<a href="/app/runs${id === 'all' ? '' : '?filter=' + id}" class="chip${filter === id ? ' on' : ''}">${label} <span class="mono sm">${count}</span></a>`;
  const cAll = snap.runs.length;
  const cActive = snap.runs.filter((r) => active.includes(r.status)).length;
  const cPr = snap.runs.filter((r) => r.status === 'pr_opened').length;
  const cBlocked = snap.runs.filter((r) => r.status === 'policy_blocked' || r.status === 'budget_exceeded').length;
  const cNoFix = snap.runs.filter((r) => r.status === 'no_fix').length;
  return `
  <div class="chips">${chip('all', 'All', cAll)}${chip('active', 'Active', cActive)}${chip('pr', 'PR opened', cPr)}${chip('blocked', 'Blocked', cBlocked)}${chip('nofix', 'No fix', cNoFix)}</div>
  <div class="card p0 scrollx">
    <div class="runhead"><span>Status</span><span>Issue</span><span>Model</span><span>Cost</span><span>Duration</span><span>Result</span></div>
    ${rows.length ? rows.map(runRow).join('') : emptyState('No runs', 'Runs will show up here as issues get triggered.')}
  </div>`;
}
function runRow(r: RunRow): string {
  const result = r.prNumber ? `PR #${r.prNumber}` : statusMeta(r.status).label;
  const resClass = r.prNumber ? 'ok' : statusTone(r.status) === 'bad' ? 'bad' : 'dim';
  return `<a href="/app/run/${encodeURIComponent(r.id)}" class="runrow">
    ${pill(r.status)}
    <span class="min0"><span class="runrow-t">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</span><span class="faint sm mono block mt3">${escapeHtml(r.repo)}#${r.issue} · ${rel(r.createdAt)}</span></span>
    <span class="mono sm dim">${escapeHtml(r.model.replace('claude-', ''))}</span>
    <span class="mono sm b">${money(r.costCents)}</span>
    <span class="mono sm dim">${dur(r.createdAt, r.finishedAt)}</span>
    <span class="sm ${resClass}">${escapeHtml(result)}</span>
  </a>`;
}

const STAGE: Record<string, number> = { queued: 0, preparing: 1, running: 2, policy_check: 3, publishing: 4, pr_opened: 5 };
function pipelineCard(status: string): string {
  const steps: Array<[string, string]> = [
    ['Triggered', 'Issue matched a trigger word'],
    ['Workspace staged', 'Cloned with a short-lived installation token'],
    ['Agent working', 'Claude Code in a credential-free sandbox'],
    ['Policy gate', 'Deterministic checks on the diff'],
    ['Branch pushed', 'The control plane pushes; the sandbox never can'],
    ['Pull request opened', 'For your review - quellbot never merges'],
  ];
  const live = isLive(status);
  const tone = statusTone(status);
  let stage = STAGE[status];
  if (stage === undefined) stage = status === 'policy_blocked' ? 3 : 2; // terminal failures stop mid-pipeline
  const rows = steps.map(([name, detail], i) => {
    let glyph = '', cls = 'dim';
    if (i < stage) { glyph = '✓'; cls = 'ok'; }
    else if (i === stage) { if (live) { glyph = '•'; cls = 'accent'; } else if (tone === 'bad') { glyph = '!'; cls = 'bad'; } else { glyph = '✓'; cls = 'ok'; } }
    const stem = i < steps.length - 1 ? '<span class="pstem"></span>' : '';
    return `<div class="phase"><div class="prail"><span class="pnode ${cls}">${glyph}</span>${stem}</div><div class="pbody"><div class="b sm2">${name}</div><div class="dim sm mt2">${detail}</div></div></div>`;
  }).join('');
  return `<div class="cardtitle mb18">Pipeline</div><div class="pipeline">${rows}</div>`;
}

function viewRunDetail(r: RunDetail): string {
  const events = r.events.slice(-8);
  const pct = r.budgetCents > 0 ? Math.min(100, Math.round((r.costCents / r.budgetCents) * 100)) : 0;
  const report = (r.report ?? {}) as { changedFiles?: string[]; summary?: string };
  const files = Array.isArray(report.changedFiles) ? report.changedFiles : [];
  const pv = (r.policyVerdict ?? {}) as { pass?: boolean; allowed?: boolean; reasons?: string[] };
  const gateOk = pv.pass ?? pv.allowed ?? (r.status === 'pr_opened' || r.status === 'publishing' ? true : undefined);
  return `
  <a href="/app/runs" class="backlink">← All runs</a>
  <div class="detailhead">
    <div class="grow min0">
      <div class="row-c gap10">${pill(r.status)}<span class="mono sm faint">${escapeHtml(r.id.slice(0, 14))}</span></div>
      <h2 class="detail-title">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</h2>
      <div class="mono sm dim">${escapeHtml(r.repo)}#${r.issue} · started ${rel(r.createdAt)}</div>
    </div>
    ${r.prNumber ? `<a class="btn btnp" href="https://github.com/${escapeAttr(r.repo)}/pull/${r.prNumber}" target="_blank" rel="noopener">${ICON.gh} View pull request</a>` : ''}
  </div>
  <div class="detailgrid">
    <div class="detailcol">
      <div class="card">${pipelineCard(r.status)}</div>
      <div class="card fill">
        <div class="cardtitle mb18">Run timeline</div>
        <div class="log">${events.length ? events.map((e) => {
          const d = e.detail as { from?: string; to?: string };
          const text = e.kind === 'state_change' && d.to ? `${d.from ?? ''} → ${d.to}` : e.kind;
          return `<div class="logline"><span class="faint">${rel(e.ts)}</span>  <span>${escapeHtml(text)}</span></div>`;
        }).join('') : '<div class="logline faint">No events recorded yet. Detailed agent logs run inside the sandbox and are not surfaced in v1.</div>'}</div>
      </div>
    </div>
    <div class="detailcol">
      <div class="card">
        <div class="cardtitle">Cost</div>
        <div class="bignum mt12">${money(r.costCents)}<span class="dim sm nrm"> of ${money(r.budgetCents)} run cap</span></div>
        <div class="track mt10"><span style="width:${pct}%" class="fill-accent"></span></div>
        <div class="kv mt13"><span class="dim">Model</span><span class="mono">${escapeHtml(r.model.replace('claude-', ''))}</span></div>
        <div class="kv mt7"><span class="dim">Branch</span><span class="mono">${escapeHtml(r.branchName || '-')}</span></div>
      </div>
      <div class="card fill">
        <div class="cardtitle">Policy gate</div>
        <div class="dim sm mb12">Deterministic checks, run before any push.</div>
        ${checkRow('Verdict', gateOk === undefined ? 'pending' : gateOk ? 'passed' : 'blocked', gateOk === false ? 'bad' : gateOk ? 'ok' : 'dim')}
        ${(pv.reasons ?? []).slice(0, 5).map((x) => checkRow(x, '', 'bad')).join('')}
        ${files.length ? `<div class="hair mt14 mb14"></div><div class="dim sm mb12">Changed files</div><div class="filelist">${files.map((f) => `<span class="mono sm">${escapeHtml(f)}</span>`).join('')}</div>` : ''}
      </div>
    </div>
  </div>`;
}
function checkRow(name: string, val: string, tone: string): string {
  const glyph = tone === 'ok' ? '✓' : tone === 'bad' ? '!' : '';
  return `<div class="checkrow"><span class="checkg ${tone}">${glyph}</span><span class="grow sm2">${escapeHtml(name)}</span>${val ? `<span class="mono sm faint">${escapeHtml(val)}</span>` : ''}</div>`;
}

function viewRepos(deps: DashboardDeps, login: string, url: URL, snap: Snapshot, inst: InstallStatus, models: ModelInfo[]): string {
  const overrides = deps.tenant.listRepoSettingsForAccount(login);
  const names = new Set<string>();
  (inst.repos ?? []).forEach((n) => names.add(n));
  overrides.forEach((o) => names.add(o.repo));
  const list = [...names];
  const pre = url.searchParams.get('repo') ?? '';
  const preS = (pre ? deps.tenant.getRepoSettings(pre) : {}) as RepoSettings;
  const curModel = deps.tenant.getAccountModel(login) ?? '';
  const modelOpts = (selected: string, inheritLabel: string) =>
    `<option value=""${selected ? '' : ' selected'}>${inheritLabel}</option>` +
    models.map((m) => `<option value="${escapeAttr(m.id)}"${selected === m.id ? ' selected' : ''}>${escapeHtml(m.name)}</option>`).join('');
  const defaultCard = `<div class="card">
    <div class="row-c gap10"><div class="cardtitle">Default model</div><span class="dim sm ml-a">applies to all your repos</span></div>
    <p class="dim sm mt4 mw62">The model quellbot runs unless a repository overrides it. This list is fetched live from Anthropic and cached, so new models show up on their own.</p>
    <form method="POST" action="/app/api/model" class="modelform mt14"><select name="model" class="grow">${modelOpts(curModel, 'Platform default')}</select><button class="btn btnp" type="submit">Save</button></form>
  </div>`;

  const cards = list.map((name) => {
    const s = deps.tenant.getRepoSettings(name);
    const rr = snap.runs.filter((r) => r.repo.toLowerCase() === name.toLowerCase());
    const prs = rr.filter((r) => r.prNumber).length;
    const spend = rr.reduce((a, r) => a + r.costCents, 0);
    const custom = Boolean(s.modelTier || s.budgetCents || s.trigger || s.credential || s.fly || s.env);
    const enabled = s.enabled !== false;
    const tags: string[] = [];
    if (s.model) tags.push(s.model.replace('claude-', '')); else if (s.modelTier) tags.push(s.modelTier);
    if (s.budgetCents) tags.push(`${s.budgetCents}¢/run`);
    if (s.trigger?.slug) tags.push(`slug:${s.trigger.slug}`);
    if (s.trigger?.label) tags.push(`label:${s.trigger.label}`);
    if (s.trigger?.command) tags.push(`cmd:${s.trigger.command}`);
    if (s.credential) tags.push('repo-token');
    if (s.fly) tags.push('own-fly');
    if (!tags.length) tags.push('inherits defaults');
    const dayN = 12;
    const buckets = new Array(dayN).fill(0) as number[];
    for (const r of rr) { const d = Math.floor((Date.now() - Date.parse(r.createdAt)) / 864e5); if (d >= 0 && d < dayN) buckets[dayN - 1 - d]! += 1; }
    const maxB = Math.max(1, ...buckets);
    const spark = `<div class="spark rspark mt16">${buckets.map((bb, i) => `<span style="height:${Math.max(8, Math.round((bb / maxB) * 100))}%${i >= dayN - 3 && bb > 0 ? ';background:var(--accent)' : ''}"></span>`).join('')}</div>`;
    const stat = rr.length ? `${rr.length} run${rr.length === 1 ? '' : 's'} · ${prs} PR${prs === 1 ? '' : 's'} · ${money(spend)}` : 'no runs yet';
    return `<div class="card repocard${enabled ? '' : ' off'}" data-name="${escapeAttr(name.toLowerCase())}">
      <div class="repohead">${ICON.repoSm}<span class="mono b repo-name">${escapeHtml(name)}</span>${enabled ? `<span class="pill ${custom ? 'ok' : 'dim'}"><span class="dot"></span>${custom ? 'Custom' : 'Default'}</span>` : '<span class="pill bad"><span class="dot"></span>Off</span>'}</div>
      <div class="tags mt14">${tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('')}</div>
      ${spark}
      <div class="repofoot"><span class="dim sm">${stat}</span><span class="row-c gap12"><form method="POST" action="/app/api/repo/enabled" class="rtoggle"><input type="hidden" name="repo" value="${escapeAttr(name)}"><input type="hidden" name="enabled" value="${enabled ? 'false' : 'true'}"><button type="submit" class="dim sm" style="background:none;border:0;cursor:pointer;font:inherit">${enabled ? 'Disable' : 'Enable'}</button></form><a class="dim sm" href="/app/repositories?repo=${encodeURIComponent(name)}#form">Configure →</a></span></div>
    </div>`;
  }).join('');

  const cardsBlock = list.length
    ? `<div class="repogrid" id="repolist">${cards}</div>`
    : inst.installed === false
      ? `<div class="card"><div class="conn-head" style="padding:0"><div class="ico">${ICON.gh}</div><div class="grow min0"><div class="cardtitle">No repositories yet</div><p class="dim sm mt3">${escapeHtml(inst.detail || 'Install the quellbot App on your repositories to see them here.')}</p></div><a class="btn btnp" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">Install on GitHub ↗</a></div></div>`
      : '';

  const val = (v?: string | number) => (v || v === 0 ? ` value="${escapeAttr(String(v))}"` : '');

  const toolbar = list.length
    ? `<div class="card"><div class="row-c gap10"><div class="cardtitle">Your repositories</div><span id="repoinfo" class="dim sm ml-a"></span></div><div class="row-c gap10 mt12"><input id="reposearch" placeholder="Filter repositories by name…" autocomplete="off" style="flex:1;min-width:0;padding:10px 12px;border:1px solid var(--line2);background:var(--panel2);border-radius:9px;color:var(--ink);font:inherit"><button id="repoprev" class="btn btns" type="button">Prev</button><button id="reponext" class="btn btns" type="button">Next</button></div></div>`
    : '';
  const reposScript = `<script>
(function(){
  var PAGE=24, page=1;
  var grid=document.getElementById('repolist'); if(!grid) return;
  var cards=[].slice.call(grid.querySelectorAll('.repocard'));
  var search=document.getElementById('reposearch'), info=document.getElementById('repoinfo');
  var prev=document.getElementById('repoprev'), next=document.getElementById('reponext');
  function apply(){
    var q=(search.value||'').toLowerCase().trim();
    var matched=cards.filter(function(c){return !q || (c.getAttribute('data-name')||'').indexOf(q)>=0;});
    var pages=Math.max(1, Math.ceil(matched.length/PAGE));
    if(page>pages) page=pages; if(page<1) page=1;
    cards.forEach(function(c){c.style.display='none';});
    matched.slice((page-1)*PAGE, page*PAGE).forEach(function(c){c.style.display='';});
    info.textContent = matched.length + (matched.length===1?' repository':' repositories') + (pages>1?(' \u00b7 page '+page+' of '+pages):'');
    prev.disabled = page<=1; next.disabled = page>=pages;
  }
  search.addEventListener('input', function(){page=1; apply();});
  prev.addEventListener('click', function(){page--; apply();});
  next.addEventListener('click', function(){page++; apply();});
  apply();
})();
</script>`;

  return `
  ${flash(url)}
  <style>.repocard.off{opacity:.5}.repocard.off .repo-name{text-decoration:line-through}#repoprev:disabled,#reponext:disabled{opacity:.4;cursor:default}</style>
  <div class="col">
  ${defaultCard}
  ${toolbar}
  ${cardsBlock}
  ${reposScript}
  <div class="card" id="form">
    <div class="cardtitle-lg">${pre ? 'Configure ' + escapeHtml(pre) : 'Add or override a repository'}</div>
    <p class="dim sm mt4 mw62">Override the model, budget, or trigger words for one repo. Blank fields inherit your account defaults.</p>
    <form method="POST" action="/app/api/repo">
      <div class="row2 mt20">
        <div class="field"><label>Repository <span class="faint">(owner/repo)</span></label><input name="repo" placeholder="acme/api"${val(pre)} required></div>
        <div class="field"><label>Model <span class="faint">(override)</span></label><select name="model">${modelOpts(preS.model ?? '', 'Inherit account default')}</select></div>
      </div>
      <div class="row2 mt14">
        <div class="field"><label>Per-run budget <span class="faint">(cents)</span></label><input name="budgetCents" type="number" placeholder="inherit · 100"${val(preS.budgetCents)} class="mono"></div>
        <div class="field"><label>Extra run env <span class="faint">(KEY=value per line)</span></label><input name="env" placeholder="NODE_ENV=test" class="mono"></div>
      </div>
      <div class="sectlabel mt22">Triggers</div>
      <div class="row3">
        <div class="field"><label>Label</label><input name="triggerLabel" placeholder="fix-me"${val(preS.trigger?.label)} class="mono"></div>
        <div class="field"><label>Opening slug</label><input name="triggerSlug" placeholder="fix:"${val(preS.trigger?.slug)} class="mono"></div>
        <div class="field"><label>Comment command</label><input name="triggerCommand" placeholder="/fix"${val(preS.trigger?.command)} class="mono"></div>
      </div>
      <div class="formactions mt22"><button class="btn btnp" type="submit">Save repository</button>${pre ? '<a class="btn btns" href="/app/repositories">Cancel</a>' : ''}</div>
    </form>
  </div>
  </div>`;
}

function viewConnections(deps: DashboardDeps, login: string, url: URL): string {
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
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
        ${cred ? `<div class="credchip"><span class="mono sm ok">${escapeHtml(cred.kind)}</span><span class="mono sm dim">••••${escapeHtml(cred.lastFour.replace(/^…/, ''))}</span><span class="ml-a dim sm">${cred.kind === 'claude_oauth_token' ? 'Subscription · flat rate' : 'API key · metered'}</span></div>` : ''}
        <form method="POST" action="/app/api/credential">
          <div class="row-cred mt${cred ? '18' : '0'}">
            <div class="field"><label>Credential type</label><select name="kind" id="claude-kind"><option value="claude_oauth_token">Claude subscription token (recommended)</option><option value="anthropic_api_key">Anthropic API key</option></select></div>
            <div class="field"><label>${cred ? 'Replace token or key' : 'Token or key'}</label><input name="secret" id="claude-secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off" class="mono"></div>
          </div>
          <div class="formactions mt18">
            <button class="btn btnp" type="submit">Verify &amp; save</button>
            <button class="btn btns" type="button" onclick="qbTest('claude')">Test connection</button>
            ${cred ? '<button class="btn btnd ml-a" type="submit" name="secret" value="">Disconnect</button>' : ''}
          </div>
        </form>
        <p class="testline mt10" id="claude-line">${cred ? `Connected - ${escapeHtml(cred.kind)}` : ''}</p>
        <details class="mt16"><summary>How to get a subscription token</summary><ol class="howto"><li>Install Claude Code: <code>npm i -g @anthropic-ai/claude-code</code></li><li>Run <code>claude setup-token</code> and log in with your subscription.</li><li>Paste the <code>sk-ant-oat01-…</code> value. Stored encrypted; never enters a sandbox.</li></ol></details>
      </div>
    </div>

    <div class="card p0">
      <div class="conn-head"><div class="ico">${ICON.fly}</div><div class="grow min0"><div class="cardtitle">Fly.io <span class="warn nrm sm">· required</span></div><p class="dim sm mt3">Fixes run in your own ephemeral Fly Machines. Just paste your Fly API token - the sandbox app and image default automatically (override under Advanced).</p></div>
        <span class="pill ${fly ? 'ok' : 'warn'}" id="fly-pill"><span class="dot"></span>${fly ? 'Connected' : 'Required'}</span></div>
      <div class="cardpad bt">
        <form method="POST" action="/app/api/fly">
          <label>Fly API token</label><input name="apiToken" id="fly-token" type="password" placeholder="fm2_…" autocomplete="off" class="mono">
          <details class="mt14"><summary>Advanced - sandbox app &amp; image (optional)</summary>
            <div class="row2 mt12">
              <div class="field"><label>Sandbox app</label><input name="app" id="fly-app" placeholder="${escapeAttr(deps.flyDefaults.app || 'quellbot-sandbox')}" value="${fly ? escapeAttr(fly.app) : ''}" class="mono"></div>
              <div class="field"><label>Image ref</label><input name="image" placeholder="uses deployment default" class="mono"></div>
            </div>
            <p class="faint sm mt6">Leave blank to use the deployment defaults.</p>
          </details>
          <div class="formactions mt18"><button class="btn btnp" type="submit">Verify &amp; save</button><button class="btn btns" type="button" onclick="qbTest('fly')">Test connection</button>${fly ? '<button class="btn btnd ml-a" type="submit" name="apiToken" value="">Disconnect</button>' : ''}</div>
        </form>
        <p class="testline mt10" id="fly-line">${fly ? `Connected - app ${escapeHtml(fly.app)}, token ${escapeHtml(fly.lastFour)}` : ''}</p>
      </div>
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
      <p class="dim sm mt4 mb6 mw62">These apply to every repository on your account. Turn a mechanism off to disable it entirely, or change the word it listens for. Per-repo overrides win over these.</p>
      <form method="POST" action="/app/api/triggers">
        ${row('Opening slug', 'Issues whose title or body starts with this word are fixed.', 'slugOn', t.slugOn, 'slug', t.slug)}
        ${row('Label', 'Adding this label to an issue triggers a fix.', 'labelOn', t.labelOn, 'label', t.label)}
        ${row('Comment command', 'Commenting this on an issue triggers a fix.', 'commandOn', t.commandOn, 'command', t.command)}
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
          <div class="grow min0"><div class="b sm2">Explain failed CI runs</div><div class="dim sm mt2">Needs the <b>Workflow run</b> event enabled on the GitHub App. Skips runs with no failed job.</div></div>
          <label class="toggle"><input type="checkbox" name="on"${ci.on ? ' checked' : ''}><span class="tracka"><span class="knoba"></span></span></label>
        </div>
        <div class="formactions mt20"><button class="btn btnp" type="submit">Save</button></div>
      </form>
    </div>
    <div class="card soft"><div class="dim sm">Trigger resolution: <b>per-repo override → your account default → global</b>. A disabled mechanism is skipped everywhere unless a specific repo re-enables it in Repositories → Configure.</div></div>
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
        <div><div class="kick">Spend this month</div><div class="bignum mt10">${money(snap.spendCents)}<span class="dim nrm sm"> of ${money(snap.monthlyCapCents)} cap</span></div></div>
      </div>
      <div class="track lg mt18"><span style="width:${pct}%" class="fill-accent"></span></div>
      <div class="row-sb faint sm mt9"><span>${monthLabel()}</span><span>${pct}% used</span></div>
    </div>
    <div class="card">
      <div class="cardtitle mb16">By repository</div>
      ${repos.length ? repos.map(([name, cents]) => `<div class="mb15"><div class="row-sb sm mb7"><span class="mono">${escapeHtml(name)}</span><span class="mono b">${money(cents)}</span></div><div class="track"><span style="width:${Math.round((cents / max) * 100)}%" class="fill-accent"></span></div></div>`).join('') : emptyState('No spend yet', 'Costs appear here once runs complete.')}
    </div>
    <div class="card">
      <div class="cardtitle">Budget caps</div>
      <p class="dim sm mt4 mb18">The gateway enforces these with an atomic debit, it does not ask the agent nicely. Blank a field to fall back to the deployment default.</p>
      <form method="POST" action="/app/api/budget">
        <div class="row3">
          <div class="field"><label>Monthly cap <span class="faint">(USD)</span></label><input name="monthlyCap" type="number" min="0" step="0.01" value="${(snap.monthlyCapCents / 100).toFixed(2)}" class="mono"></div>
          <div class="field"><label>Per-run cap <span class="faint">(USD)</span></label><input name="perRunCap" type="number" min="0" step="0.01" value="${(snap.perRunCapCents / 100).toFixed(2)}" class="mono"></div>
          <div class="field"><label>Max model calls / run</label><input value="${snap.maxCalls}" disabled class="mono"></div>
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

export function signinPage(deps: DashboardDeps, theme: 'dark' | 'light', state: 'signin' | 'invite' | 'denied', login: string | null): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  const left = state === 'denied'
    ? `<div class="deny-ico">${ICON.warn}</div>
       <h1>${login ? '@' + escapeHtml(login) : 'This account'} isn't on the invite list</h1>
       <p class="lead">This is an invitation-only deployment. An admin has to add your GitHub account before you can sign in.</p>
       <div class="card bd"><div class="dim sm">Ask an admin to send an invite to your email, then return here. If you're the operator, add your login to <code>ADMIN_LOGINS</code>.</div></div>
       <a class="btn btns mt22" href="/auth/github">Try a different account</a>`
    : `<h1>Sign in to quellbot</h1>
       <p class="lead">Sign in with your GitHub account to get started. New here? Signing in creates your account, no invitation needed.</p>
       ${misconfigured
        ? `<div class="card bad-note">This deployment hasn't finished OAuth setup yet - an operator must set the GitHub App client secret.</div>`
        : `<a class="ghbtn" href="/auth/github">${ICON.gh} Continue with GitHub</a>`}
       <div class="hr-label"><span></span><span class="mono">What happens next</span><span></span></div>
       <div class="col gap12">
         <div class="wn"><span class="fnum sm">1</span><span class="dim sm">GitHub confirms who you are; quellbot never sees your password.</span></div>
         <div class="wn"><span class="fnum sm">2</span><span class="dim sm">Your account is created, then the setup guide walks you through the three connections.</span></div>
       </div>`;
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title>${HEAD}</head><body>
<div class="signin">
  <div class="signin-left">
    <div class="signin-brand">${LOGO(24)}<span><b>quell</b><span class="q">bot</span></span></div>
    <button class="iconbtn signin-theme" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${ICON.sun}</span><span class="ic-moon">${ICON.moon}</span></button>
    <div class="signin-card">${left}</div>
  </div>
  <div class="signin-right">
    <div class="glow"></div>
    <div class="showcase">
      <div class="kick">Issue → pull request</div>
      <h2>The agent writes the fix. You still hold the merge button.</h2>
      <p class="lead">Every run is credential-free, budget-capped, and passes a deterministic policy gate before a single line reaches your remote.</p>
      <div class="card sc-card p0">
        <div class="sc-bar"><span class="d"></span><span class="d"></span><span class="d"></span><span class="mono sm faint ml6">acme/api · issue #412</span></div>
        <div class="sc-body">
          <div class="row-c gap11"><span class="avatar sm">MK</span><div><div class="b sm2">fix: budget debit races when two runs start together</div><div class="faint sm mt3">opened 2 minutes ago</div></div></div>
          <div class="hair"></div>
          ${scStep('✓', 'Workspace cloned and staged', '0:08', 'ok')}
          ${scStep('•', 'Agent working in the sandbox', '1:12', 'accent')}
          ${scStep('', 'Policy gate', '-', 'dim')}
          ${scStep('', 'Pull request opened for review', '-', 'dim')}
        </div>
      </div>
      <div class="sc-stats"><div><div class="scn">7</div><div class="dim sm mt5">security invariants</div></div><div><div class="scn">0</div><div class="dim sm mt5">credentials in the sandbox</div></div><div><div class="scn">MIT</div><div class="dim sm mt5">self-hosted, your keys</div></div></div>
    </div>
  </div>
</div></body></html>`;
}
function scStep(glyph: string, text: string, time: string, tone: string): string {
  return `<div class="sc-step"><span class="checkg ${tone}">${glyph}</span><span class="grow sm ${tone === 'dim' ? 'faint' : ''}">${text}</span><span class="mono sm faint">${time}</span></div>`;
}

function minimalPage(title: string, body: string, theme: 'dark' | 'light'): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · quellbot</title>${HEAD}</head><body>
<div class="signin"><div class="signin-left"><div class="signin-brand">${LOGO(24)}<span><b>quell</b><span class="q">bot</span></span></div><div class="signin-card"><h1>${escapeHtml(title)}</h1><p class="lead">${body}</p></div></div><div class="signin-right"><div class="glow"></div></div></div></body></html>`;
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
  if (q.get('repo') === 'ok') return banner('ok', 'Repository settings saved.');
  if (q.get('model') === 'ok') return banner('ok', 'Default model saved.');
  if (q.get('repo') === 'bad') return banner('bad', m);
  if (q.get('invite') === 'sent') return banner('ok', `Invitation emailed to ${m}.`);
  if (q.get('invite') === 'link') return banner('warn', `Invite created. Email isn't configured, so share this link:<br><code>${m}</code>`);
  if (q.get('invite') === 'bad') return banner('bad', m);
  return '';
}
function banner(tone: string, msg: string): string {
  return `<div class="banner ${tone}">${msg}</div>`;
}

function money(cents: number): string {
  return '$' + (Math.max(0, cents) / 100).toFixed(2);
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
  return `<svg class="mark" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="M7 32 14 19 21 45 28 24 34 36Q38 32 44 32H57" fill="none" stroke="#E0531F" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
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
};

// ------------------------------- styles -------------------------------

const HEAD = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Geist:wght@300..800&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet"><style>${STYLE()}</style><script>function qbTheme(){var e=document.documentElement,n=e.getAttribute('data-theme')==='light'?'dark':'light';e.setAttribute('data-theme',n);try{localStorage.setItem('qb_theme',n);}catch(x){}document.cookie='qb_theme='+n+'; Path=/; Max-Age=31536000; SameSite=Lax';}</script>`;

function STYLE(): string {
  return `
*{box-sizing:border-box}
:root{
  --bg:#0a0a0b;--bg2:#0e0e10;--panel:#141416;--panel2:#1a1b1e;--panel3:#212227;
  --line:#252529;--line2:#33333a;--ink:#f5f4f2;--dim:#a2a19b;--faint:#6d6c67;
  --accent:#e0531f;--accent-ink:#ff7a4d;--accent-soft:rgba(224,83,31,.14);--accent-line:rgba(224,83,31,.42);
  --ok:#4bb36b;--ok-soft:rgba(75,179,107,.13);--ok-line:rgba(75,179,107,.35);
  --warn:#e0a94b;--warn-soft:rgba(224,169,75,.13);--warn-line:rgba(224,169,75,.35);
  --bad:#ef5b46;--bad-soft:rgba(239,91,70,.13);--bad-line:rgba(239,91,70,.35);
  --shadow:0 1px 0 rgba(255,255,255,.02) inset,0 18px 40px -28px rgba(0,0,0,.9);
  --mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
  --sans:"Geist",ui-sans-serif,-apple-system,system-ui,sans-serif;
}
[data-theme="light"]{
  --bg:#f7f6f3;--bg2:#fbfaf8;--panel:#ffffff;--panel2:#f4f2ee;--panel3:#ebe8e2;
  --line:#e5e1d9;--line2:#d6d1c7;--ink:#171614;--dim:#6b6862;--faint:#96928a;
  --accent:#c9451a;--accent-ink:#b83e15;--accent-soft:rgba(201,69,26,.10);--accent-line:rgba(201,69,26,.30);
  --ok:#2f8f52;--ok-soft:rgba(47,143,82,.10);--ok-line:rgba(47,143,82,.28);
  --warn:#a3760f;--warn-soft:rgba(163,118,15,.10);--warn-line:rgba(163,118,15,.28);
  --bad:#c9392a;--bad-soft:rgba(201,57,42,.09);--bad-line:rgba(201,57,42,.26);
  --shadow:0 1px 2px rgba(23,22,20,.04),0 14px 32px -26px rgba(23,22,20,.5);
}
body{margin:0;background:var(--bg);color:var(--ink);font:400 15px/1.6 var(--sans);letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
a{color:inherit;text-decoration:none}
::selection{background:var(--accent-soft)}
.mono{font-family:var(--mono)}.b{font-weight:600}.nrm{font-weight:400}.dim{color:var(--dim)}.faint{color:var(--faint)}
.sm{font-size:12.5px}.sm2{font-size:13.5px}.grow{flex:1}.min0{min-width:0}.ml-a{margin-left:auto}.ib{display:inline-block}.block{display:block}.tar{text-align:right}.inl{display:inline}
.mt2{margin-top:2px}.mt3{margin-top:3px}.mt4{margin-top:4px}.mt5{margin-top:5px}.mt7{margin-top:7px}.mt9{margin-top:9px}.mt10{margin-top:10px}.mt12{margin-top:12px}.mt13{margin-top:13px}.mt14{margin-top:14px}.mt16{margin-top:16px}.mt18{margin-top:18px}.mt20{margin-top:20px}.mt22{margin-top:22px}
.mb6{margin-bottom:6px}.mb7{margin-bottom:7px}.mb12{margin-bottom:12px}.mb14{margin-bottom:14px}.mb15{margin-bottom:15px}.mb16{margin-bottom:16px}.mb18{margin-bottom:18px}
.mw62{max-width:62ch}.mw820{max-width:820px}.mw880{max-width:880px}.w60{width:60px}.ml6{margin-left:6px}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.accent{color:var(--accent)}
code{font-family:var(--mono);font-size:12px;background:var(--panel2);border:1px solid var(--line);padding:2px 6px;border-radius:6px;color:var(--accent-ink)}
@keyframes qbpulse{0%,100%{opacity:1}50%{opacity:.2}}
@keyframes qbrise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
/* motion: a gentle content rise on load, physical hover lifts, spring toggles */
main{animation:qbrise .28s cubic-bezier(.2,.8,.2,1) both}
.card{transition:border-color .16s ease}
.tile,.repocard{transition:border-color .16s ease,transform .16s cubic-bezier(.2,.8,.2,1),box-shadow .18s ease}
.tile:hover,.repocard:hover{transform:translateY(-2px)}
.notifpop{transform-origin:top right}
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
.fill-accent{background:linear-gradient(90deg,var(--accent),#ff7a4d)}
.fill-ok{background:var(--ok)}
.acct{display:flex;align-items:center;gap:9px;padding-top:11px;border-top:1px solid var(--line)}
.avatar{width:26px;height:26px;flex:none;border-radius:8px;background:var(--accent-soft);border:1px solid var(--accent-line);display:grid;place-items:center;font:700 11px/1 var(--mono);color:var(--accent)}
.avatar.sm{width:32px;height:32px;border-radius:9px;background:var(--panel2);border-color:var(--line);color:var(--dim)}
.acct-id{min-width:0;flex:1}.acct-login{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.signout:hover{color:var(--ink)}

.main{flex:1;min-width:0;display:flex;flex-direction:column}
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
.belldot{position:absolute;top:7px;right:8px;width:7px;height:7px;border-radius:50%;background:var(--accent);border:2px solid var(--panel)}
.topdoc{font-size:13px;color:var(--dim);white-space:nowrap}.topdoc:hover{color:var(--ink)}
main{padding:34px 40px 96px;width:100%}
.notifpop{position:sticky;top:65px;z-index:30;align-self:flex-end;width:360px;margin:8px 34px 0;border:1px solid var(--line2);border-radius:14px;background:var(--panel);box-shadow:var(--shadow);overflow:hidden;animation:qbrise .18s ease both}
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

/* run detail */
.backlink{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--dim);margin-bottom:16px}
.backlink:hover{color:var(--ink)}
.detailhead{display:flex;align-items:flex-start;gap:16px;margin-bottom:22px}
.detail-title{margin:12px 0 6px;font-size:23px;font-weight:700;letter-spacing:-.028em}
.detailgrid{display:grid;grid-template-columns:1.5fr 1fr;gap:16px;align-items:stretch}
@media(max-width:820px){.detailgrid{grid-template-columns:1fr}}
.detailcol{display:flex;flex-direction:column;gap:16px;min-width:0}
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
.log{padding:2px 0;font:400 12.5px/1.85 var(--mono);color:var(--dim);background:var(--bg2);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.logline{white-space:pre-wrap}
.filelist{display:flex;flex-direction:column;gap:7px;color:var(--dim)}
.kv{display:flex;justify-content:space-between;font-size:12.5px;color:var(--dim)}
.checkrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-top:1px solid var(--line)}
.checkrow:first-of-type{border-top:none}
.checkg{width:16px;height:16px;flex:none;border-radius:50%;display:grid;place-items:center;font:700 10px/1 var(--mono)}
.checkg.ok{background:var(--ok-soft);color:var(--ok)}.checkg.bad{background:var(--bad-soft);color:var(--bad)}.checkg.dim{background:var(--panel2);color:var(--faint)}.checkg.accent{background:var(--accent-soft);color:var(--accent)}

/* repos */
.repogrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.repocard .repoico{color:var(--faint);margin-top:1px}
.repohead{display:flex;align-items:flex-start;gap:10px}
.repohead .pill{flex:none;margin-top:1px}
.repo-name{flex:1;min-width:0;font-size:14px;letter-spacing:-.01em;line-height:1.35;overflow-wrap:anywhere;word-break:break-word}
.rspark{height:34px}
.modelform{display:flex;gap:10px;align-items:center}.modelform select{flex:1}
.repofoot{display:flex;align-items:center;justify-content:space-between;padding-top:13px;margin-top:14px;border-top:1px solid var(--line);font-size:12.5px}
.repofoot a:hover{color:var(--ink)}
.tags{display:flex;gap:7px;flex-wrap:wrap}
.tag{font:500 11.5px/1 var(--mono);color:var(--dim);background:var(--panel2);border:1px solid var(--line);padding:5px 9px;border-radius:999px}

/* forms */
label{display:block;font-size:12.5px;color:var(--dim);margin-bottom:6px;font-weight:500}
input,select,textarea{width:100%;background:var(--bg2);border:1px solid var(--line2);border-radius:10px;color:var(--ink);padding:10px 12px;font:400 14px/1.5 var(--sans);transition:border-color .15s,box-shadow .15s}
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
.btnp{background:var(--accent);color:#fff}.btnp:hover{filter:brightness(1.08);color:#fff}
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
  .side-logo{padding:0 6px 0 2px}.verchip,.side-foot{display:none}
  .nav{flex-direction:row;gap:4px}.navlink span,.navsect{display:none}.navdiv{display:none}.navlink{padding:9px}
  main{padding:22px 18px 70px}.topbar{padding:14px 18px}.search{display:none}.notifpop{margin:8px 18px 0}
}
`;
}
