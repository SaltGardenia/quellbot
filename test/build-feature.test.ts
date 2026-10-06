/**
 * The build feature end to end: a triggered issue gets a plan posted, then a
 * fix run that ends in a pull request, on scripted runners and a fake GitHub.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuildFeature } from '../src/features/build/index.ts';
import { PLAN_MARKER } from '../src/features/build/plan-comment.ts';
import { parseConfigYaml } from '../src/adapters/github/rest-client.ts';
import { modelForTier } from '../src/lanes/model-catalog.ts';
import type { CredentialProvider, IssueContext, RunResult } from '../src/ports/index.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeRepoGitHub, FakeRunner, StaticCredential } from './helpers.ts';
import { featureWorld, INSTALLATION, overCapWorld, REPO, ScriptedRunners, settle } from './feature-world.ts';
import { promptStamp } from '../src/prompts/index.ts';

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

function maintainerRepo(
  o: { rawConfig?: unknown; issue?: Partial<IssueContext>; permissions?: Record<string, 'write' | 'read'> } = {},
): FakeRepoGitHub {
  return new FakeRepoGitHub({
    permissions: o.permissions ?? { maintainer: 'write' },
    issue: { number: 7, title: ISSUE.title, body: ISSUE.body, authorLogin: 'maintainer', state: 'open', isPullRequest: false, ...o.issue },
    rawConfig: o.rawConfig ?? null,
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
  assert.ok(plan.includes(`prompt \`${promptStamp('plan')}\``), 'the plan footer names the plan prompt');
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
  // The run records the build prompt that drove it, and the pull request and
  // the finished progress comment both name it.
  assert.equal(run!.prompt, promptStamp('build'));
  assert.ok(github.prs[0]!.body.includes(`- Prompt: \`${promptStamp('build')}\``));
  assert.equal(github.progressViews.at(-1)!.prompt, promptStamp('build'));
  // The plan is recorded as activity at its reported cost, with its prompt.
  const rows = await w.activity.list('acme');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.note, 'Planned #7.');
  assert.equal(rows[0]!.costCents, 12);
  assert.equal(rows[0]!.prompt, promptStamp('plan'));
});

test('build: a fix the provider stopped raises the alert for it, and one stopped by a limit says so', async () => {
  for (const [problem, alert] of [
    ['credential_invalid', 'credential_invalid'],
    ['rate_limited', 'rate_limited'],
    ['budget_exceeded', 'run_failed'],
    ['turn_limit', 'run_failed'],
  ] as const) {
    const github = maintainerRepo();
    const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner({ ...fixed(), problem }));
    const w = featureWorld({ github, runners });

    await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
    await settle();

    assert.equal(github.prs.length, 0, problem);
    const [run] = await w.store.listRuns(10);
    const alerts = await w.alerts.list('acme');
    assert.deepEqual(
      alerts.map((a) => [a.type, a.runId]),
      [[alert, run!.id]],
      problem,
    );
  }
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

test('build: an invalid quellbot.yml is named on the issue, and nothing is planned', async () => {
  const github = maintainerRepo({ rawConfig: { version: 1, paths: { maxChangedFiles: 99 } } });
  const runners = new ScriptedRunners(() => ({ text: 'never' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts.length, 0, 'no plan is paid for on a config the build would refuse');
  assert.equal((await w.store.listRuns(10)).length, 0);
  const comments = github.commentsOn(7);
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /`\.github\/quellbot\.yml` is invalid/);
  assert.match(comments[0]!, /`paths\.maxChangedFiles` must be between 1 and 40/, 'it names the first problem');
});

test('build: a quellbot.yml that is not valid YAML is refused, not read as the defaults', async () => {
  const github = maintainerRepo({ rawConfig: parseConfigYaml('version: 1\npaths: [unclosed\n') });
  const runners = new ScriptedRunners(() => ({ text: 'never' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts.length, 0);
  assert.equal(runners.fixRuns.length, 0);
  const [only, ...rest] = github.commentsOn(7);
  assert.equal(rest.length, 0);
  assert.match(only!, /is invalid, so I did not start a run: the file is not valid YAML/);
});

test('build: a closed issue gets a comment saying why the plan was not built', async () => {
  const github = maintainerRepo({ issue: { state: 'closed' } });
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input.' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issue_comment', 'command', null, slugPayload());
  await settle();

  const comments = github.commentsOn(7);
  assert.ok(
    comments.some((b) => b.includes(PLAN_MARKER)),
    'the plan was posted first',
  );
  assert.match(comments.at(-1)!, /This issue is closed, so I did not start a run/);
  assert.equal(github.prs.length, 0);
});

test('build: write access lost after the plan is said on the issue, not only logged', async () => {
  const permissions: Record<string, 'write' | 'read'> = { maintainer: 'write' };
  const github = maintainerRepo({ permissions });
  const runners = new ScriptedRunners(() => {
    permissions['maintainer'] = 'read';
    return { text: '1. Guard empty input.' };
  }, new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.match(github.commentsOn(7).at(-1)!, /Only people with write access to this repository can start a quellbot run/);
  assert.equal(github.prs.length, 0);
});

test('build: a credential that dies during the plan is said on the issue', async () => {
  let live = true;
  const credential: CredentialProvider = {
    isConfigured: () => live,
    kind: () => 'claude_oauth_token',
    costModel: () => 'subscription',
    secret: () => 'token',
    markInvalid: () => {
      live = false;
    },
  };
  const github = maintainerRepo();
  const runners = new ScriptedRunners(() => {
    credential.markInvalid();
    return { text: '1. Guard empty input.' };
  }, new FakeRunner(fixed()));
  const w = featureWorld({ github, runners, credential });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.match(github.commentsOn(7).at(-1)!, /There is no model credential for this run/);
  assert.equal(github.prs.length, 0);
});

test('build: run.modelTier in quellbot.yml wins over the console model for the plan and the build', async () => {
  const github = maintainerRepo({ rawConfig: { version: 1, run: { modelTier: 'opus' } } });
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });
  await w.tenant.setAccountModel('acme', 'claude-account-pick');
  await w.tenant.setRepoSettings('acme/app', { model: 'claude-repo-pick' });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts[0]!.model, modelForTier('opus'), 'the plan ran on the file tier');
  const [run] = await w.store.listRuns(10);
  assert.equal(run!.model, modelForTier('opus'), 'and so did the build');
  assert.ok(
    github
      .commentsOn(7)
      .find((b) => b.includes(PLAN_MARKER))!
      .includes(modelForTier('opus')),
  );
});

test('build: without run.modelTier the console model applies to the plan and the build', async () => {
  const github = maintainerRepo({ rawConfig: { version: 1, run: { timeoutMinutes: 20 } } });
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });
  await w.tenant.setRepoSettings('acme/app', { model: 'claude-repo-pick' });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts[0]!.model, 'claude-repo-pick');
  const [run] = await w.store.listRuns(10);
  assert.equal(run!.model, 'claude-repo-pick');
});

test('build: run.modelTier names a Claude size, so a Codex repository keeps its Codex model', async () => {
  const github = maintainerRepo({ rawConfig: { version: 1, run: { modelTier: 'opus' } } });
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners, credential: new StaticCredential(false) });
  await w.tenant.setDefaultLane('acme', 'codex');
  await w.tenant.setCodexCredential('acme', 'openai_api_key', 'sk-proj-test-key-0000');
  await w.tenant.setRepoSettings('acme/app', { codexModel: 'gpt-codex-pick' });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(runners.prompts[0]!.lane, 'codex');
  assert.equal(runners.prompts[0]!.model, 'gpt-codex-pick', 'never a Claude id on the Codex lane');
  const [run] = await w.store.listRuns(10);
  assert.equal(run!.model, 'gpt-codex-pick');
});

test('build: a retired key in quellbot.yml does not stop the build, and does not change auto-build', async () => {
  // issues.autoBuild: false looked as if it made plans wait. The console
  // decides that, so on an account with auto-build on the build goes ahead.
  const github = maintainerRepo({ rawConfig: { version: 1, issues: { autoBuild: false }, trigger: { slugs: ['go:'] } } });
  const runners = new ScriptedRunners(() => ({ text: '1. Guard empty input in parse().' }), new FakeRunner(fixed()));
  const w = featureWorld({ github, runners });

  await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, slugPayload());
  await settle();

  assert.equal(github.prs.length, 1);
});
