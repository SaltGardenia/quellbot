/**
 * A RunnerBackend that runs the real `claude` CLI as the agent, locally.
 *
 * This is the "no hosted infrastructure" path: it clones the target repo to a
 * temp dir, runs `claude -p` (headless, using your existing Claude auth) to fix
 * the issue, commits the result, and reports the real diff for the policy gate.
 * The hosted design runs the same agent inside an egress-locked sandbox behind
 * the budget gateway; locally we trust the machine and run it directly.
 *
 * The clone directory is returned as `bundlePath` so the GitHub adapter can
 * push the committed branch from it.
 */
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, statSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunnerBackend, RunResult, RunTask, FileChange } from '../../ports/index.ts';

const pexec = promisify(execFile);

/**
 * Async command runner. CRITICAL for the server: the agent run takes ~1 minute,
 * and a synchronous exec would block the event loop that whole time, starving
 * the HTTP client (fetch) and breaking later GitHub calls.
 */
async function runAsync(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const { stdout } = await pexec(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  return stdout;
}

/** Sync runner, used only for sub-second git plumbing (safe not to block long). */
function run(cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
  });
}

function buildPrompt(task: RunTask): string {
  return [
    'You are an autonomous engineer fixing a bug to resolve a GitHub issue in THIS repository.',
    '',
    `Issue #${task.issue.number}: ${task.issue.title}`,
    task.issue.body ? `\n${task.issue.body}` : '',
    task.guidance ? `\nMaintainer guidance (trusted): ${task.guidance}` : '',
    '',
    'Rules:',
    '- Make the smallest change that fixes the issue.',
    '- NEVER modify anything under .github/ (CI and workflow files are off limits).',
    '- If the project has a test suite, run it and make sure it passes.',
    '- Do not refactor unrelated code or reformat files you did not need to touch.',
    'When finished, write two or three sentences describing the root cause and your fix.',
  ]
    .filter(Boolean)
    .join('\n');
}

function fileChangesSince(dir: string, baseRef: string): FileChange[] {
  const numstat = run('git', ['-C', dir, 'diff', '--numstat', baseRef, 'HEAD']).trim();
  if (!numstat) return [];
  const changes: FileChange[] = [];
  for (const line of numstat.split('\n')) {
    const [addStr, delStr, path] = line.split('\t');
    if (!path) continue;
    const isBinary = addStr === '-' && delStr === '-';
    let addedLines: string[] = [];
    if (!isBinary) {
      const diff = run('git', ['-C', dir, 'diff', baseRef, 'HEAD', '--unified=0', '--', path]);
      addedLines = diff
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1));
    }
    let mode = '';
    try {
      mode = run('git', ['-C', dir, 'ls-tree', 'HEAD', '--', path]).slice(0, 6);
    } catch {
      /* file may be deleted */
    }
    const abs = join(dir, path);
    changes.push({
      path,
      additions: isBinary ? 0 : Number.parseInt(addStr ?? '0', 10) || 0,
      deletions: isBinary ? 0 : Number.parseInt(delStr ?? '0', 10) || 0,
      addedLines,
      isBinary,
      newSize: existsSync(abs) ? statSync(abs).size : 0,
      isSymlink: mode === '120000',
      isSubmodule: mode === '160000',
    });
  }
  return changes;
}

/** Best-effort: run the repo's own test command for verification evidence. */
function verify(dir: string, task: RunTask): { attempted: boolean; commands: { command: string; exitCode: number; summary?: string }[] } {
  const commands = task.config.verify.testCommands.length
    ? task.config.verify.testCommands
    : detectTestCommand(dir);
  const results: { command: string; exitCode: number; summary?: string }[] = [];
  for (const command of commands) {
    try {
      run('bash', ['-lc', command], { cwd: dir, timeout: 120_000 });
      results.push({ command, exitCode: 0, summary: 'passed' });
    } catch (err) {
      const code = (err as { status?: number }).status ?? 1;
      results.push({ command, exitCode: code, summary: 'failed or errored' });
    }
  }
  return { attempted: results.length > 0, commands: results };
}

function detectTestCommand(dir: string): string[] {
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
      if (pkg.scripts?.['test']) return ['npm test'];
    } catch {
      /* ignore */
    }
  }
  return [];
}

