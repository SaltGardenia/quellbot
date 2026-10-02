/**
 * The one reply handler, in both places a mention can be: the PR conversation
 * (a new comment) and an inline review comment (a reply in its thread).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReplyFeature } from '../src/features/reply/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub, StaticCredential } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';

const conversation: WebhookPayload = {
  action: 'created',
  repository: REPO,
  installation: INSTALLATION,
  issue: { number: 3, pull_request: {} },
  comment: { body: '@quellbot why a Map here?', user: { login: 'dev', type: 'User' } },
};

const inline: WebhookPayload = {
  action: 'created',
  repository: REPO,
  installation: INSTALLATION,
  pull_request: { number: 3 },
  comment: {
    id: 77,
    body: '@quellbot is this safe?',
    path: 'src/a.ts',
    diff_hunk: '@@ -1 +1 @@\n+x',
    user: { login: 'dev', type: 'User' },
  },
};

test('reply: a mention in the conversation gets an answer with the model named, and is recorded', async () => {
  const github = new FakeRepoGitHub({ existingComments: { 3: [{ id: 1, body: 'earlier note', user: { login: 'dev' } }] } });
  const runners = new ScriptedRunners(() => ({ text: 'Because lookups are by key.', costUsd: 0.02 }));
  const w = featureWorld({ github, runners });

  await createReplyFeature(w.deps).replyInConversation(conversation);

  const [answer] = github.commentsOn(3);
  assert.ok(answer!.startsWith('Because lookups are by key.'));
  assert.match(answer!, /quellbot · advisory · model `[^`]*`\.<\/sub>$/);
  // The model saw the question and the thread so far.
  assert.ok(runners.prompts[0]!.user.includes('why a Map here?'));
  assert.ok(runners.prompts[0]!.user.includes('earlier note'));
  assert.equal((await w.activity.list('acme'))[0]!.note, 'Replied on PR #3');
});

test('reply: a mention on an inline comment is answered in that thread', async () => {
  const github = new FakeRepoGitHub();
  const runners = new ScriptedRunners(() => ({ text: 'Yes, the input is validated above.' }));
  const w = featureWorld({ github, runners });

  await createReplyFeature(w.deps).replyInline(inline);

  assert.deepEqual(github.comments, []);
  assert.equal(github.replies.length, 1);
  assert.equal(github.replies[0]!.inReplyTo, 77);
  assert.equal(github.replies[0]!.body, 'Yes, the input is validated above.\n\n<sub>quellbot · advisory.</sub>');
  assert.ok(runners.prompts[0]!.user.includes('src/a.ts'));
  assert.equal((await w.activity.list('acme'))[0]!.note, 'Replied inline on PR #3');
});

test('reply: an account over its monthly cap is told so, and no model runs', async () => {
  const github = new FakeRepoGitHub();
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = featureWorld({ github, runners, credential: new StaticCredential(true, 'anthropic_api_key') });
  await w.tenant.setBudget('acme', { monthlyCapCents: 10 });
  await w.activity.record({ account: 'acme', repo: 'acme/app', kind: 'review', ref: '1', costCents: 50, model: 'm', note: 'earlier' });

  await createReplyFeature(w.deps).replyInConversation(conversation);

  assert.equal(runners.prompts.length, 0);
  const [notice] = github.commentsOn(3);
  assert.ok(notice!.includes('monthly budget cap'));
});

test('reply: never answers a bot', async () => {
  const github = new FakeRepoGitHub();
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = featureWorld({ github, runners });

  await createReplyFeature(w.deps).replyInConversation({
    ...conversation,
    comment: { body: '@quellbot hi', user: { login: 'quellbot[bot]' } },
  });

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.comments, []);
});
