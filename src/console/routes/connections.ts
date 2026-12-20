/**
 * Connections: connecting, testing and clearing the account's model
 * credentials and its Fly.io runner.
 */
import type { Route, SignedInCtx } from '../http.ts';
import type { DashboardDeps } from '../types.ts';
import type { TenantStore } from '../../tenant/store.ts';
import type { CredentialKind } from '../../domain/types.ts';
import { json, redirect, safeAppPath, withParam } from '../http.ts';
import { verifyClaudeCredential, verifyCodexCredential, verifyFly } from '../../adapters/providers/verify.ts';
import { connectCredential, type ConnectKind } from '../../tenant/connect-credential.ts';
import { resolveFreshCodexCredential } from '../../tenant/codex-refresh.ts';

/**
 * Test a stored ChatGPT connection the way a run would use it: through the
 * shared refresh path, with its per-account lock and compare-and-swap
 * writeback, so a test never spends the rotating refresh token behind a run's
 * back. The id_token's expiry says nothing here: it lapses within hours while
 * the refresh token keeps the connection alive, so reading it reported healthy
 * connections as expired.
 */
async function testStoredChatgpt(tenant: TenantStore, account: string): Promise<{ ok: boolean; detail: string }> {
  const r = await resolveFreshCodexCredential(tenant, account);
  if (r.status === 'none') return { ok: false, detail: 'No ChatGPT connection is stored for this account.' };
  if (r.status === 'rejected') {
    return { ok: false, detail: `${r.detail} Get a fresh connect command above and run it to reconnect.` };
  }
  switch (r.check?.status) {
    case 'refreshed':
      return { ok: true, detail: 'OpenAI accepted a refresh of this ChatGPT connection just now.' };
    case 'unavailable':
      return {
        ok: false,
        detail: `Could not check with OpenAI: ${r.check.detail} The connection is kept and is checked again before the next run.`,
      };
    default:
      return { ok: true, detail: 'This ChatGPT connection is current. It is refreshed with OpenAI when needed, before a run uses it.' };
  }
}

// Live test endpoints. POST tests the value typed into the form (before
// saving, nothing is stored); with no typed value it falls back to the saved
// credential. GitHub is always the live install check.

async function testGithub({ res, deps, account }: SignedInCtx): Promise<void> {
  const s = await deps.verifyInstall(account);
  json(res, 200, { ok: s.installed, detail: s.detail, repoCount: s.repoCount ?? 0 });
}

