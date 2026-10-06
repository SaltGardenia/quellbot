/**
 * The run lifecycle. Drives a single run from `preparing`
 * through to a terminal state, coordinating the ports. Push authority and the
 * policy gate live here on the control plane; the sandbox only ever returns
 * data to be validated, and holds no token that could write it anywhere. The
 * run's branch is moved only after the gate has passed the change.
 *
 * Every exit path - success, no-fix, policy block, crash - routes through
 * `finish`, so a run always reaches a terminal status and always edits the
 * progress comment one last time. What the sandbox reports it spent is added
 * to the run's cost, which the monthly cap counts, whatever the outcome.
 */
import type {
  Clock,
  CredentialProvider,
  GitHubClient,
  ProgressView,
  RunnerBackend,
  RunProblem,
  RunStore,
  RunRecord,
  RunTask,
} from '../ports/index.ts';
import type { RepoConfig } from '../config/schema.ts';
import type { RunStatus } from '../domain/types.ts';
import { fixBranch, isPublishableBranch, runPolicyGate, type PolicyLimits } from '../domain/policy.ts';
import { reportedCostCents } from '../shared/cost.ts';
import { renderPrBody, renderProgressComment, type RunReport } from './render.ts';
import { HARD_CAPS } from '../config/resolve.ts';

export interface RunDeps {
  store: RunStore;
  github: GitHubClient;
  runner: RunnerBackend;
  /** The credential of the lane this run is on, Claude or Codex. */
  credential: CredentialProvider<string>;
  clock: Clock;
}

/**
 * How a run that stopped early ends: its terminal status, the error code the
 * console and the alerts read, and what the progress comment says.
 */
export const PROBLEM_ENDINGS: Record<RunProblem, { status: RunStatus; errorCode: string; detail: string }> = {
  credential_invalid: {
    status: 'provider_error',
    errorCode: 'credential_invalid',
    detail:
      'The model provider rejected the connected credential (expired or revoked). Reconnect it in the console under Connections, then re-trigger.',
  },
  rate_limited: {
    status: 'provider_error',
    errorCode: 'rate_limited',
    detail: "This run hit the model provider's rate or usage limit. Try again in a little while.",
  },
  budget_exceeded: {
    status: 'budget_exceeded',
    errorCode: 'budget_exceeded',
    detail:
      "This run was stopped by the per-run spend limit, which bounds what a single run can spend. Split the issue into smaller pieces and re-trigger, or raise the deployment's `DEFAULT_PER_RUN_CAP_CENTS`.",
  },
  turn_limit: {
    status: 'budget_exceeded',
    errorCode: 'runaway_stopped',
    detail:
      "The run was stopped after reaching its turn limit (the runaway guard). Split the issue into smaller pieces and re-trigger, or raise the deployment's `MAX_MODEL_CALLS_PER_RUN`.",
  },
  timed_out: {
    status: 'timeout',
    errorCode: 'timed_out',
    detail: 'The run reached its time limit (`run.timeoutMinutes` in `quellbot.yml`) before it finished.',
  },
};

export interface ExecuteInput {
  runId: string;
  repoFullName: string;
  config: RepoConfig;
  guidance: string | null;
  /** The plan the build follows: an earlier model step's output, fenced as data. */
  plan?: string | null;
}

interface Failure {
  reason: string;
  detail: string;
}

function policyLimits(config: RepoConfig): PolicyLimits {
  return {
    maxChangedFiles: Math.min(config.paths.maxChangedFiles, HARD_CAPS.maxChangedFiles),
    maxChangedLines: Math.min(config.paths.maxChangedLines, HARD_CAPS.maxChangedLines),
    maxBinaryBytes: HARD_CAPS.maxBinaryBytes,
    allowPaths: config.paths.allow,
    denyPaths: config.paths.deny,
  };
}

/**
 * Push a progress view to the single edited-in-place comment, persisting the
 * comment id the first time GitHub assigns one.
 */
