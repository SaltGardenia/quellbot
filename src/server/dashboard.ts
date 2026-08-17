/**
 * The quellbot dashboard: invitation-gated GitHub OAuth sign-in and a modern,
 * multi-step onboarding surface where each account connects GitHub (App
 * install), a Claude credential, and (optionally) their own Fly.io, sets
 * per-repo overrides + triggers, and admins invite new users by email.
 *
 * Every connection is verified live against the provider API ("test on
 * connect") so a dead token is caught here, not at run time. Framework-free
 * (raw req/res) so the node:http server can mount it with no dependencies.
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
  /** App install/manage URL, e.g. https://github.com/apps/quellbot/installations/new */
  installUrl: string;
  /** Lowercased GitHub logins that are admins (can invite). */
  adminLogins: Set<string>;
  /** Live check that the App is installed for this account. */
  verifyInstall: (login: string) => Promise<InstallStatus>;
  log?: (m: string) => void;
}

const COOKIE = 'qb_session';
const STATE = 'qb_state';
const INVITE = 'qb_invite';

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

  // --- OAuth start (optionally carrying an email invite token) ---
  if (path === '/auth/github') {
    if (!deps.clientId || !deps.clientSecret) {
      html(res, 500, page('Not configured', '<div class="card"><p>This deployment is missing its GitHub OAuth <code>client_id</code>/<code>client_secret</code>. An operator must set <code>GITHUB_APP_CLIENT_ID</code> and <code>GITHUB_OAUTH_CLIENT_SECRET</code>.</p></div>'));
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

  // --- OAuth callback ---
  if (path === '/auth/github/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const jar = cookies(req);
    const jarState = jar[STATE];
    if (!code || !state || !jarState || !timingSafeEqualStr(state, jarState)) {
      html(res, 400, page('Sign-in failed', '<div class="card"><p>Invalid or expired sign-in request. <a href="/auth/github">Try again</a>.</p></div>'));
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

      // Resolve an email invite carried through the OAuth round-trip.
      let inviteEmail: string | null = null;
      const inviteTok = jar[INVITE];
      if (inviteTok) {
        const email = verifyCookie(inviteTok, deps.sessionSecret + ':invite');
        if (email && deps.tenant.isEmailInvitePending(email)) inviteEmail = email;
      }

      const isAdmin = deps.adminLogins.has(login.toLowerCase());
      if (!isAdmin && !deps.tenant.isInvited(login) && !inviteEmail) {
        html(res, 403, page('Not invited', `<div class="card"><p><b>@${escapeHtml(login)}</b> isn't on the invite list for this quellbot deployment.</p><p>Ask an admin for an invite, then <a href="/auth/github">try again</a>.</p></div>`));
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
      html(res, 502, page('Sign-in failed', '<div class="card"><p>Could not complete GitHub sign-in. Check the App OAuth config (client secret + callback URL).</p></div>'));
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
      const status = await deps.verifyInstall(login);
      return json(res, 200, { ok: status.installed, detail: status.detail, repoCount: status.repoCount ?? 0 }), true;
    }
    if (req.method === 'GET' && path === '/app/api/test/claude') {
      const c = deps.tenant.resolveCredential(login, '');
      if (!c) return json(res, 200, { ok: false, detail: 'No Claude credential connected yet.' }), true;
      const v = await verifyClaudeCredential(c.kind, c.secret);
      return json(res, 200, v), true;
    }
    if (req.method === 'GET' && path === '/app/api/test/fly') {
      const f = deps.tenant.resolveFly(login, '');
      if (!f) return json(res, 200, { ok: false, detail: 'No Fly.io connected — runs use the deployment default.' }), true;
      const v = await verifyFly(f.apiToken, f.app);
      return json(res, 200, v), true;
    }

    // ---- connect actions (verify, then store) ----
    if (req.method === 'POST' && path === '/app/api/credential') {
      const body = await readBody(req);
      const kind = (body['kind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token') as CredentialKind;
      const secret = (body['secret'] ?? '').trim();
      if (!secret) {
        deps.tenant.clearAccountCredential(login);
        redirect(res, '/app?claude=cleared');
        return true;
      }
      const v = await verifyClaudeCredential(kind, secret);
      if (v.ok) deps.tenant.setAccountCredential(login, kind, secret);
      redirect(res, `/app?claude=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(v.detail)}#claude`);
      return true;
    }

    if (req.method === 'POST' && path === '/app/api/fly') {
      const body = await readBody(req);
      const apiToken = (body['apiToken'] ?? '').trim();
      const app = (body['app'] ?? '').trim();
      const image = (body['image'] ?? '').trim();
      if (!apiToken) {
        deps.tenant.clearAccountFly(login);
        redirect(res, '/app?fly=cleared#fly');
        return true;
      }
      const v = await verifyFly(apiToken, app || undefined);
      if (v.ok && app && image) {
        deps.tenant.setAccountFly(login, apiToken, app, image);
        redirect(res, `/app?fly=ok&msg=${encodeURIComponent(v.detail)}#fly`);
      } else if (v.ok) {
        redirect(res, `/app?fly=partial&msg=${encodeURIComponent('Token valid. Enter the app name and image ref to save.')}#fly`);
      } else {
        redirect(res, `/app?fly=bad&msg=${encodeURIComponent(v.detail)}#fly`);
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
        redirect(res, '/app?repo=ok#repos');
      } else {
        redirect(res, '/app?repo=bad&msg=' + encodeURIComponent('Repository must be in owner/repo form.') + '#repos');
      }
      return true;
    }

    // ---- admin: invitations ----
    if (req.method === 'POST' && path === '/app/api/invite') {
      if (!isAdmin) return json(res, 403, { error: 'admin_only' }), true;
      const body = await readBody(req);
      const email = (body['email'] ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        redirect(res, '/app?invite=bad&msg=' + encodeURIComponent('Enter a valid email.') + '#admin');
        return true;
      }
      deps.tenant.createEmailInvite(email, login);
      const token = signCookie(email, deps.sessionSecret + ':invite');
      const inviteUrl = `${deps.publicUrl}/auth/github?invite=${encodeURIComponent(token)}`;
      const sent = deps.mailer.configured ? await deps.mailer.sendInvite(email, inviteUrl, login) : { ok: false, error: 'email_not_configured' };
      if (sent.ok) redirect(res, '/app?invite=sent&msg=' + encodeURIComponent(email) + '#admin');
      else redirect(res, '/app?invite=link&msg=' + encodeURIComponent(inviteUrl) + '#admin');
      return true;
    }
    if (req.method === 'POST' && path === '/app/api/invite/revoke') {
      if (!isAdmin) return json(res, 403, { error: 'admin_only' }), true;
      const body = await readBody(req);
      const em = body['email'];
      if (em) deps.tenant.revokeEmailInvite(em);
      redirect(res, '/app#admin');
      return true;
    }

    // ---- dashboard page ----
    html(res, 200, dashboardPage(login, isAdmin, deps, url.searchParams));
    return true;
  }

  return false;
}

// ============================ HTML / design ============================

const STYLE = `
:root{
  --bg:#0b0b0c; --bg2:#0f0f11; --panel:#141416; --panel2:#191a1d; --line:#26262b; --line2:#33333a;
  --ink:#f4f3f1; --dim:#a3a29c; --faint:#6d6c67;
  --accent:#e0531f; --accent-soft:rgba(224,83,31,.14); --accent-line:rgba(224,83,31,.4);
  --ok:#4bb36b; --ok-soft:rgba(75,179,107,.13); --warn:#e0a94b; --warn-soft:rgba(224,169,75,.13);
  --bad:#ef5b46; --bad-soft:rgba(239,91,70,.13);
  --radius:14px; --mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,monospace;
  --sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:
  radial-gradient(1200px 600px at 80% -10%, rgba(224,83,31,.08), transparent 60%),
  radial-gradient(900px 500px at -10% 0%, rgba(224,83,31,.05), transparent 55%),
  var(--bg);
  color:var(--ink);font:15px/1.6 var(--sans);letter-spacing:-0.006em;
  -webkit-font-smoothing:antialiased;min-height:100vh}
a{color:inherit}
::selection{background:var(--accent-soft)}

nav{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;
  padding:14px 22px;border-bottom:1px solid var(--line);
  background:rgba(11,11,12,.72);backdrop-filter:saturate(140%) blur(10px)}
.brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:17px;letter-spacing:-0.02em}
.brand .mark{width:22px;height:22px;display:block}
.brand b{font-weight:800}.brand .q{color:var(--accent)}
.spacer{flex:1}
.who{color:var(--dim);font-size:13px;display:flex;align-items:center;gap:10px}
.badge{font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;
  color:var(--accent);background:var(--accent-soft);border:1px solid var(--accent-line);
  padding:2px 8px;border-radius:999px}
.who a{color:var(--dim);text-decoration:none;border-bottom:1px solid transparent}
.who a:hover{color:var(--ink);border-color:var(--line2)}

main{max-width:860px;margin:0 auto;padding:40px 22px 96px}
.eyebrow{font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--accent);margin:0 0 10px}
h1{font-size:32px;line-height:1.1;letter-spacing:-0.03em;margin:0 0 8px;font-weight:800;text-wrap:balance}
.sub{color:var(--dim);font-size:15.5px;margin:0 0 26px;max-width:60ch}

.progress{display:flex;align-items:center;gap:14px;margin:0 0 34px}
.bar{flex:1;height:7px;border-radius:999px;background:var(--panel2);overflow:hidden;border:1px solid var(--line)}
.bar>span{display:block;height:100%;background:linear-gradient(90deg,var(--accent),#ff7a4d);
  border-radius:999px;transition:width .5s cubic-bezier(.2,.8,.2,1)}
.progress .count{font-size:13px;color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}

section h2{font-size:13px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);margin:38px 0 14px}

.card{background:linear-gradient(180deg,var(--panel),var(--bg2));border:1px solid var(--line);
  border-radius:var(--radius);padding:20px 22px;margin-bottom:14px;
  box-shadow:0 1px 0 rgba(255,255,255,.02) inset, 0 12px 30px -20px rgba(0,0,0,.7)}
.card.step{position:relative;overflow:hidden}
.card-head{display:flex;align-items:flex-start;gap:14px}
.icon{width:38px;height:38px;flex:none;border-radius:10px;display:grid;place-items:center;
  background:var(--panel2);border:1px solid var(--line);color:var(--ink)}
.icon svg{width:20px;height:20px}
.card-head .t{flex:1;min-width:0}
.card-head h3{margin:0;font-size:16px;font-weight:700;letter-spacing:-0.01em}
.card-head p{margin:3px 0 0;color:var(--dim);font-size:13.5px}
.card-actions{display:flex;align-items:center;gap:8px;flex:none}

.pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;
  padding:4px 10px;border-radius:999px;border:1px solid var(--line2);color:var(--dim);background:var(--panel2);white-space:nowrap}
.pill .dot{width:7px;height:7px;border-radius:50%;background:var(--faint)}
.pill.ok{color:var(--ok);background:var(--ok-soft);border-color:rgba(75,179,107,.35)}
.pill.ok .dot{background:var(--ok)}
.pill.warn{color:var(--warn);background:var(--warn-soft);border-color:rgba(224,169,75,.35)}
.pill.warn .dot{background:var(--warn)}
.pill.bad{color:var(--bad);background:var(--bad-soft);border-color:rgba(239,91,70,.35)}
.pill.bad .dot{background:var(--bad)}
.pill.testing .dot{background:var(--accent);animation:pulse 1s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}

.body{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
.testline{font-size:13px;color:var(--dim);margin:10px 0 0;min-height:18px}
.testline.ok{color:var(--ok)}.testline.bad{color:var(--bad)}.testline.warn{color:var(--warn)}

label{display:block;font-size:12.5px;color:var(--dim);margin:14px 0 6px;font-weight:500}
input,select,textarea{width:100%;background:#0a0a0b;border:1px solid var(--line2);border-radius:10px;
  color:var(--ink);padding:10px 12px;font:14px/1.5 var(--sans);transition:border-color .15s,box-shadow .15s}
input::placeholder,textarea::placeholder{color:var(--faint)}
input:focus,select:focus,textarea:focus{outline:none;border-color:var(--accent-line);box-shadow:0 0 0 3px var(--accent-soft)}
input[type=password],input[name=secret],textarea{font-family:var(--mono);font-size:13px}
textarea{min-height:64px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:560px){.row{grid-template-columns:1fr}}

button,.btn{display:inline-flex;align-items:center;gap:7px;background:var(--accent);color:#fff;border:1px solid #00000000;
  border-radius:10px;padding:9px 15px;font:600 14px/1 var(--sans);cursor:pointer;text-decoration:none;
  transition:transform .06s,filter .15s,background .15s}
button:hover,.btn:hover{filter:brightness(1.08)}
button:active,.btn:active{transform:translateY(1px)}
button svg,.btn svg{width:18px;height:18px;flex:none}
.gh-btn svg{width:20px;height:20px}
.btn.ghost,button.ghost{background:var(--panel2);color:var(--ink);border-color:var(--line2)}
.btn.ghost:hover,button.ghost:hover{background:#212227;filter:none}
.btn.sm,button.sm{padding:6px 11px;font-size:13px;border-radius:9px}
.btn.danger,button.danger{background:transparent;color:var(--bad);border-color:rgba(239,91,70,.4)}
.form-actions{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}

details{margin-top:14px}
details>summary{cursor:pointer;color:var(--faint);font-size:13px;list-style:none;display:inline-flex;gap:6px;align-items:center}
details>summary::-webkit-details-marker{display:none}
details>summary::before{content:"›";transition:transform .2s;display:inline-block}
details[open]>summary::before{transform:rotate(90deg)}
details ol{margin:12px 0 0;padding-left:18px;color:var(--dim);font-size:13.5px}
details ol li{margin:6px 0}
code{font-family:var(--mono);font-size:12.5px;background:var(--panel2);border:1px solid var(--line);
  padding:1.5px 6px;border-radius:6px;color:#e9c9bb}

.banner{display:flex;align-items:flex-start;gap:10px;border-radius:12px;padding:12px 14px;margin:0 0 22px;
  font-size:14px;border:1px solid var(--line2);background:var(--panel2)}
.banner.ok{border-color:rgba(75,179,107,.4);background:var(--ok-soft);color:#bfe6cd}
.banner.bad{border-color:rgba(239,91,70,.4);background:var(--bad-soft);color:#f4c3ba}
.banner.warn{border-color:rgba(224,169,75,.4);background:var(--warn-soft);color:#f0d9ac}
.banner code{background:rgba(0,0,0,.25);color:inherit;word-break:break-all}

.repo{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--line);
  border-radius:11px;background:var(--panel2);margin-bottom:8px;font-size:13.5px}
.repo .name{font-weight:600;font-family:var(--mono);font-size:13px}
.repo .tags{display:flex;gap:6px;flex-wrap:wrap;margin-left:auto}
.tag{font-size:11px;color:var(--dim);background:#0a0a0b;border:1px solid var(--line);padding:2px 8px;border-radius:999px}

table.invites{width:100%;border-collapse:collapse;margin-top:6px;font-size:13.5px}
table.invites td{padding:10px 8px;border-top:1px solid var(--line);vertical-align:middle}
table.invites tr:first-child td{border-top:none}
.status-chip{font-size:11px;font-weight:600;padding:2px 8px;border-radius:999px}
.status-chip.pending{color:var(--warn);background:var(--warn-soft)}
.status-chip.accepted{color:var(--ok);background:var(--ok-soft)}
.status-chip.revoked{color:var(--faint);background:var(--panel2)}

footer{max-width:860px;margin:0 auto;padding:0 22px 60px;color:var(--faint);font-size:13px;display:flex;gap:16px}
footer a{color:var(--dim);text-decoration:none}footer a:hover{color:var(--ink)}

.login-wrap{min-height:78vh;display:grid;place-items:center;padding:24px}
.login-card{max-width:400px;width:100%;text-align:center;background:linear-gradient(180deg,var(--panel),var(--bg2));
  border:1px solid var(--line);border-radius:18px;padding:38px 34px;
  box-shadow:0 30px 80px -40px rgba(0,0,0,.9)}
.login-card .mark{width:40px;height:40px;margin:0 auto 16px;display:block}
.login-card h1{font-size:23px;margin:0 0 8px}
.login-card p{color:var(--dim);font-size:14.5px;margin:0 0 22px}
.gh-btn{width:100%;justify-content:center;background:#fff;color:#0b0b0c;font-weight:700;padding:12px}
.gh-btn:hover{filter:brightness(.94)}
`;

const MARK = `<svg class="mark" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2 13c2.2 0 2.2-7 4.4-7S8.6 17 10.8 17s2.2-11 4.4-11 2.2 5 4.4 5" stroke="#e0531f" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M20 13h2" stroke="#e0531f" stroke-width="2.2" stroke-linecap="round"/></svg>`;

const ICON = {
  github: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.58 2 12.25c0 4.53 2.87 8.37 6.84 9.73.5.09.68-.22.68-.49l-.01-1.9c-2.78.62-3.37-1.2-3.37-1.2-.46-1.18-1.11-1.5-1.11-1.5-.9-.63.07-.62.07-.62 1 .07 1.53 1.05 1.53 1.05.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.36-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05a9.3 9.3 0 0 1 5 0c1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.8-4.57 5.06.36.32.68.94.68 1.9l-.01 2.82c0 .27.18.59.69.49A10.02 10.02 0 0 0 22 12.25C22 6.58 17.52 2 12 2Z"/></svg>`,
  claude: `<svg viewBox="0 0 24 24" fill="none"><path d="M12 2v20M2 12h20M5 5l14 14M19 5 5 19" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  fly: `<svg viewBox="0 0 24 24" fill="none"><path d="M4 16c3 0 4-9 8-9s5 9 8 9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="9.5" r="2.2" fill="currentColor"/><path d="M6 20h12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
};

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · quellbot</title><style>${STYLE}</style></head><body>
<nav><a class="brand" href="/app" style="text-decoration:none">${MARK}<span><b>quell</b><span class="q">bot</span></span></a></nav>
<main><h1>${title}</h1>${body}</main></body></html>`;
}

export function loginPage(deps: DashboardDeps): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title><style>${STYLE}</style></head><body>
<div class="login-wrap"><div class="login-card">
  ${MARK}
  <h1>Sign in to quellbot</h1>
  <p>quellbot is invitation-only. Sign in with the GitHub account you were invited with to set it up on your repositories.</p>
  ${misconfigured
    ? `<div class="banner bad" style="text-align:left">This deployment hasn't finished OAuth setup yet. An operator must set the GitHub App client secret.</div>`
    : `<a class="btn gh-btn" href="/auth/github">${ICON.github} Continue with GitHub</a>`}
</div></div></body></html>`;
}

export function dashboardPage(login: string, isAdmin: boolean, deps: DashboardDeps, q: URLSearchParams): string {
  const { tenant } = deps;
  const cred = tenant.accountCredentialInfo(login);
  const fly = tenant.accountFlyInfo(login);
  const repos = tenant.listRepoSettingsForAccount(login);

  // Onboarding progress: GitHub install is verified async on load; count Claude
  // (required) and Fly (optional-but-counts) plus a GitHub slot that the client
  // fills in after the live check.
  const claudeDone = Boolean(cred);
  const flyDone = Boolean(fly);
  const baseDone = (claudeDone ? 1 : 0) + (flyDone ? 1 : 0); // github added client-side
  const banner = flashBanner(q);

  const claudePill = cred
    ? `<span class="pill ok" id="claude-pill"><span class="dot"></span>Connected</span>`
    : `<span class="pill" id="claude-pill"><span class="dot"></span>Not connected</span>`;
  const flyPill = fly
    ? `<span class="pill ok" id="fly-pill"><span class="dot"></span>Connected</span>`
    : `<span class="pill" id="fly-pill"><span class="dot"></span>Using default</span>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot · setup</title><style>${STYLE}</style></head><body>
<nav>
  <a class="brand" href="/app" style="text-decoration:none">${MARK}<span><b>quell</b><span class="q">bot</span></span></a>
  <div class="spacer"></div>
  <div class="who">${isAdmin ? '<span class="badge">admin</span>' : ''}<span>@${escapeHtml(login)}</span><a href="/auth/logout">Sign out</a></div>
</nav>
<main>
  <p class="eyebrow">Get started</p>
  <h1>Set up quellbot</h1>
  <p class="sub">Connect the three things quellbot needs, then point it at your repositories. Every connection is tested live, so you'll know it works before an issue ever arrives.</p>

  ${banner}

  <div class="progress">
    <div class="bar"><span id="progbar" style="width:${Math.round((baseDone / 3) * 100)}%"></span></div>
    <span class="count" id="progcount" data-base="${baseDone}">${baseDone} of 3 connected</span>
  </div>

  <section>
    <h2>Connections</h2>

    <!-- GitHub -->
    <div class="card step" id="github">
      <div class="card-head">
        <div class="icon">${ICON.github}</div>
        <div class="t"><h3>GitHub</h3><p>Install the quellbot App on the repositories you want it to fix.</p></div>
        <div class="card-actions">
          <span class="pill testing" id="github-pill"><span class="dot"></span>Checking…</span>
          <button class="ghost sm" onclick="qbTest('github')">Test</button>
        </div>
      </div>
      <div class="body">
        <a class="btn" href="${escapeAttr(deps.installUrl)}" target="_blank" rel="noopener">${ICON.github} Install / manage on GitHub</a>
        <p class="testline" id="github-line">Checking your installations…</p>
        <details><summary>How it works</summary><ol>
          <li>Click <b>Install</b> and choose the repos (or all repos) you want quellbot on.</li>
          <li>Open an issue whose title or body starts with <code>fix:</code> (or add the <code>fix-me</code> label, or comment <code>/fix</code>).</li>
          <li>quellbot fixes it in a sandbox and opens a pull request. It never merges or touches your default branch.</li>
        </ol></details>
      </div>
    </div>

    <!-- Claude -->
    <div class="card step" id="claude">
      <div class="card-head">
        <div class="icon">${ICON.claude}</div>
        <div class="t"><h3>Claude</h3><p>The agent that reads the issue and writes the fix. Bring your subscription token or an API key.</p></div>
        <div class="card-actions">
          ${claudePill}
          <button class="ghost sm" onclick="qbTest('claude')">Test</button>
        </div>
      </div>
      <div class="body">
        <p class="testline" id="claude-line">${cred ? `Connected — ${escapeHtml(cred.kind)} <code>${escapeHtml(cred.lastFour)}</code>` : 'Not connected yet.'}</p>
        <form method="POST" action="/app/api/credential">
          <div class="row">
            <div>
              <label>Credential type</label>
              <select name="kind">
                <option value="claude_oauth_token">Claude subscription token (recommended)</option>
                <option value="anthropic_api_key">Anthropic API key</option>
              </select>
            </div>
            <div>
              <label>Token or key</label>
              <input name="secret" type="password" placeholder="sk-ant-oat01-…" autocomplete="off">
            </div>
          </div>
          <div class="form-actions">
            <button type="submit">Connect &amp; test</button>
            ${cred ? '<button type="submit" name="secret" value="" class="ghost">Disconnect</button>' : ''}
          </div>
        </form>
        <details><summary>How to get a subscription token</summary><ol>
          <li>Install Claude Code: <code>npm i -g @anthropic-ai/claude-code</code></li>
          <li>Run <code>claude setup-token</code> and log in with your Claude subscription.</li>
          <li>Copy the <code>sk-ant-oat01-…</code> value and paste it above. We store it encrypted and it never enters a sandbox.</li>
        </ol></details>
      </div>
    </div>

    <!-- Fly -->
    <div class="card step" id="fly">
      <div class="card-head">
        <div class="icon">${ICON.fly}</div>
        <div class="t"><h3>Fly.io <span style="color:var(--faint);font-weight:500">· optional</span></h3><p>Run fixes in your own ephemeral Fly Machines instead of the deployment's default runner.</p></div>
        <div class="card-actions">
          ${flyPill}
          <button class="ghost sm" onclick="qbTest('fly')">Test</button>
        </div>
      </div>
      <div class="body">
        <p class="testline" id="fly-line">${fly ? `Connected — app <code>${escapeHtml(fly.app)}</code>, token <code>${escapeHtml(fly.lastFour)}</code>` : 'Runs use the deployment default. Connect your own Fly to isolate them.'}</p>
        <form method="POST" action="/app/api/fly">
          <label>Fly API token</label>
          <input name="apiToken" type="password" placeholder="fm2_…" autocomplete="off">
          <div class="row">
            <div><label>Sandbox app name</label><input name="app" placeholder="quellbot-sandbox"></div>
            <div><label>Sandbox image ref</label><input name="image" placeholder="registry.fly.io/quellbot-sandbox:…"></div>
          </div>
          <div class="form-actions">
            <button type="submit">Connect &amp; test</button>
            ${fly ? '<button type="submit" name="apiToken" value="" class="ghost">Disconnect</button>' : ''}
          </div>
        </form>
        <details><summary>How to connect your own Fly</summary><ol>
          <li>Create a Fly account and add billing.</li>
          <li>Run <code>fly tokens create org</code> and copy the token.</li>
          <li>Build the sandbox image into a Fly app (<code>scripts/fly-deploy.sh</code>), then enter the app name and image ref above.</li>
        </ol></details>
      </div>
    </div>
  </section>

  <section id="repos">
    <h2>Repositories</h2>
    <div class="card">
      <div class="card-head"><div class="t"><h3>Per-repo settings &amp; triggers</h3><p>Override the model, budget, or trigger words for a single repository. Leave a field blank to inherit the default.</p></div></div>
      <div class="body">
        ${repos.length ? '<div style="margin-bottom:16px">' + repos.map((r) => repoRow(r.repo, r.settings)).join('') + '</div>' : ''}
        <form method="POST" action="/app/api/repo">
          <label>Repository <span style="color:var(--faint)">(owner/repo)</span></label>
          <input name="repo" placeholder="acme/api" required>
          <div class="row">
            <div><label>Model</label><select name="modelTier"><option value="">inherit</option><option value="sonnet">Sonnet (fast, cheap)</option><option value="opus">Opus (strongest)</option></select></div>
            <div><label>Per-run budget <span style="color:var(--faint)">(cents, API keys only)</span></label><input name="budgetCents" type="number" placeholder="inherit"></div>
          </div>
          <label style="margin-top:18px;color:var(--faint);text-transform:uppercase;font-size:11px;letter-spacing:.08em">Triggers</label>
          <div class="row">
            <div><label>Label</label><input name="triggerLabel" placeholder="fix-me"></div>
            <div><label>Opening slug</label><input name="triggerSlug" placeholder="fix:"></div>
          </div>
          <div class="row">
            <div><label>Comment command</label><input name="triggerCommand" placeholder="/fix"></div>
            <div><label>Repo Claude override <span style="color:var(--faint)">(optional)</span></label><input name="repoSecret" type="password" placeholder="sk-ant-… (optional)" autocomplete="off"></div>
          </div>
          <label>Extra env for this repo's runs <span style="color:var(--faint)">(KEY=value per line)</span></label>
          <textarea name="env" placeholder="NODE_ENV=test"></textarea>
          <div class="form-actions"><button type="submit">Save repository</button></div>
        </form>
      </div>
    </div>
  </section>

  ${isAdmin ? adminSection(deps) : ''}
</main>
<footer><a href="https://quellbot.vercel.app" target="_blank">Docs</a><a href="/ops">Ops panel</a><span style="margin-left:auto">quellbot</span></footer>

<script>
async function qbTest(kind){
  var pill=document.getElementById(kind+'-pill'), line=document.getElementById(kind+'-line');
  var prev=pill.className; pill.className='pill testing'; pill.innerHTML='<span class="dot"></span>Testing…';
  try{
    var r=await fetch('/app/api/test/'+kind); var d=await r.json();
    if(d.ok){ pill.className='pill ok'; pill.innerHTML='<span class="dot"></span>'+(kind==='github'?('Installed'+(d.repoCount?' · '+d.repoCount+' repos':'')):'Connected'); line.className='testline ok'; }
    else { pill.className='pill '+(kind==='fly'?'warn':'bad'); pill.innerHTML='<span class="dot"></span>'+(kind==='github'?'Not installed':(kind==='fly'?'Using default':'Not connected')); line.className='testline '+(kind==='fly'?'warn':'bad'); }
    line.textContent=d.detail||''; qbProgress();
  }catch(e){ pill.className=prev; line.textContent='Test failed: '+e.message; }
}
function qbProgress(){
  var n=Number(document.getElementById('progcount').dataset.base||0);
  var gp=document.getElementById('github-pill'); if(gp&&gp.classList.contains('ok')) n++;
  n=Math.min(n,3);
  document.getElementById('progbar').style.width=Math.round(n/3*100)+'%';
  document.getElementById('progcount').textContent=n+' of 3 connected';
}
window.addEventListener('DOMContentLoaded',function(){ qbTest('github'); });
</script>
</body></html>`;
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

function adminSection(deps: DashboardDeps): string {
  const invites = deps.tenant.listEmailInvites();
  const rows = invites
    .map(
      (i) => `<tr>
        <td>${escapeHtml(i.email)}</td>
        <td><span class="status-chip ${i.status}">${i.status}</span></td>
        <td style="color:var(--faint)">${i.githubLogin ? '@' + escapeHtml(i.githubLogin) : '—'}</td>
        <td style="text-align:right">${i.status === 'pending' ? `<form method="POST" action="/app/api/invite/revoke" style="display:inline"><input type="hidden" name="email" value="${escapeAttr(i.email)}"><button class="danger sm" type="submit">Revoke</button></form>` : ''}</td>
      </tr>`,
    )
    .join('');
  return `<section id="admin">
    <h2>Admin · Invitations</h2>
    <div class="card">
      <div class="card-head"><div class="t"><h3>Invite someone</h3><p>Send an email invitation. They accept by signing in with GitHub${deps.mailer.configured ? '' : ' <span style="color:var(--warn)">(email not configured — you\'ll get a link to share)</span>'}.</p></div></div>
      <div class="body">
        <form method="POST" action="/app/api/invite">
          <div class="row">
            <div><label>Email address</label><input name="email" type="email" placeholder="teammate@company.com" required></div>
            <div style="display:flex;align-items:flex-end"><button type="submit" style="width:100%;justify-content:center">Send invitation</button></div>
          </div>
        </form>
        ${invites.length ? `<table class="invites"><tbody>${rows}</tbody></table>` : '<p class="testline" style="margin-top:14px">No invitations yet.</p>'}
      </div>
    </div>
  </section>`;
}

function flashBanner(q: URLSearchParams): string {
  const msg = q.get('msg') ?? '';
  // URLSearchParams already percent-decodes; only HTML-escape here.
  const m = (t: string) => escapeHtml(t);
  if (q.get('claude') === 'ok') return `<div class="banner ok">✓ Claude connected. ${m(msg)}</div>`;
  if (q.get('claude') === 'bad') return `<div class="banner bad">✗ Claude token not saved — ${m(msg)}</div>`;
  if (q.get('claude') === 'cleared') return `<div class="banner">Claude credential disconnected.</div>`;
  if (q.get('fly') === 'ok') return `<div class="banner ok">✓ Fly.io connected. ${m(msg)}</div>`;
  if (q.get('fly') === 'partial') return `<div class="banner warn">${m(msg)}</div>`;
  if (q.get('fly') === 'bad') return `<div class="banner bad">✗ Fly not saved — ${m(msg)}</div>`;
  if (q.get('fly') === 'cleared') return `<div class="banner">Fly.io disconnected.</div>`;
  if (q.get('repo') === 'ok') return `<div class="banner ok">✓ Repository settings saved.</div>`;
  if (q.get('repo') === 'bad') return `<div class="banner bad">✗ ${m(msg)}</div>`;
  if (q.get('invite') === 'sent') return `<div class="banner ok">✓ Invitation emailed to <b>${m(msg)}</b>.</div>`;
  if (q.get('invite') === 'link') return `<div class="banner warn">Invite created. Email isn't configured, so share this link:<br><code>${m(msg)}</code></div>`;
  if (q.get('invite') === 'bad') return `<div class="banner bad">✗ ${m(msg)}</div>`;
  return '';
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
function escapeAttr(s: string): string {
  return s.replace(/["'<>&]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
