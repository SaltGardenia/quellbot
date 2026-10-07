/**
 * CI triage: a GitHub Actions run failed. Read the failed jobs and their logs,
 * explain the likely cause, and comment: on the pull request for a CI run, or
 * on the commit for a deploy run with no open pull request.
 */
import { logger } from '../../shared/log.ts';
import { analyzeCiFailure, renderCiComment } from './analyze.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { collectDiff } from '../shared/diff.ts';
import { resolveEngine } from '../shared/engine.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { defaultBranchConfig } from '../shared/repo-config.ts';
import { promptStamp } from '../../prompts/index.ts';

const log = logger('ci');

export interface CiTriageFeature {
  /** Triage one failed workflow run. Background work: never throws. */
  triage(payload: WebhookPayload): Promise<void>;
}

export function createCiTriageFeature(deps: FeatureDeps): CiTriageFeature {
  const recordActivity = activityRecorder(deps.activity);

  async function triage(payload: WebhookPayload): Promise<void> {
    const t = await webhookTarget(deps, payload, payload.workflow_run?.id ? payload.workflow_run : null, {
      remember: true,
      enabled: (tn, account) => tn.getCiTriage(account).on,
    });
    if (!t) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: run } = t;
    const runId = run.id!;
    // Budget cap: skip triage for a metered account over its monthly cap.
    if (await t.overCap()) {
      log.info(`${repoFullName} triage skipped: monthly budget cap reached for ${accountLogin}`);
      return;
    }

    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);

      const jobs = await github.listWorkflowJobs(runId);
      const failedJobs = jobs.filter((j) => j.conclusion === 'failure');
      if (!failedJobs.length) {
        log.info(`${repoFullName} run ${runId} failed but no failed job found; skipping`);
        return;
      }
      const failedSummary = failedJobs
        .map((j) => {
          const steps = (j.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
          return `- ${j.name}${steps.length ? `: ${steps.join(', ')}` : ''}`;
        })
        .join('\n');
      const logs = await github.getJobLogs(failedJobs[0]!.id);

      // CI vs CD: an OPEN PR on the head commit means CI (comment on the PR). A merge commit
      // on the default branch with no open PR means CD (notify on the commit, no fix offer).
      let prNum: number | undefined;
      try {
        const pulls = run.head_sha ? await github.listPullsForSha(run.head_sha) : [];
        prNum = pulls.find((pp) => pp.state === 'open')?.number ?? run.pull_requests?.map((pp) => pp.number).find(Boolean);
      } catch {
        prNum = run.pull_requests?.[0]?.number;
      }
      const kind: 'ci' | 'cd' = prNum ? 'ci' : 'cd';
      let diff = '';
      let changeTitle: string | undefined;
      if (prNum) {
        const prData = await github.getPullRequest(prNum).catch(() => null);
        changeTitle = prData?.title;
        diff = collectDiff(await github.listPullFiles(prNum).catch(() => []), 60_000);
      } else if (run.head_sha) {
        const c = await github.getCommit(run.head_sha).catch(() => null);
        changeTitle = c?.message?.split('\n')[0];
        diff = collectDiff(c?.files ?? [], 60_000);
      }

      const ctx = await resolveEngine(deps, github, accountLogin, repoFullName, run.head_branch);
      if (!ctx) {
        log.info('no credential; skipping');
        return;
      }
      log.info(`${repoFullName} run ${runId} triaging (${failedJobs.length} failed job(s), model ${ctx.model})`);
      const { style } = (await defaultBranchConfig(github, repoId)).comments;
      const analysis = await analyzeCiFailure(
        ctx.cred,
        ctx.model,
        {
          workflow: run.name ?? 'CI',
          failed: failedSummary,
          logTail: logs,
          branch: run.head_branch ?? '',
          sha: run.head_sha ?? '',
          ...(changeTitle ? { changeTitle } : {}),
          ...(diff ? { diff } : {}),
          ...(ctx.conventions ? { conventions: ctx.conventions } : {}),
        },
        ctx.run,
        style,
      );
      if (!analysis) {
        log.info('model returned no triage; skipping');
        return;
      }
      const body = renderCiComment(analysis.text, ctx.model, run.html_url ?? '', kind);
      if (prNum) await github.createIssueComment(prNum, body);
      else if (run.head_sha) await github.createCommitComment(run.head_sha, body);
      log.info(
        `${repoFullName} run ${runId} triaged (${kind}) -> ${prNum ? `PR #${prNum}` : `commit ${(run.head_sha ?? '').slice(0, 7)}`}`,
      );
      await recordActivity(accountLogin, repoFullName, 'ci_triage', prNum ? String(prNum) : (run.head_sha ?? '').slice(0, 7), {
        prNumber: prNum,
        usage: analysis.usage,
        costUsd: analysis.costUsd,
        model: ctx.model,
        note: `Triaged failed ${run.name ?? 'CI'}`,
        url: run.html_url,
        prompt: promptStamp('ci-triage'),
      });
    } catch (err) {
      log.error('triage failed', { err });
    }
  }

  return { triage };
}
