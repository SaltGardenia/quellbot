/**
 * The invitation-based SaaS dashboard: GitHub OAuth login (App
 * user-authorization flow), a session cookie, and pages to connect an
 * account-level Claude credential and set per-repo overrides. Framework-free
 * (raw req/res) so the node:http server can mount it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { signCookie, verifyCookie } from '../shared/crypto.ts';
import type { TenantStore } from '../tenant/store.ts';
import type { CredentialKind } from '../domain/types.ts';

export interface DashboardDeps {
  tenant: TenantStore;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  publicUrl: string; // e.g. http://localhost:8788
  log?: (m: string) => void;
}

const COOKIE = 'qb_session';

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers['cookie'] ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** The signed-in user's login, or null. */
export function sessionLogin(req: IncomingMessage, sessionSecret: string): string | null {
  const c = cookies(req)[COOKIE];
  return c ? verifyCookie(c, sessionSecret) : null;
}

async function readBody(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  const params = new URLSearchParams(raw);
  return Object.fromEntries(params);
}

function redirect(res: ServerResponse, location: string, setCookie?: string): void {
  const headers: Record<string, string> = { location };
  if (setCookie) headers['set-cookie'] = setCookie;
  res.writeHead(302, headers);
  res.end();
}

function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Handle any /auth/* or /app* request. Returns true if it handled the request.
 */
