/**
 * Turns a resolved tenant credential into a CredentialProvider the run
 * pipeline understands, and implements the resolution order:
 *   repo override  ->  account credential  ->  deployment default.
 */
import type { CredentialProvider } from '../ports/index.ts';
import type { CredentialKind } from '../domain/types.ts';
import type { TenantStore } from './store.ts';

/** A Claude subscription OAuth token: flat/prepaid, not billed per token.
 * `satisfies CredentialKind` so a rename of the kind is a compile error. */
const CLAUDE_SUBSCRIPTION_KIND = 'claude_oauth_token' satisfies CredentialKind;
/** A ChatGPT/Codex login token: the Codex-lane peer of the above, also flat. */
const CODEX_SUBSCRIPTION_KIND = 'chatgpt_token';

/** The flat/prepaid credential kinds across both lanes (subscriptions). Every
 * other kind is an API key, billed per token. */
export const SUBSCRIPTION_KINDS: readonly string[] = [CLAUDE_SUBSCRIPTION_KIND, CODEX_SUBSCRIPTION_KIND];

/**
 * Whether a resolved credential kind is **metered** (billed per token to an API
 * key), as opposed to a flat subscription. The axis is the credential type, not
 * the model lane: a Codex run on an OpenAI API key is billed just like an
 * Anthropic API key. A missing or unknown kind is treated as metered, so a new
 * or misconfigured credential kind is capped rather than silently uncapped.
 */
export function isMeteredKind(kind: string | undefined | null): boolean {
  return !SUBSCRIPTION_KINDS.includes(kind ?? '');
}

/**
 * A CredentialProvider backed by a single secret. An empty secret is not
 * configured. The kind may be either lane's, so a Codex run is checked and
 * priced on its own credential rather than the Claude one.
 */
export function credentialFromSecret<K extends string = CredentialKind>(secret: string, kind: K): CredentialProvider<K> {
  let invalid = false;
  return {
    isConfigured: () => !invalid && secret.length > 0,
    kind: () => kind,
    costModel: () => (isMeteredKind(kind) ? 'metered' : 'subscription'),
    secret: () => (invalid || !secret ? null : secret),
    markInvalid: () => {
      invalid = true;
    },
  };
}

export interface ResolvedRunCredential {
  provider: CredentialProvider;
  source: 'repo' | 'account' | 'deployment';
}

/**
 * Pick the credential for a run. Repo override wins, then the installation's
 * account credential, then the deployment default (the single MODEL_CREDENTIAL,
 * for single-operator deployments). Returns null only if none is configured.
 */
export function resolveRunCredential(
  tenant: TenantStore,
  deploymentDefault: CredentialProvider,
  accountLogin: string | undefined,
  repoFullName: string,
): ResolvedRunCredential | null {
  const t = tenant.resolveCredential(accountLogin, repoFullName);
  if (t) return { provider: credentialFromSecret(t.secret, t.kind), source: t.source };
  if (deploymentDefault.isConfigured()) return { provider: deploymentDefault, source: 'deployment' };
  return null;
}
