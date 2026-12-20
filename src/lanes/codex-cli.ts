/**
 * Facts about the OpenAI Codex CLI that the control plane needs without ever
 * running it: how long a run on each effort may take, the features the runner
 * turns off, and the shape of a ChatGPT auth.json. The CLI itself runs only
 * inside a runner (sandbox/entrypoint.sh).
 */

/**
 * Codex features that must be OFF for a headless, prompt-only run. The runner
 * passes each as `--disable` (sandbox/entrypoint.sh); a test keeps the two
 * lists in step.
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
 * Re-check it on every CLI bump with `codex features list`. A NEW on-by-default
 * interactive surface would reintroduce exactly this hang, and codex refuses to
 * start on a name it does not know ("Unknown feature flag"), so a feature a
 * version dropped has to leave this list in the same change.
 */
export const CODEX_DISABLED_FEATURES = [
  // asks a human something; nobody is listening in exec mode
  'auth_elicitation',
  'tool_call_mcp_elicitation',
  'guardian_approval',
  // browser / desktop control
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'in_app_browser',
  // third-party code in the agent process
  'plugins',
  'remote_plugin',
  'plugin_sharing',
  'skill_mcp_dependency_install',
  // repo-sourced lifecycle commands, connectors, ungated fan-out
  'hooks',
  'apps',
  'multi_agent',
  'multi_agent_v2',
  // waits on a timer inside a run that is billed by the minute
  'sleep_tool',
  // tool surfaces: a self-contained prompt needs none of them
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
] as const;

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
    case 'low':
      return 3 * 60_000;
    case 'medium':
      return 10 * 60_000;
    default:
      return CODEX_MAX_TIMEOUT_MS; // high | xhigh | max | ultra
  }
}

/** Backstop for the unbounded tiers: not a thinking limit, a hang guard. */
export const CODEX_MAX_TIMEOUT_MS = 60 * 60_000;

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
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const isTokens = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && CODEX_TOKEN_FIELDS.every((f) => typeof (v as Record<string, unknown>)[f] === 'string');
  if (isTokens(parsed['tokens'])) return JSON.stringify({ OPENAI_API_KEY: null, last_refresh: new Date().toISOString(), ...parsed });
  if (isTokens(parsed)) return JSON.stringify({ OPENAI_API_KEY: null, tokens: parsed, last_refresh: new Date().toISOString() });
  return null;
}
