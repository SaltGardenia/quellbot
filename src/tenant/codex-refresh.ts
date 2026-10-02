/**
 * Refresh-before-use for the rotating ChatGPT/Codex credential.
 *
 * The choke point every run goes through. Given an account, it returns the
 * credential to hand the runner, refreshing the OAuth chain first when the
 * access token is near expiry and persisting the rotated result.
 *
 * Two safeties, because a rotating refresh token is easy to lose:
 *  - a per-account promise mutex, so concurrent dispatches on this instance
 *    queue behind one refresh instead of each spending the same token;
 *  - a compare-and-swap on persist, so if some other writer rotated the chain
 *    underneath us we discard our result rather than clobber theirs.
 *
 * API keys pass straight through: they do not rotate.
 */
import { parseCodexAuth, refreshCodexAuth, type CodexAuth } from '../adapters/providers/codex-oauth.ts';
import { normalizeCodexAuthJson } from '../lanes/codex-cli.ts';
import { logger } from '../shared/log.ts';
import type { TenantStore } from './store.ts';

export interface FreshCodexCredential {
  secret: string;
  kind: string;
}

/**
 * What the refresh step found for a ChatGPT chain, so a caller that wants to
 * report on the connection (the console's Test connection) can say whether
 * OpenAI was actually asked. Absent for API keys, which never refresh.
 */
export type CodexRefreshCheck =
  | { status: 'refreshed' } // OpenAI accepted the refresh token just now
  | { status: 'current' } // the access token is still valid, no call needed
  | { status: 'unavailable'; detail: string }; // OpenAI could not be reached

export type CodexResolveResult =
  | { status: 'ok'; cred: FreshCodexCredential; check?: CodexRefreshCheck }
  | { status: 'none' } // nothing connected
  | { status: 'rejected'; detail: string }; // needs reconnect (latched)

/** In-flight refresh per account, so N dispatches spend exactly one refresh. */
const inFlight = new Map<string, Promise<CodexResolveResult>>();

export interface RefreshDeps {
  now?: () => number;
  fetchImpl?: typeof fetch;
  log?: (m: string) => void;
}

/**
 * Resolve the codex credential for a run, refreshing the chain if needed.
 * Never throws: a transient provider failure returns the existing credential,
 * because a stale-but-possibly-valid token beats refusing to run.
 */
export async function resolveFreshCodexCredential(
  tenant: TenantStore,
  login: string | undefined,
  deps: RefreshDeps = {},
): Promise<CodexResolveResult> {
  if (!login) return { status: 'none' };
  const key = login.toLowerCase();
  const existing = inFlight.get(key);
  if (existing) return existing; // concurrent dispatches share one refresh
  const p = doResolve(tenant, login, deps).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function doResolve(tenant: TenantStore, login: string, deps: RefreshDeps): Promise<CodexResolveResult> {
  const log = deps.log ?? logger('codex').info;
  const cred = tenant.resolveCodexCredential(login);
  if (!cred) return { status: 'none' };

  // Only the ChatGPT subscription chain rotates; API keys are static.
  if (cred.kind !== 'chatgpt_token') return { status: 'ok', cred };

  // A latched rejection is permanent until the user reconnects: do not spend
  // another provider round trip on a chain we know is dead.
  if (tenant.codexRejectedAt(login)) {
    return { status: 'rejected', detail: 'This ChatGPT connection was rejected by OpenAI and needs reconnecting.' };
  }

  // A stored chain the codex CLI cannot load is dead on arrival: passing it
  // through makes every batch of a review retry the same doomed login and
  // report "model unreachable", hiding the real cause. Fail once, clearly.
  const auth: CodexAuth | null = parseCodexAuth(cred.secret);
  if (!auth || !normalizeCodexAuthJson(cred.secret)) {
    return {
      status: 'rejected',
      detail: 'The stored ChatGPT credential is not a usable codex auth.json (it needs id_token, access_token and refresh_token together).',
    };
  }

  const outcome = await refreshCodexAuth(auth, {
    ...(deps.now ? { now: deps.now() } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  switch (outcome.status) {
    case 'refreshed': {
      const next = JSON.stringify(outcome.auth);
      // CAS: only persist if nobody rotated the chain while we were away.
      let stored: boolean;
      try {
        stored = await tenant.updateCodexSecretIfUnchanged(login, cred.secret, next);
      } catch (err) {
        // The old refresh token is spent, so this chain is the only one that
        // works now. Use it for this run, and say loudly that it was not kept:
        // the next run will find the stored chain rejected and ask to reconnect.
        logger('codex').error(`could not store the refreshed OAuth chain for @${login}; reconnect may be needed`, { err });
        return { status: 'ok', cred: { secret: next, kind: cred.kind }, check: { status: 'refreshed' } };
      }
      if (stored) {
        log(`refreshed OAuth chain for @${login}`);
        return { status: 'ok', cred: { secret: next, kind: cred.kind }, check: { status: 'refreshed' } };
      }
      // Someone else won; their chain is newer than ours, so use it.
      log(`refresh raced for @${login}; using the newer stored chain`);
      const reread = tenant.resolveCodexCredential(login);
      return reread ? { status: 'ok', cred: reread, check: { status: 'refreshed' } } : { status: 'none' };
    }
    case 'rejected':
      await tenant.markCodexRejected(login).catch((err) => logger('codex').error(`could not latch the rejection for @${login}`, { err }));
      log(`OAuth chain permanently rejected for @${login}: ${outcome.detail}`);
      return { status: 'rejected', detail: `${outcome.detail} Reconnect your ChatGPT account.` };
    case 'unavailable':
      // Transient: keep the current credential rather than failing the run.
      log(`refresh unavailable for @${login} (${outcome.detail}); using the current chain`);
      return { status: 'ok', cred, check: { status: 'unavailable', detail: outcome.detail } };
    case 'not_needed':
      return { status: 'ok', cred, check: { status: 'current' } };
    default: // not_refreshable: an API key or a chain with no refresh token
      return { status: 'ok', cred };
  }
}

/** Test seam: drop any coalesced in-flight refreshes. */
export function _resetInFlight(): void {
  inFlight.clear();
}
