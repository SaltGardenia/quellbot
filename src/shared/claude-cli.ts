/**
 * Run the real Claude Code CLI headless (`claude -p`) for the control plane's
 * generation tasks (PR review, CI triage, mention replies). This is the same
 * engine the sandbox fix agent uses, and crucially it is the SUPPORTED way to
 * use a Claude subscription OAuth token (`sk-ant-oat01-...`): that token is a
 * CLI token, and calling the raw /v1/messages API with it is fragile. The CLI
 * owns auth, retries, and the model call; we just pass a prompt and read back
 * the text.
 *
 * The credential is injected per call via the environment (never written to
 * disk); the prompt goes over stdin so a large diff cannot overflow argv.
 */
import { spawn } from 'node:child_process';
import { acquireSlot, releaseSlot } from './cli-limit.ts';
import { pickSafeEnv } from './cli-env.ts';

/** Mask anything that looks like a credential before it reaches a log line. */
function redactSecrets(s: string): string {
  return s.replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-[redacted]').replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
}

import type { EngineCred, EngineResult } from './engine-types.ts';
// The claude lane speaks the shared engine shape (so runClaude and runCodex are
// interchangeable). These aliases keep every existing import working.
export type ClaudeCred = EngineCred;
export type CliResult = EngineResult;


/**
 * Build the per-call environment for `claude`. Starts from a strict allowlist of
 * safe system vars (never the control plane's secrets, see cli-env.ts), then
 * injects the model auth via env only (never disk). The non-interactive /
 * no-egress guards are forced on. Pure and side-effect free (returns a fresh
 * object), so both the credential isolation and the secret-scrubbing are testable.
 */
export function buildClaudeEnv(cred: ClaudeCred, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = pickSafeEnv(base);
  // Auth via env only, injected here (host copies of these were never forwarded).
  if (cred.kind === 'anthropic_api_key') env['ANTHROPIC_API_KEY'] = cred.secret;
  else env['CLAUDE_CODE_OAUTH_TOKEN'] = cred.secret;
  env['IS_SANDBOX'] = '1'; // control plane runs as root; allow bypassPermissions
  env['CI'] = '1'; // non-interactive
  // Kill all non-essential traffic. On the control-plane host these calls
  // (auto-update check, telemetry, error/bug reporting) hang against restricted
  // egress and add minutes per run; the model call is the only thing we need.
  env['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'] = '1';
  env['DISABLE_AUTOUPDATER'] = '1';
  env['DISABLE_TELEMETRY'] = '1';
  env['DISABLE_ERROR_REPORTING'] = '1';
  env['DISABLE_BUG_COMMAND'] = '1';
  env['DISABLE_NON_ESSENTIAL_MODEL_CALLS'] = '1'; // no flavor-text/title side calls
  return env;
}

/**
 * Invoke `claude -p` with a system prompt and a user prompt, returning the
 * model's text output plus usage/cost. Returns null on any failure (logged).
 */
export async function runClaude(
  cred: ClaudeCred,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  opts?: { timeoutMs?: number },
): Promise<CliResult | null> {
  // Wait for a concurrency permit before spawning (backpressure on the box).
  await acquireSlot();
  return new Promise((resolve) => {
    const env = buildClaudeEnv(cred);

    const args = [
      '-p',
      '--output-format', 'json',
      '--model', model,
      '--max-turns', '12',
      '--permission-mode', 'bypassPermissions',
      '--disallowedTools', 'Bash,Read,Edit,Write,Glob,Grep,WebFetch,WebSearch,Task,TodoWrite,NotebookEdit',
      '--append-system-prompt', systemPrompt,
    ];

    let child;
    try {
      child = spawn('claude', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      console.error('[claude-cli] spawn failed:', (e as Error).message);
      releaseSlot();
      resolve(null);
      return;
    }

    let out = '';
    let err = '';
    let done = false;
    const finish = (r: CliResult | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      releaseSlot();
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      console.error('[claude-cli] timed out');
      finish(null);
    }, opts?.timeoutMs ?? 280_000);

    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      console.error('[claude-cli] process error:', e.message);
      finish(null);
    });
    child.on('close', (code) => {
      let j: {
        is_error?: boolean;
        subtype?: string;
        api_error_status?: unknown;
        result?: string;
        usage?: { input_tokens?: number; output_tokens?: number };
        total_cost_usd?: number;
      };
      try {
        j = JSON.parse(out);
      } catch {
        console.error(`[claude-cli] non-JSON output (exit ${code}): ${redactSecrets((out || err).slice(0, 200))}`);
        finish(null);
        return;
      }
      if (j.is_error || j.subtype !== 'success' || typeof j.result !== 'string') {
        console.error(`[claude-cli] not success: is_error=${j.is_error} subtype=${j.subtype} api_error=${JSON.stringify(j.api_error_status)} result=${JSON.stringify(j.result ?? '').slice(0, 160)}`);
        finish(null);
        return;
      }
      finish({
        text: j.result,
        ...(j.usage ? { usage: { inputTokens: j.usage.input_tokens ?? 0, outputTokens: j.usage.output_tokens ?? 0 } } : {}),
        ...(typeof j.total_cost_usd === 'number' ? { costUsd: j.total_cost_usd } : {}),
      });
    });

    child.stdin.on('error', () => { /* ignore EPIPE if the child died early */ });
    child.stdin.write(userPrompt);
    child.stdin.end();
  });
}
