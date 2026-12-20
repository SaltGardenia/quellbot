/**
 * Replies: a human @-mentions quellbot (or runs `/explain`) on a pull request,
 * and it answers, grounded in the diff and the conversation so far.
 *
 * One handler serves both places a mention can be: the PR conversation, where
 * the answer is a new comment, and an inline review comment, where it is a
 * reply in that thread. What differs between them is gathered in a
 * ReplyPlace; everything else is shared.
 */
import type { RepoGitHub } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import { advisoryFooter, renderComment } from '../shared/comment.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { collectDiff } from '../shared/diff.ts';
import { resolveEngine } from '../shared/engine.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { defaultBranchConfig, mayAsk } from '../shared/repo-config.ts';
import { answerComment } from './answer.ts';
import { promptStamp } from '../../prompts/index.ts';

const log = logger('reply');

/** Where a reply goes, and what that place changes about it. */
interface ReplyPlace {
  prNumber: number | undefined;
  /** Any further fact the place needs from the payload (an inline comment id). */
  ready: boolean;
  /** How much of the diff the answer sees. */
  diffCap: number;
  /** The comment to answer, as the model is told it. */
  question: string;
  /** The conversation so far, oldest first. */
  thread(github: RepoGitHub, prNumber: number): Promise<string>;
  /** Post a reply body in this place. */
  post(github: RepoGitHub, prNumber: number, body: string): Promise<void>;
  /** The small print under an answer. */
  footer(model: string): string;
  note(prNumber: number): string;
  log: { capped: string; replied: string; error: string };
}

/** A mention in the PR conversation, or `/explain` with its fixed question. */
function conversation(payload: WebhookPayload, questionOverride?: string): ReplyPlace {
  return {
    prNumber: payload.issue?.number,
    ready: true,
    diffCap: 150_000,
    question: questionOverride ?? payload.comment?.body ?? '',
    async thread(github, prNumber) {
      const cs = await github.listIssueComments(prNumber);
      return cs.map((c) => `${c.user?.login ?? '?'}: ${c.body ?? ''}`).join('\n\n---\n\n');
    },
    post: (github, prNumber, body) => github.postIssueComment(prNumber, body).then(() => {}),
    footer: (model) => advisoryFooter(model, [promptStamp('reply')]),
    note: (n) => `Replied on PR #${n}`,
    log: { capped: 'reply skipped (budget cap) on', replied: 'replied to @mention on', error: 'comment reply error:' },
  };
}

/** A mention on an inline review comment: the answer goes in that thread. */
function inline(payload: WebhookPayload): ReplyPlace {
  const c = payload.comment;
  const rootId = c?.in_reply_to_id ?? c?.id ?? 0;
  return {
    prNumber: payload.pull_request?.number,
    ready: Boolean(c?.id),
    diffCap: 120_000,
    question: `On \`${c?.path ?? '(file)'}\`:\n\`\`\`diff\n${(c?.diff_hunk ?? '').slice(0, 4000)}\n\`\`\`\nThe comment: ${c?.body ?? ''}`,
    async thread(github, prNumber) {
      const all = await github.listReviewComments(prNumber);
      return all
        .filter((x) => x.id === rootId || x.in_reply_to_id === rootId)
        .sort((a, b) => a.id - b.id)
        .map((x) => `${x.user?.login ?? '?'}: ${x.body ?? ''}`)
        .join('\n\n---\n\n');
    },
    post: (github, prNumber, body) => github.replyToReviewComment(prNumber, rootId, body),
    footer: () => advisoryFooter(undefined, [promptStamp('reply')]),
    note: (n) => `Replied inline on PR #${n}`,
    log: {
      capped: 'inline reply skipped (budget cap) on',
      replied: 'replied to review-comment mention on',
      error: 'review-comment reply error:',
    },
  };
}

export interface ReplyFeature {
  /** Answer a mention (or `/explain`) in the PR conversation. Background work: never throws. */
  replyInConversation(payload: WebhookPayload, questionOverride?: string): Promise<void>;
  /** Answer a mention on an inline review comment, in its thread. Background work: never throws. */
  replyInline(payload: WebhookPayload): Promise<void>;
}

export function createReplyFeature(deps: FeatureDeps): ReplyFeature {
  const recordActivity = activityRecorder(deps.activity);

  async function reply(payload: WebhookPayload, place: ReplyPlace): Promise<void> {
    const commenter = payload.comment?.user?.login ?? '';
    if (!place.ready) return;
    const t = await webhookTarget(deps, payload, place.prNumber, { enabled: (tn, account) => tn.getPrReview(account).on });
    // Never reply to bots, ourselves included.
    if (!t || commenter.endsWith('[bot]')) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: prNumber } = t;
    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);
      // Every answer is a model call on the team's credential, so asking takes
      // write access unless the repository opened it to anyone. Silent: a
      // reply to every drive-by mention would be its own kind of spam.
      if (!(await mayAsk(github, repoId, commenter))) {
        log.info(`${repoFullName}#${prNumber}: @${commenter} lacks write access; not answering`);
        return;
      }
      // Budget first: resolving the context refreshes a rotating codex chain, and a
      // run we are about to refuse should not spend a rotation.
      if (await t.overCap()) {
        await place
          .post(
            github,
            prNumber,
            renderComment({
              heading: null,
              body: "I've reached this account's monthly budget cap, so I'm holding off until it resets or the cap is raised in the console.",
              footer: advisoryFooter(),
            }),
          )
          .catch(() => {});
        log.info(`${place.log.capped} ${repoFullName}#${prNumber}`);
        return;
      }
      const prData = await github.getPullRequest(prNumber);
      const files = await github.listPullFiles(prNumber);
      const ctx = await resolveEngine(deps, github, accountLogin, repoFullName, prData.base?.ref);
      if (!ctx) return;
      let thread = '';
      try {
        thread = await place.thread(github, prNumber);
      } catch {
        /* thread context is best-effort */
      }
      const { style } = (await defaultBranchConfig(github, repoId)).comments;
      const answer = await answerComment(
        ctx.cred,
        ctx.model,
        {
          title: prData.title,
          body: prData.body ?? '',
          diff: collectDiff(files, place.diffCap),
          ...(ctx.conventions ? { conventions: ctx.conventions } : {}),
          ...(thread ? { thread } : {}),
          question: place.question,
        },
        ctx.run,
        style,
      );
      if (!answer) return;
      await place.post(github, prNumber, renderComment({ heading: null, body: answer.text, footer: place.footer(ctx.model) }));
      log.info(`${place.log.replied} ${repoFullName}#${prNumber}`);
      await recordActivity(accountLogin, repoFullName, 'reply', String(prNumber), {
        prNumber,
        usage: answer.usage,
        costUsd: answer.costUsd,
        model: ctx.model,
        note: place.note(prNumber),
        url: `https://github.com/${repoFullName}/pull/${prNumber}`,
        prompt: promptStamp('reply'),
      });
    } catch (err) {
      log.error(place.log.error, { err });
    }
  }

  return {
    replyInConversation: (payload, questionOverride) => reply(payload, conversation(payload, questionOverride)),
    replyInline: (payload) => reply(payload, inline(payload)),
  };
}