async function progress(deps: RunDeps, run: RunRecord, view: ProgressView): Promise<void> {
  const commentId = await deps.github.upsertProgressComment(run.repoId, run.issueNumber, run.progressCommentId, view);
  if (commentId !== run.progressCommentId) {
    run.progressCommentId = commentId;
    await deps.store.setProgressComment(run.id, commentId);
  }
}

/** Execute a prepared run and return its terminal record. */
export async function executeRun(input: ExecuteInput, deps: RunDeps): Promise<RunRecord> {
  const { store, github, runner, credential, clock } = deps;
  const loaded = await store.getRun(input.runId);
  if (!loaded) throw new Error(`run ${input.runId} not found`);
  let run = loaded;

  /** The single terminal exit: transition, final comment, release token. */
  const finish = async (status: RunStatus, patch: Partial<RunRecord>, failure?: Failure, prUrl?: string): Promise<RunRecord> => {
    const terminal = await store.transitionRun(run.id, status, patch);
    run = terminal;
    await progress(deps, run, {
      status: terminal.status,
      costCents: terminal.costCents,
      ...(terminal.prompt ? { prompt: terminal.prompt } : {}),
      ...(prUrl ? { prUrl } : {}),
      ...(failure ? { failure } : {}),
    });
    return terminal;
  };

  try {
    // 1. preparing: pin the base SHA.
    run = await store.transitionRun(run.id, 'preparing');
    await progress(deps, run, { status: run.status });

    const issue = await github.getIssue(run.repoId, run.issueNumber);
    if (!issue) {
      return finish('error', { errorCode: 'issue_gone' }, { reason: 'issue_gone', detail: 'The issue no longer exists.' });
    }
    const defaultBranch = await github.getDefaultBranch(run.repoId);
    const baseBranch = run.baseBranch || defaultBranch;

    // Pin the base SHA so remote runners (Fly) can diff base..head. Fall back
    // to the branch name (the compare API accepts a ref name) if unavailable.
    const resolvedBaseSha = run.baseSha ?? (await github.getBranchSha?.(run.repoId, baseBranch)) ?? null;
    const baseSha = resolvedBaseSha ?? baseBranch;
    if (!run.baseSha && resolvedBaseSha) await store.setBaseSha(run.id, resolvedBaseSha);

    // 2. running.
    run = await store.transitionRun(run.id, 'running', { subPhase: 'analyzing' });
    await progress(deps, run, { status: run.status, subPhase: run.subPhase });

    const task: RunTask = {
      runId: run.id,
      repoFullName: input.repoFullName,
      baseBranch,
      baseSha,
      issue: { number: issue.number, title: issue.title, body: issue.body },
      guidance: input.guidance,
      plan: input.plan ?? null,
      config: input.config,
      model: run.model,
      budgetCents: run.budgetCents,
    };
    const deadline = new Date(clock.now().getTime() + run.timeoutS * 1000);
    const result = await runner.execute(task, { deadline });
    const report = result.report as RunReport;

    // What the run spent counts against the budget however it ended.
    const spentCents = reportedCostCents({ costUsd: result.costUsd, usage: result.usage, model: run.model });
    if (spentCents > 0) await store.addCost(run.id, spentCents);

    // A run the sandbox stopped early (a rejected credential, a rate limit, a
    // spend, turn or time limit) ends for that reason, whatever the
    // interrupted agent left behind, so the maintainer gets an accurate,
    // actionable comment.
    if (result.problem) {
      const ending = PROBLEM_ENDINGS[result.problem];
      return finish(ending.status, { errorCode: ending.errorCode }, { reason: ending.errorCode, detail: ending.detail });
    }

    if (result.outcome === 'crashed') {
      return finish('error', { report: result.report }, { reason: 'crashed', detail: 'The agent crashed before producing a result.' });
    }
    if (result.outcome === 'no_fix') {
      return finish('no_fix', { report: result.report }, { reason: report.noFix?.reason ?? 'no_fix', detail: renderNoFixDetail(report) });
    }

    // outcome === 'fixed'. Guard on the agent result while still `running`
    // (this terminal transition is only legal from `running`): a
    // low-confidence "fix" never becomes a PR.
    if (report.confidence === 'low') {
      return finish(
        'no_fix',
        { report: result.report },
        {
          reason: 'low_confidence',
          detail: 'The agent was not confident enough in the fix to open a pull request.',
        },
      );
    }
    // 3. policy_check. Nothing has been written to a branch yet: a blocked
    // change leaves at most a commit that nothing points at.
    run = await store.transitionRun(run.id, 'policy_check', { subPhase: 'verifying' });
    const verdict = runPolicyGate(result.changes, policyLimits(input.config));
    if (!verdict.pass) {
      await store.bumpCounter('policy_blocks');
      return finish(
        'policy_blocked',
        { policyVerdict: verdict, report: result.report },
        {
          reason: 'policy_blocked',
          detail: renderPolicyDetail(verdict.reasons.length),
        },
      );
    }

    // A change the gate passed but that left nothing to publish (for example
    // an empty upload) is an error, not a pull request.
    if (!result.bundlePath) {
      return finish(
        'error',
        { errorCode: 'no_bundle' },
        { reason: 'no_bundle', detail: 'The agent reported a fix but produced no changes to push.' },
      );
    }
    const branch = run.branchName ?? fixBranch(run.issueNumber);
    if (!isPublishableBranch(branch, defaultBranch) || branch === baseBranch) {
      return finish(
        'error',
        { errorCode: 'unsafe_branch' },
        { reason: 'unsafe_branch', detail: `Refused to publish to \`${branch}\`: quellbot only writes to its own branches.` },
      );
    }

    // Re-read the run's cost, which may have been added to while it ran, so
    // the PR reports the real number, not the pre-run zero.
    const metered = await store.getRun(run.id);
    if (metered) run.costCents = metered.costCents;

    // 4. publishing.
    run = await store.transitionRun(run.id, 'publishing', { policyVerdict: verdict });
    const { headSha } = await github.pushBranch({ repoId: run.repoId, branch, bundlePath: result.bundlePath, baseSha });
    const pr = await github.openPullRequest({
      repoId: run.repoId,
      baseBranch,
      headBranch: branch,
      title: report.prTitle ?? fallbackPrTitle(issue.title, run.issueNumber),
      body: renderPrBody({
        issueNumber: run.issueNumber,
        report,
        costCents: run.costCents,
        model: run.model,
        baseSha,
        subscriptionCovered: credential.costModel() === 'subscription',
        prompt: run.prompt,
      }),
    });

    return finish('pr_opened', { branchName: branch, headSha, prNumber: pr.number, report: result.report }, undefined, pr.url);
  } catch (err) {
    await store.bumpCounter('provider_errors').catch(() => {});
    return finish(
      'error',
      { errorCode: err instanceof Error ? err.message.slice(0, 200) : 'unknown' },
      {
        reason: 'error',
        detail: 'An unexpected error stopped this run.',
      },
    );
  }
}

/**
 * Fallback PR title when the agent did not supply one. Avoids doubling a slug
 * prefix the issue title already carries (e.g. "fix: fix: ...").
 */
export function fallbackPrTitle(issueTitle: string, issueNumber: number): string {
  const trimmed = issueTitle.trim();
  const base = /^(fix|bug|patch)\b\s*[:-]/i.test(trimmed) ? trimmed : `fix: ${trimmed}`;
  return `${base} (#${issueNumber})`;
}

function renderNoFixDetail(report: RunReport): string {
  const parts: string[] = [report.summary];
  if (report.noFix?.investigated) parts.push(`\n**Investigated:** ${report.noFix.investigated}`);
  if (report.noFix?.attempts) parts.push(`\n**Attempted:** ${report.noFix.attempts}`);
  if (report.noFix?.askForHumans) parts.push(`\n**What would help:** ${report.noFix.askForHumans}`);
  return parts.join('\n');
}

function renderPolicyDetail(count: number): string {
  return (
    `The proposed change was blocked by ${count} policy rule${count === 1 ? '' : 's'} ` +
    `(for example: touching protected paths such as CI workflows, exceeding size limits, ` +
    `or containing secret-shaped strings). No pull request was opened.`
  );
}

export { renderProgressComment };
