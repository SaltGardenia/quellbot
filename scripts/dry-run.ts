/**
 * Dry-run quellbot against a REAL GitHub issue using your existing `gh` auth.
 *
 *   pnpm dry-run <owner>/<repo> <issue-number> [--label <name>]
 *
 * It fetches the real issue, real actor permission, and real default branch,
 * then runs the actual trigger-evaluation and (with a stand-in agent) the run
 * lifecycle and policy gate, printing what quellbot would do. No writes are
 * made to the repository. The stand-in agent produces a synthetic fix so the
 * pipeline reaches a PR body; wiring the real sandbox + Claude is the roadmap.
 */
import { execFileSync } from 'node:child_process';
import { evaluateTrigger } from '../src/orchestrator/trigger.ts';
import { executeRun } from '../src/orchestrator/run.ts';
import { MemoryRunStore, MemoryGatewayTokenStore, SystemClock } from '../src/adapters/memory/store.ts';
import { GhCliGitHubClient } from '../src/adapters/github/gh-cli.ts';
import { detectSlugTrigger } from '../src/domain/slug.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import type { CredentialProvider, RunnerBackend, RunResult, RunTask, TriggerSource } from '../src/ports/index.ts';

const args = process.argv.slice(2);
const target = args[0];
const issueArg = args[1];
const labelFlagIdx = args.indexOf('--label');
const label = labelFlagIdx >= 0 ? args[labelFlagIdx + 1] : undefined;

if (!target || !target.includes('/') || !issueArg) {
  console.error('usage: pnpm dry-run <owner>/<repo> <issue-number> [--label <name>]');
  process.exit(1);
}
const [owner, repo] = target.split('/') as [string, string];
const issueNumber = Number.parseInt(issueArg, 10);

const clock = new SystemClock();
const store = new MemoryRunStore(clock);
const gatewayTokens = new MemoryGatewayTokenStore(clock);
const github = new GhCliGitHubClient({ owner, repo, dryRun: true });
const credential: CredentialProvider = { isConfigured: () => true, kind: () => 'claude_oauth_token' };

// The stand-in agent: a real sandbox+Claude run is the roadmap. This returns a
// small, policy-clean synthetic fix so the whole lifecycle is exercised.
const runner: RunnerBackend = {
  async execute(task: RunTask): Promise<RunResult> {
    return {
      outcome: 'fixed',
      report: {
        outcome: 'fixed',
        summary: `Synthetic fix for "${task.issue.title}" (stand-in agent; real Claude run is the roadmap).`,
        rootCause: 'Illustrative only.',
        approach: 'Illustrative only: a real run would edit the repo and run its tests.',
        changedFiles: ['src/example.ts'],
        verification: { attempted: true, commands: [{ command: 'npm test', exitCode: 0, summary: 'stand-in' }] },
        confidence: 'high',
      },
      changes: [
        { path: 'src/example.ts', additions: 2, deletions: 0, addedLines: ['// fix'], isBinary: false, newSize: 20, isSymlink: false, isSubmodule: false },
      ],
      bundlePath: '/tmp/dry-run.bundle',
      usage: { inputTokens: 12000, outputTokens: 900 },
    };
  },
  async cancel() {},
};

const authUser = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim();

console.log(`\n== quellbot dry-run against ${owner}/${repo}#${issueNumber} ==\n`);

const issue = await github.getIssue(0n, issueNumber);
if (!issue) {
  console.error(`Could not fetch issue ${owner}/${repo}#${issueNumber} (does it exist and can you see it?).`);
  process.exit(1);
}
console.log(`issue: "${issue.title}"  by @${issue.authorLogin}  [${issue.state}${issue.isPullRequest ? ', PR' : ''}]`);

// Decide the trigger source the way the webhook router would.
let source: TriggerSource;
let actorLogin: string;
const slugMatch = detectSlugTrigger(issue.title, issue.body, DEFAULT_CONFIG.trigger.slugs);
if (label) {
  source = 'label';
  actorLogin = authUser;
  console.log(`trigger: label "${label}" applied by @${actorLogin}`);
} else if (slugMatch) {
  source = 'slug_pattern';
  actorLogin = issue.authorLogin;
  console.log(`trigger: slug "${slugMatch.slug}" detected in ${slugMatch.where}; actor = author @${actorLogin}`);
} else {
  console.log(`\nNo trigger: title/body does not start with any slug (${DEFAULT_CONFIG.trigger.slugs.join(', ')}) and no --label given.`);
  console.log(`Tip: give the issue a "fix:" title, or pass --label ${DEFAULT_CONFIG.trigger.label}.`);
  process.exit(0);
}

const defaultBranch = await github.getDefaultBranch(0n);

const decision = await evaluateTrigger(
  {
    deliveryGuid: `dry-${Date.now()}`,
    installationId: 1n,
    repoId: 1n,
    repoDefaultBranch: defaultBranch,
    installationActive: true,
    repoActive: true,
    issueNumber,
    actorId: 1n,
    actorLogin,
    source,
    ...(label ? {} : {}),
    monthlyCapCents: 2000,
    perRunCapCents: 100,
    maxConcurrency: 1,
  },
  { store, github, credential, clock },
);

console.log(`\ntrigger verdict: ${decision.verdict}`);
if (decision.comment) console.log(`would comment: ${decision.comment}`);
if (!decision.accepted) {
  console.log('\n(stopped: no run)');
  process.exit(0);
}

console.log('\n-- running lifecycle (stand-in agent, no repo writes) --');
const terminal = await executeRun(
  { runId: decision.accepted.runId, repoFullName: `${owner}/${repo}`, config: decision.accepted.config, guidance: decision.accepted.guidance },
  { store, github, runner, gatewayTokens, credential, clock },
);

console.log(`\n== terminal status: ${terminal.status}  (branch ${terminal.branchName ?? '-'}) ==`);
if (terminal.status === 'pr_opened') {
  const { renderPrBody } = await import('../src/orchestrator/render.ts');
  console.log('\n-- pull request body quellbot WOULD open --\n');
  console.log(
    renderPrBody({
      issueNumber,
      report: terminal.report as never,
      costCents: terminal.costCents,
      model: terminal.model,
      baseSha: terminal.baseSha ?? `${defaultBranch}@head`,
      subscriptionCovered: true,
    }),
  );
}
console.log('\n(dry-run complete: nothing was written to the repository)');
