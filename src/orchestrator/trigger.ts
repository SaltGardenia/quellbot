/**
 * Trigger evaluation. Pure orchestration: given a raw
 * trigger and the injected ports, decide whether a run starts and record the
 * verdict. Every refusal path is a first-class, tested outcome.
 *
 * This function assumes the webhook signature is already verified and the
 * delivery GUID already deduped by the caller (server layer).
 */
import type { GitHubClient, CredentialProvider, RunStore, Clock } from '../ports/index.ts';
import { validateConfig, DEFAULT_CONFIG, modelForTier, type RepoConfig } from '../config/schema.ts';
import { canTrigger, type TriggerSource, type TriggerVerdict } from '../domain/types.ts';
import type { ConfigError } from '../shared/errors.ts';

export interface TriggerInput {
  deliveryGuid: string;
  installationId: bigint;
  repoId: bigint;
  repoDefaultBranch: string;
  installationActive: boolean;
  repoActive: boolean;
  issueNumber: number;
  actorId: bigint;
  actorLogin: string;
  source: TriggerSource;
  /** Present for label triggers; the label that was applied. */
  label?: string;
  /** Present for command/slug triggers; trailing maintainer guidance. */
  guidance?: string | null;
  /** Deployment-level monthly cap and per-run cap, in cents. */
  monthlyCapCents: number;
  perRunCapCents: number;
  /** Review/CI/reply spend already booked this month (cents). Added to the
   * run ledger so the monthly cap counts all compute, not just fix runs. */
  activitySpentCents?: number;
  maxConcurrency: number;
  /** Deployment default model tier, used when the repo config doesn't set one. */
  defaultModelTier?: 'sonnet' | 'opus';
  /** Explicit resolved model id (repo/account/platform); wins over the tier. */
  model?: string;
}

export interface TriggerDecision {
  verdict: TriggerVerdict;
  /** Human-readable reason for a comment, when the verdict warrants one. */
  comment?: string;
  /** Present only when verdict === 'accepted'. */
  accepted?: {
    runId: string;
    config: RepoConfig;
    model: string;
    budgetCents: number;
    guidance: string | null;
  };
}

export interface TriggerDeps {
  store: RunStore;
  github: GitHubClient;
  /** The credential of the lane the run would use, Claude or Codex. */
  credential: CredentialProvider<string>;
  clock: Clock;
}

/**
 * The comment for a `.github/quellbot.yml` that failed validation: the first
 * problem, where it is, and what to do. Shared by the build, which checks the
 * file before it pays for a plan, and the trigger check, which checks it again.
 */
export function invalidConfigComment(error: ConfigError): string {
  const problem = error.path === '$' ? error.message : `\`${error.path}\` ${error.message}`;
  return (
    `Your \`.github/quellbot.yml\` is invalid, so I did not start a run: ${problem}. ` +
    'Fix it on the default branch, then comment `/build`.'
  );
}

/** Calendar-month key 'YYYY-MM' (UTC), the unit the monthly spend cap sums over. */
export function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Evaluate a trigger end to end. Records a trigger_events row for every
 * outcome (audit + abuse metrics) and, on acceptance, inserts the run.
 */
