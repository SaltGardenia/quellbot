/**
 * Run the OpenAI Codex CLI headless (`codex exec`) for the control plane's
 * generation tasks (PR review, CI triage, mention replies). This is the codex
 * "lane", the peer of claude-cli's runClaude, and shares its exact call shape so
 * the review/CI/reply paths do not care which lane they run on.
 *
 * The credential never touches a shared path: each call gets a throwaway
 * CODEX_HOME, authenticates into it (`codex login --with-api-key` /
 * `--with-access-token`), runs, and the dir is deleted afterwards. The prompt is
 * passed over stdin; a read-only sandbox and --ignore-user-config keep the run
 * from touching the host or inheriting the operator's local codex config.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSlot, releaseSlot } from './cli-limit.ts';
import { pickSafeEnv } from './cli-env.ts';
import { redactString as redactSecrets } from './redact.ts';
import type { EngineCred, EngineResult as CliResult } from './engine-types.ts';

export type CodexCred = EngineCred;

/**
 * Reasoning efforts codex accepts, newest tiers last. Verified against the Codex
 * models doc + CLI v0.149.0 (Aug 2026); 'extra_high'/'extra-high' are aliases of
 * xhigh. The top tiers are model-dependent (the GPT-5.6 family advertises all of
 * them) and an unsupported level is coerced to the nearest supported one.
 *
 * Single source of truth: lane.ts re-exposes this for the UI, so a new tier is
 * added in one place and never silently downgraded to medium below.
 */
/**
 * Codex features that must be OFF for a headless, prompt-only run.
 *
 * `codex features list` shows ~36 surfaces ON by default. Two classes break a
 * non-interactive run outright:
 *
 *  - ELICITATION (`auth_elicitation`, `tool_call_mcp_elicitation`,
 *    `guardian_approval`): these ask a human for input. `codex exec` has nobody
 *    to answer, so the run simply waits. This is what stalled reviews: the
 *    session log recorded task_started and the user message, then nothing, for
 *    as long as we let it sit.
 *  - REACHING OUTSIDE THE RUN (browser/computer control, plugins, hooks, apps,
 *    subagent fan-out): pointless for reviewing a diff we already put in the
 *    prompt, and each is a way to hang or to escape a prompt-only task.
 *
 * Tool surfaces go too: these prompts are self-contained, so the model needs no
 * shell and no filesystem. It is the codex-side equivalent of the claude lane's
 * --disallowedTools, which is why that lane never had this problem.
 *
 * Unknown keys are ignored by codex, so this list is safe across CLI bumps.
 * Re-check it on every bump with `codex features list`: a NEW on-by-default
 * interactive surface would reintroduce exactly this hang.
 */
export const CODEX_DISABLED_FEATURES = [
  // asks a human something; nobody is listening in exec mode
  'auth_elicitation', 'tool_call_mcp_elicitation', 'guardian_approval',
  // browser / desktop control
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access',
  'computer_use', 'in_app_browser',
  // third-party code in the agent process
  'plugins', 'remote_plugin', 'plugin_sharing', 'skill_mcp_dependency_install',
  // repo-sourced lifecycle commands, connectors, ungated fan-out
  'hooks', 'apps', 'multi_agent', 'multi_agent_v2',
  // tool surfaces: a self-contained prompt needs none of them
  'shell_tool', 'unified_exec', 'shell_snapshot',
] as const;

/** The repeatable --disable flags for the list above. */
export function codexDisableFlags(): string[] {
  return CODEX_DISABLED_FEATURES.flatMap((f) => ['--disable', f]);
}

export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/**
 * Time budget per effort tier. A single cap is wrong for codex: the effort knob
 * exists precisely to let a run think longer, so a fixed limit would kill the
 * runs the user deliberately asked to be thorough, mid-thought, wasting the
 * whole call.
 *
 * low/medium are bounded because they are meant to be quick. high and above are
 * unbounded by effort; only the absolute backstop below applies, so a genuinely
 * wedged process still cannot hang a slot forever.
 */
export function codexTimeoutMs(effort?: string): number {
  switch (effort) {
    case 'low': return 3 * 60_000;
    case 'medium': return 10 * 60_000;
    default: return CODEX_MAX_TIMEOUT_MS; // high | xhigh | max | ultra
  }
}

