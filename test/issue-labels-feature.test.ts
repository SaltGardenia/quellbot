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

test('issue labels: a credential the provider rejected raises the reconnect alert, and labels nothing', async () => {
  const github = new FakeRepoGitHub({ repoLabels: ['bug'] });
  const runners = new ScriptedRunners(() => ({ text: '', problem: 'credential_invalid' }));
  const w = featureWorld({ github, runners });

  await createIssueLabelsFeature(w.deps).label(opened);

  assert.deepEqual(github.labelsAdded, []);
  const alerts = await w.alerts.list('acme');
  assert.deepEqual(
    alerts.map((a) => [a.type, a.repo]),
    [['credential_invalid', 'acme/app']],
  );
  assert.match(alerts[0]!.message, /rejected the connected credential/);
});

test('issue labels: a rate limit raises its alert; a run stopped by its own limit raises none', async () => {
  for (const [problem, expected] of [
    ['rate_limited', ['rate_limited']],
    ['turn_limit', []],
  ] as const) {
    const w = featureWorld({ github: new FakeRepoGitHub(), runners: new ScriptedRunners(() => ({ text: '', problem })) });
    await createIssueLabelsFeature(w.deps).label(opened);
    assert.deepEqual(
      (await w.alerts.list('acme')).map((a) => a.type),
      expected,
      problem,
    );
  }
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

test('issue labels: issues.labeling.enabled in quellbot.yml wins over the console switch, both ways', async () => {
  // Console off, file on: the file wins for its repository.
  const on = new FakeRepoGitHub({ rawConfig: { version: 1, issues: { labeling: { enabled: true } } } });
  const onRunners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w1 = featureWorld({ github: on, runners: onRunners });
  await w1.tenant.setAccountTriggers('acme', { ...w1.tenant.getAccountTriggers('acme'), labelingOn: false });
  await createIssueLabelsFeature(w1.deps).label(opened);
  assert.deepEqual(on.labelsAdded, [{ issue: 5, labels: ['bug'] }]);

  // Console on, file off: nothing runs, and nothing is spent.
  const off = new FakeRepoGitHub({ rawConfig: { version: 1, issues: { labeling: { enabled: false } } } });
  const offRunners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w2 = featureWorld({ github: off, runners: offRunners });
  await createIssueLabelsFeature(w2.deps).label(opened);
  assert.equal(offRunners.prompts.length, 0);
  assert.deepEqual(off.labelsAdded, []);
});

test('issue labels: a file that leaves the switch out follows the console', async () => {
  const github = new FakeRepoGitHub({ rawConfig: { version: 1, issues: { labeling: { instructions: 'Prefer question.' } } } });
  const runners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w = featureWorld({ github, runners });
  await w.tenant.setAccountTriggers('acme', { ...w.tenant.getAccountTriggers('acme'), labelingOn: false });

  await createIssueLabelsFeature(w.deps).label(opened);

  assert.equal(runners.prompts.length, 0);
});

test('issue labels: issues.labeling.instructions reach the labeller, fenced as data', async () => {
  const github = new FakeRepoGitHub({
    rawConfig: { version: 1, issues: { labeling: { instructions: 'A crash is always a bug, never a question.' } } },
  });
  const runners = new ScriptedRunners(() => ({ text: 'bug' }));
  const w = featureWorld({ github, runners });

  await createIssueLabelsFeature(w.deps).label(opened);

  const user = runners.prompts[0]!.user;
  assert.match(
    user,
    /<untrusted kind="triage_instructions" source="repo"[^>]*>\s*A crash is always a bug, never a question\.\s*<\/untrusted/,
  );
  // Guidance steers the choice, never the taxonomy.
  assert.deepEqual(github.labelsAdded, [{ issue: 5, labels: ['bug'] }]);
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
