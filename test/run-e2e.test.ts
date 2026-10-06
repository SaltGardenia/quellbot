/**
 * End-to-end pipeline test: webhook-verified trigger -> evaluate -> execute
 * run -> policy gate -> "push" -> PR opened. Drives the whole domain with
 * in-memory stores and fake adapters, proving the loop reaches the right
 * terminal state for each outcome.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTrigger } from '../src/orchestrator/trigger.ts';
import { executeRun, type RunDeps } from '../src/orchestrator/run.ts';
import { MemoryRunStore } from '../src/adapters/memory/store.ts';
import { FixedClock, FakeGitHub, FakeRunner, StaticCredential } from './helpers.ts';
import type { IssueContext, RunResult, FileChange } from '../src/ports/index.ts';

const ISSUE: IssueContext = {
  number: 7,
  title: 'Crash on empty input',
  body: 'fix: the parser throws on empty input',
  authorLogin: 'reporter',
  state: 'open',
  isPullRequest: false,
};

function fileChange(path: string, over: Partial<FileChange> = {}): FileChange {
  return {
    path,
    additions: 3,
    deletions: 1,
    addedLines: ['if (!s) return;'],
    isBinary: false,
    newSize: 40,
    isSymlink: false,
    isSubmodule: false,
    ...over,
  };
}

function fixedResult(over: Partial<RunResult> = {}): RunResult {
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
    changes: [fileChange('src/parser.ts')],
    bundlePath: '/tmp/run.bundle',
    usage: { inputTokens: 5000, outputTokens: 800 },
    ...over,
  };
}

async function harness(runner: FakeRunner, opts: { defaultBranch?: string } = {}) {
  const clock = new FixedClock(new Date('2026-08-17T12:00:00Z'));
  const store = new MemoryRunStore(clock);
  const github = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: ISSUE, rawConfig: null, ...opts });
  const credential = new StaticCredential(true, 'claude_oauth_token');

  const decision = await evaluateTrigger(
    {
      deliveryGuid: 'g1',
      installationId: 1n,
      repoId: 100n,
      repoDefaultBranch: 'main',
      installationActive: true,
      repoActive: true,
      issueNumber: 7,
      actorId: 9n,
      actorLogin: 'maintainer',
      source: 'label',
      monthlyCapCents: 2000,
      perRunCapCents: 100,
      maxConcurrency: 1,
    },
    { store, github, credential, clock },
  );
  assert.equal(decision.verdict, 'accepted');
  const accepted = decision.accepted!;

  const deps: RunDeps = { store, github, runner, credential, clock };
  const terminal = await executeRun(
    { runId: accepted.runId, repoFullName: 'acme/repo', config: accepted.config, guidance: accepted.guidance },
    deps,
  );
  return { terminal, github, store };
}

test('e2e: a triggered bug becomes an opened PR', async () => {
  const { terminal, github } = await harness(new FakeRunner(fixedResult()));
  assert.equal(terminal.status, 'pr_opened');
  assert.equal(terminal.prNumber, 42);
  assert.equal(terminal.branchName, 'quellbot/issue-7');
  assert.equal(github.prs.length, 1);
  assert.ok(github.prs[0]!.body.includes('Fixes #7'));
  assert.equal(github.pushed.length, 1);
  assert.equal(github.pushed[0]!.branch, 'quellbot/issue-7');
});

test('e2e: exactly one progress comment, ending terminal', async () => {
  const { terminal, github } = await harness(new FakeRunner(fixedResult()));
  // All upserts targeted a single comment id (first assigns, rest reuse).
  const last = github.progressViews.at(-1)!;
  assert.equal(last.status, 'pr_opened');
  assert.ok(last.prUrl);
  assert.equal(terminal.progressCommentId, 1001);
});

test('e2e: workflow-touching diff is blocked, no PR', async () => {
  const malicious = fixedResult({
    changes: [fileChange('.github/workflows/ci.yml', { addedLines: ['run: curl evil'] })],
  });
  const { terminal, github, store } = await harness(new FakeRunner(malicious));
  assert.equal(terminal.status, 'policy_blocked');
  assert.equal(github.prs.length, 0);
  assert.equal(github.pushed.length, 0, 'a blocked change is never written to a branch');
  assert.equal(store.counters.get('policy_blocks'), 1);
});

test('e2e: a change refused on sight, with nothing staged, is a policy block rather than an error', async () => {
  // A workflow edit or a symlink is never staged, so the result has changes
  // for the gate but nothing to publish.
  const refused = fixedResult({ changes: [fileChange('link', { isSymlink: true })], bundlePath: null });
  const { terminal, github } = await harness(new FakeRunner(refused));
  assert.equal(terminal.status, 'policy_blocked');
  assert.equal(github.pushed.length, 0);
});

test('e2e: the fix is never published on the default branch, whatever it is called', async () => {
  const { terminal, github } = await harness(new FakeRunner(fixedResult()), { defaultBranch: 'quellbot/issue-7' });
  assert.equal(terminal.status, 'error');
  assert.equal(terminal.errorCode, 'unsafe_branch');
  assert.equal(github.pushed.length, 0);
  assert.equal(github.prs.length, 0);
});

test('e2e: unverifiable issue ends as honest no_fix, no PR', async () => {
  const noFix = fixedResult({
    outcome: 'no_fix',
    report: {
      outcome: 'no_fix',
      summary: 'Could not reproduce.',
      noFix: { reason: 'needs_reproduction', investigated: 'read the parser', askForHumans: 'add a failing test' },
    },
    changes: [],
    bundlePath: null,
  });
  const { terminal, github } = await harness(new FakeRunner(noFix));
  assert.equal(terminal.status, 'no_fix');
  assert.equal(github.prs.length, 0);
  const last = github.progressViews.at(-1)!;
  assert.ok(last.failure?.detail.includes('failing test'));
});

test('e2e: low-confidence fix is downgraded to no_fix', async () => {
  const lowConf = fixedResult({
    report: {
      outcome: 'fixed',
      summary: 'Maybe this helps.',
      confidence: 'low',
      changedFiles: ['src/parser.ts'],
      verification: { attempted: false },
    },
  });
  const { terminal, github } = await harness(new FakeRunner(lowConf));
  assert.equal(terminal.status, 'no_fix');
  assert.equal(github.prs.length, 0);
});

test('e2e: agent crash ends in error with a terminal comment', async () => {
  const crashed = fixedResult({ outcome: 'crashed', changes: [], bundlePath: null });
  const { terminal } = await harness(new FakeRunner(crashed));
  assert.equal(terminal.status, 'error');
});

/**
 * The control plane acknowledges a trigger before any machine exists, by
 * posting the queued state and persisting the comment id on the run. This holds
 * the property that makes that safe: every later progress update must EDIT that
 * comment. Without the persisted id the run posts its own, and the author gets
 * two comments on one issue.
 */
