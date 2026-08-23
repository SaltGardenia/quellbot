/**
 * A RunnerBackend that runs the agent inside an ephemeral Fly Machine.
 *
 * Per run it creates a Machine from the sandbox image, which clones the repo
 * with a short-lived installation token, runs the real Claude Code CLI
 * (authed by the subscription OAuth token, passed as a Fly env), fixes the
 * issue, and pushes to a bot branch. The Machine is destroyed afterward. The
 * control plane then policy-gates the pushed branch (via the compare API) and
 * opens the PR - so the deterministic gate stays on the control plane even
 * though the agent ran remotely.
 *
 * Uses the Machines REST API directly (fetch); flyctl is only needed to build
 * and push the image, not at runtime.
 */
import type { RunnerBackend, RunResult, RunTask } from '../../ports/index.ts';
import type { RestGitHubClient } from '../github/rest-client.ts';

const MACHINES_API = 'https://api.machines.dev/v1';

export interface FlyRunnerConfig {
  flyApiToken: string;
  app: string; // Fly app that hosts the ephemeral sandbox machines
  image: string; // pinned sandbox image ref (registry.fly.io/... @sha256:...)
  /** Per-run installation token for clone + push inside the machine. */
  cloneToken: string;
  /** The model credential the machine authenticates with (claude or codex lane). */
  modelToken: string;
  modelKind: string; // claude_oauth_token | anthropic_api_key | openai_api_key | chatgpt_token
  /** Which model lane the sandbox agent runs on (default claude). */
  lane?: 'claude' | 'codex';
  /** Codex reasoning effort (low|medium|high); ignored on the claude lane. */
  effort?: string;
  /** GitHub client (control plane) used to inspect the pushed branch. */
  github: RestGitHubClient;
  /** Extra environment injected into the run (per-repo env from the dashboard). */
  extraEnv?: Record<string, string>;
  /** Feature 009: URL the machine POSTs a rotated ChatGPT OAuth chain to. */
  codexWritebackUrl?: string;
  guest?: { cpus: number; memory_mb: number };
  /** Fly org to create the sandbox app in if missing (default 'personal'). */
  orgSlug?: string;
  log?: (msg: string) => void;
}

interface MachineCreated {
  id: string;
}
interface MachineState {
  id: string;
  state: string;
}

export class FlyMachinesRunner implements RunnerBackend {
  private readonly log: (msg: string) => void;

  constructor(private readonly cfg: FlyRunnerConfig) {
    this.log = cfg.log ?? ((m) => console.log(m));
  }

