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
        { value: 'chatgpt_token', label: 'ChatGPT access token', hint: 'from codex login' },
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
 * Static model options for a lane. Claude returns [] because its list is fetched
 * live from Anthropic; codex has no easy list endpoint, so we offer a small
 * curated set plus "default" (let codex pick). An empty model id means default.
 */
export function laneStaticModels(lane: LaneId): Array<{ id: string; name: string }> {
  return lane === 'codex'
    ? [
        { id: '', name: 'Codex default' },
        { id: 'gpt-5-codex', name: 'gpt-5-codex' },
        { id: 'gpt-5', name: 'gpt-5' },
        { id: 'o4-mini', name: 'o4-mini' },
      ]
    : [];
}
