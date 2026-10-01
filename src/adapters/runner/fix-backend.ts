/**
 * A fix run on a runner, as the orchestrator sees it.
 *
 * The sandbox clones the repository with a short-lived installation token,
 * runs the agent, and pushes to a quarantine branch. The pushed branch is the
 * result: this reads it back through the control plane's own GitHub client,
 * so the deterministic policy gate and the pull request stay on the control
 * plane even though the agent ran elsewhere.
 */
import type { FixTask, RepoGitHub, Runner, RunnerBackend, RunResult, RunTask } from '../../ports/index.ts';
import { fixBranch } from './sandbox-runner.ts';

/** Everything a fix task needs except the run itself and its deadline. */
export type FixRunSetup = Omit<FixTask, 'run' | 'deadline'>;

export class SandboxFixBackend implements RunnerBackend {
  private readonly runner: Runner;
  private readonly setup: FixRunSetup;
  /** The control plane's client, to inspect the branch the sandbox pushed. */
  private readonly github: Pick<RepoGitHub, 'branchHead' | 'compareChanges'>;
  /** Where the run happened, for the report, e.g. "an ephemeral Fly Machine". */
  private readonly where: string;

  constructor(runner: Runner, setup: FixRunSetup, github: Pick<RepoGitHub, 'branchHead' | 'compareChanges'>, where: string) {
    this.runner = runner;
    this.setup = setup;
    this.github = github;
    this.where = where;
  }

  async execute(task: RunTask, opts?: { deadline: Date; gatewayToken: string }): Promise<RunResult> {
    const deadline = opts?.deadline ?? new Date(Date.now() + task.config.run.timeoutMinutes * 60_000);
    const exit = await this.runner.startFix({ ...this.setup, run: task, deadline });
    if (!exit.exited) return crashed(this.where);
    try {
      // The sandbox pushes the branch on success. Its existence (with commits
      // beyond base) is the signal; the control plane gates it next.
      const branch = fixBranch(task.issue.number);
      const head = await this.github.branchHead(branch);
      if (!head || head === task.baseSha) {
        return {
          outcome: 'no_fix',
          report: { outcome: 'no_fix', summary: 'The sandbox produced no changes.', noFix: { reason: 'could_not_verify' } },
          changes: [],
          bundlePath: null,
          usage: { inputTokens: 0, outputTokens: 0 },
        };
      }
      const changes = await this.github.compareChanges(task.baseSha, head);
      return {
        outcome: 'fixed',
        report: {
          outcome: 'fixed',
          summary: `Fixed issue #${task.issue.number} in ${this.where}.`,
          approach: `Produced by the agent running in ${this.where}.`,
          changedFiles: changes.map((c) => c.path),
          verification: { attempted: false, notVerified: ['verification runs inside the sandbox; not surfaced in this v1'] },
          confidence: 'high',
        },
        changes,
        bundlePath: `remote://${branch}`,
        usage: { inputTokens: 0, outputTokens: 0 }, // the model is billed to the account's own credential, not metered here
      };
    } catch {
      return crashed(this.where);
    }
  }

  async cancel(): Promise<void> {
    /* the sandbox is removed when execute() returns; a mid-run cancel is not
       supported yet */
  }
}

function crashed(where: string): RunResult {
  return {
    outcome: 'crashed',
    report: { outcome: 'crashed', summary: `The sandbox (${where}) failed before producing a result.` },
    changes: [],
    bundlePath: null,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}