async function testClaude({ req, res, deps, account, body }: SignedInCtx): Promise<void> {
  let kind: CredentialKind = 'claude_oauth_token';
  let secret = '';
  if (req.method === 'POST') {
    secret = (body['secret'] ?? '').trim();
    kind = body['kind'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token';
  }
  if (secret) return json(res, 200, await verifyClaudeCredential(kind, secret));
  const c = deps.tenant.resolveCredential(account, '');
  if (!c) return json(res, 200, { ok: false, detail: 'Enter a token above, or connect one, then test.' });
  json(res, 200, await verifyClaudeCredential(c.kind, c.secret));
}

async function testFly({ req, res, deps, account, body }: SignedInCtx): Promise<void> {
  let apiToken = '',
    app = '';
  if (req.method === 'POST') {
    apiToken = (body['apiToken'] ?? '').trim();
    app = (body['app'] ?? '').trim();
  }
  if (apiToken) return json(res, 200, await verifyFly(apiToken, app || undefined));
  const f = deps.tenant.resolveFly(account, '');
  if (!f) return json(res, 200, { ok: false, detail: 'Enter a token above, or connect one, then test.' });
  json(res, 200, await verifyFly(f.apiToken, f.app));
}

async function testCodex({ req, res, deps, account, body }: SignedInCtx): Promise<void> {
  let kind: 'openai_api_key' | 'chatgpt_token' = 'openai_api_key';
  let secret = '';
  if (req.method === 'POST') {
    secret = (body['secret'] ?? '').trim();
    kind = body['kind'] === 'chatgpt_token' ? 'chatgpt_token' : 'openai_api_key';
  }
  if (secret) return json(res, 200, await verifyCodexCredential(kind, secret));
  const c = deps.tenant.resolveCodexCredential(account);
  if (!c) return json(res, 200, { ok: false, detail: 'Enter a key or token above, or connect one, then test.' });
  if (c.kind === 'chatgpt_token') return json(res, 200, await testStoredChatgpt(deps.tenant, account));
  json(res, 200, await verifyCodexCredential('openai_api_key', c.secret));
}

/**
 * The account-credential forms on the Connections page. The two differ only
 * in which lane they target, so they share one handler; connectCredential
 * does the verify-then-store.
 */
const CREDENTIAL_FORMS: Array<{
  path: string;
  flash: string;
  kindOf: (v: string | undefined) => ConnectKind;
  clear: (deps: DashboardDeps, account: string) => Promise<void>;
}> = [
  {
    path: '/app/api/credential',
    flash: 'claude',
    kindOf: (v) => (v === 'anthropic_api_key' ? 'claude_api_key' : 'claude_oauth'),
    clear: (deps, account) => deps.tenant.clearAccountCredential(account),
  },
  {
    path: '/app/api/codex',
    flash: 'codex',
    kindOf: (v) => (v === 'chatgpt_token' ? 'codex_chatgpt' : 'codex_api_key'),
    clear: (deps, account) => deps.tenant.clearCodexCredential(account),
  },
];

function credentialRoute(form: (typeof CREDENTIAL_FORMS)[number]): Route<SignedInCtx> {
  return {
    method: 'POST',
    path: form.path,
    handle: async ({ res, deps, account, body }) => {
      const secret = (body['secret'] ?? '').trim();
      if (!secret) {
        await form.clear(deps, account);
        redirect(res, `/app/connections?${form.flash}=cleared`);
        return;
      }
      const v = await connectCredential(deps.tenant, account, form.kindOf(body['kind']), secret);
      redirect(res, `/app/connections?${form.flash}=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(v.detail)}`);
    },
  };
}

function mintConnectCode({ res, deps, account, body }: SignedInCtx): void {
  const { code } = deps.createConnectCode(account);
  // The Get started page mints codes too and needs the reply on itself.
  const back = safeAppPath(body['to']) ?? '/app/connections';
  redirect(res, withParam(back, `code=${encodeURIComponent(code)}`));
}

async function saveFly({ res, deps, account, body }: SignedInCtx): Promise<void> {
  // The Get started page pastes tokens too and needs the reply on itself.
  const back = safeAppPath(body['to']) ?? '/app/connections';
  const apiToken = (body['apiToken'] ?? '').trim();
  if (!apiToken) {
    await deps.tenant.clearAccountFly(account);
    redirect(res, withParam(back, 'fly=cleared'));
    return;
  }
  // Same verify-then-store path as the CLI, so the browser and the terminal
  // agree on the per-account sandbox app name (Fly app names are global).
  const v = await connectCredential(deps.tenant, account, 'fly', apiToken, {
    app: (body['app'] ?? '').trim(),
    image: (body['image'] ?? '').trim(),
    defaultImage: deps.flyDefaults.image,
  });
  const detail =
    v.ok || !v.detail.includes('no sandbox image')
      ? v.detail
      : 'This deployment is not finished: no sandbox image is configured. Set DEFAULT_SANDBOX_IMAGE on the server.';
  redirect(res, withParam(back, `fly=${v.ok ? 'ok' : 'bad'}&msg=${encodeURIComponent(detail)}`));
}

export const CONNECTION_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [
  { path: '/app/api/test/github', handle: testGithub },
  { path: '/app/api/test/claude', handle: testClaude },
  { path: '/app/api/test/fly', handle: testFly },
  { path: '/app/api/test/codex', handle: testCodex },
  ...CREDENTIAL_FORMS.map(credentialRoute),
  { method: 'POST', path: '/app/api/connect-code', handle: mintConnectCode },
  { method: 'POST', path: '/app/api/fly', handle: saveFly },
];