/** Backstop for the unbounded tiers: not a thinking limit, a hang guard. */
export const CODEX_MAX_TIMEOUT_MS = 60 * 60_000;

/** The default budget when no effort is known (medium's). */
export const CODEX_TIMEOUT_MS = 600_000;
const EFFORTS: readonly string[] = CODEX_EFFORTS;

/**
 * Per-call environment: a strict allowlist of safe system vars (never the
 * control plane's secrets, see cli-env.ts), plus the tenant's auth confined to
 * a private CODEX_HOME. Any platform OpenAI vars are dropped by construction.
 */
export function buildCodexEnv(codexHome: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = pickSafeEnv(base);
  env['CODEX_HOME'] = codexHome; // auth + state live here only
  env['CI'] = '1';
  return env;
}

/** Strip em dashes (codex likes them; the project style forbids them) without breaking JSON strings. */
function stripEmDash(s: string): string {
  return s.replace(/—/g, ', ').replace(/–/g, '-');
}

/**
 * Authenticate a throwaway CODEX_HOME with the tenant credential.
 *
 * ChatGPT (subscription) auth is NOT `codex login --with-access-token`: that
 * flag wants an "agent identity JWT", not a ChatGPT session token, and rejects
 * one with "invalid agent identity JWT format". The supported headless path is
 * the auth.json that `codex login` writes on the user's own machine
 * (~/.codex/auth.json), so we write that file into CODEX_HOME directly.
 * API keys still use `codex login --with-api-key` (stdin).
 */
/**
 * Where a run's throwaway CODEX_HOME lives.
 *
 * NOT the system temp dir. Codex refuses to install its helper binaries under a
 * temporary directory and only warns ("Refusing to create helper binaries under
 * temporary dir"), continuing in a degraded state, which is how a run ends up
 * authenticated but never returning. Prior art agrees: pullfrog puts its codex
 * home under /var/lib for exactly this reason.
 *
 * Overridable via CODEX_HOME_ROOT, and it falls back to the temp dir only if
 * the preferred root cannot be created, since a degraded run still beats no run.
 */
async function makeCodexHome(): Promise<string> {
  const preferred = process.env['CODEX_HOME_ROOT'] || '/var/lib/quellbot/codex';
  try {
    await mkdir(preferred, { recursive: true });
    return await mkdtemp(join(preferred, 'run-'));
  } catch (e) {
    console.warn(`[codex-cli] could not use ${preferred} (${(e as Error).message}); falling back to the temp dir, where codex runs degraded`);
    return mkdtemp(join(tmpdir(), 'qb-codex-'));
  }
}

export async function codexLogin(codexHome: string, cred: CodexCred): Promise<boolean> {
  if (cred.kind === 'chatgpt_token') {
    const authJson = normalizeCodexAuthJson(cred.secret);
    if (!authJson) {
      console.error('[codex-cli] chatgpt credential is not a usable auth.json (expected the contents of ~/.codex/auth.json)');
      return false;
    }
    try {
      await writeFile(join(codexHome, 'auth.json'), authJson, { mode: 0o600 });
      return true;
    } catch (e) {
      console.error('[codex-cli] could not write auth.json:', (e as Error).message);
      return false;
    }
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('codex', ['login', '--with-api-key'], { env: buildCodexEnv(codexHome), stdio: ['pipe', 'ignore', 'pipe'] });
    } catch { resolve(false); return; }
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    child.on('error', () => resolve(false));
    child.on('close', (code) => {
      // Surface WHY (redacted) instead of a blind "bad credential?".
      if (code !== 0 && err.trim()) console.error(`[codex-cli] login failed: ${redactSecrets(err).slice(0, 300)}`);
      resolve(code === 0);
    });
    child.stdin.on('error', () => { /* ignore EPIPE */ });
    child.stdin.write(cred.secret);
    child.stdin.end();
  });
}

/**
 * Accept what a user can realistically paste for ChatGPT auth and return the
 * auth.json body codex expects, or null if it can't be used:
 *  - the full contents of ~/.codex/auth.json (the documented path), or
 *  - a bare tokens object ({id_token, access_token, account_id, ...}), wrapped.
 *
 * The CLI hard-requires the full token set (`id_token`, parsed as a JWT, plus
 * `access_token` and `refresh_token`) and errors with "missing field ..." /
 * "Invalid input length" otherwise, so we require all three here and fail with
 * guidance rather than writing a file codex will reject at run time.
 */
