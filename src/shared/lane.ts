/**
 * Model "lanes": a pluggable engine you enable by connecting its own account.
 * `claude` (Claude Code CLI) and `codex` (OpenAI Codex CLI) are peers with the
 * same call shape, so every generation path (review, CI triage, reply, and the
 * sandbox fix) runs on whichever lane the account or repo selects.
 */
import { runClaude } from './claude-cli.ts';
import { runCodex } from './codex-cli.ts';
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
  return lane === 'codex' ? ['low', 'medium', 'high'] : [];
}

export const DEFAULT_CODEX_EFFORT = 'medium';

/**
 * The always-present model option for a lane. Both lists are fetched live from
 * the provider (Anthropic for claude, OpenAI for codex) and appended to this;
 * no model id is hardcoded. An empty id means "let the lane pick its default",
 * which is the only option a ChatGPT-subscription codex account needs (the
 * platform model catalog isn't listable with a subscription token).
 */
export function laneStaticModels(lane: LaneId): Array<{ id: string; name: string }> {
  return lane === 'codex' ? [{ id: '', name: 'Codex default (auto)' }] : [];
}
