/**
 * The model catalog: the one place quellbot names model ids.
 *
 * Every lane's known models, the Claude tier ids, the Codex effort levels and
 * the defaults live here, and nowhere else in the code. Everything that needs
 * a model id (config tiers, the cost table, the console's pickers, the
 * credential check, the run path) reads it from this module.
 *
 * Which model a run uses, first match wins:
 *   1. the repository's own setting in the console,
 *   2. the account default in the console,
 *   3. the deployment default from the environment (see {@link defaultModel}),
 *   4. the built-in default below.
 *
 * The lists here are a starting point, not a limit. The Claude picker is
 * fetched live from Anthropic when a credential is connected
 * (adapters/providers/models.ts), and an OpenAI API key adds its live catalog
 * to the Codex picker.
 */

export type CatalogLane = 'claude' | 'codex';
export type ModelTier = 'sonnet' | 'opus';

export interface CatalogModel {
  id: string;
  name: string;
}

/** The Claude model behind each tier name that config and prices use. */
export const TIER_MODELS: Readonly<Record<ModelTier, string>> = {
  sonnet: 'claude-sonnet-5',
  opus: 'claude-opus-5',
};

/** The small Claude model the credential check pings with one token. */
export const CLAUDE_PING_MODEL = 'claude-haiku-4-5-20251001';

/** Claude models offered when the live Anthropic list cannot be fetched. */
const CLAUDE_MODELS: readonly CatalogModel[] = [
  { id: TIER_MODELS.opus, name: 'Claude Opus 5' },
  { id: TIER_MODELS.sonnet, name: 'Claude Sonnet 5' },
  { id: CLAUDE_PING_MODEL, name: 'Claude Haiku 4.5' },
];

/**
 * Codex models, newest first. This list is curated rather than fetched because
 * a ChatGPT subscription cannot list OpenAI's catalog (only an API key can).
 * The empty id means "let Codex pick", which follows the CLI's own default.
 */
const CODEX_MODELS: readonly CatalogModel[] = [
  { id: '', name: 'Codex default (auto)' },
  { id: 'gpt-5.6-sol', name: 'gpt-5.6-sol · flagship' },
  { id: 'gpt-5.6-terra', name: 'gpt-5.6-terra · balanced' },
  { id: 'gpt-5.6-luna', name: 'gpt-5.6-luna · fast, low cost' },
  { id: 'gpt-5.5', name: 'gpt-5.5 · previous generation' },
];

/**
 * Reasoning efforts Codex accepts, lowest first. The top levels depend on the
 * model; Codex moves an unsupported level to the nearest one it supports.
 * Claude has no effort setting.
 */
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

const DEFAULT_TIER: ModelTier = 'sonnet';
const DEFAULT_CODEX_EFFORT = 'medium';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The deployment's model defaults, read from the environment once at boot
 * (`modelDefaultsFrom`) and handed over with `configureModelDefaults`.
 */
export interface ModelDefaults {
  tier: ModelTier;
  /** An exact Claude model id, or '' for the tier's. */
  claude: string;
  /** The Codex model, or '' to let Codex pick. */
  codex: string;
  effort: string;
}

/** Read the model defaults from an environment. Unknown values read as unset. */
export function modelDefaultsFrom(env: Env): ModelDefaults {
  const effort = env['DEFAULT_EFFORT_CODEX']?.trim();
  return {
    tier: env['DEFAULT_MODEL_TIER']?.trim() === 'opus' ? 'opus' : DEFAULT_TIER,
    claude: env['DEFAULT_MODEL']?.trim() || '',
    codex: env['DEFAULT_MODEL_CODEX']?.trim() || '',
    effort: isCodexEffort(effort) ? effort : DEFAULT_CODEX_EFFORT,
  };
}

let configured: ModelDefaults = modelDefaultsFrom({});

/** Set the deployment's model defaults; the composition root calls this once at boot. */
export function configureModelDefaults(d: ModelDefaults): void {
  configured = { ...d };
}

