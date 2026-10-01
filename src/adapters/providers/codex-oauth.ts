/**
 * Codex (ChatGPT subscription) OAuth chain handling.
 *
 * Why this file exists: OpenAI's refresh tokens ROTATE ON EVERY USE. quellbot
 * stores a chain, hands it to an ephemeral machine, and destroys the machine -
 * so without this, the rotated token dies with the run, the next run replays a
 * spent token, OpenAI answers `invalid_grant`, and the subscription lane is
 * permanently broken after roughly one session.
 *
 * The fix is to refresh on the control plane before dispatch, persist the new
 * chain, and treat an `invalid_grant` as permanent (it is: the old token is
 * gone) rather than retrying it forever.
 *
 * API keys and Claude subscription tokens do NOT rotate; none of this applies
 * to them.
 */

/** OpenAI's token endpoint for the Codex OAuth chain. */
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';

/**
 * The Codex CLI's own PUBLIC OAuth client id. This is not a secret: it ships in
 * the CLI and identifies the client, nothing more. Pinned here so a refresh uses
 * the same client that minted the chain.
 */
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

/** Refresh this long before the access token expires, so a run never starts on
 * a token that dies mid-flight. */
export const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** Bound the provider call: a stalled auth host must not hold up dispatch. */
export const REFRESH_TIMEOUT_MS = 10_000;

export interface CodexTokens {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  account_id?: string;
  [k: string]: unknown;
}

export interface CodexAuth {
  OPENAI_API_KEY?: string | null;
  tokens?: CodexTokens;
  last_refresh?: string;
  [k: string]: unknown;
}

export type RefreshOutcome =
  | { status: 'refreshed'; auth: CodexAuth }
  | { status: 'not_needed' }
  | { status: 'not_refreshable' }
  | { status: 'rejected'; detail: string } // permanent: the chain is spent
  | { status: 'unavailable'; detail: string }; // transient: keep using what we have

/** Parse a stored auth.json body, or null if it is not usable JSON. */
export function parseCodexAuth(raw: string): CodexAuth | null {
  try {
    const v = JSON.parse(raw) as CodexAuth;
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Expiry (ms since epoch) from a JWT's `exp` claim. The signature is NOT
 * verified: this only schedules a refresh, so a forged token would just make us
 * refresh at the wrong time, and the provider is the real authority. Returns
 * null when the token is absent or not a readable JWT.
 */
export function jwtExpiryMs(token: string | undefined): number | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Whether the chain should be refreshed now (near expiry, or expiry unknown). */
export function needsRefresh(auth: CodexAuth, now: number): boolean {
  const exp = jwtExpiryMs(auth.tokens?.access_token) ?? jwtExpiryMs(auth.tokens?.id_token);
  // Unknown expiry: refresh, because guessing "still valid" is the failure mode
  // that strands a run, while an extra refresh only rotates the chain.
  if (exp === null) return true;
  return now >= exp - REFRESH_SKEW_MS;
}

/** Whether a chain even can be refreshed (a rotating subscription chain). */
export function isRefreshable(auth: CodexAuth): boolean {
  return typeof auth.tokens?.refresh_token === 'string' && auth.tokens.refresh_token.length > 0;
}

/**
 * Exchange the refresh token for a fresh chain.
 *
 * Classification matters: `invalid_grant` means the refresh token was already
 * spent or revoked, and since it rotates per use it can never work again -
 * that is `rejected` (permanent). Anything else (timeout, 5xx, network) is
 * `unavailable` and must NOT burn the stored chain.
 */
export async function refreshCodexAuth(
  auth: CodexAuth,
  opts: { now?: number; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<RefreshOutcome> {
  if (!isRefreshable(auth)) return { status: 'not_refreshable' };
  const now = opts.now ?? Date.now();
  if (!needsRefresh(auth, now)) return { status: 'not_needed' };

  const doFetch = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? REFRESH_TIMEOUT_MS);
  try {
    const res = await doFetch(CODEX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: auth.tokens!.refresh_token!,
        client_id: CODEX_CLIENT_ID,
      }).toString(),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      // A 400 naming the grant is terminal; treat other failures as transient.
      const terminal = res.status === 400 && /invalid_grant|invalid_request/i.test(text);
      return terminal
        ? { status: 'rejected', detail: `OpenAI rejected the refresh token (${res.status}).` }
        : { status: 'unavailable', detail: `Token endpoint returned ${res.status}.` };
    }
    let body: { access_token?: string; refresh_token?: string; id_token?: string };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      return { status: 'unavailable', detail: 'Token endpoint returned a non-JSON body.' };
    }
    if (!body.access_token) return { status: 'unavailable', detail: 'Token endpoint returned no access_token.' };
    return {
      status: 'refreshed',
      auth: {
        ...auth,
        tokens: {
          ...auth.tokens,
          ...(body.id_token ? { id_token: body.id_token } : {}),
          access_token: body.access_token,
          // A response without a new refresh_token keeps the current one:
          // blanking it would destroy the chain.
          ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}),
        },
        last_refresh: new Date(now).toISOString(),
      },
    };
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message;
    return { status: 'unavailable', detail: `Could not reach the token endpoint (${msg}).` };
  } finally {
    clearTimeout(timer);
  }
}