export const CODEX_TOKEN_FIELDS = ['id_token', 'access_token', 'refresh_token'] as const;

export function normalizeCodexAuthJson(secret: string): string | null {
  const raw = secret.trim();
  if (!raw.startsWith('{')) return null; // a bare token string is not enough
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  const isTokens = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && CODEX_TOKEN_FIELDS.every((f) => typeof (v as Record<string, unknown>)[f] === 'string');
  if (isTokens(parsed['tokens'])) return JSON.stringify({ OPENAI_API_KEY: null, last_refresh: new Date().toISOString(), ...parsed });
  if (isTokens(parsed)) return JSON.stringify({ OPENAI_API_KEY: null, tokens: parsed, last_refresh: new Date().toISOString() });
  return null;
}

/**
 * Invoke `codex exec` with a system + user prompt and return the model's final
 * message. Same signature as runClaude (effort comes via opts) so it is a drop-in
 * lane runner. Returns null on any failure (logged).
 */
export async function runCodex(
  cred: CodexCred,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  opts?: { timeoutMs?: number; effort?: string },
): Promise<CliResult | null> {
  await acquireSlot();
  let dir: string | null = null;
  try {
    dir = await makeCodexHome();
    if (!(await codexLogin(dir, cred))) {
      console.error('[codex-cli] login failed (bad credential?)');
      return null;
    }
    const out = join(dir, 'last.txt');
    const effort = opts?.effort && (EFFORTS as readonly string[]).includes(opts.effort) ? opts.effort : 'medium';
    // Run in an EMPTY directory. `codex exec` is an agent loop, not a single
    // completion, and read-only still lets it read: inheriting the control
    // plane's cwd pointed it at /app, so a one-line diff turned into the model
    // exploring our whole source tree and node_modules, taking tens of minutes
    // and often never converging. These prompts are self-contained (the diff is
    // in the text), so there is nothing it should need from disk. The claude
    // lane gets the same guarantee via --disallowedTools.
    const workdir = join(dir, 'empty');
    await mkdir(workdir, { recursive: true });
    const args = [
      'exec',
      '--ignore-user-config',
      '-s', 'read-only',
      '--skip-git-repo-check',
      '-C', workdir,
      ...codexDisableFlags(),
      '-c', `model_reasoning_effort=${effort}`,
      '-o', out,
    ];
    if (model && model.trim()) args.push('-m', model.trim()); // else codex's own default
    args.push('-'); // prompt on stdin
    const env = buildCodexEnv(dir);
    const prompt = `${systemPrompt}\n\n${userPrompt}`;

    let timedOut = false;
    const text = await new Promise<string | null>((resolve) => {
      let child;
      try {
        child = spawn('codex', args, { env, cwd: workdir, stdio: ['pipe', 'ignore', 'pipe'] });
      } catch (e) {
        console.error('[codex-cli] spawn failed:', (e as Error).message);
        resolve(null);
        return;
      }
      let err = '';
      let done = false;
      const finish = (r: string | null): void => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        console.error(`[codex-cli] timed out after ${Math.round((opts?.timeoutMs ?? codexTimeoutMs(effort)) / 1000)}s (model ${model || 'codex default'}, effort ${effort})`);
        timedOut = true;
        finish(null);
      }, opts?.timeoutMs ?? codexTimeoutMs(effort));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => { console.error('[codex-cli] process error:', e.message); finish(null); });
      child.on('close', () => {
        readFile(out, 'utf8')
          .then((t) => finish(t.trim() || null))
          .catch(() => { console.error(`[codex-cli] no output: ${err.slice(0, 160)}`); finish(null); });
      });
      child.stdin.on('error', () => { /* ignore EPIPE */ });
      child.stdin.write(prompt);
      child.stdin.end();
    });

    if (!text && timedOut) console.error('[codex-cli] tip: pin a faster codex model (gpt-5.6-luna) or lower the reasoning effort');
    return text ? { text: stripEmDash(text) } : null;
  } catch (e) {
    console.error('[codex-cli] failed:', (e as Error).message);
    return null;
  } finally {
    releaseSlot();
    if (dir) void rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
