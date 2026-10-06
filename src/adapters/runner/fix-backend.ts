/**
 * A fix run on a runner, as the orchestrator sees it.
 *
 * The build prompt is rendered here, on the control plane, for the run's lane.
 * The sandbox fetches it, clones the repository with a read-only token, runs
 * the agent, and posts the files it changed back. It cannot push.
 * This writes those files as a commit that no branch points at and reads the
 * commit's diff back from GitHub, so the deterministic policy gate judges
 * exactly what would be published, before any branch exists. Only after the
 * gate passes does the orchestrator point the run's branch at the commit.
 */
import { HARD_CAPS } from '../../config/resolve.ts';
import { buildPrompt } from '../../prompts/build.ts';
import type { FileChange, FixTask, FixUpload, RepoGitHub, Runner, RunnerBackend, RunResult, RunTask } from '../../ports/index.ts';
import { splitUpload, unstagedChanges } from './fix-upload.ts';

/** Everything a fix task needs except the run itself, its prompt and its deadline. */
export type FixRunSetup = Omit<FixTask, 'run' | 'prompt' | 'deadline'>;

export class SandboxFixBackend implements RunnerBackend {
  private readonly runner: Runner;
  private readonly setup: FixRunSetup;
  /** The control plane's client, to stage the sandbox's change as a commit. */
  private readonly github: Pick<RepoGitHub, 'stageCommit'>;
  /** Where the run happened, for the report, e.g. "an ephemeral Fly Machine". */
  private readonly where: string;

  constructor(runner: Runner, setup: FixRunSetup, github: Pick<RepoGitHub, 'stageCommit'>, where: string) {
    this.runner = runner;
    this.setup = setup;
    this.github = github;
    this.where = where;
  }

  async execute(task: RunTask, opts?: { deadline: Date }): Promise<RunResult> {
    const deadline = opts?.deadline ?? new Date(Date.now() + task.config.run.timeoutMinutes * 60_000);
    const prompt = buildPrompt(task, this.setup.lane);
    const exit = await this.runner.startFix({ ...this.setup, run: task, prompt, deadline });
    // A sandbox that exits without handing anything back failed: the agent
    // crashed, or the runner image predates this protocol.
    if (!exit.exited || !exit.upload) return crashed(this.where);
    const used = usedBy(exit.upload);
    // A run stopped by a limit or by the provider publishes nothing, whatever
    // it left behind: the orchestrator ends it for the reason it reported.
    if (exit.upload.outcome === 'no_fix' || used.problem) {
      return {
        outcome: 'no_fix',
        report: { outcome: 'no_fix', summary: 'The sandbox produced no changes.', noFix: { reason: 'could_not_verify' } },
        changes: [],
        bundlePath: null,
        ...used,
      };
    }
    const files = exit.upload.files;
    try {
      let changes: FileChange[];
      let bundlePath: string | null = null;
      if (files.length > HARD_CAPS.maxChangedFiles) {
        // The gate blocks this on the file count alone, so nothing is written.
        changes = unstagedChanges(files);
      } else {
        const { stage, refused } = splitUpload(files);
        changes = refused;
        if (stage.length) {
          const staged = await this.github.stageCommit({
            base: task.baseSha,
            files: stage,
            message: `fix: resolve issue #${task.issue.number}`,
          });
          changes = [...staged.changes, ...refused];
          bundlePath = `commit://${staged.sha}`;
        }
      }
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
        bundlePath,
        ...used,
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

/** What the run used and why it stopped, as the sandbox reported it. */
function usedBy(upload: FixUpload): Pick<RunResult, 'usage' | 'costUsd' | 'problem'> {
  return {
    usage: upload.usage ?? { inputTokens: 0, outputTokens: 0 },
    ...(upload.costUsd !== undefined ? { costUsd: upload.costUsd } : {}),
    ...(upload.problem ? { problem: upload.problem } : {}),
  };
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
