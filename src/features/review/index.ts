/**
 * Review: every opened or updated pull request gets a live progress comment,
 * inline findings anchored to the diff, a formal verdict, and a summary. A
 * re-review looks at just the new commits, resolves the threads they
 * addressed, and posts what changed.
 */
import { DEFAULT_CONFIG, validateConfig } from '../../config/schema.ts';
import { matchAny } from '../../domain/glob.ts';
import type { EngineRun, InlineComment, RepoGitHub } from '../../ports/index.ts';
import type { ConfigError } from '../../shared/errors.ts';
import { logger } from '../../shared/log.ts';
import { resolveFreshCodexCredential } from '../../tenant/codex-refresh.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import { advisoryFooter, renderComment } from '../shared/comment.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { collectDiff } from '../shared/diff.ts';
import { resolveEngine } from '../shared/engine.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { defaultBranchConfigResult, mayAsk } from '../shared/repo-config.ts';
import { decideResolvedThreads, reviewDiff, type Finding, type OpenThread } from './analyze.ts';
import { buildReviewExtras, isOwnComment, stripInlineChrome } from './context.ts';
import { describePlacement, diffHunks, placeFindings } from './positions.ts';
import { type FullReviewReason, reReviewScope } from './scope.ts';
import {
  inlineBody,
  renderFailedReview,
  renderProgress,
  renderReReviewDelta,
  renderReviewStub,
  renderSummaryComment,
  REVIEW_MARKER,
  verdictEvent,
  verdictFor,
} from './render.ts';
import { promptStamp } from '../../prompts/index.ts';

const log = logger('review');

export interface ReviewFeature {
  /**
   * Review a pull request: automatically, or for `requestedBy`, who asked
   * with `/review`. Background work: never throws.
   */
  review(payload: WebhookPayload, reReview?: boolean, requestedBy?: string): Promise<void>;
}

/** Find quellbot's own summary comment on a PR, so a re-review updates it in place. */
async function findReviewComment(github: Pick<RepoGitHub, 'listIssueComments'>, prNumber: number): Promise<number | null> {
  try {
    const cs = await github.listIssueComments(prNumber);
    const hit = cs.find((c) => (c.user?.login ?? '').endsWith('[bot]') && (c.body ?? '').includes(REVIEW_MARKER));
    return hit ? hit.id : null;
  } catch {
    return null;
  }
}

/** An invalid `.github/quellbot.yml` in one line, for the summary. */
function configProblemText(error: ConfigError): string {
  return error.path === '$' ? error.message : `\`${error.path}\` ${error.message}`;
}

/** Edit the comment when there is one, else post a fresh one. */
async function editOrComment(
  github: Pick<RepoGitHub, 'editIssueComment' | 'postIssueComment'>,
  prNumber: number,
  id: number | null,
  body: string,
): Promise<void> {
  if (id) {
    try {
      await github.editIssueComment(id, body);
      return;
    } catch {
      /* fall through to a fresh comment */
    }
  }
  await github.postIssueComment(prNumber, body).catch(() => {});
}

