/**
 * Issue labels end to end: a new issue gets labels from the fixed taxonomy
 * only, missing ones are created, and the model cannot invent any.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIssueLabelsFeature } from '../src/features/issue-labels/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, overCapWorld, REPO, ScriptedRunners } from './feature-world.ts';

const opened: WebhookPayload = {
  action: 'opened',
  repository: REPO,
  installation: INSTALLATION,
  issue: { number: 5, title: 'Crash when saving', body: 'It crashes. No steps yet.' },
};

test('issue labels: applies taxonomy labels, creates the missing ones, and drops invented ones', async () => {
  const github = new FakeRepoGitHub({ repoLabels: ['bug'] });
  const runners = new ScriptedRunners(() => ({ text: 'bug, needs-info, ship-it', costUsd: 0.01 }));
  const w = featureWorld({ github, runners });

  await createIssueLabelsFeature(w.deps).label(opened);

  assert.ok(runners.prompts[0]!.user.includes('Crash when saving'));
  assert.deepEqual(github.labelsCreated, ['needs-info']);
  assert.deepEqual(github.labelsAdded, [{ issue: 5, labels: ['bug', 'needs-info'] }]);
  assert.deepEqual(github.comments, [], 'labelling never comments');
  const [row] = await w.activity.list('acme');
  assert.equal(row!.note, 'Triaged #5: bug, needs-info.');
  assert.equal(row!.costCents, 1);
});

test('issue labels: an account that turned labelling off gets nothing', async () => {
  const github = new FakeRepoGitHub();
  const runners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w = featureWorld({ github, runners });
  await w.tenant.setAccountTriggers('acme', { ...w.tenant.getAccountTriggers('acme'), labelingOn: false });

  await createIssueLabelsFeature(w.deps).label(opened);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.labelsAdded, []);
});

test('issue labels: an account over its monthly cap gets no labels, and no model runs', async () => {
  const github = new FakeRepoGitHub({ repoLabels: ['bug'] });
  const runners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w = await overCapWorld({ github, runners });

  await createIssueLabelsFeature(w.deps).label(opened);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.labelsAdded, []);
  assert.deepEqual(github.comments, [], 'held quietly');
});
