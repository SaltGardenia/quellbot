/**
 * Model "lanes": a pluggable engine you enable by connecting its own account.
 * `claude` (Claude Code CLI) and `codex` (OpenAI Codex CLI) are peers with the
 * same call shape, so every generation path (review, CI triage, reply, and the
 * sandbox fix) runs on whichever lane the account or repo selects.
 */
import { runClaude } from './claude-cli.ts';
import { runCodex } from './codex-cli.ts';
import { defaultEffort, effortLevels, knownModels } from './model-catalog.ts';
import type { EngineRun } from './engine-types.ts';

export type LaneId = 'claude' | 'codex';
export const LANES: LaneId[] = ['claude', 'codex'];
export const DEFAULT_LANE: LaneId = 'claude';

export function isLane(v: unknown): v is LaneId {
  return v === 'claude' || v === 'codex';
}

export function laneLabel(lane: LaneId): string {
  return lane === 'codex' ? 'Codex (OpenAI)' : 'Claude (Anthropic)';
}

/** The runner for a lane. Both share EngineRun, so callers stay lane-agnostic. */
export function laneRunner(lane: LaneId): EngineRun {
  return lane === 'codex' ? runCodex : runClaude;
}

/**
 * Invariant 8: where a generation task (review, CI triage, reply) may run.
 *
 * Once compute has been relocated to user runners, a missing runner means the
 * feature is OFF for that account. It must NOT silently degrade to running the
 * model here: that would put the user's credential and the agent loop back on
 * the control plane, spend our CPU on their work, and make the promise in
 * README/SECURITY.md false. `in-process` exists only for local development,
 * which opts in by leaving the relocation off.
 */
export function computePlacement(hasRunner: boolean, relocationOn: boolean): 'runner' | 'in-process' | 'off' {
  if (hasRunner) return 'runner';
  return relocationOn ? 'off' : 'in-process';
}

/** Credential kinds a lane accepts, for the connect UI. First is the recommended default. */
export function laneCredentialKinds(lane: LaneId): Array<{ value: string; label: string; hint: string }> {
  return lane === 'codex'
    ? [
        { value: 'openai_api_key', label: 'OpenAI API key', hint: 'sk-... from platform.openai.com' },
        { value: 'chatgpt_token', label: 'ChatGPT subscription (auth.json)', hint: 'run `codex login`, then paste the contents of ~/.codex/auth.json' },
      ]
    : [
        { value: 'claude_oauth_token', label: 'Claude subscription', hint: 'sk-ant-oat01-... from claude setup-token' },
        { value: 'anthropic_api_key', label: 'Anthropic API key', hint: 'sk-ant-...' },
      ];
}

/** Whether a credential kind belongs to a lane (used to validate connect input). */
export function credKindForLane(lane: LaneId, kind: string): boolean {
  return laneCredentialKinds(lane).some((k) => k.value === kind);
}

/** Reasoning-effort options for a lane. Claude has none, so an empty list hides the control. */
export function laneEfforts(lane: LaneId): string[] {
  return effortLevels(lane);
}

/** The deployment's default Codex effort (medium unless DEFAULT_EFFORT_CODEX says otherwise). */
export const DEFAULT_CODEX_EFFORT = defaultEffort();

/**
 * Model options a lane offers before any live list is merged in, from the
 * model catalog. Claude returns [] because its full list is fetched live from
 * Anthropic. Codex returns the catalog's curated list, because a ChatGPT
 * subscription cannot list OpenAI's models (only an API key can); the console
 * appends the live OpenAI list on top for API-key accounts.
 */
export function laneStaticModels(lane: LaneId): Array<{ id: string; name: string }> {
  return lane === 'codex' ? knownModels('codex') : [];
}