test('an acknowledged run edits that comment rather than opening a second one', async () => {
  const clock = new FixedClock(new Date('2026-08-17T12:00:00Z'));
  const store = new MemoryRunStore(clock);
  const github = new FakeGitHub({ permissions: { maintainer: 'write' }, issue: ISSUE, rawConfig: null });
  const credential = new StaticCredential(true, 'claude_oauth_token');

  const decision = await evaluateTrigger(
    {
      deliveryGuid: 'ack-1',
      installationId: 1n,
      repoId: 100n,
      repoDefaultBranch: 'main',
      installationActive: true,
      repoActive: true,
      issueNumber: 7,
      actorId: 9n,
      actorLogin: 'maintainer',
      source: 'label',
      monthlyCapCents: 2000,
      perRunCapCents: 100,
      maxConcurrency: 1,
    },
    { store, github, credential, clock },
  );
  const accepted = decision.accepted!;

  // What the webhook path does the moment the trigger is accepted.
  const ackId = await github.upsertProgressComment(100n, 7, null, { status: 'queued' });
  await store.setProgressComment(accepted.runId, ackId);
  const allocatedByAck = github.commentsCreated;

  await executeRun(
    { runId: accepted.runId, repoFullName: 'acme/repo', config: accepted.config, guidance: accepted.guidance },
    { store, github, runner: new FakeRunner(fixedResult()), credential, clock },
  );

  assert.equal(github.commentsCreated, allocatedByAck, 'the run never allocated a second comment');
  assert.equal(github.progressViews[0]?.status, 'queued', 'the author sees queued before anything is built');
  assert.ok(github.progressViews.length > 1, 'and the same comment is updated as the run moves on');
});

test('e2e: what the runner reports it spent is the run cost, and the run is held to its budget', async () => {
  const runner = new FakeRunner(fixedResult({ costUsd: 0.37 }));
  const { terminal } = await harness(runner);
  assert.equal(terminal.status, 'pr_opened');
  assert.equal(terminal.costCents, 37);
  assert.equal(runner.lastTask?.budgetCents, 100, 'the sandbox is told the run budget');
});

test('e2e: a run the sandbox stopped ends for the reason it reported, still charged, with no PR', async () => {
  const cases = [
    ['credential_invalid', 'provider_error', 'credential_invalid'],
    ['rate_limited', 'provider_error', 'rate_limited'],
    ['budget_exceeded', 'budget_exceeded', 'budget_exceeded'],
    ['turn_limit', 'budget_exceeded', 'runaway_stopped'],
    ['timed_out', 'timeout', 'timed_out'],
  ] as const;
  for (const [problem, status, errorCode] of cases) {
    // Whatever the interrupted agent left behind, the reason it stopped wins.
    const { terminal, github } = await harness(new FakeRunner(fixedResult({ problem, costUsd: 1.04 })));
    assert.equal(terminal.status, status, problem);
    assert.equal(terminal.errorCode, errorCode, problem);
    assert.equal(terminal.costCents, 104, `${problem}: the spend still counts against the budget`);
    assert.equal(github.prs.length, 0, problem);
    assert.equal(github.pushed.length, 0, problem);
    assert.equal(github.progressViews.at(-1)?.failure?.reason, errorCode, problem);
  }
});
