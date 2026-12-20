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

/** The Claude model behind each tier name that config uses. */
export const TIER_MODELS: Readonly<Record<ModelTier, string>> = {
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
};

/** The small Claude model the credential check pings with one token. */
export const CLAUDE_PING_MODEL = 'claude-haiku-5-5';

/**
 * Claude models offered when the live Anthropic list cannot be fetched: the
 * current ones, then the generation before them.
 */
const CLAUDE_MODELS: readonly CatalogModel[] = [
  { id: TIER_MODELS.opus, name: 'Claude Opus 5.5' },
  { id: TIER_MODELS.sonnet, name: 'Claude Sonnet 5.5' },
  { id: CLAUDE_PING_MODEL, name: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
  { id: 'claude-opus-5', name: 'Claude Opus 5' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
];

/** Price per million tokens, in US cents. A fraction is fine: 12.5 is $0.125. */
export interface ModelPrice {
  inputPerMTokCents: number;
  outputPerMTokCents: number;
  cacheReadPerMTokCents: number;
  /** The 5 minute cache write rate. */
  cacheWritePerMTokCents: number;
  /** The rate once a prompt is longer than this many tokens, for a model that charges more for long ones. */
  longPrompt?: { overTokens: number; price: ModelPrice };
}

const price = (input: number, output: number, cacheRead: number, cacheWrite: number): ModelPrice => ({
  inputPerMTokCents: input,
  outputPerMTokCents: output,
  cacheReadPerMTokCents: cacheRead,
  cacheWritePerMTokCents: cacheWrite,
});

/**
 * Anthropic's list prices, from platform.claude.com/docs/en/about-claude/pricing
 * (checked 2026-12-20). Wider than the list above: a model saved before it left
 * the pickers still runs, so it stays priced. Ids are without a date suffix.
 */
export const CLAUDE_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': price(800, 4000, 20, 1000),
  'claude-fable-5-1': price(1000, 5000, 25, 1250),
  'claude-fable-5': price(1000, 5000, 100, 1250),
  'claude-opus-5-5': price(400, 2000, 20, 500),
  'claude-opus-5': price(500, 2500, 50, 625),
  'claude-opus-4-8': price(500, 2500, 50, 625),
  'claude-opus-4-7': price(500, 2500, 50, 625),
  'claude-opus-4-6': price(500, 2500, 50, 625),
  'claude-opus-4-5': price(500, 2500, 50, 625),
  'claude-sonnet-5-5': price(200, 1000, 10, 250),
  'claude-sonnet-5': price(200, 1000, 20, 250),
  'claude-sonnet-4-6': price(300, 1500, 30, 375),
  'claude-sonnet-4-5': price(300, 1500, 30, 375),
  'claude-haiku-5-5': { ...price(10, 50, 1, 12.5), longPrompt: { overTokens: 100_000, price: price(50, 250, 5, 62.5) } },
  'claude-haiku-4-5': price(100, 500, 10, 125),
};

/**
 * Codex models, largest first: the ones OpenAI's Codex docs recommend
 * (developers.openai.com/codex/models, checked 2026-12-20). This list is
 * curated rather than fetched because a ChatGPT subscription cannot list
 * OpenAI's catalog (only an API key can). The empty id means "let Codex pick",
 * which follows the CLI's own default.
 */
const CODEX_MODELS: readonly CatalogModel[] = [
  { id: '', name: 'Codex default (auto)' },
  { id: 'gpt-6.3-astra', name: 'gpt-6.3-astra · hardest work, not on every plan' },
  { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol · everyday coding' },
  { id: 'gpt-6.1-terra', name: 'gpt-6.1-terra · fast, efficient' },
  { id: 'gpt-6-luna', name: 'gpt-6-luna · small, repeatable tasks' },
];

/**
 * Reasoning efforts Codex accepts, lowest first. The top levels depend on the
 * model; Codex moves an unsupported level to the nearest one it supports.
 * Claude has no effort setting.
 */
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** The built-in Claude tier, used when `DEFAULT_MODEL_TIER` does not name one. */
const DEFAULT_TIER: ModelTier = 'opus';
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

/** The tier a `DEFAULT_MODEL_TIER` value names; the built-in one when it is unset or unknown. */
export function tierFrom(value: string | undefined): ModelTier {
  // Settings are checked without regard to case, so `Sonnet` has to mean sonnet here too.
  const v = value?.trim().toLowerCase();
  return v === 'sonnet' || v === 'opus' ? v : DEFAULT_TIER;
}

/** Read the model defaults from an environment. Unknown values read as unset. */
export function modelDefaultsFrom(env: Env): ModelDefaults {
  const effort = env['DEFAULT_EFFORT_CODEX']?.trim();
  return {
    tier: tierFrom(env['DEFAULT_MODEL_TIER']),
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
  codex: 'an OpenAI model id such as gpt-6.2-sol',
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

/** The deployment's Claude tier: `DEFAULT_MODEL_TIER`, otherwise opus. */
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

/** A model's display name: from `live` when that list has it, then the catalog, otherwise its id. */
export function modelName(lane: CatalogLane, id: string, live: readonly CatalogModel[] = []): string {
  return [...live, ...knownModels(lane)].find((m) => m.id === id)?.name ?? id;
}

/** The deployment's default Codex effort: `DEFAULT_EFFORT_CODEX`, otherwise medium. */
export function defaultEffort(d: ModelDefaults = configured): string {
  return d.effort;
}