  private async api<T>(path: string, method: string, body?: unknown): Promise<T> {
    const res = await fetch(`${MACHINES_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.cfg.flyApiToken}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Fly ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Create the sandbox app in the user's Fly org if it doesn't exist yet, so
   * onboarding is just a token - no `fly apps create` needed. Best-effort. */
  private async ensureApp(): Promise<void> {
    try {
      await this.api(`/apps/${this.cfg.app}`, 'GET');
      return; // already exists
    } catch { /* 404 -> create below */ }
    try {
      await this.api('/apps', 'POST', { app_name: this.cfg.app, org_slug: this.cfg.orgSlug ?? 'personal' });
      this.log(`  [fly] created sandbox app ${this.cfg.app}`);
    } catch (e) {
      this.log(`  [fly] ensureApp: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  async execute(task: RunTask, opts?: { deadline: Date; gatewayToken: string }): Promise<RunResult> {
    const [owner, repo] = task.repoFullName.split('/');
    const branch = `quellbot/issue-${task.issue.number}`;
    // Lane-specific model auth. Codex authenticates a private CODEX_HOME inside
    // the machine from these; claude reads its env var directly.
    const modelEnv: Record<string, string> =
      this.cfg.lane === 'codex'
        ? { LANE: 'codex', CODEX_AUTH_KIND: this.cfg.modelKind, CODEX_AUTH_SECRET: this.cfg.modelToken, ...(this.cfg.effort ? { EFFORT: this.cfg.effort } : {}) }
        : this.cfg.modelKind === 'anthropic_api_key'
          ? { ANTHROPIC_API_KEY: this.cfg.modelToken }
          : { CLAUDE_CODE_OAUTH_TOKEN: this.cfg.modelToken };

    const env: Record<string, string> = {
      // Tenant-supplied env goes FIRST so the fixed run vars below (and the
      // trailing modelEnv) always win: a repo's configured env can never
      // overwrite CLONE_TOKEN, REPO, BASE_BRANCH, or the model token.
      ...(this.cfg.extraEnv ?? {}),
      REPO: task.repoFullName,
      BASE_BRANCH: task.baseBranch,
      RESULT_BRANCH: branch,
      ISSUE_NUMBER: String(task.issue.number),
      ISSUE_TITLE: task.issue.title,
      ISSUE_BODY: task.issue.body ?? '',
      GUIDANCE: task.guidance ?? '',
      MODEL: task.model,
      CLONE_TOKEN: this.cfg.cloneToken,
      ...modelEnv,
      // After the fixed vars so a repo's configured env can never redirect it.
      ...(this.cfg.codexWritebackUrl ? { CODEX_WRITEBACK_URL: this.cfg.codexWritebackUrl } : {}),
    };

    await this.ensureApp();
    this.log(`  [fly] creating machine for ${task.repoFullName}#${task.issue.number}`);
    const created = await this.api<MachineCreated>(`/apps/${this.cfg.app}/machines`, 'POST', {
      config: {
        image: this.cfg.image,
        env,
        auto_destroy: true,
        restart: { policy: 'no' },
        guest: this.cfg.guest ?? { cpu_kind: 'shared', cpus: 1, memory_mb: 1024 },
      },
    });
    const machineId = created.id;

    try {
      await this.waitForStop(machineId, opts?.deadline ?? new Date(Date.now() + task.config.run.timeoutMinutes * 60_000));

      // The machine pushes the branch on success. Its existence (with commits
      // beyond base) is the signal; the control plane gates it next.
      const head = await this.cfg.github.branchHead(branch);
      if (!head || head === task.baseSha) {
        return {
          outcome: 'no_fix',
          report: { outcome: 'no_fix', summary: 'The sandbox produced no changes.', noFix: { reason: 'could_not_verify' } },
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
          summary: `Fixed issue #${task.issue.number} in a Fly sandbox.`,
          approach: 'Produced by the Claude agent running in an ephemeral Fly Machine.',
          changedFiles: changes.map((c) => c.path),
          verification: { attempted: false, notVerified: ['verification runs inside the sandbox; not surfaced in this v1'] },
          confidence: 'high',
        },
        changes,
        bundlePath: `remote://${branch}`,
        usage: { inputTokens: 0, outputTokens: 0 }, // OAuth-direct mode: no gateway metering
      };
    } catch (err) {
      this.log(`  [fly] error: ${(err as Error).message.slice(0, 200)}`);
      return {
        outcome: 'crashed',
        report: { outcome: 'crashed', summary: 'The Fly sandbox failed before producing a result.' },
        changes: [],
        bundlePath: null,
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    } finally {
      await this.api(`/apps/${this.cfg.app}/machines/${machineId}?force=true`, 'DELETE').catch(() => {});
      this.log(`  [fly] destroyed machine ${machineId}`);
    }
  }

  /** Poll the machine's wait endpoint until it stops or the deadline passes. */
  private async waitForStop(machineId: string, deadline: Date): Promise<void> {
    for (;;) {
      if (Date.now() > deadline.getTime()) throw new Error('machine timed out');
      const remaining = Math.min(60, Math.max(1, Math.floor((deadline.getTime() - Date.now()) / 1000)));
      try {
        await this.api(`/apps/${this.cfg.app}/machines/${machineId}/wait?state=stopped&timeout=${remaining}`, 'GET');
        return;
      } catch {
        const m = await this.api<MachineState>(`/apps/${this.cfg.app}/machines/${machineId}`, 'GET').catch(() => null);
        if (m && (m.state === 'stopped' || m.state === 'destroyed')) return;
        // otherwise loop and wait again until the deadline
      }
    }
  }

  async cancel(): Promise<void> {
    /* per-run machines are destroyed in execute()'s finally; a mid-run cancel
       would list machines by metadata and destroy - omitted in v1 */
  }
}
