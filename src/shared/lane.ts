/**
 * Model "lanes": a pluggable engine you enable by connecting its own account.
 * `claude` (Claude Code CLI) and `codex` (OpenAI Codex CLI) are peers with the
 * same call shape, so every generation path (review, CI triage, reply, and the
 * sandbox fix) runs on whichever lane the account or repo selects.
 */
import { runClaude } from './claude-cli.ts';
import { runCodex, CODEX_EFFORTS } from './codex-cli.ts';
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

/**
 * Reasoning-effort options for a lane. Claude has none, so an empty list hides
 * the control. The codex list is canonical in codex-cli.ts (CODEX_EFFORTS).
 */
export function laneEfforts(lane: LaneId): string[] {
  return lane === 'codex' ? [...CODEX_EFFORTS] : [];
}

export const DEFAULT_CODEX_EFFORT = 'medium';

/**
 * Model options a lane offers before any live catalog is merged in.
 *
 * Claude returns [] because its full catalog is fetched live from Anthropic.
 * Codex returns a CURATED list, because a ChatGPT-subscription token cannot list
 * the platform catalog (only an API key can), so a subscription account would
 * otherwise see nothing but "auto". The dashboard appends the live OpenAI
 * catalog on top of this for API-key accounts.
 *
 * CURATION RULE: only currently-supported Codex models, newest first, with
 * retiring/deprecated ids removed. Reviewed 2026-08-23 against the Codex models
 * doc + `codex` v0.149.0 (whose own default reports as gpt-5.6-sol):
 *   - gpt-5.6-sol/terra/luna: current GPT-5.6 family (flagship / balanced / fast)
 *   - gpt-5.5: previous-generation frontier, still supported
 *   - EXCLUDED: gpt-5.4 + gpt-5.4-mini (retire from Codex 2026-08-31),
 *     gpt-5.2 and gpt-5.3-codex (already deprecated on ChatGPT sign-in)
 * An empty id means "let codex pick", which always tracks the CLI's own default.
 */
export function laneStaticModels(lane: LaneId): Array<{ id: string; name: string }> {
  return lane === 'codex'
    ? [
        { id: '', name: 'Codex default (auto)' },
        { id: 'gpt-5.6-sol', name: 'gpt-5.6-sol · flagship' },
        { id: 'gpt-5.6-terra', name: 'gpt-5.6-terra · balanced' },
        { id: 'gpt-5.6-luna', name: 'gpt-5.6-luna · fast, low cost' },
        { id: 'gpt-5.5', name: 'gpt-5.5 · previous generation' },
      ]
    : [];
}
