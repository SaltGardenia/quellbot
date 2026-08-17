/**
 * Turns a resolved tenant credential into a CredentialProvider the run
 * pipeline understands, and implements the resolution order:
 *   repo override  ->  account credential  ->  deployment default.
 */
import type { CredentialProvider } from '../ports/index.ts';
import type { CredentialKind } from '../domain/types.ts';
import type { TenantStore } from './store.ts';

/** A CredentialProvider backed by a single resolved secret. */
export function credentialFromSecret(secret: string, kind: CredentialKind): CredentialProvider {
  let invalid = false;
  return {
    isConfigured: () => !invalid,
    kind: () => kind,
    costModel: () => (kind === 'anthropic_api_key' ? 'metered' : 'subscription'),
    secret: () => (invalid ? null : secret),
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
 * for solo/self-host deployments). Returns null only if none is configured.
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
