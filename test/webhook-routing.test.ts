/**
 * The whole event routing table: which deliveries start which work, and what
 * GitHub is told in the 202.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeWebhook, mentionsBot, EXPLAIN_QUESTION, type RouteContext } from '../src/webhooks/route.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';

const ctx: RouteContext = {
  botHandle: 'quellbot',
  defaultSlugs: ['fix:'],
  triggers: () => ({ slugs: ['fix:'], slugTriggerEnabled: true }),
};

const repo = { name: 'app', owner: { login: 'acme' }, id: 1 };

function kinds(event: string | undefined, payload: WebhookPayload): string[] {
  return routeWebhook(event, payload, ctx).work.map((w) => w.kind);
}

test('routing: an opened pull request records its state and starts a full review', () => {
  const r = routeWebhook('pull_request', { action: 'opened', repository: repo, pull_request: { number: 3 } }, ctx);
  assert.deepEqual(r.response, { status: 'accepted_for_review' });
  assert.deepEqual(
    r.work.map((w) => w.kind),
    ['pr_outcome', 'review'],
  );
  assert.equal(r.work[1]!.kind === 'review' && r.work[1]!.reReview, false);
});

test('routing: new commits re-review; a draft only records its state', () => {
  const sync = routeWebhook('pull_request', { action: 'synchronize', pull_request: { number: 3 } }, ctx);
  assert.deepEqual(sync.response, { status: 'accepted_for_rereview' });
  assert.equal(sync.work[1]!.kind === 'review' && sync.work[1]!.reReview, true);

  const draft = routeWebhook('pull_request', { action: 'closed', pull_request: { number: 3, draft: true } }, ctx);
  assert.deepEqual(draft.response, { status: 'ignored_draft' });
  assert.deepEqual(
    draft.work.map((w) => w.kind),
    ['pr_outcome'],
  );

  assert.deepEqual(routeWebhook('pull_request', { action: 'labeled', pull_request: { number: 3 } }, ctx).response, {
    status: 'ignored',
    event: 'pull_request',
    action: 'labeled',
  });
});

test('routing: a published release drafts notes, a draft release does not', () => {
  assert.deepEqual(kinds('release', { action: 'published', release: { tag_name: 'v1' } }), ['release_notes']);
  assert.deepEqual(kinds('release', { action: 'published', release: { tag_name: 'v1', draft: true } }), []);
});

test('routing: an inline review comment is answered only when it mentions the bot', () => {
  assert.deepEqual(kinds('pull_request_review_comment', { action: 'created', comment: { body: 'hey @quellbot why?' } }), ['inline_reply']);
  assert.deepEqual(kinds('pull_request_review_comment', { action: 'created', comment: { body: 'hey @quellbotx' } }), []);
});

test('routing: /review and /explain on a pull request conversation', () => {
  const review = routeWebhook(
    'issue_comment',
    { action: 'created', issue: { number: 9, pull_request: {} }, comment: { body: '/review', user: { login: 'visitor', type: 'User' } } },
    ctx,
  );
  assert.deepEqual(review.response, { status: 'accepted_command_review' });
  const w = review.work[0]!;
  assert.ok(w.kind === 'review' && w.reReview && w.payload.pull_request?.number === 9);
  // Who asked travels with the work, so the review can check their access.
  assert.equal(w.requestedBy, 'visitor');
  const automatic = routeWebhook('pull_request', { action: 'opened', pull_request: { number: 9 } }, ctx).work.find(
    (x) => x.kind === 'review',
  );
  assert.ok(automatic?.kind === 'review' && automatic.requestedBy === undefined);

  const explain = routeWebhook(
    'issue_comment',
    { action: 'created', issue: { number: 9, pull_request: {} }, comment: { body: '/explain', user: { type: 'User' } } },
    ctx,
  );
  assert.deepEqual(explain.response, { status: 'accepted_command_explain' });
  assert.ok(explain.work[0]!.kind === 'pr_reply' && explain.work[0]!.question === EXPLAIN_QUESTION);
});

test('routing: a bot comment never runs a command, but a mention still gets a reply path check', () => {
  const bot = routeWebhook(
    'issue_comment',
    { action: 'created', issue: { number: 9, pull_request: {} }, comment: { body: '/review', user: { type: 'Bot' } } },
    ctx,
  );
  assert.deepEqual(bot.work, []);
  const mention = routeWebhook(
    'issue_comment',
    { action: 'created', issue: { number: 9, pull_request: {} }, comment: { body: '@QuellBot thoughts?' } },
    ctx,
  );
  assert.deepEqual(mention.response, { status: 'accepted_pr_comment' });
  assert.deepEqual(
    mention.work.map((x) => x.kind),
    ['pr_reply'],
  );
});

test('routing: a failed workflow run is triaged, a passing one is not', () => {
  assert.deepEqual(kinds('workflow_run', { action: 'completed', workflow_run: { id: 1, conclusion: 'failure' } }), ['ci_triage']);
  assert.deepEqual(kinds('workflow_run', { action: 'completed', workflow_run: { id: 1, conclusion: 'success' } }), []);
});

test('routing: a new issue is labelled, and one with a slug also starts a build', () => {
  const plain = routeWebhook('issues', { action: 'opened', repository: repo, issue: { number: 1, title: 'a question' } }, ctx);
  assert.deepEqual(plain.response, { status: 'ignored', event: 'issues' });
  assert.deepEqual(
    plain.work.map((w) => w.kind),
    ['issue_labels'],
  );

  const slug = routeWebhook('issues', { action: 'opened', repository: repo, issue: { number: 1, title: 'fix: crash' } }, ctx);
  assert.deepEqual(slug.response, { status: 'accepted_for_processing', source: 'slug_pattern' });
  assert.deepEqual(
    slug.work.map((w) => w.kind),
    ['issue_labels', 'build'],
  );
});

test('routing: /build on an issue starts a build with the trailing guidance', () => {
  const r = routeWebhook(
    'issue_comment',
    { action: 'created', repository: repo, issue: { number: 1 }, comment: { body: '/build keep it small' } },
    ctx,
  );
  const w = r.work[0]!;
  assert.ok(w.kind === 'build' && w.source === 'command' && w.guidance === 'keep it small' && w.event === 'issue_comment');
});

test('routing: the repository trigger settings decide whether a slug starts work', () => {
  const off: RouteContext = { ...ctx, triggers: () => ({ slugs: ['fix:'], slugTriggerEnabled: false }) };
  const r = routeWebhook('issues', { action: 'opened', repository: repo, issue: { number: 1, title: 'fix: crash' } }, off);
  assert.deepEqual(
    r.work.map((w) => w.kind),
    ['issue_labels'],
  );
});

test('routing: an unknown event is ignored and echoes the event header as sent', () => {
  assert.deepEqual(routeWebhook('star', {}, ctx), { response: { status: 'ignored', event: 'star' }, work: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(routeWebhook(undefined, {}, ctx).response)), { status: 'ignored' });
});

test('mentionsBot: whole-word, case-insensitive handle match', () => {
  assert.equal(mentionsBot('quellbot', 'ping @QUELLBOT.'), true);
  assert.equal(mentionsBot('quellbot', 'ping @quellbots'), false);
  assert.equal(mentionsBot('quellbot', undefined), false);
});
