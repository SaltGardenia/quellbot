/**
 * Issue labels: apply triage labels from a fixed taxonomy to a newly opened
 * issue.
 *
 * Additive and advisory. It never removes a maintainer's label, never closes
 * the issue, and never starts a run. Failure is silent: an issue that opens
 * without labels is a non-event, and a comment apologising for it would be
 * worse than the missing label.
 */
import { logger } from '../../shared/log.ts';
import { parseTriageLabels, TRIAGE_LABELS, TRIAGE_SYSTEM_PROMPT, triageUserPrompt } from './labels.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { resolveEngine } from '../shared/engine.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { defaultBranchConfig, fileOverConsole } from '../shared/repo-config.ts';
import { promptStamp } from '../../prompts/index.ts';

const log = logger('labels');

export interface IssueLabelsFeature {
  /** Label a newly opened issue. Background work: never throws. */
  label(payload: WebhookPayload): Promise<void>;
}

export function createIssueLabelsFeature(deps: FeatureDeps): IssueLabelsFeature {
  const recordActivity = activityRecorder(deps.activity);

  async function label(payload: WebhookPayload): Promise<void> {
    const t = await webhookTarget(deps, payload, payload.issue?.number);
    if (!t) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: issueNumber } = t;
    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);
      // Whether to label at all spends the team's budget, so it is read from
      // the default branch, where only people with write access can change it.
      const { labeling } = (await defaultBranchConfig(github, repoId)).issues;
      if (!fileOverConsole(labeling.enabled, deps.tenant.labelingEnabled(accountLogin))) return;
      // Labelling is a model call like any other, so the monthly cap holds it.
      // Quietly: an unlabelled issue is a non-event.
      if (await t.overCap()) {
        log.info(`${repoFullName}#${issueNumber}: labels skipped, monthly budget cap reached for ${accountLogin}`);
        return;
      }
      const ctx = await resolveEngine(deps, github, accountLogin, repoFullName);
      if (!ctx) return;
      const answer = await ctx.run(
        ctx.cred,
        ctx.model,
        TRIAGE_SYSTEM_PROMPT,
        triageUserPrompt({ title: payload.issue?.title ?? '', body: payload.issue?.body, instructions: labeling.instructions }),
        { timeoutMs: 120_000 },
      );
      const labels = parseTriageLabels(answer?.text ?? '');
      if (!labels.length) return;
      // Create only the ones this repo is missing, and only from the fixed
      // taxonomy, so triage can never invent a label in someone's repository.
      const existing = new Set((await github.listRepoLabels().catch(() => [])).map((l) => l.toLowerCase()));
      for (const name of labels) {
        if (existing.has(name)) continue;
        const def = TRIAGE_LABELS.find((l) => l.name === name);
        if (def) await github.ensureLabel(def.name, def.color, def.description);
      }
      await github.addLabels(issueNumber, labels);
      await recordActivity(accountLogin, repoFullName, 'reply', String(issueNumber), {
        costUsd: answer?.costUsd,
        model: ctx.model,
        note: `Triaged #${issueNumber}: ${labels.join(', ')}.`,
        prompt: promptStamp('issue-labels'),
      });
    } catch (e) {
      log.warn(`${repoFullName}#${issueNumber}: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  return { label };
}
