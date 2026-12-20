/**
 * CI triage end to end: a failed run on an open PR is explained on the PR; a
 * failed run on a merge commit is explained on the commit as a deploy failure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCiTriageFeature } from '../src/features/ci-triage/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { featureWorld, INSTALLATION, REPO, ScriptedRunners } from './feature-world.ts';
import { promptStamp } from '../src/prompts/index.ts';

const SHA = 'abc1234def5678abc1234def5678abc1234def56';
const failedRun: WebhookPayload = {
  action: 'completed',
  repository: REPO,
  installation: INSTALLATION,
  workflow_run: {
    id: 9,
    name: 'CI',
    conclusion: 'failure',
    head_sha: SHA,
    head_branch: 'feature',
    html_url: 'https://github.com/acme/app/actions/runs/9',
  },
};
const JOBS = [{ id: 1, name: 'test', conclusion: 'failure', steps: [{ name: 'npm test', conclusion: 'failure' }] }];

test('ci triage: a failed run on an open PR is explained on the PR and recorded', async () => {
  const github = new FakeRepoGitHub({ jobs: JOBS, logs: 'Error: expected 2, got 3', pullsForSha: [{ number: 3, state: 'open' }] });
  const runners = new ScriptedRunners(() => ({ text: 'The sum test fails: the fixture changed.', costUsd: 0.03 }));
  const w = featureWorld({ github, runners });

  await createCiTriageFeature(w.deps).triage(failedRun);

  assert.ok(runners.prompts[0]!.user.includes('expected 2, got 3'));
  const [comment] = github.commentsOn(3);
  assert.ok(comment!.startsWith('### quellbot · CI triage'));
  assert.ok(comment!.includes('the fixture changed'));
  const [row] = await w.activity.list('acme');
  assert.equal(row!.kind, 'ci_triage');
  assert.equal(row!.prNumber, 3);
  assert.equal(row!.url, 'https://github.com/acme/app/actions/runs/9');
  // The footer and the record name the prompt version that wrote the triage.
  assert.ok(comment!.includes(`prompt \`${promptStamp('ci-triage')}\``));
  assert.equal(row!.prompt, promptStamp('ci-triage'));
});

test('ci triage: with no open PR the failure is a deploy failure, noted on the commit', async () => {
  const github = new FakeRepoGitHub({ jobs: JOBS, pullsForSha: [] });
  const runners = new ScriptedRunners(() => ({ text: 'The deploy step lost its token.' }));
  const w = featureWorld({ github, runners });

  await createCiTriageFeature(w.deps).triage(failedRun);

  assert.deepEqual(github.comments, []);
  assert.equal(github.commitComments.length, 1);
  assert.equal(github.commitComments[0]!.sha, SHA);
  assert.ok(github.commitComments[0]!.body.startsWith('### quellbot · deploy failure'));
});

test('ci triage: an account that turned triage off gets nothing', async () => {
  const github = new FakeRepoGitHub({ jobs: JOBS });
  const runners = new ScriptedRunners(() => ({ text: 'never' }));
  const w = featureWorld({ github, runners });
  await w.tenant.setCiTriage('acme', false);

  await createCiTriageFeature(w.deps).triage(failedRun);

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.commitComments, []);
});
