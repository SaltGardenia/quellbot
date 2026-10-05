/**
 * The build feature end to end: a triggered issue gets a plan posted, then a
 * fix run that ends in a pull request, on scripted runners and a fake GitHub.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuildFeature } from '../src/features/build/index.ts';
import { PLAN_MARKER } from '../src/features/build/plan-comment.ts';
import type { RunResult } from '../src/ports/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub, FakeRunner, StaticCredential } from './helpers.ts';
import { featureWorld, INSTALLATION, overCapWorld, REPO, ScriptedRunners, settle } from './feature-world.ts';

const ISSUE = { number: 7, title: 'fix: the parser throws on empty input', body: 'Steps: parse("")', user: { login: 'maintainer' } };

function slugPayload(): WebhookPayload {
  return { action: 'opened', repository: REPO, installation: INSTALLATION, issue: ISSUE, sender: { login: 'maintainer' } };
}

function fixed(): RunResult {
  return {
    outcome: 'fixed',
    report: {
      outcome: 'fixed',
      summary: 'Guard the empty-input case.',
      rootCause: 'Indexed an empty string.',
      approach: 'Early return.',
      changedFiles: ['src/parser.ts'],
      verification: { attempted: true, commands: [{ command: 'npm test', exitCode: 0 }] },
      confidence: 'high',
    },
    changes: [
      {
        path: 'src/parser.ts',
        additions: 3,
        deletions: 1,
        addedLines: ['if (!s) return;'],
        isBinary: false,
        newSize: 40,
        isSymlink: false,
        isSubmodule: false,
      },
    ],
    bundlePath: '/tmp/run.bundle',
    usage: { inputTokens: 5000, outputTokens: 800 },
  };
}

function maintainerRepo(): FakeRepoGitHub {
  return new FakeRepoGitHub({
    permissions: { maintainer: 'write' },
    issue: { number: 7, title: ISSUE.title, body: ISSUE.body, authorLogin: 'maintainer', state: 'open', isPullRequest: false },
  });
}

test('build: a slug trigger posts a plan, then runs the fix and opens a pull request', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().', costUsd: 0.12 }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  // The plan ran on the runner with the repository checked out.
  assert.equal(runners.prompts.length, 1);
  assert.equal(runners.prompts[0]!.clone?.fullName, 'acme/app');
  // The plan was posted on the issue before anything was built.
  const plan = github.commentsOn(7).find((b) => b.includes(PLAN_MARKER));
  assert.ok(plan, 'a plan comment was posted');
  assert.ok(plan.includes('Guard empty input'));
  assert.ok(plan.includes('Implementing this now'));
  // The fix ran on the resolved runner. The plan and the fix both cloned with
  // the read-only token for this one repository, never the control plane's
  // own installation token.
  assert.equal(runners.fixRuns.length, 1);
  assert.equal(runners.prompts[0]!.clone?.cloneToken, 'clone-token:app');
  assert.equal(runners.fixRuns[0]!.cloneToken, 'clone-token:app');
  // And ended in one pull request and a finished run.
  assert.equal(github.prs.length, 1);
  assert.ok(github.prs[0]!.body.includes('Fixes #7'));
  const [run] = await w.store.listRuns(10);
  assert.equal(run!.status, 'pr_opened');
  assert.equal(github.progressViews.at(-1)!.status, 'pr_opened');
  // The plan is recorded as activity at its reported cost.
  const rows = await w.activity.list('acme');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.note, 'Planned #7.');
  assert.equal(rows[0]!.costCents, 12);
});

test('build: with auto-build off, a slug trigger posts the plan and waits for /build', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: 'The plan.' }));
  const w = featureWorld({ github, runners });
  await w.tenant.setRepoSettings('acme/app', { autoBuild: false });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  const plan = github.commentsOn(7).find((b) => b.includes(PLAN_MARKER));
  assert.ok(plan?.includes('Reply **`/build`**'));
  assert.equal(github.prs.length, 0);
  assert.equal((await w.store.listRuns(10)).length, 0);
  assert.equal((await w.activity.list('acme'))[0]!.note, 'Planned #7; awaiting /build.');
});

test('build: a Codex-only account plans and builds on its own OpenAI credential', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner(fixed()));
  // No Claude credential anywhere: not on the account, not on the deployment.
  const w = featureWorld({ github, runners, credential: new StaticCredential(false) });
  await w.tenant.setDefaultLane('acme', 'codex');
  await w.tenant.setCodexCredential('acme', 'openai_api_key', 'sk-proj-test-key-0000');

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts[0]?.lane, 'codex', 'the plan ran on the Codex lane');
  assert.ok(
    github.commentsOn(7).some((b) => b.includes(PLAN_MARKER)),
    'the plan was posted',
  );
  // The build was not refused for want of a Claude credential it never needed.
  assert.equal(runners.fixRuns.length, 1);
  assert.equal(runners.fixRuns[0]!.cred.kind, 'openai_api_key');
  const [run] = await w.store.listRuns(10);
  assert.equal(run?.status, 'pr_opened');
  assert.equal(github.prs.length, 1);
  // An OpenAI API key is billed per token, so the cost is not shown as covered.
  assert.doesNotMatch(github.prs[0]!.body, /subscription-covered/);
});

test('build: with no runner connected it says so on the issue and runs nothing', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: 'never' }), null, { ok: false, reason: 'not_connected' });
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());

  const [only, ...rest] = github.commentsOn(7);
  assert.equal(rest.length, 0);
  assert.ok(only!.includes('no **Fly.io runner**'));
  assert.equal(runners.prompts.length, 0);
  assert.equal(runners.fixRuns.length, 0);
});

test('build: a Docker runner that is not set up says so, without pointing at Fly', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: 'never' }), null, { ok: false, reason: 'not_connected' });
  const w = featureWorld({ github, runners });
  w.deps.config = { ...w.deps.config, runnerBackend: 'docker' };

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());

  const [only, ...rest] = github.commentsOn(7);
  assert.equal(rest.length, 0);
  assert.ok(only!.includes('**Docker runner** is not set up'));
  assert.ok(!only!.includes('Fly'));
  assert.equal(runners.fixRuns.length, 0);
});

test('build: someone without write access starts nothing, not even a plan', async () => {
  const github = new FakeRepoGitHub({ permissions: {} });
  const runners = new ScriptedRunners(() => ({ text: 'never' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, {
    ...slugPayload(),
    issue: { ...ISSUE, user: { login: 'drive-by' } },
  });

  assert.equal(runners.prompts.length, 0);
  assert.deepEqual(github.commentsOn(7), []);
  assert.equal((await w.store.listRuns(10)).length, 0);
});

test('build: an issue author without write access starts nothing, even where the repo set the retired allowAuthorTrigger', async () => {
  const github = new FakeRepoGitHub({
    permissions: { 'drive-by': 'read' },
    rawConfig: { version: 1, trigger: { allowAuthorTrigger: true } },
  });
  const runners = new ScriptedRunners(() => ({ text: 'never' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, {
    ...slugPayload(),
    sender: { login: 'drive-by' },
    issue: { ...ISSUE, user: { login: 'drive-by' } },
  });

  assert.equal(runners.prompts.length, 0, 'no plan is paid for');
  assert.deepEqual(github.commentsOn(7), []);
  assert.equal((await w.store.listRuns(10)).length, 0);
});

test('build: an account over its monthly cap is told so before anything is planned', async () => {
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => ({ text: 'never' }), new FakeRunner(fixed()));
  const w = await overCapWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts.length, 0, 'the plan is a model call, and the cap holds it');
  assert.equal((await w.store.listRuns(10)).length, 0);
  const comments = github.commentsOn(7);
  assert.equal(comments.length, 1);
  assert.ok(comments[0]!.includes('monthly cap'));
  assert.equal((await w.alerts.list('acme'))[0]?.type, 'budget_cap_reached');
});