/** The Claude model id for a tier. */
export function modelForTier(tier: ModelTier): string {
  return TIER_MODELS[tier];
}

/** Known models for a lane: the fallback Claude list, or the curated Codex list. */
export function knownModels(lane: CatalogLane): CatalogModel[] {
  return (lane === 'codex' ? CODEX_MODELS : CLAUDE_MODELS).map((m) => ({ ...m }));
}

/** Effort levels a lane accepts; empty for Claude, which has none. */
export function effortLevels(lane: CatalogLane): string[] {
  return lane === 'codex' ? [...CODEX_EFFORTS] : [];
}

/** Whether a value is an effort level Codex accepts. */
export function isCodexEffort(v: unknown): v is string {
  return typeof v === 'string' && (CODEX_EFFORTS as readonly string[]).includes(v);
}

/**
 * What a model id the catalog does not name must look like to be saved.
 *
 * The lists above are a starting point, so a newer id has to be accepted
 * without a release. But a saved id is handed to the lane CLI as an argument
 * and printed in the console, so it is held to a strict shape rather than
 * taken as free text: letters, digits, dots and hyphens (plus colons and
 * underscores for OpenAI's fine-tuned ids), never starting with a hyphen,
 * never a space, a quote or an angle bracket. A Claude id also has to be one:
 * the Anthropic catalog names every model `claude-...`.
 */
const CUSTOM_MODEL_IDS: Readonly<Record<CatalogLane, RegExp>> = {
  claude: /^claude-[a-z0-9][a-z0-9.-]{0,90}$/,
  codex: /^[a-z0-9][a-z0-9._:-]{0,99}$/i,
};

/** What a lane's model ids look like, for the message that refuses one. */
const MODEL_ID_EXAMPLE: Readonly<Record<CatalogLane, string>> = {
  claude: `a Claude model id such as ${TIER_MODELS.sonnet}`,
  codex: 'an OpenAI model id such as gpt-5.6-terra',
};

/** Whether a model id may be saved for a lane: one the catalog names, or a custom id of the right shape. */
export function isAllowedModelId(lane: CatalogLane, id: string): boolean {
  return knownModels(lane).some((m) => m.id === id) || CUSTOM_MODEL_IDS[lane].test(id);
}

/**
 * Why a model id cannot be saved for a lane, or null when it can. A blank id
 * means "inherit the default" and is always allowed.
 */
export function modelIdProblem(lane: CatalogLane, id: string): string | null {
  if (!id || isAllowedModelId(lane, id)) return null;
  const name = lane === 'codex' ? 'Codex' : 'Claude';
  return `That ${name} model was not saved: pick one from the list, or use ${MODEL_ID_EXAMPLE[lane]} (letters, digits, dots and hyphens).`;
}

/** Why a Codex effort cannot be saved, or null when it can. A blank effort means "inherit". */
export function effortProblem(effort: string): string | null {
  if (!effort || isCodexEffort(effort)) return null;
  return `That Codex effort was not saved: use one of ${CODEX_EFFORTS.join(', ')}.`;
}

/** The deployment's Claude tier: `DEFAULT_MODEL_TIER=opus`, otherwise sonnet. */
export function defaultTier(d: ModelDefaults = configured): ModelTier {
  return d.tier;
}

/**
 * The deployment's default model for a lane, used when neither the repository
 * nor the account picked one.
 *  - claude: `DEFAULT_MODEL` (an exact id), else the id for `DEFAULT_MODEL_TIER`.
 *  - codex: `DEFAULT_MODEL_CODEX`, else '' so Codex picks its own default.
 */
export function defaultModel(lane: CatalogLane, d: ModelDefaults = configured): string {
  if (lane === 'codex') return d.codex;
  return d.claude || modelForTier(d.tier);
}

/** The deployment's default Codex effort: `DEFAULT_EFFORT_CODEX`, otherwise medium. */
export function defaultEffort(d: ModelDefaults = configured): string {
  return d.effort;
}
