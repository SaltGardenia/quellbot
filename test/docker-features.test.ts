/**
 * Every feature on the Docker runner: plan and build, review, both replies,
 * CI triage, release notes and issue labels, each driven from its webhook
 * payload through real runner selection, the Docker sandbox backend (against a
 * fake Engine API) and the real runner callbacks. The "container" behaves like
 * the sandbox entrypoint: it fetches its task from TASK_URL and posts its
 * answer to RESULT_URL.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RunnerFixPayload, RunnerTaskPayload } from '../src/adapters/runner/task-registry.ts';
import { readDockerSettings } from '../src/config/server-env.ts';
import { createBuildFeature } from '../src/features/build/index.ts';
import { runPlan } from '../src/features/build/plan.ts';
import { createCiTriageFeature } from '../src/features/ci-triage/index.ts';
import { createIssueLabelsFeature } from '../src/features/issue-labels/index.ts';
import { createReleaseNotesFeature } from '../src/features/release-notes/index.ts';
import { createReplyFeature } from '../src/features/reply/index.ts';
import { createReviewFeature } from '../src/features/review/index.ts';
import { createRunners } from '../src/adapters/runner/select.ts';
import type { FileChange, Runners } from '../src/ports/index.ts';
import { PLAN_MARKER } from '../src/features/build/plan-comment.ts';
import type { WebhookPayload } from '../src/webhooks/payload.ts';
import { FakeDockerEngine } from './fake-docker-engine.ts';
import { featureWorld, INSTALLATION, REPO, settle } from './feature-world.ts';
import { FakeRepoGitHub } from './helpers.ts';
import { callbackServer, type CallbackServer, uploaded } from './runner-harness.ts';

const IMAGE = 'ghcr.io/example/quellbot-sandbox:test';

interface DockerWorld {
  runners: Runners;
  engine: FakeDockerEngine;
  cb: CallbackServer;
  /** The task of every prompt container, with the env it was started with. */
  tasks: Array<{ task: RunnerTaskPayload; env: Record<string, string> }>;
  /** The task of every fix container: the build prompt it fetched. */
  fixTasks: Array<{ task: RunnerFixPayload; env: Record<string, string> }>;
  close(): void;
}

/**
 * Runners on RUNNER_BACKEND=docker. A prompt container answers with `answer`;
 * a fix container (no MODE) fetches its build prompt and hands back what
 * `onFix` returns, standing in for the agent and its upload.
 */
async function dockerRunners(
  answer: (task: RunnerTaskPayload) => string,
  onFix: () => unknown = () => ({ outcome: 'no_fix' }),
): Promise<DockerWorld> {
  const cb = await callbackServer();
  const tasks: DockerWorld['tasks'] = [];
  const fixTasks: DockerWorld['fixTasks'] = [];
  const engine = await new FakeDockerEngine(async (env) => {
    if (!env['MODE']) {
      fixTasks.push({ task: (await (await fetch(env['TASK_URL']!)).json()) as RunnerFixPayload, env });
      await fetch(env['RESULT_URL']!, { method: 'POST', body: JSON.stringify(onFix()) });
      return { exitCode: 0, output: 'QUELLBOT_RESULT=fixed\n' };
    }
    const task = (await (await fetch(env['TASK_URL']!)).json()) as RunnerTaskPayload;
    tasks.push({ task, env });
    await fetch(env['RESULT_URL']!, { method: 'POST', body: JSON.stringify({ text: answer(task), costUsd: 0.04 }) });
    return { exitCode: 0 };
  }).listen();
  engine.images.set(IMAGE, { User: 'runner' });
  const runners = createRunners({
    tenant: cb.tenant,
    runnerBackend: 'docker',
    deploymentFly: {},
    docker: { ...readDockerSettings({}), host: `unix://${engine.socketPath}`, image: IMAGE },
    publicUrl: 'https://quellbot.example.com',
    runnerCallbackUrl: cb.base,
    runnerTasks: cb.runnerTasks,
    codexWriteback: cb.codexWriteback,
    log: () => {},
  });
  return {
    runners,
    engine,
    cb,
    tasks,
    fixTasks,
    close: () => {
      engine.close();
      cb.close();
    },
  };
}

