/**
 * A RunnerBackend that runs the agent on a host you already own, over SSH.
 *
 * quellbot connects to the host, runs the same sandbox entrypoint (piped over
 * stdin), which clones the repo with a short-lived installation token, runs
 * the real Claude Code CLI authed by your subscription token, and pushes to a
 * bot branch. The control plane then policy-gates the pushed branch and opens
 * the PR - identical to the Fly path, just a different place to run.
 *
 * The host needs `git` and the `claude` CLI installed. Free-text issue fields
 * are passed base64-encoded so nothing can be shell-injected.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { RunnerBackend, RunResult, RunTask } from '../../ports/index.ts';
import type { RestGitHubClient } from '../github/rest-client.ts';

const ENTRYPOINT = join(dirname(fileURLToPath(import.meta.url)), '../../../sandbox/entrypoint.sh');

/** Run ssh with the given args, piping `input` to its stdin (the remote bash). */
function sshExec(args: string[], input: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs }, (err) => {
      if (err) reject(err);
      else resolve();
    });
    child.stdin?.end(input);
  });
}

export interface SshRunnerConfig {
  host: string;
  user: string;
  /** Path to the SSH private key (a deploy key for the runner host). */
  keyPath: string;
  port?: number;
  cloneToken: string;
  modelToken: string;
  modelKind: string; // claude_oauth_token | anthropic_api_key | openai_api_key | chatgpt_token
  /** Which model lane the sandbox agent runs on (default claude). */
  lane?: 'claude' | 'codex';
  /** Codex reasoning effort (low|medium|high); ignored on the claude lane. */
  effort?: string;
  github: RestGitHubClient;
  /** Extra environment injected into the run (per-repo env from the dashboard). */
  extraEnv?: Record<string, string>;
  log?: (msg: string) => void;
}

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

export class SshRunner implements RunnerBackend {
  private readonly log: (msg: string) => void;
  private readonly entrypoint: string;

  constructor(private readonly cfg: SshRunnerConfig) {
    this.log = cfg.log ?? ((m) => console.log(m));
    this.entrypoint = readFileSync(ENTRYPOINT, 'utf8');
  }

  async execute(task: RunTask, opts?: { deadline: Date; gatewayToken: string }): Promise<RunResult> {
    const branch = `quellbot/issue-${task.issue.number}`;
    // Robustly single-quote every value for the remote shell: a git branch name
    // can legally contain a single quote, so naive quoting would let a crafted
    // base branch (or repo/model value) break out and inject on the host.
    const sq = (v: string): string => `'${v.replace(/'/g, "'\\''")}'`;
    // Lane-specific model auth assignments (last duplicate wins in the remote shell).
    const modelAssigns =
      this.cfg.lane === 'codex'
        ? [`LANE='codex'`, `CODEX_AUTH_KIND=${sq(this.cfg.modelKind)}`, `CODEX_AUTH_SECRET=${sq(this.cfg.modelToken)}`, ...(this.cfg.effort ? [`EFFORT=${sq(this.cfg.effort)}`] : [])]
        : [`${this.cfg.modelKind === 'anthropic_api_key' ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'}=${sq(this.cfg.modelToken)}`];
    const remoteEnv = [
      // Tenant-supplied env goes FIRST so the fixed assignments below win: in the
      // remote shell the last duplicate assignment wins, so a repo's configured
      // env can never overwrite CLONE_TOKEN, REPO, BASE_BRANCH, or the model token.
      ...Object.entries(this.cfg.extraEnv ?? {}).map(([k, v]) => `${k}=${sq(v)}`),
      `REPO=${sq(task.repoFullName)}`,
      `BASE_BRANCH=${sq(task.baseBranch)}`,
      `RESULT_BRANCH=${sq(branch)}`,
      `ISSUE_NUMBER=${sq(String(task.issue.number))}`,
      `MODEL=${sq(task.model)}`,
      `CLONE_TOKEN=${sq(this.cfg.cloneToken)}`,
      `TITLE_B64=${sq(b64(task.issue.title))}`,
      `BODY_B64=${sq(b64(task.issue.body ?? ''))}`,
      `GUIDANCE_B64=${sq(b64(task.guidance ?? ''))}`,
      `PLAN_B64=${sq(b64(task.plan ?? ''))}`,
      ...modelAssigns,
    ].join(' ');

    const timeoutMs =
      (opts?.deadline ? opts.deadline.getTime() - Date.now() : task.config.run.timeoutMinutes * 60_000) + 30_000;

    const sshArgs = [
      '-i', this.cfg.keyPath,
      '-p', String(this.cfg.port ?? 22),
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'BatchMode=yes',
      `${this.cfg.user}@${this.cfg.host}`,
      `${remoteEnv} bash -s`,
    ];

    this.log(`  [ssh] running agent on ${this.cfg.user}@${this.cfg.host} for ${task.repoFullName}#${task.issue.number}`);
    this.log('  [ssh] note: SSH runs are NOT metered by the gateway; per-run and monthly budget caps do not apply to them.');
    try {
      await sshExec(sshArgs, this.entrypoint, Math.max(60_000, timeoutMs));
    } catch (err) {
      this.log(`  [ssh] agent run failed: ${(err as Error).message.slice(0, 200)}`);
      // Fall through: the branch may still have been pushed before a non-zero exit.
    }

    const head = await this.cfg.github.branchHead(branch);
    if (!head || head === task.baseSha) {
      return {
        outcome: 'no_fix',
        report: { outcome: 'no_fix', summary: 'The SSH host produced no changes.', noFix: { reason: 'could_not_verify' } },
        changes: [],
        bundlePath: null,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    }
    const changes = await this.cfg.github.compareChanges(task.baseSha, head);
    return {
      outcome: 'fixed',
      report: {
        outcome: 'fixed',
        summary: `Fixed issue #${task.issue.number} on an SSH runner.`,
        approach: 'Produced by the Claude agent running on your SSH host.',
        changedFiles: changes.map((c) => c.path),
        verification: { attempted: false, notVerified: ['verification runs on the host; not surfaced in this v1'] },
        confidence: 'high',
      },
      changes,
      bundlePath: `remote://${branch}`,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  async cancel(): Promise<void> {
    /* the SSH command is bounded by its timeout; a mid-run kill is v1.x */
  }
}
