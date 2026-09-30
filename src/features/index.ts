/**
 * The feature handlers behind the webhook router. `createFeatures` builds every
 * handler from one deps object and returns the function the webhook route
 * calls for each piece of routed work.
 */
import type { WebhookWork } from '../webhooks/route.ts';
import { createWebhookHandlers } from './handlers.ts';
import type { FeatureDeps } from './shared/deps.ts';

/** Start one piece of routed work in the background. Never throws. */
export type StartWork = (work: WebhookWork) => void;

export function createFeatures(deps: FeatureDeps): StartWork {
  const h = createWebhookHandlers(deps);
  return (work) => {
    switch (work.kind) {
      case 'pr_outcome': void h.recordPrOutcome(work.payload); return;
      case 'review': void h.processPrReview(work.payload, work.reReview); return;
      case 'pr_reply': void h.processPrCommentReply(work.payload, work.question); return;
      case 'inline_reply': void h.processReviewCommentReply(work.payload); return;
      case 'release_notes': void h.processRelease(work.payload); return;
      case 'ci_triage': void h.processCiFailure(work.payload); return;
      case 'issue_labels': void h.labelNewIssue(work.payload); return;
      case 'build': void h.processTrigger(work.event, work.source, work.guidance, work.payload); return;
    }
  };
}