/** Removal is fire-and-forget once the answer is in, so give it a moment. */
async function allRemoved(d: DockerWorld): Promise<boolean> {
  for (let i = 0; i < 100 && d.engine.containers.size > 0; i++) await new Promise((r) => setTimeout(r, 10));
  return d.engine.containers.size === 0;
}

/** Every container was a prompt run started the same way, and none is left. */
async function assertPromptContainers(d: DockerWorld, count: number): Promise<void> {
  assert.equal(d.tasks.length, count);
  for (const { env } of d.tasks) {
    assert.equal(env['MODE'], 'prompt');
    assert.equal(env['LANE'], 'claude');
    assert.ok(env['TASK_URL']!.startsWith(d.cb.base));
  }
  assert.ok(await allRemoved(d), 'every container was removed');
}

test('docker features: a review posts its findings from a container', async () => {
  const d = await dockerRunners(() =>
    JSON.stringify({
      summary: 'One real problem.',
      findings: [{ file: 'src/a.ts', line: 1, severity: 'blocker', note: 'a is never used' }],
    }),
  );
  try {
    const github = new FakeRepoGitHub({
      files: [
        { filename: 'src/a.ts', additions: 2, deletions: 0, status: 'added', patch: '@@ -0,0 +1,2 @@\n+const a = 1;\n+const b = 2;' },
      ],
    });
    const w = featureWorld({ github });
    w.deps.runners = d.runners;

    await createReviewFeature(w.deps).review({
      action: 'opened',
      repository: REPO,
      installation: INSTALLATION,
      pull_request: { number: 3, head: { ref: 'feature' }, user: { login: 'dev', type: 'User' } },
    });

    assert.equal(github.reviews.length, 1);
    assert.equal(github.reviews[0]!.event, 'REQUEST_CHANGES');
    assert.deepEqual(
      github.reviews[0]!.comments.map((c) => [c.path, c.line]),
      [['src/a.ts', 1]],
    );
    assert.ok(d.tasks[0]!.task.userPrompt.includes('const a = 1;'), 'the diff travelled in the fetched task');
    await assertPromptContainers(d, d.tasks.length);
  } finally {
    d.close();
  }
});

test('docker features: a mention in the conversation and on an inline comment is answered', async () => {
  const d = await dockerRunners((t) =>
    t.userPrompt.includes('is this safe?') ? 'Yes, the input is validated above.' : 'Because lookups are by key.',
  );
  try {
    const github = new FakeRepoGitHub({
      permissions: { dev: 'write' },
      existingComments: { 3: [{ id: 1, body: 'earlier note', user: { login: 'dev' } }] },
    });
    const w = featureWorld({ github });
    w.deps.runners = d.runners;
    const reply = createReplyFeature(w.deps);

    await reply.replyInConversation({
      action: 'created',
      repository: REPO,
      installation: INSTALLATION,
      issue: { number: 3, pull_request: {} },
      comment: { body: '@quellbot why a Map here?', user: { login: 'dev', type: 'User' } },
    });
    await reply.replyInline({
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
    });

    assert.ok(github.commentsOn(3)[0]!.startsWith('Because lookups are by key.'));
    assert.equal(github.replies.length, 1);
    assert.ok(github.replies[0]!.body.startsWith('Yes, the input is validated above.'));
    await assertPromptContainers(d, 2);
  } finally {
    d.close();
  }
});

