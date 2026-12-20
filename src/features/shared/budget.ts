/**
 * The monthly cap: the soft stop that holds new work of every kind (plan,
 * build, review, CI triage, reply, labels, release notes) once an account's
 * metered spend reaches it. The per-run bound is the hard stop and lives in the run pipeline.
 */
import type { DeploymentDefaults } from '../../config/resolve.ts';
import { monthKey } from '../../orchestrator/trigger.ts';
import type { ActivityStore, Clock, CredentialProvider, RunStore } from '../../ports/index.ts';
import { overCap } from '../../shared/cost.ts';
import { logger } from '../../shared/log.ts';
import { isMeteredKind, resolveRunCredential } from '../../tenant/credentials.ts';
import type { TenantStore } from '../../tenant/store.ts';

const log = logger('budget');

export interface BudgetDeps {
  tenant: TenantStore;
  /** The deployment credential, the fallback when an account has none. */
  credential: CredentialProvider;
  store: Pick<RunStore, 'monthlySpend'>;
  activity: Pick<ActivityStore, 'monthlySpend'>;
  clock: Clock;
  defaults: Pick<DeploymentDefaults, 'monthlyCapCents' | 'maxModelCallsPerRun'>;
}

export interface BudgetGate {
  /**
   * Whether a run in this repo is **metered** (billed per token to an API
   * key), as opposed to flat or prepaid (a Claude subscription token, or a
   * Codex run on a ChatGPT login). The axis is the credential type, not the
   * lane: a Codex run on an OpenAI API key IS billed and must be capped.
   * Repo-aware, since a repo can override the account credential.
   * Conservative: anything not a known subscription kind is metered.
   */
  runMetered(accountLogin: string, repoFullName: string): boolean;
  /**
   * Month-to-date model spend (cents): this month's fix runs plus the
   * account's review, CI and reply activity. Both are full month sums, not a
   * recent window, so a busy account's cap is enforced on real spend. A GitHub
   * App has one installation per account, so the installation id keys the run
   * ledger; activity is keyed by account.
   */
  monthSpendCents(accountLogin: string, installationId: number): Promise<number>;
  /**
   * Whether a metered run in this repo is at or over the account's monthly
   * cap. Flat subscriptions are never held. The true hard ceiling is the spend
   * limit the user sets with their provider. Fails OPEN: an error computing
   * spend allows the run rather than suppressing all of the work.
   */
  overMonthlyCap(accountLogin: string, installationId: number, repoFullName: string): Promise<boolean>;
}

export function createBudgetGate(deps: BudgetDeps): BudgetGate {
  const { tenant, credential, store, activity, clock, defaults } = deps;
  const gate: BudgetGate = {
    runMetered(accountLogin, repoFullName) {
      const kind =
        tenant.getLane(accountLogin, repoFullName) === 'codex'
          ? tenant.resolveCodexCredential(accountLogin)?.kind
          : (resolveRunCredential(tenant, credential, accountLogin, repoFullName)?.provider.kind() ??
            (credential.isConfigured() ? credential.kind() : undefined));
      return isMeteredKind(kind);
    },
    async monthSpendCents(accountLogin, installationId) {
      const month = monthKey(clock.now());
      const [runCents, actCents] = await Promise.all([
        store.monthlySpend(BigInt(installationId), month),
        activity.monthlySpend(accountLogin, month),
      ]);
      return runCents + actCents;
    },
    async overMonthlyCap(accountLogin, installationId, repoFullName) {
      try {
        if (!gate.runMetered(accountLogin, repoFullName)) return false;
        const cap = tenant.getBudget(accountLogin, defaults).monthlyCapCents;
        if (!(cap > 0)) return false;
        return overCap(false, cap, await gate.monthSpendCents(accountLogin, installationId));
      } catch (e) {
        log.warn('month-spend check failed, allowing run', { err: e });
        return false;
      }
    },
  };
  return gate;
}