export function createReviewFeature(deps: FeatureDeps): ReviewFeature {
  const { tenant, config } = deps;
  const recordActivity = activityRecorder(deps.activity);

  async function review(payload: WebhookPayload, reReview = false, requestedBy?: string): Promise<void> {
    const pr = payload.pull_request;
    const t = await webhookTarget(deps, payload, pr?.number ?? payload.number, {
      remember: true,
      enabled: (tn, account) => tn.getPrReview(account).on,
    });
    if (!t) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: prNumber } = t;
    const cfg = tenant.getPrReview(accountLogin);
    // Never review our own fix PRs or other bots.
    if ((pr?.head?.ref ?? '').startsWith('quellbot/') || pr?.user?.type === 'Bot') return;
    // Budget cap: a metered (API-key) account over its monthly cap skips the
    // review. Reviews cost real tokens, so they count against the cap like any
    // other compute. Flat subscriptions are never gated. Logged, not commented,
    // so an over-cap account isn't spammed on every PR; spend shows in the console.
    if (await t.overCap()) {
      log.info(`${repoFullName}#${prNumber} skipped: monthly budget cap reached for ${accountLogin}`);
      return;
    }

    let progressId: number | null = null;
    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);
      // An asked-for review spends the team's budget on someone's say-so, so
      // it takes write access unless the repository opened it to anyone.
      if (requestedBy !== undefined && !(await mayAsk(github, repoId, requestedBy))) {
        log.info(`${repoFullName}#${prNumber}: /review from @${requestedBy}, who lacks write access; ignored`);
        return;
      }

      // Live progress: eyes reaction + a single comment we edit in place (reused across re-reviews).
      await github.react(0n, { issueNumber: prNumber }).catch(() => {});
      progressId = await findReviewComment(github, prNumber);
      if (progressId) await github.editIssueComment(progressId, renderProgress('reading', reReview)).catch(() => {});
      else progressId = await github.postIssueComment(prNumber, renderProgress('reading', reReview)).catch(() => null);

      const prData = await github.getPullRequest(prNumber);
      const adds = prData.additions ?? 0;
      // Large PRs are reviewed anyway (the reviewer chunks big diffs); the size is
      // surfaced as a gentle "consider splitting" note on the summary, not a skip.
      const large = adds > cfg.maxAdds;

      // Load the repo's review config (.github/quellbot.yml). Invalid config never
      // blocks a review; we fall back to defaults so the review still runs.
      let reviewCfg = DEFAULT_CONFIG.review;
      let { verbosity, style } = DEFAULT_CONFIG.comments;
      let configProblem: string | null = null;
      try {
        const raw = await github.fetchConfig(repoId, prData.base?.ref ?? 'HEAD');
        if (raw) {
          const v = validateConfig(raw);
          if (v.ok) {
            reviewCfg = v.config.review;
            ({ verbosity, style } = v.config.comments);
          } else {
            configProblem = configProblemText(v.error);
          }
        }
      } catch {
        /* config is best-effort; defaults are fine */
      }
      // The repository's own review rules are read from the default branch
      // only, as who may ask for a review is: a team sets them by merging a
      // change to the file. A pull request into the default branch has that
      // file already.
      const defaultBranch = await github.getDefaultBranch(repoId).catch(() => null);
      if (defaultBranch !== prData.base?.ref) {
        const loaded = await defaultBranchConfigResult(github, repoId);
        reviewCfg = { ...reviewCfg, rules: loaded.config.review.rules };
        if (configProblem === null && loaded.error) configProblem = configProblemText(loaded.error);
      }

      const allFiles = await github.listPullFiles(prNumber);
      // Files matching review.ignore globs (lockfiles, generated, vendored) are
      // dropped before we build the diff and the commentable-line map, so the
      // reviewer never spends tokens or leaves comments on them.
      const files = reviewCfg.ignore.length ? allFiles.filter((f) => !matchAny(reviewCfg.ignore, f.filename)) : allFiles;
      const diff = collectDiff(files); // full PR diff: used for the resolve check and for anchoring inline comments
      if (!diff.trim()) {
        await editOrComment(
          github,
          prNumber,
          progressId,
          renderComment({ heading: 'quellbot review', body: 'Nothing textual to review in this diff.', marker: REVIEW_MARKER }),
        );
        log.info(`${repoFullName}#${prNumber} no textual diff; skipping`);
        return;
      }

      // On a re-review, review ONLY the new commits' delta (before...after) rather
      // than the whole PR. A re-review answers two questions: were the prior
      // findings addressed, and did these commits introduce a new problem. Re-
      // scanning the full PR every time would keep surfacing pre-existing issues we
      // never mentioned, so the PR could never converge to Approved. After a rebase
      // or a merge from the base branch that range also holds the base branch's
      // commits, so the PR's own diff is reviewed in full instead (see scope.ts).
      // Falls back to the full diff when the delta is unavailable (e.g. a manual /review).
      let reviewFiles = files;
      let reviewDiffText = diff;
      let fullReason: FullReviewReason | undefined;
      if (reReview && payload.before && payload.after && payload.before !== payload.after) {
        try {
          const scope = await reReviewScope(github, { baseRef: prData.base.ref, before: payload.before, after: payload.after });
          if (scope.kind === 'full') {
            fullReason = scope.reason;
            log.info(`${repoFullName}#${prNumber} re-review covers the whole PR (${scope.reason} since ${payload.before.slice(0, 7)})`);
          } else {
            const deltaFiles = reviewCfg.ignore.length ? scope.files.filter((f) => !matchAny(reviewCfg.ignore, f.filename)) : scope.files;
            const deltaDiff = collectDiff(deltaFiles);
            if (deltaDiff.trim()) {
              reviewFiles = deltaFiles;
              reviewDiffText = deltaDiff;
              log.info(
                `${repoFullName}#${prNumber} re-review scoped to delta (${deltaFiles.length} file(s) in ${payload.before.slice(0, 7)}..${payload.after.slice(0, 7)})`,
              );
            }
          }
        } catch (e) {
          log.warn('delta compare failed, reviewing full diff', { err: e });
        }
      }

      // Capture quellbot's own open threads BEFORE posting this review, so the
      // re-review delta compares against the previous state, not the new comments.
      let priorThreads: OpenThread[] = [];
      if (reReview) {
        try {
          priorThreads = (await github.listReviewThreads(prNumber))
            .filter((th) => !th.isResolved && isOwnComment(config.appSlug, th.author, th.body))
            .map((th) => ({ id: th.id, file: th.path ?? '', line: th.line, note: stripInlineChrome(th.body) }));
        } catch (e) {
          log.warn('listing prior threads failed', { err: e });
        }
      }

      // If the codex credential is the reason we can't review, say THAT (with
      // the remedy that applies to it) instead of a generic "model unreachable"
      // the maintainer can do nothing with.
      if (tenant.getLane(accountLogin, repoFullName) === 'codex') {
        const health = await resolveFreshCodexCredential(tenant, accountLogin);
        if (health.status === 'rejected') {
          const body = `I couldn't review: ${health.detail}\n\nChatGPT sessions rotate and expire, so this needs reconnecting rather than a key rotation: get the connect command under **Connections → Codex** in the console (${config.publicUrl.replace(/\/+$/, '')}/app/connections) and run it. It names this instance with \`--host\`, so the new credential comes straight back here.`;
          await editOrComment(github, prNumber, progressId, renderComment({ body, footer: advisoryFooter() }));
          log.info(`${repoFullName}#${prNumber} skipped: codex credential rejected for @${accountLogin}`);
          return;
        }
      }
      const ctx = await resolveEngine(deps, github, accountLogin, repoFullName, prData.base?.ref);
      if (!ctx) {
        log.info('no credential; skipping');
        return;
      }
      if (progressId) await github.editIssueComment(progressId, renderProgress('reviewing', reReview)).catch(() => {});
      log.info(
        `${repoFullName}#${prNumber} reviewing (+${adds}, model ${ctx.model}${ctx.conventions ? ', +conventions' : ''}${reReview ? ', re-review' : ''})`,
      );
      let ciFailures = '';
      try {
        const checks = await github.listCheckRuns(prData.head.sha);
        const failed = checks.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out');
        if (failed.length) ciFailures = failed.map((c) => `- ${c.name}`).join('\n');
      } catch {
        /* CI status is best-effort context */
      }
      // A whole-PR re-review is not incremental: the model sees the full diff.
      const extras = { ...(await buildReviewExtras(github, prData, reviewFiles, reviewCfg, reReview && !fullReason)), style };
      // Whether any call came back with words in it tells a run that never worked (a
      // sandbox that did not start, a refused credential) from a model that
      // answered with something that is not a review.
      let answered = false;
      const run: EngineRun = async (...call) => {
        const answer = await ctx.run(...call);
        if (answer?.text.trim()) answered = true;
        return answer;
      };
      const result = await reviewDiff(
        ctx.cred,
        ctx.model,
        {
          title: prData.title,
          body: prData.body ?? '',
          diff: reviewDiffText,
          ...(ctx.conventions ? { conventions: ctx.conventions } : {}),
          ...(ciFailures ? { ciFailures } : {}),
        },
        run,
        extras,
      );
      if (!result) {
        await editOrComment(
          github,
          prNumber,
          progressId,
          renderComment({
            heading: 'quellbot review',
            body: renderFailedReview(answered),
            footer: advisoryFooter(),
            marker: REVIEW_MARKER,
          }),
        );
        log.warn(
          `${repoFullName}#${prNumber}: ${answered ? 'the model did not return a usable review' : 'the review run returned no answer'}`,
        );
        return;
      }

      // Every comment this review posts names the prompts that wrote it.
      const prompts = result.prompts ?? [];
      // A re-review's thread check decides what counts as fixed, so the update names it too.
      const updatePrompts = reReview && priorThreads.length ? [...prompts, promptStamp('resolve-threads')] : prompts;

      // On a re-review, first resolve the prior threads these commits addressed.
      // Doing this before the verdict lets the review Approve once everything is
      // handled and nothing new was introduced. Only ever resolve a thread we
      // actually offered the model (model output is untrusted, Invariant 9).
      let fixed: OpenThread[] = [];
      let remaining: OpenThread[] = priorThreads;
      if (reReview && priorThreads.length) {
        try {
          const priorIds = new Set(priorThreads.map((th) => th.id));
          const resolvedIds = (await decideResolvedThreads(ctx.cred, ctx.model, { diff, threads: priorThreads }, ctx.run)).filter((id) =>
            priorIds.has(id),
          );
          const resolvedSet = new Set(resolvedIds);
          for (const id of resolvedIds) await github.resolveReviewThread(id).catch(() => {});
          fixed = priorThreads.filter((th) => resolvedSet.has(th.id));
          remaining = priorThreads.filter((th) => !resolvedSet.has(th.id));
        } catch (e) {
          log.warn('resolve check failed', { err: e });
        }
      }

      // Skip findings a prior open thread already covers (dedup, so the same note
      // is never piled on again). Check every other finding's position against
      // the diff: on it, it goes inline; off it, it is snapped to the line it
      // quotes or becomes a general note in the summary (see positions.ts).
      const priorKeys = new Set(priorThreads.map((th) => `${th.file}:${th.line ?? ''}`));
      const fresh = result.findings.filter((f) => !(reReview && f.line && priorKeys.has(`${f.file}:${f.line}`)));
      const placement = placeFindings(fresh, diffHunks(files));
      let placed: InlineComment[] = placement.inline.map((f) => {
        const multiLine = f.endLine != null && f.endLine > f.line!;
        return {
          path: f.file,
          line: multiLine ? f.endLine! : f.line!,
          side: 'RIGHT' as const,
          body: inlineBody(f, prompts),
          ...(multiLine ? { start_line: f.line!, start_side: 'RIGHT' as const } : {}),
        };
      });
      let unplaced: Finding[] = placement.summary;
      const placementNote = describePlacement(placement.stats);
      if (placementNote) log.info(`${repoFullName}#${prNumber} finding positions: ${placementNote}`);

      const verdict = verdictFor(result.findings, remaining.length);
      const event = reviewCfg.verdicts ? verdictEvent(verdict) : 'COMMENT';
      // Submit a review when there are inline notes, or when the verdict itself is
      // meaningful (approve / request changes). A bare Comment with nothing inline
      // adds no value beyond the summary comment, so we skip that case.
      if (placed.length || event !== 'COMMENT') {
        try {
          await github.createReviewWithComments(prNumber, renderReviewStub(verdict, ctx.model, prompts), placed, event);
        } catch (e) {
          log.warn('inline/verdict post failed, folding into summary', { err: e });
          unplaced = [...placement.inline, ...placement.summary];
          placed = [];
        }
      }
      await editOrComment(
        github,
        prNumber,
        progressId,
        renderSummaryComment(result, ctx.model, unplaced, {
          reReview,
          ...(fullReason ? { fullReason } : {}),
          placedCount: placed.length,
          verbosity,
          ...(configProblem ? { configProblem } : {}),
          ...(large ? { largeAdds: adds, largeThreshold: cfg.maxAdds } : {}),
        }),
      );
      log.info(
        `${repoFullName}#${prNumber} ${event} posted (${placed.length} inline, ${unplaced.length} summary, ${placement.stats.snapped} snapped, ${placement.stats.moved} moved off the diff${reReview ? `, ${fixed.length} fixed, ${remaining.length} still open` : ''})`,
      );

      // On a re-review, post a fresh delta comment (so the author gets a
      // notification) listing what was fixed, what remains, and what these commits
      // newly introduced. A quiet repository gets the updated summary and the
      // resolved threads without the extra notification.
      if (reReview && verbosity !== 'quiet') {
        const newFindings = result.findings.filter((f) => f.severity !== 'praise' && !priorKeys.has(`${f.file}:${f.line ?? ''}`));
        await github
          .postIssueComment(
            prNumber,
            renderReReviewDelta({
              fixed,
              remaining,
              newFindings,
              placedCount: placed.length,
              model: ctx.model,
              prompts: updatePrompts,
            }),
          )
          .catch((e) => {
            log.warn('re-review delta failed', { err: e });
          });
      }
      await recordActivity(accountLogin, repoFullName, 'review', String(prNumber), {
        prNumber,
        usage: result.usage,
        costUsd: result.costUsd,
        model: ctx.model,
        note: `Reviewed PR #${prNumber}`,
        url: `https://github.com/${repoFullName}/pull/${prNumber}`,
        prompt: updatePrompts.join(', '),
      });
    } catch (err) {
      log.error('review failed', { err });
    }
  }

  return { review };
}
