/**
 * The quellbot dashboard: invitation-gated GitHub OAuth sign-in plus a proper
 * multi-view app (sidebar + separate pages for Overview, Connections,
 * Repositories, and Invitations) rather than one long scroll.
 *
 * Each account connects GitHub (App install), a Claude credential, and
 * optionally their own Fly.io; every connection is verified live against the
 * provider API ("test on connect"). Admins invite new users by email.
 * Framework-free (raw req/res) so the node:http server mounts it with no deps.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { signCookie, verifyCookie, generateToken, timingSafeEqualStr } from '../shared/crypto.ts';
import { verifyClaudeCredential, verifyFly } from '../shared/verify.ts';
import type { TenantStore, RepoSettings } from '../tenant/store.ts';
import type { Mailer } from '../shared/email.ts';
import type { CredentialKind } from '../domain/types.ts';

export interface InstallStatus {
  installed: boolean;
  repoCount?: number;
  repos?: string[];
  detail: string;
}

export interface DashboardDeps {
  tenant: TenantStore;
  mailer: Mailer;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  publicUrl: string;
  installUrl: string;
  adminLogins: Set<string>;
  verifyInstall: (login: string) => Promise<InstallStatus>;
  log?: (m: string) => void;
}

const COOKIE = 'qb_session';
const STATE = 'qb_state';
const INVITE = 'qb_invite';

type View = 'overview' | 'connections' | 'repositories' | 'invitations';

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

/** Handle any dashboard/auth route. Returns true if it handled the request. */
export async function handleDashboard(req: IncomingMessage, res: ServerResponse, deps: DashboardDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', deps.publicUrl);
  const path = url.pathname;

  if (path === '/') {
    redirect(res, '/app');
    return true;
  }

  if (path === '/auth/github') {
    if (!deps.clientId || !deps.clientSecret) {
      html(res, 500, minimal('Not configured', 'This deployment is missing its GitHub OAuth credentials. An operator must set <code>GITHUB_APP_CLIENT_ID</code> and <code>GITHUB_OAUTH_CLIENT_SECRET</code>.'));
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
      html(res, 400, minimal('Sign-in failed', 'Invalid or expired sign-in request. <a href="/auth/github">Try again</a>.'));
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
      if (!isAdmin && !deps.tenant.isInvited(login) && !inviteEmail) {
        html(res, 403, minimal('Not invited', `<b>@${escapeHtml(login)}</b> isn't on the invite list for this deployment. Ask an admin for an invite, then <a href="/auth/github">try again</a>.`));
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
      html(res, 502, minimal('Sign-in failed', 'Could not complete GitHub sign-in. Check the App OAuth config (client secret + callback URL).'));
    }
    return true;
  }

  if (path === '/auth/logout') {
    redirect(res, '/app', `${COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
    return true;
  }

  if (path === '/app' || path.startsWith('/app/')) {
    const login = sessionLogin(req, deps.sessionSecret);
    if (!login) {
      html(res, 200, loginPage(deps));
      return true;
    }
    const isAdmin = deps.adminLogins.has(login.toLowerCase()) || deps.tenant.isAdmin(login);

    // ---- live test endpoints (AJAX) ----
    if (req.method === 'GET' && path === '/app/api/test/github') {
      const s = await deps.verifyInstall(login);
      return json(res, 200, { ok: s.installed, detail: s.detail, repoCount: s.repoCount ?? 0 }), true;
    }
    if (req.method === 'GET' && path === '/app/api/test/claude') {
      const c = deps.tenant.resolveCredential(login, '');
      if (!c) return json(res, 200, { ok: false, detail: 'No Claude credential connected yet.' }), true;
      return json(res, 200, await verifyClaudeCredential(c.kind, c.secret)), true;
    }
    if (req.method === 'GET' && path === '/app/api/test/fly') {
      const f = deps.tenant.resolveFly(login, '');
      if (!f) return json(res, 200, { ok: false, detail: 'No Fly.io connected — runs use the deployment default.' }), true;
      return json(res, 200, await verifyFly(f.apiToken, f.app)), true;
    }

    // ---- connect actions (verify, then store) ----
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
      const app = (body['app'] ?? '').trim();
      const image = (body['image'] ?? '').trim();
      if (!apiToken) {
        deps.tenant.clearAccountFly(login);
        redirect(res, '/app/connections?fly=cleared');
        return true;
      }
      const v = await verifyFly(apiToken, app || undefined);
      if (v.ok && app && image) {
        deps.tenant.setAccountFly(login, apiToken, app, image);
        redirect(res, `/app/connections?fly=ok&msg=${encodeURIComponent(v.detail)}`);
      } else if (v.ok) {
        redirect(res, `/app/connections?fly=partial&msg=${encodeURIComponent('Token valid. Enter the app name and image ref to save.')}`);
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
        const tier = body['modelTier'];
        if (tier === 'sonnet' || tier === 'opus') patch['modelTier'] = tier;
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

    // ---- views ----
    let view: View = 'overview';
    if (path === '/app/connections') view = 'connections';
    else if (path === '/app/repositories') view = 'repositories';
    else if (path === '/app/invitations') view = 'invitations';
    else if (path !== '/app') {
      redirect(res, '/app');
      return true;
    }
    if (view === 'invitations' && !isAdmin) {
      redirect(res, '/app');
      return true;
    }
    html(res, 200, renderView(view, login, isAdmin, deps, url.searchParams));
    return true;
  }

  return false;
}

// ============================ views ============================

export function renderView(view: View, login: string, isAdmin: boolean, deps: DashboardDeps, q: URLSearchParams): string {
  const built =
    view === 'connections' ? viewConnections(deps, login, q)
    : view === 'repositories' ? viewRepositories(deps, login, q)
    : view === 'invitations' ? viewInvitations(deps, q)
    : viewOverview(deps, login);
  return shell(view, login, isAdmin, built);
}

interface Built { title: string; body: string; script?: string }

function viewOverview(deps: DashboardDeps, login: string): Built {
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const repos = deps.tenant.listRepoSettingsForAccount(login);
  const claudeDone = Boolean(cred);
  const flyDone = Boolean(fly);
  const base = (claudeDone ? 1 : 0) + (flyDone ? 1 : 0);

  const tile = (id: string, icon: string, name: string, pill: string, sub: string) => `
    <a class="tile" href="/app/connections">
      <div class="tile-ico">${icon}</div>
      <div class="tile-body"><div class="tile-top"><span class="tile-name">${name}</span>${pill}</div><p>${sub}</p></div>
      <span class="tile-arrow">→</span>
    </a>`;

  return {
    title: 'Overview',
    body: `
      <p class="lead">Welcome back, <b>@${escapeHtml(login)}</b>. Connect the three things quellbot needs, then point it at your repositories.</p>
      <div class="progress"><div class="bar"><span id="progbar" style="width:${Math.round((base / 3) * 100)}%"></span></div><span class="count" id="progcount" data-base="${base}">${base} of 3 connected</span></div>
      <div class="tiles">
        ${tile('github', ICON.github, 'GitHub', `<span class="pill testing" id="github-pill"><span class="dot"></span>Checking…</span>`, 'Install the App on your repositories.')}
        ${tile('claude', ICON.claude, 'Claude', cred ? `<span class="pill ok"><span class="dot"></span>Connected</span>` : `<span class="pill"><span class="dot"></span>Not connected</span>`, cred ? `${escapeHtml(cred.kind)} · ${escapeHtml(cred.lastFour)}` : 'Bring your subscription token or API key.')}
        ${tile('fly', ICON.fly, 'Fly.io', fly ? `<span class="pill ok"><span class="dot"></span>Connected</span>` : `<span class="pill"><span class="dot"></span>Default</span>`, fly ? `app ${escapeHtml(fly.app)}` : 'Optional — bring your own Fly Machines.')}
      </div>
      <div class="card soft">
        <h3>How quellbot works</h3>
        <ol class="steps">
          <li>Open an issue whose title or body starts with <code>fix:</code> (or add the <code>fix-me</code> label, or comment <code>/fix</code>).</li>
          <li>A Claude agent fixes it in a credential-free sandbox and runs your tests.</li>
          <li>quellbot opens a pull request with the fix. It never merges or touches your default branch.</li>
        </ol>
        <div class="hstack"><a class="btn" href="/app/connections">Continue setup</a><a class="btn ghost" href="/app/repositories">Configure a repo</a></div>
      </div>
      ${repos.length ? `<p class="muted">${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'} configured.</p>` : ''}
    `,
    script: `qbTestPill('github');`,
  };
}

function viewConnections(deps: DashboardDeps, login: string, q: URLSearchParams): Built {
  const cred = deps.tenant.accountCredentialInfo(login);
  const fly = deps.tenant.accountFlyInfo(login);
  const claudePill = cred ? `<span class="pill ok" id="claude-pill"><span class="dot"></span>Connected</span>` : `<span class="pill" id="claude-pill"><span class="dot"></span>Not connected</span>`;
  const flyPill = fly ? `<span class="pill ok" id="fly-pill"><span class="dot"></span>Connected</span>` : `<span class="pill" id="fly-pill"><span class="dot"></span>Using default</span>`;

  return {
    title: 'Connections',
    body: `
    ${flashBanner(q)}
    <div class="card" id="github">
      <div class="card-head"><div class="ico">${ICON.github}</div><div class="ct"><h3>GitHub</h3><p>Install the quellbot App on the repositories you want it to fix.</p></div>
        <div class="ca"><span class="pill testing" id="github-pill"><span class="dot"></span>Checking…</span><button class="ghost sm" onclick="qbTest('github')">Test</button></div></div>
      <div class="body">
        <a class="btn" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${ICON.github} Install / manage on GitHub</a>
        <p class="testline" id="github-line">Checking your installations…</p>
      </div>
    </div>

    <div class="card" id="claude">
      <div class="card-head"><div class="ico">${ICON.claude}</div><div class="ct"><h3>Claude</h3><p>The agent that reads the issue and writes the fix.</p></div>
        <div class="ca">${claudePill}<button class="ghost sm" onclick="qbTest('claude')">Test</button></div></div>
      <div class="body">
        <p class="testline" id="claude-line">${cred ? `Connected — ${escapeHtml(cred.kind)} <code>${escapeHtml(cred.lastFour)}</code>` : 'Not connected yet.'}</p>
        <form method="POST" action="/app/api/credential">
          <div class="row">
            <div><label>Credential type</label><select name="kind"><option value="claude_oauth_token">Claude subscription token (recommended)</option><option value="anthropic_api_key">Anthropic API key</option></select></div>
            <div><label>Token or key</label><input name="secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off"></div>
          </div>
          <div class="form-actions"><button type="submit">Connect &amp; test</button>${cred ? '<button type="submit" name="secret" value="" class="ghost">Disconnect</button>' : ''}</div>
        </form>
        <details><summary>How to get a subscription token</summary><ol><li>Install Claude Code: <code>npm i -g @anthropic-ai/claude-code</code></li><li>Run <code>claude setup-token</code> and log in with your Claude subscription.</li><li>Paste the <code>sk-ant-oat01-…</code> value above. Stored encrypted; never enters a sandbox.</li></ol></details>
      </div>
    </div>

    <div class="card" id="fly">
      <div class="card-head"><div class="ico">${ICON.fly}</div><div class="ct"><h3>Fly.io <span class="opt">· optional</span></h3><p>Run fixes in your own ephemeral Fly Machines instead of the default runner.</p></div>
        <div class="ca">${flyPill}<button class="ghost sm" onclick="qbTest('fly')">Test</button></div></div>
      <div class="body">
        <p class="testline" id="fly-line">${fly ? `Connected — app <code>${escapeHtml(fly.app)}</code>, token <code>${escapeHtml(fly.lastFour)}</code>` : 'Runs use the deployment default. Connect your own Fly to isolate them.'}</p>
        <form method="POST" action="/app/api/fly">
          <label>Fly API token</label><input name="apiToken" type="password" placeholder="fm2_…" autocomplete="off">
          <div class="row"><div><label>Sandbox app name</label><input name="app" placeholder="quellbot-sandbox"></div><div><label>Sandbox image ref</label><input name="image" placeholder="registry.fly.io/quellbot-sandbox:…"></div></div>
          <div class="form-actions"><button type="submit">Connect &amp; test</button>${fly ? '<button type="submit" name="apiToken" value="" class="ghost">Disconnect</button>' : ''}</div>
        </form>
        <details><summary>How to connect your own Fly</summary><ol><li>Create a Fly account and add billing.</li><li>Run <code>fly tokens create org</code> and copy the token.</li><li>Build the sandbox image into a Fly app (<code>scripts/fly-deploy.sh</code>), then enter the app name and image ref above.</li></ol></details>
      </div>
    </div>`,
    script: `qbTestPill('github');`,
  };
}

function viewRepositories(deps: DashboardDeps, login: string, q: URLSearchParams): Built {
  const repos = deps.tenant.listRepoSettingsForAccount(login);
  return {
    title: 'Repositories',
    body: `
    ${flashBanner(q)}
    ${repos.length ? `<div class="card"><h3>Configured repositories</h3><div class="repolist">${repos.map((r) => repoRow(r.repo, r.settings)).join('')}</div></div>` : '<div class="card soft"><p class="muted">No per-repo overrides yet. quellbot uses your account defaults everywhere until you add one below.</p></div>'}
    <div class="card">
      <h3>Add / override a repository</h3>
      <p class="muted" style="margin-top:2px">Override the model, budget, or trigger words for a single repo. Leave a field blank to inherit.</p>
      <form method="POST" action="/app/api/repo">
        <label>Repository <span class="opt">(owner/repo)</span></label><input name="repo" placeholder="acme/api" required>
        <div class="row">
          <div><label>Model</label><select name="modelTier"><option value="">inherit</option><option value="sonnet">Sonnet (fast, cheap)</option><option value="opus">Opus (strongest)</option></select></div>
          <div><label>Per-run budget <span class="opt">(cents, API keys only)</span></label><input name="budgetCents" type="number" placeholder="inherit"></div>
        </div>
        <label class="section">Triggers</label>
        <div class="row"><div><label>Label</label><input name="triggerLabel" placeholder="fix-me"></div><div><label>Opening slug</label><input name="triggerSlug" placeholder="fix:"></div></div>
        <div class="row"><div><label>Comment command</label><input name="triggerCommand" placeholder="/fix"></div><div><label>Repo Claude override <span class="opt">(optional)</span></label><input name="repoSecret" type="password" placeholder="sk-ant-… (optional)" autocomplete="off"></div></div>
        <label>Extra env for this repo's runs <span class="opt">(KEY=value per line)</span></label><textarea name="env" placeholder="NODE_ENV=test"></textarea>
        <div class="form-actions"><button type="submit">Save repository</button></div>
      </form>
    </div>`,
  };
}

function viewInvitations(deps: DashboardDeps, q: URLSearchParams): Built {
  const invites = deps.tenant.listEmailInvites();
  const rows = invites
    .map((i) => `<tr><td>${escapeHtml(i.email)}</td><td><span class="chip ${i.status}">${i.status}</span></td><td class="muted">${i.githubLogin ? '@' + escapeHtml(i.githubLogin) : '—'}</td><td style="text-align:right">${i.status === 'pending' ? `<form method="POST" action="/app/api/invite/revoke" style="display:inline"><input type="hidden" name="email" value="${escapeAttr(i.email)}"><button class="danger sm" type="submit">Revoke</button></form>` : ''}</td></tr>`)
    .join('');
  return {
    title: 'Invitations',
    body: `
    ${flashBanner(q)}
    <div class="card">
      <h3>Invite someone</h3>
      <p class="muted" style="margin-top:2px">They accept by signing in with GitHub${deps.mailer.configured ? '.' : ' <span class="warnt">(email not configured — you\'ll get a link to share)</span>'}</p>
      <form method="POST" action="/app/api/invite">
        <div class="row"><div><label>Email address</label><input name="email" type="email" placeholder="teammate@company.com" required></div><div style="display:flex;align-items:flex-end"><button type="submit" style="width:100%;justify-content:center">Send invitation</button></div></div>
      </form>
    </div>
    <div class="card">
      <h3>Invitations</h3>
      ${invites.length ? `<table class="invites"><tbody>${rows}</tbody></table>` : '<p class="muted" style="margin-top:8px">No invitations yet.</p>'}
    </div>`,
  };
}

function repoRow(repo: string, s: RepoSettings): string {
  const tags: string[] = [];
  if (s.modelTier) tags.push(s.modelTier);
  if (s.budgetCents) tags.push(`${s.budgetCents}¢`);
  if (s.trigger?.label) tags.push(`label:${s.trigger.label}`);
  if (s.trigger?.slug) tags.push(`slug:${s.trigger.slug}`);
  if (s.trigger?.command) tags.push(`cmd:${s.trigger.command}`);
  if (s.credential) tags.push('repo-token');
  if (s.fly) tags.push('own-fly');
  return `<div class="repo"><span class="name">${escapeHtml(repo)}</span><div class="tags">${tags.map((t) => `<span class="tag">${escapeHtml(t)}</span>`).join('') || '<span class="tag">inherits defaults</span>'}</div></div>`;
}

// ============================ shell + chrome ============================

function shell(active: View, login: string, isAdmin: boolean, built: Built): string {
  const nav = (v: View, href: string, label: string, icon: string) =>
    `<a href="${href}" class="${active === v ? 'active' : ''}">${icon}<span>${label}</span></a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot · ${built.title}</title><style>${STYLE}</style></head><body>
<div class="app">
  <aside class="side">
    <div class="logo">${logo(26)}<span><b>quell</b><span class="q">bot</span></span></div>
    <nav class="nav">
      ${nav('overview', '/app', 'Overview', NAV.overview)}
      ${nav('connections', '/app/connections', 'Connections', NAV.connections)}
      ${nav('repositories', '/app/repositories', 'Repositories', NAV.repositories)}
      ${isAdmin ? nav('invitations', '/app/invitations', 'Invitations', NAV.invitations) : ''}
    </nav>
    <div class="foot">
      <div class="acct">${isAdmin ? '<span class="badge">admin</span>' : ''}<span class="al">@${escapeHtml(login)}</span></div>
      <a class="signout" href="/auth/logout">Sign out</a>
    </div>
  </aside>
  <div class="main">
    <div class="topbar"><h1>${built.title}</h1><div class="spacer"></div><a class="topdoc" href="https://quellbot.vercel.app" target="_blank">Docs ↗</a></div>
    <div class="content">${built.body}</div>
  </div>
</div>
<script>
async function qbTest(kind){
  var pill=document.getElementById(kind+'-pill'), line=document.getElementById(kind+'-line'), prev=pill?pill.className:'';
  if(pill){pill.className='pill testing';pill.innerHTML='<span class="dot"></span>Testing…';}
  try{
    var r=await fetch('/app/api/test/'+kind), d=await r.json();
    if(pill){ if(d.ok){pill.className='pill ok';pill.innerHTML='<span class="dot"></span>'+(kind==='github'?('Installed'+(d.repoCount?' · '+d.repoCount:'')):'Connected');}
      else{pill.className='pill '+(kind==='fly'?'warn':'bad');pill.innerHTML='<span class="dot"></span>'+(kind==='github'?'Not installed':(kind==='fly'?'Using default':'Not connected'));} }
    if(line){line.className='testline '+(d.ok?'ok':(kind==='fly'?'warn':'bad'));line.textContent=d.detail||'';}
    qbProgress();
  }catch(e){ if(pill)pill.className=prev; if(line)line.textContent='Test failed: '+e.message; }
}
function qbTestPill(kind){ if(document.getElementById(kind+'-pill')) qbTest(kind); }
function qbProgress(){
  var c=document.getElementById('progcount'); if(!c)return;
  var n=Number(c.dataset.base||0), gp=document.getElementById('github-pill');
  if(gp&&gp.classList.contains('ok'))n++; n=Math.min(n,3);
  var b=document.getElementById('progbar'); if(b)b.style.width=Math.round(n/3*100)+'%';
  c.textContent=n+' of 3 connected';
}
window.addEventListener('DOMContentLoaded',function(){ ${built.script ?? ''} });
</script>
</body></html>`;
}

export function loginPage(deps: DashboardDeps): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title><style>${STYLE}</style></head><body>
<div class="login-wrap"><div class="login-card">
  ${logo(40)}
  <h1>Sign in to quellbot</h1>
  <p>quellbot is invitation-only. Sign in with the GitHub account you were invited with.</p>
  ${misconfigured
    ? `<div class="banner bad" style="text-align:left">This deployment hasn't finished OAuth setup yet. An operator must set the GitHub App client secret.</div>`
    : `<a class="btn gh-btn" href="/auth/github">${ICON.github} Continue with GitHub</a>`}
</div></div></body></html>`;
}

function minimal(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · quellbot</title><style>${STYLE}</style></head><body>
<div class="login-wrap"><div class="login-card">${logo(40)}<h1>${title}</h1><p>${body}</p></div></div></body></html>`;
}

// --------------------- brand + icons ---------------------
function logo(size: number): string {
  return `<svg class="mark" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="M7 32 14 19 21 45 28 24 34 36Q38 32 44 32H57" fill="none" stroke="#E0531F" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
const ICON = {
  github: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.58 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49l-.01-1.9c-2.78.62-3.37-1.2-3.37-1.2-.46-1.18-1.11-1.5-1.11-1.5-.9-.63.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.36-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05a9.3 9.3 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.8-4.57 5.06.36.32.68.94.68 1.9l-.01 2.82c0 .27.18.59.69.49A10.02 10.02 0 0 0 22 12.25C22 6.58 17.52 2 12 2Z"/></svg>`,
  claude: `<svg viewBox="0 0 24 24" fill="none"><path d="M12 2v20M2 12h20M5 5l14 14M19 5 5 19" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  fly: `<svg viewBox="0 0 24 24" fill="none"><path d="M4 16c3 0 4-9 8-9s5 9 8 9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="9.5" r="2.2" fill="currentColor"/><path d="M6 20h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
};
const NAV = {
  overview: `<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/><rect x="14" y="14" width="7" height="7" rx="1.5" stroke="currentColor" stroke-width="1.7"/></svg>`,
  connections: `<svg viewBox="0 0 24 24" fill="none"><path d="M9 15l6-6M8 12l-2 2a3 3 0 104 4l2-2M16 12l2-2a3 3 0 10-4-4l-2 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  repositories: `<svg viewBox="0 0 24 24" fill="none"><path d="M6 3h11a2 2 0 012 2v15l-3-2-3 2-3-2-3 2V5a2 2 0 011-1.7" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`,
  invitations: `<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2" stroke="currentColor" stroke-width="1.6"/><path d="M4 7l8 6 8-6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
};

function flashBanner(q: URLSearchParams): string {
  const msg = q.get('msg') ?? '';
  const m = (t: string) => escapeHtml(t);
  const map: Array<[string, string, string]> = [
    ['claude', 'ok', `<div class="banner ok">✓ Claude connected. ${m(msg)}</div>`],
    ['claude', 'bad', `<div class="banner bad">✗ Claude token not saved — ${m(msg)}</div>`],
    ['claude', 'cleared', `<div class="banner">Claude credential disconnected.</div>`],
    ['fly', 'ok', `<div class="banner ok">✓ Fly.io connected. ${m(msg)}</div>`],
    ['fly', 'partial', `<div class="banner warn">${m(msg)}</div>`],
    ['fly', 'bad', `<div class="banner bad">✗ Fly not saved — ${m(msg)}</div>`],
    ['fly', 'cleared', `<div class="banner">Fly.io disconnected.</div>`],
    ['repo', 'ok', `<div class="banner ok">✓ Repository settings saved.</div>`],
    ['repo', 'bad', `<div class="banner bad">✗ ${m(msg)}</div>`],
    ['invite', 'sent', `<div class="banner ok">✓ Invitation emailed to <b>${m(msg)}</b>.</div>`],
    ['invite', 'link', `<div class="banner warn">Invite created. Email isn't configured, so share this link:<br><code>${m(msg)}</code></div>`],
    ['invite', 'bad', `<div class="banner bad">✗ ${m(msg)}</div>`],
  ];
  for (const [k, v, out] of map) if (q.get(k) === v) return out;
  return '';
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
function escapeAttr(s: string): string {
  return s.replace(/["'<>&]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}

const STYLE = `
:root{
  --bg:#0b0b0c; --bg2:#0f0f11; --panel:#141416; --panel2:#191a1d; --line:#26262b; --line2:#33333a;
  --ink:#f4f3f1; --dim:#a3a29c; --faint:#6d6c67;
  --accent:#e0531f; --accent-soft:rgba(224,83,31,.14); --accent-line:rgba(224,83,31,.42);
  --ok:#4bb36b; --ok-soft:rgba(75,179,107,.13); --warn:#e0a94b; --warn-soft:rgba(224,169,75,.13);
  --bad:#ef5b46; --bad-soft:rgba(239,91,70,.13);
  --radius:14px; --mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,monospace;
  --sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 var(--sans);letter-spacing:-0.006em;-webkit-font-smoothing:antialiased}
a{color:inherit}::selection{background:var(--accent-soft)}

.app{display:grid;grid-template-columns:248px 1fr;min-height:100vh}
.side{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;padding:20px 14px;border-right:1px solid var(--line);background:var(--bg2)}
.side .logo{display:flex;align-items:center;gap:9px;font-size:17px;letter-spacing:-0.02em;padding:2px 8px 18px}
.side .logo b{font-weight:800}.side .logo .q{color:var(--accent)}
.nav{display:flex;flex-direction:column;gap:2px}
.nav a{display:flex;align-items:center;gap:11px;padding:9px 10px;border-radius:9px;color:var(--dim);text-decoration:none;font-size:14px;font-weight:500;border:1px solid transparent;transition:background .12s,color .12s}
.nav a svg{width:17px;height:17px;flex:none}
.nav a:hover{background:var(--panel);color:var(--ink)}
.nav a.active{background:var(--accent-soft);color:var(--ink);border-color:var(--accent-line)}
.side .foot{margin-top:auto;padding:12px 8px 2px;border-top:1px solid var(--line);display:flex;align-items:center;gap:10px}
.acct{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--dim);min-width:0}
.acct .al{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--accent);background:var(--accent-soft);border:1px solid var(--accent-line);padding:1px 6px;border-radius:999px}
.signout{margin-left:auto;color:var(--faint);font-size:13px;text-decoration:none;white-space:nowrap}
.signout:hover{color:var(--ink)}

.main{min-width:0;display:flex;flex-direction:column}
.topbar{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:12px;padding:16px 30px;border-bottom:1px solid var(--line);background:rgba(11,11,12,.7);backdrop-filter:saturate(140%) blur(10px)}
.topbar h1{font-size:19px;margin:0;font-weight:700;letter-spacing:-0.02em}
.topbar .spacer{flex:1}
.topdoc{color:var(--dim);font-size:13px;text-decoration:none}.topdoc:hover{color:var(--ink)}
.content{padding:28px 30px 80px;max-width:820px;width:100%}
.lead{font-size:15.5px;color:var(--dim);margin:0 0 22px;max-width:60ch}
.lead b{color:var(--ink)}
.muted{color:var(--dim);font-size:13.5px}.warnt{color:var(--warn)}
.opt{color:var(--faint);font-weight:400}

.progress{display:flex;align-items:center;gap:14px;margin:0 0 26px}
.bar{flex:1;height:7px;border-radius:999px;background:var(--panel2);overflow:hidden;border:1px solid var(--line)}
.bar>span{display:block;height:100%;background:linear-gradient(90deg,var(--accent),#ff7a4d);border-radius:999px;transition:width .5s cubic-bezier(.2,.8,.2,1)}
.count{font-size:13px;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}

.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:0 0 20px}
@media(max-width:720px){.tiles{grid-template-columns:1fr}}
.tile{display:flex;align-items:center;gap:12px;padding:15px;border:1px solid var(--line);border-radius:12px;background:var(--panel);text-decoration:none;transition:border-color .15s,transform .06s}
.tile:hover{border-color:var(--line2)}
.tile-ico{width:34px;height:34px;flex:none;border-radius:9px;display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line);color:var(--ink)}
.tile-ico svg{width:18px;height:18px}
.tile-body{flex:1;min-width:0}
.tile-top{display:flex;align-items:center;gap:8px;justify-content:space-between}
.tile-name{font-weight:700;font-size:14px}
.tile-body p{margin:2px 0 0;font-size:12px;color:var(--dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tile-arrow{color:var(--faint)}

.card{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:var(--radius);padding:20px 22px;margin-bottom:14px;box-shadow:0 1px 0 rgba(255,255,255,.02) inset,0 12px 30px -22px rgba(0,0,0,.7)}
.card.soft{background:var(--panel)}
.card>h3{margin:0 0 4px;font-size:15px;font-weight:700;letter-spacing:-0.01em}
.card-head{display:flex;align-items:flex-start;gap:14px}
.ico{width:38px;height:38px;flex:none;border-radius:10px;display:grid;place-items:center;background:var(--panel2);border:1px solid var(--line);color:var(--ink)}
.ico svg{width:20px;height:20px}
.card-head .ct{flex:1;min-width:0}
.card-head h3{margin:0;font-size:16px;font-weight:700;letter-spacing:-0.01em}
.card-head p{margin:3px 0 0;color:var(--dim);font-size:13.5px}
.ca{display:flex;align-items:center;gap:8px;flex:none}
.body{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
.steps{padding-left:18px;margin:6px 0 16px;color:var(--dim);font-size:14px}.steps li{margin:6px 0}
.hstack{display:flex;gap:10px;flex-wrap:wrap}

.pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px;border:1px solid var(--line2);color:var(--dim);background:var(--panel2);white-space:nowrap}
.pill .dot{width:7px;height:7px;border-radius:50%;background:var(--faint)}
.pill.ok{color:var(--ok);background:var(--ok-soft);border-color:rgba(75,179,107,.35)}.pill.ok .dot{background:var(--ok)}
.pill.warn{color:var(--warn);background:var(--warn-soft);border-color:rgba(224,169,75,.35)}.pill.warn .dot{background:var(--warn)}
.pill.bad{color:var(--bad);background:var(--bad-soft);border-color:rgba(239,91,70,.35)}.pill.bad .dot{background:var(--bad)}
.pill.testing .dot{background:var(--accent);animation:pulse 1s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
.testline{font-size:13px;color:var(--dim);margin:10px 0 0;min-height:18px}
.testline.ok{color:var(--ok)}.testline.bad{color:var(--bad)}.testline.warn{color:var(--warn)}

label{display:block;font-size:12.5px;color:var(--dim);margin:14px 0 6px;font-weight:500}
label.section{color:var(--faint);text-transform:uppercase;font-size:11px;letter-spacing:.08em;margin-top:18px}
input,select,textarea{width:100%;background:#0a0a0b;border:1px solid var(--line2);border-radius:10px;color:var(--ink);padding:10px 12px;font:14px/1.5 var(--sans);transition:border-color .15s,box-shadow .15s}
input::placeholder,textarea::placeholder{color:var(--faint)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent-line);box-shadow:0 0 0 3px var(--accent-soft)}
input[type=password],textarea{font-family:var(--mono);font-size:13px}
textarea{min-height:60px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:560px){.row{grid-template-columns:1fr}}

button,.btn{display:inline-flex;align-items:center;gap:7px;background:var(--accent);color:#fff;border:1px solid transparent;border-radius:10px;padding:9px 15px;font:600 14px/1 var(--sans);cursor:pointer;text-decoration:none;transition:transform .06s,filter .15s,background .15s}
button:hover,.btn:hover{filter:brightness(1.08)}button:active,.btn:active{transform:translateY(1px)}
button svg,.btn svg{width:18px;height:18px;flex:none}.gh-btn svg{width:20px;height:20px}
.btn.ghost,button.ghost{background:var(--panel2);color:var(--ink);border-color:var(--line2)}
.btn.ghost:hover,button.ghost:hover{background:#212227;filter:none}
.btn.sm,button.sm{padding:6px 11px;font-size:13px;border-radius:9px}
button.danger{background:transparent;color:var(--bad);border-color:rgba(239,91,70,.4)}
.form-actions{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}

details{margin-top:14px}
details>summary{cursor:pointer;color:var(--faint);font-size:13px;list-style:none;display:inline-flex;gap:6px;align-items:center}
details>summary::-webkit-details-marker{display:none}
details>summary::before{content:"›";transition:transform .2s;display:inline-block}
details[open]>summary::before{transform:rotate(90deg)}
details ol{margin:12px 0 0;padding-left:18px;color:var(--dim);font-size:13.5px}details ol li{margin:6px 0}
code{font-family:var(--mono);font-size:12.5px;background:var(--panel2);border:1px solid var(--line);padding:1.5px 6px;border-radius:6px;color:#e9c9bb}

.banner{display:flex;align-items:flex-start;gap:10px;border-radius:12px;padding:12px 14px;margin:0 0 20px;font-size:14px;border:1px solid var(--line2);background:var(--panel2)}
.banner.ok{border-color:rgba(75,179,107,.4);background:var(--ok-soft);color:#bfe6cd}
.banner.bad{border-color:rgba(239,91,70,.4);background:var(--bad-soft);color:#f4c3ba}
.banner.warn{border-color:rgba(224,169,75,.4);background:var(--warn-soft);color:#f0d9ac}
.banner code{background:rgba(0,0,0,.25);color:inherit;word-break:break-all}

.repolist{margin-top:12px}
.repo{display:flex;align-items:center;gap:12px;padding:11px 13px;border:1px solid var(--line);border-radius:11px;background:var(--panel2);margin-bottom:8px;font-size:13.5px}
.repo .name{font-weight:600;font-family:var(--mono);font-size:13px}
.repo .tags{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.tag{font-size:11px;color:var(--dim);background:#0a0a0b;border:1px solid var(--line);padding:2px 8px;border-radius:999px}

table.invites{width:100%;border-collapse:collapse;margin-top:6px;font-size:13.5px}
table.invites td{padding:10px 8px;border-top:1px solid var(--line);vertical-align:middle}
table.invites tr:first-child td{border-top:none}
.chip{font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px}
.chip.pending{color:var(--warn);background:var(--warn-soft)}.chip.accepted{color:var(--ok);background:var(--ok-soft)}.chip.revoked{color:var(--faint);background:var(--panel2)}

.login-wrap{min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(1000px 500px at 50% -10%,rgba(224,83,31,.08),transparent 60%),var(--bg)}
.login-card{max-width:400px;width:100%;text-align:center;background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);border-radius:18px;padding:38px 34px;box-shadow:0 30px 80px -40px rgba(0,0,0,.9)}
.login-card .mark{margin:0 auto 16px;display:block}
.login-card h1{font-size:23px;margin:0 0 8px}
.login-card p{color:var(--dim);font-size:14.5px;margin:0 0 22px}
.gh-btn{width:100%;justify-content:center;background:#fff;color:#0b0b0c;font-weight:700;padding:12px}
.gh-btn:hover{filter:brightness(.94)}

@media(max-width:820px){
  .app{grid-template-columns:1fr}
  .side{position:static;height:auto;flex-direction:row;align-items:center;gap:8px;overflow-x:auto;border-right:none;border-bottom:1px solid var(--line);padding:12px 14px}
  .side .logo{padding:0 8px 0 2px}
  .nav{flex-direction:row;gap:4px}.nav a span{display:none}.nav a{padding:9px}
  .side .foot{margin-top:0;margin-left:auto;border-top:none;padding:0}
  .content{padding:22px 18px 70px}
  .topbar{padding:14px 18px}
}
`;