export async function handleDashboard(req: IncomingMessage, res: ServerResponse, deps: DashboardDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', deps.publicUrl);
  const path = url.pathname;

  if (path === '/') {
    redirect(res, '/app');
    return true;
  }

  // --- OAuth start ---
  if (path === '/auth/github') {
    const state = signCookie('login', deps.sessionSecret).slice(-16);
    const authorize = new URL('https://github.com/login/oauth/authorize');
    authorize.searchParams.set('client_id', deps.clientId);
    authorize.searchParams.set('redirect_uri', `${deps.publicUrl}/auth/github/callback`);
    authorize.searchParams.set('state', state);
    redirect(res, authorize.toString(), `qb_state=${state}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`);
    return true;
  }

  // --- OAuth callback ---
  if (path === '/auth/github/callback') {
    const code = url.searchParams.get('code');
    if (!code) {
      html(res, 400, page('Sign-in failed', '<p>No code returned from GitHub.</p>'));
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
      if (!deps.tenant.isInvited(user.login)) {
        html(res, 403, page('Not invited', `<p><b>@${user.login}</b> isn't on the invite list for this quellbot deployment.</p><p>Ask an operator to invite you, then <a href="/auth/github">try again</a>.</p>`));
        return true;
      }
      deps.tenant.ensureAccount(user.login, 'oauth');
      const cookie = signCookie(user.login, deps.sessionSecret);
      redirect(res, '/app', `${COOKIE}=${encodeURIComponent(cookie)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
    } catch (err) {
      deps.log?.(`[oauth] ${(err as Error).message}`);
      html(res, 502, page('Sign-in failed', '<p>Could not complete GitHub sign-in. Check the App OAuth config.</p>'));
    }
    return true;
  }

  if (path === '/auth/logout') {
    redirect(res, '/app', `${COOKIE}=; HttpOnly; Path=/; Max-Age=0`);
    return true;
  }

  // Everything under /app requires a session.
  if (path === '/app' || path.startsWith('/app/')) {
    const login = sessionLogin(req, deps.sessionSecret);
    if (!login) {
      html(res, 200, loginPage());
      return true;
    }

    // --- API: connect / clear account credential ---
    if (req.method === 'POST' && path === '/app/api/credential') {
      const body = await readBody(req);
      const kind = (body['kind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
      if (body['secret']) deps.tenant.setAccountCredential(login, kind, body['secret']);
      else deps.tenant.clearAccountCredential(login);
      redirect(res, '/app');
      return true;
    }

    // --- API: connect / clear the account's Fly.io ---
    if (req.method === 'POST' && path === '/app/api/fly') {
      const body = await readBody(req);
      if (body['apiToken'] && body['app'] && body['image']) {
        deps.tenant.setAccountFly(login, body['apiToken'], body['app'], body['image']);
      } else if (!body['apiToken']) {
        deps.tenant.clearAccountFly(login);
      }
      redirect(res, '/app');
      return true;
    }

    // --- API: per-repo settings ---
    if (req.method === 'POST' && path === '/app/api/repo') {
      const body = await readBody(req);
      const repo = body['repo'] ?? '';
      if (repo.includes('/')) {
        const patch: { modelTier?: 'sonnet' | 'opus'; budgetCents?: number; env?: Record<string, string> } = {};
        if (body['modelTier'] === 'sonnet' || body['modelTier'] === 'opus') patch.modelTier = body['modelTier'];
        if (body['budgetCents']) patch.budgetCents = Number.parseInt(body['budgetCents'], 10) || 0;
        if (body['env']) {
          const env: Record<string, string> = {};
          for (const line of body['env'].split('\n')) {
            const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
            if (m) env[m[1]!] = m[2]!.trim();
          }
          patch.env = env;
        }
        deps.tenant.setRepoSettings(repo, patch);
        if (body['repoSecret']) {
          const k = (body['repoKind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
          deps.tenant.setRepoCredential(repo, k, body['repoSecret']);
        }
      }
      redirect(res, '/app');
      return true;
    }

    // --- dashboard page ---
    html(res, 200, dashboardPage(login, deps.tenant));
    return true;
  }

  return false; // not a dashboard route
}

// ---------- HTML ----------

const STYLE = `
  :root{--bg:#0d1117;--panel:#161b22;--line:#26303c;--ink:#e6edf3;--dim:#8b98a6;--accent:#e0531f;--ok:#3fb950}
  *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 ui-sans-serif,-apple-system,"Segoe UI",Roboto,sans-serif}
  header{display:flex;align-items:center;gap:10px;padding:16px 24px;border-bottom:1px solid var(--line)}
  .logo{font-weight:800;font-size:20px}.logo span{color:var(--accent)}
  header .right{margin-left:auto;color:var(--dim);font-size:13px}
  main{max-width:820px;margin:0 auto;padding:28px 24px}
  h1{font-size:24px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.07em;color:var(--dim);margin:32px 0 12px}
  .panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px}
  label{display:block;font-size:13px;color:var(--dim);margin:10px 0 4px}
  input,select,textarea{width:100%;background:#0d1117;border:1px solid var(--line);border-radius:8px;color:var(--ink);padding:9px 11px;font:inherit}
  textarea{min-height:70px;font-family:ui-monospace,monospace;font-size:13px}
  button,.btn{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:9px 16px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-block;margin-top:12px}
  .btn.ghost{background:#21262d}
  code{background:#21262d;padding:1px 6px;border-radius:5px;font-size:13px}
  .ok{color:var(--ok)}.muted{color:var(--dim);font-size:13px}
  ol{padding-left:20px}ol li{margin:6px 0}
  a{color:#58a6ff}
`;

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · quellbot</title><style>${STYLE}</style></head><body><header><div class="logo">quell<span>bot</span></div></header><main><h1>${title}</h1>${body}</main></body></html>`;
}

function loginPage(): string {
  return page(
    'Sign in',
    `<div class="panel">
      <p>quellbot is invitation-based. Sign in with the GitHub account you were invited with.</p>
      <a class="btn" href="/auth/github">Sign in with GitHub</a>
    </div>`,
  );
}

function dashboardPage(login: string, tenant: TenantStore): string {
  const cred = tenant.accountCredentialInfo(login);
  const fly = tenant.accountFlyInfo(login);
  const credStatus = cred
    ? `<span class="ok">Connected</span> — ${cred.kind} <code>${cred.lastFour}</code>`
    : `<span class="muted">Not connected</span>`;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot</title><style>${STYLE}</style></head><body>
<header><div class="logo">quell<span>bot</span></div><div class="right">@${login} · <a href="/auth/logout">sign out</a></div></header>
<main>
  <h1>Your quellbot</h1>

  <h2>Account Claude credential</h2>
  <div class="panel">
    <p>Status: ${credStatus}</p>
    <details><summary class="muted">How to get a subscription OAuth token</summary>
      <ol>
        <li>Install Claude Code: <code>npm i -g @anthropic-ai/claude-code</code></li>
        <li>Run <code>claude setup-token</code> and log in with your Claude subscription.</li>
        <li>Copy the <code>sk-ant-oat01-…</code> token and paste it below.</li>
      </ol>
    </details>
    <form method="POST" action="/app/api/credential">
      <label>Credential kind</label>
      <select name="kind">
        <option value="claude_oauth_token">Claude subscription OAuth token (recommended)</option>
        <option value="anthropic_api_key">Anthropic API key</option>
      </select>
      <label>Token / key (leave blank and submit to disconnect)</label>
      <input name="secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off">
      <button type="submit">Save account credential</button>
    </form>
  </div>

  <h2>Your Fly.io (where fixes run)</h2>
  <div class="panel">
    <p>Status: ${fly ? `<span class="ok">Connected</span> — app <code>${fly.app}</code>, token <code>${fly.lastFour}</code>` : `<span class="muted">Using the deployment's Fly (connect your own to isolate runs)</span>`}</p>
    <details><summary class="muted">How to connect your own Fly</summary>
      <ol>
        <li>Create a Fly account and add billing.</li>
        <li><code>fly auth token</code> — copy the token.</li>
        <li>Build the sandbox image into your Fly app (we provide <code>scripts/fly-deploy.sh</code>), then paste the app name and image ref below.</li>
      </ol>
    </details>
    <form method="POST" action="/app/api/fly">
      <label>Fly API token (leave blank + submit to disconnect)</label>
      <input name="apiToken" type="password" placeholder="fm2_…" autocomplete="off">
      <label>Sandbox app name</label>
      <input name="app" placeholder="quellbot-sandbox">
      <label>Sandbox image ref</label>
      <input name="image" placeholder="registry.fly.io/quellbot-sandbox:latest">
      <button type="submit">Save Fly connection</button>
    </form>
  </div>

  <h2>Per-repo override</h2>
  <div class="panel">
    <p class="muted">Optional. Overrides your account settings for one repo. Leave a field blank to inherit.</p>
    <form method="POST" action="/app/api/repo">
      <label>Repository (owner/repo)</label>
      <input name="repo" placeholder="acme/api" required>
      <label>Model tier</label>
      <select name="modelTier"><option value="">inherit</option><option value="sonnet">sonnet</option><option value="opus">opus</option></select>
      <label>Per-run budget (cents, API keys only)</label>
      <input name="budgetCents" type="number" placeholder="inherit">
      <label>Repo-level Claude token override (optional)</label>
      <input name="repoSecret" type="password" placeholder="sk-ant-… (optional)" autocomplete="off">
      <label>Extra env for this repo's runs (KEY=value per line)</label>
      <textarea name="env" placeholder="FOO=bar"></textarea>
      <button type="submit">Save repo settings</button>
    </form>
  </div>

  <h2>Connect a repository</h2>
  <div class="panel">
    <p>Install the quellbot GitHub App on the repos you want fixed, then open a <code>fix:</code> issue.</p>
    <a class="btn ghost" href="https://github.com/apps/quellbot/installations/new" target="_blank">Install / manage on GitHub</a>
  </div>
</main></body></html>`;
}
