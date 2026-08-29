/**
 * Live "test on connect" checks. Each verifier hits the real provider API with
 * the supplied credential so the dashboard can prove a connection works before
 * (or after) storing it, instead of discovering a dead token at run time.
 *
 * Classification rule of thumb: only an auth-level rejection (401, and for
 * some providers 403) means "bad credential". Any other response means the
 * credential authenticated and some downstream detail differs, which we report
 * but treat as connected.
 */
import { normalizeCodexAuthJson } from './codex-cli.ts';

const ANTHROPIC = 'https://api.anthropic.com';
const OPENAI = 'https://api.openai.com';
const FLY_MACHINES = 'https://api.machines.dev/v1';
const FLY_GRAPHQL = 'https://api.fly.io/graphql';

export interface VerifyResult {
  ok: boolean;
  detail: string;
  meta?: Record<string, unknown>;
}

/** A cheap, currently-valid model for a 1-token liveness ping. */
const PING_MODEL = 'claude-haiku-4-5-20251001';

/**
 * Verify a Claude credential is live.
 *  - anthropic_api_key: GET /v1/models with x-api-key (no token spend).
 *  - claude_oauth_token: a 1-token /v1/messages ping with the oauth beta header
 *    and the Claude Code system line (subscription tokens require it).
 */
export async function verifyClaudeCredential(
  kind: 'claude_oauth_token' | 'anthropic_api_key',
  secret: string,
): Promise<VerifyResult> {
  if (!secret) return { ok: false, detail: 'No token provided.' };
  try {
    if (kind === 'anthropic_api_key') {
      const res = await fetch(`${ANTHROPIC}/v1/models`, {
        headers: { 'x-api-key': secret, 'anthropic-version': '2023-06-01' },
      });
      if (res.ok) return { ok: true, detail: 'API key accepted by Anthropic.' };
      if (res.status === 401) return { ok: false, detail: 'Anthropic rejected this API key (401).' };
      return { ok: true, detail: `Key authenticated (Anthropic returned ${res.status}).` };
    }

    const res = await fetch(`${ANTHROPIC}/v1/messages`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: PING_MODEL,
        max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    if (res.ok) return { ok: true, detail: 'Subscription token accepted by Anthropic.' };
    if (res.status === 401) return { ok: false, detail: 'Anthropic rejected this token (401). Re-run `claude setup-token`.' };
    if (res.status === 403) return { ok: true, detail: 'Token accepted but request was forbidden (403) - usage or plan limits.' };
    const body = await res.text();
    return { ok: true, detail: `Token authenticated (Anthropic returned ${res.status}: ${body.slice(0, 120)}).` };
  } catch (err) {
    return { ok: false, detail: `Could not reach Anthropic: ${(err as Error).message}` };
  }
}

/**
 * Verify a Codex (OpenAI) credential is live.
 *  - openai_api_key: GET /v1/models with a Bearer key (no token spend).
 *  - chatgpt_token: a ChatGPT subscription. Codex authenticates headlessly from
 *    the auth.json that `codex login` writes (~/.codex/auth.json), NOT from a
 *    raw token (`codex login --with-access-token` wants an "agent identity JWT"
 *    and rejects a session token). So we validate the auth.json shape here and
 *    check the embedded token's expiry.
 */
export async function verifyCodexCredential(
  kind: 'openai_api_key' | 'chatgpt_token',
  secret: string,
): Promise<VerifyResult> {
  if (!secret) return { ok: false, detail: 'No key or token provided.' };
  if (kind === 'chatgpt_token') {
    const PASTE = 'Run `codex login` on your machine, then paste the whole contents of ~/.codex/auth.json here (it must include tokens.id_token). Or use an OpenAI API key instead.';
    const authJson = normalizeCodexAuthJson(secret);
    if (!authJson) return { ok: false, detail: `This is not a usable codex auth.json. ${PASTE}` };
    const tokens = (JSON.parse(authJson) as { tokens?: Record<string, unknown> }).tokens ?? {};
    // id_token is the JWT codex parses; fall back to access_token if it's a JWT.
    const jwt = typeof tokens['id_token'] === 'string' ? tokens['id_token']
      : typeof tokens['access_token'] === 'string' ? tokens['access_token'] : '';
    const parts = jwt.split('.');
    if (parts.length !== 3) return { ok: true, detail: 'auth.json accepted. It will be confirmed on the first run.' };
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: number };
      if (typeof payload.exp === 'number' && payload.exp < Math.floor(Date.now() / 1000)) {
        return { ok: false, detail: `This ChatGPT session has expired. Re-run \`codex login\` and paste the refreshed auth.json.` };
      }
      return { ok: true, detail: 'ChatGPT (auth.json) looks valid. It will be confirmed on the first run.' };
    } catch {
      return { ok: true, detail: 'auth.json accepted. It will be confirmed on the first run.' };
    }
  }
  try {
    const res = await fetch(`${OPENAI}/v1/models`, { headers: { Authorization: `Bearer ${secret}` } });
    if (res.ok) return { ok: true, detail: 'API key accepted by OpenAI.' };
    if (res.status === 401) return { ok: false, detail: 'OpenAI rejected this API key (401).' };
    if (res.status === 429) return { ok: true, detail: 'Key authenticated, but OpenAI is rate-limiting (429).' };
    return { ok: true, detail: `Key authenticated (OpenAI returned ${res.status}).` };
  } catch (err) {
    return { ok: false, detail: `Could not reach OpenAI: ${(err as Error).message}` };
  }
}

/**
 * Verify a Fly.io API token. Checks the token via GraphQL `viewer` (returns the
 * account email), and if an app name is given, confirms the app exists and the
 * token can see it via the Machines API.
 */
export async function verifyFly(apiToken: string, app?: string): Promise<VerifyResult> {
  if (!apiToken) return { ok: false, detail: 'No Fly API token provided.' };
  try {
    const gql = await fetch(FLY_GRAPHQL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '{ viewer { email } }' }),
      signal: AbortSignal.timeout(10_000),
    });
    if (gql.status === 401) return { ok: false, detail: 'Fly rejected this token (401).' };
    const data = (await gql.json().catch(() => ({}))) as { data?: { viewer?: { email?: string } }; errors?: unknown };
    const email = data.data?.viewer?.email;

    if (app) {
      const res = await fetch(`${FLY_MACHINES}/apps/${encodeURIComponent(app)}`, {
        headers: { Authorization: `Bearer ${apiToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401 || res.status === 403) return { ok: false, detail: `Fly rejected this token for app "${app}" (${res.status}).` };
      if (res.status === 404) {
        return { ok: true, detail: `Token valid${email ? ` (${email})` : ''}, the sandbox app "${app}" will be created on your first run.`, meta: { appExists: false } };
      }
      if (res.ok) return { ok: true, detail: `Connected to Fly app "${app}"${email ? ` (${email})` : ''}.`, meta: { appExists: true } };
      return { ok: true, detail: `Token valid; app check returned ${res.status}.`, meta: { appExists: false } };
    }

    if (email) return { ok: true, detail: `Fly token valid (${email}).` };
    return { ok: true, detail: 'Fly token accepted.' };
  } catch (err) {
    return { ok: false, detail: `Could not reach Fly: ${(err as Error).message}` };
  }
}