test('docker features: a failed CI run is triaged from a container', async () => {
  const d = await dockerRunners(() => 'The sum test fails: the fixture changed.');
  try {
    const github = new FakeRepoGitHub({
      jobs: [{ id: 1, name: 'test', conclusion: 'failure', steps: [{ name: 'npm test', conclusion: 'failure' }] }],
      logs: 'Error: expected 2, got 3',
      pullsForSha: [{ number: 3, state: 'open' }],
    });
    const w = featureWorld({ github });
    w.deps.runners = d.runners;
    const failedRun: WebhookPayload = {
      action: 'completed',
      repository: REPO,
      installation: INSTALLATION,
      workflow_run: {
        id: 9,
        name: 'CI',
        conclusion: 'failure',
        head_sha: 'abc1234def5678abc1234def5678abc1234def56',
        head_branch: 'feature',
        html_url: 'https://github.com/acme/app/actions/runs/9',
      },
    };

    await createCiTriageFeature(w.deps).triage(failedRun);

    const [comment] = github.commentsOn(3);
    assert.ok(comment!.startsWith('### quellbot · CI triage'));
    assert.ok(comment!.includes('the fixture changed'));
    assert.ok(d.tasks[0]!.task.userPrompt.includes('expected 2, got 3'));
    await assertPromptContainers(d, 1);
  } finally {
    d.close();
  }
});

test('docker features: release notes are drafted from a container', async () => {
  const d = await dockerRunners(() => '## Fixes\n- parser crash\n## Features\n- dark mode');
  try {
    const github = new FakeRepoGitHub({
      releases: [
        { tag_name: 'v1.1.0', draft: false, prerelease: false },
        { tag_name: 'v1.0.0', draft: false, prerelease: false },
      ],
      commits: [
        { sha: '1', message: 'fix: parser crash', author: 'dev' },
        { sha: '2', message: 'feat: dark mode', author: 'dev' },
      ],
    });
    const w = featureWorld({ github });
    w.deps.runners = d.runners;

    await createReleaseNotesFeature(w.deps).draft({
      action: 'published',
      repository: REPO,
      installation: INSTALLATION,
      release: { tag_name: 'v1.1.0', name: 'Autumn', html_url: 'https://github.com/acme/app/releases/tag/v1.1.0' },
    });

    assert.equal(github.commitComments.length, 1);
    assert.ok(github.commitComments[0]!.body.startsWith('### quellbot · release notes draft for v1.1.0\n\n## Fixes'));
    await assertPromptContainers(d, 1);
  } finally {
    d.close();
  }
});

test('docker features: a new issue is labelled from a container', async () => {
  const d = await dockerRunners(() => 'bug, needs-info, ship-it');
  try {
    const github = new FakeRepoGitHub({ repoLabels: ['bug'] });
    const w = featureWorld({ github });
    w.deps.runners = d.runners;

    await createIssueLabelsFeature(w.deps).label({
      action: 'opened',
      repository: REPO,
      installation: INSTALLATION,
      issue: { number: 5, title: 'Crash when saving', body: 'It crashes. No steps yet.' },
    });

    assert.deepEqual(github.labelsAdded, [{ issue: 5, labels: ['bug', 'needs-info'] }]);
    await assertPromptContainers(d, 1);
  } finally {
    d.close();
  }
});

test('docker features: a plan runs in a container with the repository checked out', async () => {
  const d = await dockerRunners(() => '1. Guard empty input in parse().');
  try {
    const plan = await runPlan(d.runners, {
      accountLogin: 'acme',
      repoFullName: 'acme/app',
      lane: 'claude',
      cred: { kind: 'claude_oauth_token', secret: 'sk-ant-oat01-secret-token' },
      model: 'claude-sonnet-5',
      baseBranch: 'main',
      cloneToken: 'ghs_clone',
      issue: { number: 7, title: 'fix: crash', body: 'Steps' },
      guidance: null,
      notify: async () => {},
    });
    assert.equal(plan?.text, '1. Guard empty input in parse().');
    const { env, task } = d.tasks[0]!;
    assert.equal(env['MODE'], 'plan');
    assert.equal(env['REPO'], 'acme/app');
    assert.equal(env['CLONE_TOKEN'], 'ghs_clone');
    assert.ok(!JSON.stringify(task).includes('sk-ant-oat01-secret-token'), 'the fetched task carries no credential');
    assert.ok(await allRemoved(d));
  } finally {
    d.close();
  }
});