export async function evaluateTrigger(input: TriggerInput, deps: TriggerDeps): Promise<TriggerDecision> {
  const { store, github, credential, clock } = deps;

  const record = (
    verdict: TriggerVerdict,
    extra: { comment?: string; runId?: string | null; actorPermission?: Awaited<ReturnType<GitHubClient['resolveActorPermission']>> } = {},
  ) =>
    store.recordTriggerEvent({
      deliveryGuid: input.deliveryGuid,
      repoId: input.repoId,
      issueNumber: input.issueNumber,
      source: input.source,
      actorId: input.actorId,
      actorLogin: input.actorLogin,
      ...(extra.actorPermission ? { actorPermission: extra.actorPermission } : {}),
      guidance: input.guidance ?? null,
      verdict,
      ...(extra.runId ? { runId: extra.runId } : {}),
    });

  // Installation / repo lifecycle guards.
  if (!input.installationActive || !input.repoActive) {
    await record('refused_state');
    return {
      verdict: 'refused_state',
      comment:
        'quellbot is not active on this repository, so I did not start a run. Check that the App is still installed with access to it.',
    };
  }

  // Issue state: must be an open, non-PR issue.
  const issue = await github.getIssue(input.repoId, input.issueNumber);
  if (!issue || issue.state !== 'open' || issue.isPullRequest) {
    await record('refused_state');
    return {
      verdict: 'refused_state',
      comment: !issue
        ? 'I could not read this issue, so I did not start a run. Comment `/build` to try again.'
        : issue.isPullRequest
          ? 'I build fixes for issues, not pull requests, so I did not start a run. Comment `/review` for a review instead.'
          : 'This issue is closed, so I did not start a run. Reopen it, then comment `/build`.',
    };
  }

  // Load + validate config (absent => defaults).
  const rawConfig = await github.fetchConfig(input.repoId, input.repoDefaultBranch);
  let config: RepoConfig;
  if (rawConfig === null) {
    config = DEFAULT_CONFIG;
  } else {
    const result = validateConfig(rawConfig);
    if (!result.ok) {
      await record('refused_config', { comment: result.error.message });
      return { verdict: 'refused_config', comment: invalidConfigComment(result.error) };
    }
    config = result.config;
  }

  // For slug triggers, the actor is the issue author. Whoever it is, only
  // write, maintain or admin permission starts a run: there is no exception.
  const permission = await github.resolveActorPermission(input.repoId, input.actorLogin);
  if (!canTrigger(permission)) {
    await record('refused_permission', { actorPermission: permission });
    await store.bumpCounter('unauthorized_triggers');
    return {
      verdict: 'refused_permission',
      comment:
        'Only people with write access to this repository can start a quellbot run, so I did not start one. ' +
        'A maintainer can start it by commenting `/build`.',
    };
  }

  // No credential, no run, and no fallback to anyone else's.
  if (!credential.isConfigured()) {
    await record('refused_credential', { actorPermission: permission });
    return {
      verdict: 'refused_credential',
      comment:
        'There is no model credential for this run, so I did not start one. ' +
        'Connect one in the console under **Connections**, then comment `/build`.',
    };
  }

  // Monthly spend cap: fix-run ledger + this month's review/CI/reply spend.
  const spent = (await store.monthlySpend(input.installationId, monthKey(clock.now()))) + (input.activitySpentCents ?? 0);
  if (spent >= input.monthlyCapCents) {
    await record('refused_budget', { actorPermission: permission });
    await store.bumpCounter('budget_aborts');
    return {
      verdict: 'refused_budget',
      comment: 'This installation has reached its monthly spend cap. It resets at the start of next month (UTC).',
    };
  }

  // Model tier: an explicit repo-config value wins; otherwise the deployment
  // default; otherwise the schema default (sonnet).
  const explicitTier =
    rawConfig && typeof rawConfig === 'object' ? (rawConfig as { run?: { modelTier?: unknown } }).run?.modelTier : undefined;
  const tier: 'sonnet' | 'opus' =
    explicitTier === 'opus' || explicitTier === 'sonnet' ? explicitTier : (input.defaultModelTier ?? config.run.modelTier);
  config.run.modelTier = tier;

  // Everything passed: try to claim the single active-run slot for this issue.
  // The per-run bound is the deployment safety limit. A legacy repo-config
  // `run.budgetCents` can only pull it DOWN, never up, so an old file stays
  // honoured without being a knob the product asks anyone to size.
  const budgetCents = Math.min(config.run.budgetCents ?? input.perRunCapCents, input.perRunCapCents);
  const model = input.model ?? modelForTier(tier);
  const insert = await store.insertRunIfNoActive({
    installationId: input.installationId,
    repoId: input.repoId,
    issueNumber: input.issueNumber,
    triggerEventId: '', // filled by the store's transaction with the event row
    baseBranch: config.run.baseBranch ?? input.repoDefaultBranch,
    model,
    budgetCents,
    timeoutS: config.run.timeoutMinutes * 60,
  });

  if (insert.kind === 'coalesced') {
    await record('coalesced', { runId: insert.activeRunId });
    return { verdict: 'coalesced' };
  }

  await record('accepted', { runId: insert.run.id, actorPermission: permission });
  return {
    verdict: 'accepted',
    accepted: {
      runId: insert.run.id,
      config,
      model,
      budgetCents,
      guidance: input.guidance ?? null,
    },
  };
}
