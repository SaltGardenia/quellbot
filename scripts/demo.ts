/**
 * A zero-credential demonstration of the whole pipeline, so you can watch it
 * work locally without a GitHub App or a Claude token. It wires the in-memory
 * stores + fake adapters exactly like the end-to-end test, but prints the
 * human-facing artifacts: the trigger decision, the progress-comment states,
 * and the final PR body.
 *
 * Run: `pnpm demo`
 */
import { evaluateTrigger } from '../src/orchestrator/trigger.ts';
import { executeRun } from '../src/orchestrator/run.ts';
import { MemoryRunStore, MemoryGatewayTokenStore } from '../src/adapters/memory/store.ts';
import { renderProgressComment, renderPrBody } from '../src/orchestrator/render.ts';
import { credentialFromSecret } from '../src/tenant/credentials.ts';
import type {
  Clock,
  CredentialProvider,
  GitHubClient,
  IssueContext,
  ProgressView,
  RunnerBackend,
  RunResult,
  RunTask,
  RepoPermission,
} from '../src/ports/index.ts';

class Clk implements Clock {
  now() {
    return new Date('2026-08-17T12:00:00Z');
  }
}
const clock = new Clk();

const issue: IssueContext = {
  number: 7,
  title: 'Crash on empty input',
  body: 'fix: the parser throws a RangeError when given an empty string',
  authorLogin: 'reporter',
  state: 'open',
  isPullRequest: false,
};

const progressLog: ProgressView[] = [];

const github: GitHubClient = {
  async resolveActorPermission(_r, login): Promise<RepoPermission> {
    return login === 'maintainer' ? 'write' : 'none';
  },
  async getIssue() {
    return issue;
  },
  async fetchConfig() {
    return null;
  },
  async react() {},
  async upsertProgressComment(_r, _i, id, view) {
    progressLog.push(view);
    return id ?? 1001;
  },
  async openPullRequest() {
    return { number: 42, url: 'https://github.com/acme/repo/pull/42' };
  },
  async pushBranch() {
    return { headSha: 'a'.repeat(40) };
  },
  async getDefaultBranch() {
    return 'main';
  },
};

const runner: RunnerBackend = {
  async execute(_task: RunTask): Promise<RunResult> {
    return {
      outcome: 'fixed',
      report: {
        outcome: 'fixed',
        summary: 'The parser now returns early on empty input instead of indexing position 0.',
        rootCause: 'tokenize() read input[0] before checking length, throwing on "".',
        approach: 'Add an early return when the input string is empty; add a regression test.',
        changedFiles: ['src/parser.ts', 'test/parser.test.ts'],
        verification: { attempted: true, commands: [{ command: 'npm test', exitCode: 0, summary: '14 passing' }] },
        confidence: 'high',
      },
      changes: [
        {
          path: 'src/parser.ts',
          additions: 4,
          deletions: 0,
          addedLines: ['if (input.length === 0) return [];'],
          isBinary: false,
          newSize: 120,
          isSymlink: false,
          isSubmodule: false,
        },
        {
          path: 'test/parser.test.ts',
          additions: 6,
          deletions: 0,
          addedLines: ['expect(tokenize("")).toEqual([]);'],
          isBinary: false,
          newSize: 200,
          isSymlink: false,
          isSubmodule: false,
        },
      ],
      bundlePath: '/tmp/demo.bundle',
      usage: { inputTokens: 42000, outputTokens: 3100 },
    };
  },
  async cancel() {},
};

const credential: CredentialProvider = credentialFromSecret('demo-token', 'claude_oauth_token');

const store = new MemoryRunStore(clock);
const gatewayTokens = new MemoryGatewayTokenStore();

console.log('== quellbot demo: labeled issue -> pull request ==\n');

const decision = await evaluateTrigger(
  {
    deliveryGuid: 'demo-1',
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

console.log(`Trigger verdict: ${decision.verdict}`);
if (!decision.accepted) process.exit(0);

const terminal = await executeRun(
  { runId: decision.accepted.runId, repoFullName: 'acme/repo', config: decision.accepted.config, guidance: null },
  { store, github, runner, gatewayTokens, credential, clock },
);

console.log(`\n-- progress comment lifecycle (${progressLog.length} edits to one comment) --`);
for (const view of progressLog) {
  console.log('\n' + renderProgressComment(view as Parameters<typeof renderProgressComment>[0]));
}

console.log(`\n\n== final run status: ${terminal.status}  (PR #${terminal.prNumber}, branch ${terminal.branchName}) ==`);
console.log('\n-- pull request body --\n');
console.log(
  renderPrBody({
    issueNumber: 7,
    report: (terminal.report ?? {}) as never,
    costCents: terminal.costCents,
    model: terminal.model,
    baseSha: terminal.baseSha ?? 'main@head',
    subscriptionCovered: true,
  }),
);