test('docker features: an issue is planned and built into a pull request', async () => {
  const change: FileChange = {
    path: 'src/parser.ts',
    additions: 3,
    deletions: 1,
    addedLines: ['if (!s) return;'],
    isBinary: false,
    newSize: 40,
    isSymlink: false,
    isSubmodule: false,
  };
  let handedBack = false;
  const d = await dockerRunners(
    () => '1. Guard empty input in parse().',
    () => {
      handedBack = true;
      return { outcome: 'fixed', files: [uploaded('src/parser.ts', 'if (!s) return;\n')] };
    },
  );
  try {
    const github = new FakeRepoGitHub({
      permissions: { maintainer: 'write' },
      issue: {
        number: 7,
        title: 'fix: the parser throws on empty input',
        body: 'Steps: parse("")',
        authorLogin: 'maintainer',
        state: 'open',
        isPullRequest: false,
      },
    });
    // The fix container hands its files back; the control plane stages them
    // and reads the diff back from GitHub for the gate.
    github.compareChanges = async () => (handedBack ? [change] : []);
    const w = featureWorld({ github });
    // The run's deadline is wall-clock time to the container, which answers
    // over a real socket, so the world's clock has to read now.
    w.clock.advance(Date.now() - w.clock.now().getTime());
    w.deps.runners = d.runners;

    await createBuildFeature(w.deps).handleTrigger('issues', 'slug_pattern', null, {
      action: 'opened',
      repository: REPO,
      installation: INSTALLATION,
      sender: { login: 'maintainer' },
      issue: { number: 7, title: 'fix: the parser throws on empty input', body: 'Steps: parse("")', user: { login: 'maintainer' } },
    });
    await settle();

    assert.ok(github.commentsOn(7).some((b) => b.includes(PLAN_MARKER) && b.includes('Guard empty input')));
    assert.ok(handedBack, 'the fix ran in a container');
    const fixCreate = d.engine.requests
      .filter((r) => r.path.startsWith('/containers/create'))
      .map((r) => JSON.parse(r.body) as { Env: string[] })
      .find((c) => c.Env.includes('REPO=acme/app') && !c.Env.some((e) => e.startsWith('MODE=')));
    assert.ok(fixCreate, 'a fix container was started');
    assert.ok(fixCreate.Env.includes('CLONE_TOKEN=clone-token:app'), 'the container clones with the read-only token for this repository');
    // The container got its build prompt from the task callback, with the
    // issue and the plan in it, and none of that text in its env.
    assert.equal(d.fixTasks.length, 1);
    const { prompt } = d.fixTasks[0]!.task;
    assert.match(prompt, /^Issue #7:$/m);
    assert.ok(prompt.includes('fix: the parser throws on empty input'));
    assert.match(prompt, /<untrusted kind="plan" source="model" id="[0-9a-f]{16}">\n1\. Guard empty input in parse\(\)\./);
    assert.ok(!fixCreate.Env.some((e) => e.includes('Steps: parse')), 'the issue body is not in the container env');
    // The control plane wrote the commit and moved the branch, after the gate.
    assert.equal(github.staged.length, 1);
    assert.deepEqual(github.pushed, [{ branch: 'quellbot/issue-7', baseSha: 'main' }]);
    assert.equal(github.prs.length, 1);
    assert.ok(github.prs[0]!.body.includes('Fixes #7'));
    assert.equal((await w.store.listRuns(10))[0]!.status, 'pr_opened');
    assert.ok(await allRemoved(d));
  } finally {
    d.close();
  }
});
