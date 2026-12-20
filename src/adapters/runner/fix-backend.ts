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
import type { RepoConfig } from '../../config/schema.ts';
import type { RunReport } from '../../orchestrator/render.ts';
import { buildPrompt } from '../../prompts/build.ts';
import type {
  CommandResult,
  FileChange,
  FixTask,
  FixUpload,
  RepoGitHub,
  Runner,
  RunnerBackend,
  RunResult,
  RunTask,
  VerifyReport,
} from '../../ports/index.ts';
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
          verification: verificationOf(task.config.verify, exit.upload.verify),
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

/** How one command went, in the words the pull request uses. */
function described(command: string, r: CommandResult): { command: string; exitCode: number; summary: string } {
  return { command, exitCode: r.exitCode, summary: r.timedOut ? 'timed out' : r.exitCode === 0 ? 'passed' : 'failed' };
}

/**
 * The verification section of the report: the repository's own setup and
 * test commands, named from its quellbot.yml (never from the sandbox's
 * report), with the exit status the sandbox reported for each. A test
 * command with no result did not run, and the report says so.
 */
export function verificationOf(
  verify: Pick<RepoConfig['verify'], 'setupCommands' | 'testCommands'>,
  ran: VerifyReport | undefined,
): NonNullable<RunReport['verification']> {
  const { setupCommands, testCommands } = verify;
  if (!ran) {
    return {
      attempted: false,
      notVerified: [
        testCommands.length || setupCommands.length
          ? 'the sandbox did not report running the commands in verify.setupCommands and verify.testCommands; its image may be older than the server'
          : 'the repository names no test commands (verify.testCommands in quellbot.yml), so the sandbox did not run its tests again after the agent',
      ],
    };
  }
  const setup = ran.setup.slice(0, setupCommands.length).map((r, i) => described(setupCommands[i]!, r));
  const commands = ran.tests.slice(0, testCommands.length).map((r, i) => described(testCommands[i]!, r));
  const notVerified: string[] = [];
  if (setup.length < setupCommands.length) notVerified.push(`${setupCommands.length - setup.length} later setup command(s) did not run`);
  if (commands.length < testCommands.length) notVerified.push(`${testCommands.length - commands.length} test command(s) did not run`);
  if (!testCommands.length) notVerified.push('the repository names no test commands (verify.testCommands in quellbot.yml)');
  return {
    attempted: commands.length > 0,
    ...(testCommands.length ? { passed: commands.length === testCommands.length && commands.every((c) => c.summary === 'passed') } : {}),
    ...(setup.length ? { setup } : {}),
    ...(commands.length ? { commands } : {}),
    ...(notVerified.length ? { notVerified } : {}),
  };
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
