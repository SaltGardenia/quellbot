/**
 * The feature modules behind the webhook router. `createFeatures` builds each
 * one from the same deps object and returns the function the webhook route
 * calls for every piece of routed work.
 */
import type { WebhookWork } from '../webhooks/route.ts';
import { createBuildFeature } from './build/index.ts';
import { recordPrOutcome } from './build/pr-outcome.ts';
import { createCiTriageFeature } from './ci-triage/index.ts';
import { createIssueLabelsFeature } from './issue-labels/index.ts';
import { createReleaseNotesFeature } from './release-notes/index.ts';
import { createReplyFeature } from './reply/index.ts';
import { createReviewFeature } from './review/index.ts';
import type { FeatureDeps } from './shared/deps.ts';

/** Start one piece of routed work in the background. Never throws. */
export type StartWork = (work: WebhookWork) => void;

export function createFeatures(deps: FeatureDeps): StartWork {
  const build = createBuildFeature(deps);
  const review = createReviewFeature(deps);
  const reply = createReplyFeature(deps);
  const ci = createCiTriageFeature(deps);
  const release = createReleaseNotesFeature(deps);
  const labels = createIssueLabelsFeature(deps);
  return (work) => {
    switch (work.kind) {
      case 'pr_outcome':
        void recordPrOutcome(deps, work.payload);
        return;
      case 'review':
        void review.review(work.payload, work.reReview, work.requestedBy);
        return;
      case 'pr_reply':
        void reply.replyInConversation(work.payload, work.question);
        return;
      case 'inline_reply':
        void reply.replyInline(work.payload);
        return;
      case 'release_notes':
        void release.draft(work.payload);
        return;
      case 'ci_triage':
        void ci.triage(work.payload);
        return;
      case 'issue_labels':
        void labels.label(work.payload);
        return;
      case 'build':
        void build.handleTrigger(work.event, work.source, work.guidance, work.payload);
        return;
    }
  };
}
