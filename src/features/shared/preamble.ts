/**
 * The webhook preamble every feature opens with: which repository and
 * installation a delivery is about, which account owns it, and whether that
 * account and repository want this feature at all.
 */
import type { TenantStore } from '../../tenant/store.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import type { FeatureDeps } from './deps.ts';

export interface WebhookTarget<S> {
  owner: string;
  repo: string;
  repoFullName: string;
  repoId: bigint;
  installationId: number;
  /**
   * The installation account: the user or organisation the App is installed
   * on, lowercased. Its settings decide what this delivery does.
   */
  accountLogin: string;
  /** What this feature acts on: an issue or PR number, a release, a workflow run. */
  subject: S;
  /**
   * Whether a metered account is at its monthly cap. Called by each feature at
   * the point where it would start spending, which is not always the same.
   */
  overCap(): Promise<boolean>;
}

export interface PreambleOptions {
  /** Keep the repo id -> name cache warm, so the console can link this repo. */
  remember?: boolean;
  /** The account-level switch for this feature. */
  enabled?: (tenant: TenantStore, accountLogin: string) => boolean;
  /** Told when the delivery is skipped: it lacks what the feature needs, or the repo is switched off. */
  onSkip?: (why: 'missing' | 'repo_disabled', repoFullName?: string) => void;
}

/**
 * Resolve a delivery to its target, or null when the feature has nothing to
 * do: the payload lacks a repository, an installation or the subject, the
 * deployment has no GitHub App, the account turned the feature off, or the
 * repository is disabled.
 */
export async function webhookTarget<S>(
  deps: Pick<FeatureDeps, 'tenant' | 'store' | 'repoNames' | 'github' | 'budget'>,
  payload: WebhookPayload,
  subject: S | null | undefined,
  opts: PreambleOptions = {},
): Promise<WebhookTarget<NonNullable<S>> | null> {
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  const installationId = payload.installation?.id;
  if (!owner || !repo || !subject || !installationId || !deps.github.configured) {
    opts.onSkip?.('missing');
    return null;
  }
  const repoFullName = `${owner}/${repo}`;
  const repoId = BigInt(payload.repository?.id ?? 0);
  if (opts.remember) {
    deps.repoNames.set(String(payload.repository?.id ?? 0), repoFullName);
    void deps.store.rememberRepoName(repoId, repoFullName);
  }
  // Every repository an installation can see belongs to the installation's
  // account, so the repository owner IS the installation account. Recording
  // the link lets the console find this installation's runs.
  const accountLogin = owner.toLowerCase();
  await deps.tenant.linkInstallation(installationId, accountLogin);
  if (opts.enabled && !opts.enabled(deps.tenant, accountLogin)) return null;
  if (!deps.tenant.isRepoEnabled(repoFullName)) {
    opts.onSkip?.('repo_disabled', repoFullName);
    return null;
  }
  return {
    owner,
    repo,
    repoFullName,
    repoId,
    installationId,
    accountLogin,
    subject: subject as NonNullable<S>,
    overCap: () => deps.budget.overMonthlyCap(accountLogin, installationId, repoFullName),
  };
}
