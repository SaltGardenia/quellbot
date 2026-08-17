/**
 * Run quellbot for real, once, locally, end to end.
 *
 *   pnpm run-once <owner>/<repo> <issue-number> [--label <name>] [--dry-run]
 *
 * Clones the repo, runs the real `claude` agent to fix the issue, runs the
 * policy gate, then (unless --dry-run) pushes the branch, opens a real PR, and
 * posts the progress comment on the issue, all with your existing gh auth.
 *
 * This is the local, no-hosted-infrastructure path. The GitHub App + webhook
 * auto-trigger is a separate layer on top.
 */
import { execFileSync } from 'node:child_process';
import { evaluateTrigger } from '../src/orchestrator/trigger.ts';
import { executeRun } from '../src/orchestrator/run.ts';
import { MemoryRunStore, MemoryGatewayTokenStore, SystemClock } from '../src/adapters/memory/store.ts';
import { GhCliGitHubClient } from '../src/adapters/github/gh-cli.ts';
import { LocalClaudeRunner } from '../src/adapters/runner/local-claude.ts';
import { detectSlugTrigger } from '../src/domain/slug.ts';
import { DEFAULT_CONFIG } from '../src/config/schema.ts';
import type { CredentialProvider, TriggerSource } from '../src/ports/index.ts';

const args = process.argv.slice(2);
const target = args[0];
const issueArg = args[1];
const dryRun = args.includes('--dry-run');
const labelIdx = args.indexOf('--label');
const label = labelIdx >= 0 ? args[labelIdx + 1] : undefined;

if (!target || !target.includes('/') || !issueArg) {
  console.error('usage: pnpm run-once <owner>/<repo> <issue-number> [--label <name>] [--dry-run]');
  process.exit(1);
}
const [owner, repo] = target.split('/') as [string, string];
const issueNumber = Number.parseInt(issueArg, 10);

const clock = new SystemClock();
const store = new MemoryRunStore(clock);
const gatewayTokens = new MemoryGatewayTokenStore(clock);
const github = new GhCliGitHubClient({ owner, repo, dryRun });
const runner = new LocalClaudeRunner();
const credential: CredentialProvider = { isConfigured: () => true, kind: () => 'claude_oauth_token' };

const authUser = execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8' }).trim();
console.log(`\n== quellbot run-once: ${owner}/${repo}#${issueNumber} ${dryRun ? '(dry-run)' : '(LIVE: will write to the repo)'} ==\n`);

const issue = await github.getIssue(0n, issueNumber);
if (!issue) {
  console.error('Could not fetch that issue.');
  process.exit(1);
}
console.log(`issue: "${issue.title}"  by @${issue.authorLogin}  [${issue.state}]`);

let source: TriggerSource;
let actorLogin: string;
const slugMatch = detectSlugTrigger(issue.title, issue.body, DEFAULT_CONFIG.trigger.slugs);
if (label) {
  source = 'label';
  actorLogin = authUser;
} else if (slugMatch) {
  source = 'slug_pattern';
  actorLogin = issue.authorLogin;
} else {
  console.error(`No trigger: give the issue a "fix:" title or pass --label ${DEFAULT_CONFIG.trigger.label}.`);
  process.exit(1);
}
console.log(`trigger: ${source} (actor @${actorLogin})`);

const defaultBranch = await github.getDefaultBranch(0n);
const decision = await evaluateTrigger(
  {
    deliveryGuid: `runonce-${Date.now()}`,
    installationId: 1n,
    repoId: 1n,
    repoDefaultBranch: defaultBranch,
    installationActive: true,
    repoActive: true,
    issueNumber,
    actorId: 1n,
    actorLogin,
    source,
    monthlyCapCents: 100_000,
    perRunCapCents: 100,
    maxConcurrency: 1,
  },
  { store, github, credential, clock },
);

console.log(`trigger verdict: ${decision.verdict}`);
if (!decision.accepted) {
  if (decision.comment) console.log(`comment: ${decision.comment}`);
  process.exit(0);
}

console.log('\n-- executing run --');
const terminal = await executeRun(
  { runId: decision.accepted.runId, repoFullName: `${owner}/${repo}`, config: decision.accepted.config, guidance: decision.accepted.guidance },
  { store, github, runner, gatewayTokens, credential, clock },
);

console.log(`\n== terminal status: ${terminal.status} ==`);
if (terminal.prNumber) console.log(`PR: #${terminal.prNumber}`);
if (terminal.status !== 'pr_opened') {
  const report = terminal.report as { summary?: string } | null;
  if (report?.summary) console.log(`summary: ${report.summary}`);
}