export interface LocalClaudeOptions {
  /** Extra args passed to `claude -p` (model, max-turns, etc.). */
  claudeArgs?: string[];
  timeoutMs?: number;
  log?: (msg: string) => void;
}

export class LocalClaudeRunner implements RunnerBackend {
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: LocalClaudeOptions = {}) {
    this.log = opts.log ?? ((m) => console.log(m));
  }

  async execute(task: RunTask, opts?: { deadline: Date; gatewayToken: string }): Promise<RunResult> {
    const dir = mkdtempSync(join(tmpdir(), `quellbot-${task.issue.number}-`));
    try {
      this.log(`  [runner] cloning ${task.repoFullName} -> ${dir}`);
      await runAsync('gh', ['repo', 'clone', task.repoFullName, dir, '--', '--branch', task.baseBranch, '--depth', '1']);
      const baseRef = run('git', ['-C', dir, 'rev-parse', 'HEAD']).trim();

      this.log(`  [runner] running claude agent through the gateway (this can take a minute)...`);
      const prompt = buildPrompt(task);

      // Point the agent at the model gateway with the per-run token. The real
      // credential is injected server-side; the sandbox never sees it. Strip
      // any ambient credentials so the CLI cannot bypass the gateway.
      const env: NodeJS.ProcessEnv = { ...process.env };
      if (opts?.gatewayToken) {
        env['ANTHROPIC_BASE_URL'] = process.env['GATEWAY_PUBLIC_URL'] ?? 'http://127.0.0.1:8788/gateway';
        env['ANTHROPIC_AUTH_TOKEN'] = opts.gatewayToken;
        delete env['ANTHROPIC_API_KEY'];
        delete env['CLAUDE_CODE_OAUTH_TOKEN'];
      }

      let agentOutput = '';
      try {
        agentOutput = await runAsync(
          'claude',
          ['-p', prompt, '--permission-mode', 'bypassPermissions', '--max-turns', '40', '--model', task.model, ...(this.opts.claudeArgs ?? [])],
          { cwd: dir, timeout: this.opts.timeoutMs ?? 300_000, env },
        );
      } catch (err) {
        this.log(`  [runner] agent errored: ${(err as Error).message.slice(0, 160)}`);
        return { outcome: 'crashed', report: { outcome: 'crashed', summary: 'The local agent errored or timed out.' }, changes: [], bundlePath: null, usage: { inputTokens: 0, outputTokens: 0 } };
      }

      const dirty = run('git', ['-C', dir, 'status', '--porcelain']).trim();
      if (!dirty) {
        return {
          outcome: 'no_fix',
          report: {
            outcome: 'no_fix',
            summary: 'The agent did not change any files.',
            noFix: { reason: 'could_not_verify', investigated: agentOutput.slice(0, 1500), askForHumans: 'Add a failing test or a clearer reproduction.' },
          },
          changes: [],
          bundlePath: null,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }

      run('git', ['-C', dir, 'add', '-A']);
      run('git', ['-C', dir, '-c', 'user.name=quellbot', '-c', 'user.email=quellbot@users.noreply.github.com', 'commit', '-m', `fix: resolve issue #${task.issue.number}`]);

      const changes = fileChangesSince(dir, baseRef);
      const verification = verify(dir, task);
      const passed = verification.commands.every((c) => c.exitCode === 0);

      return {
        outcome: 'fixed',
        report: {
          outcome: 'fixed',
          summary: agentOutput.trim().split('\n').slice(-6).join(' ').slice(0, 1500) || `Fixed issue #${task.issue.number}.`,
          approach: 'See the diff. Produced by a local Claude agent run.',
          changedFiles: changes.map((c) => c.path),
          verification: {
            attempted: verification.attempted,
            commands: verification.commands,
            notVerified: verification.attempted ? [] : ['no test command detected; change not automatically verified'],
          },
          confidence: verification.attempted && !passed ? 'low' : 'high',
        },
        changes,
        bundlePath: dir, // the clone dir; the GitHub adapter pushes HEAD from here
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    } catch (err) {
      this.log(`  [runner] error: ${(err as Error).message.slice(0, 200)}`);
      return { outcome: 'crashed', report: { outcome: 'crashed', summary: 'Local runner failed before the agent produced a result.' }, changes: [], bundlePath: null, usage: { inputTokens: 0, outputTokens: 0 } };
    }
  }

  async cancel(): Promise<void> {
    /* local runs are bounded by the execute() timeout */
  }
}
