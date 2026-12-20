/**
 * Live model lists. The Claude list comes from Anthropic's /v1/models with the
 * account's own credential, so new models appear without a code change. When it
 * cannot be loaded the model catalog's built-in list stands in, and the result
 * says so, so the console never passes the built-in list off as the live one.
 */
import { createHash } from 'node:crypto';
import { knownModels, type CatalogModel } from '../../lanes/model-catalog.ts';

const ANTHROPIC = 'https://api.anthropic.com';
const OPENAI = 'https://api.openai.com';
const TTL_MS = 6 * 60 * 60 * 1000;
/** The console waits on this call to draw a page, so it gives up quickly. */
const TIMEOUT_MS = 6_000;
/** Lists kept at once; the oldest goes first. */
const CACHE_MAX = 500;

export type ModelInfo = CatalogModel;

export interface ModelCredential {
  kind: 'claude_oauth_token' | 'anthropic_api_key';
  secret: string;
}

/** Why a credential gave no live list. */
export type ModelListProblem = { reason: 'rejected'; status: number } | { reason: 'unavailable' };

export interface ModelList {
  models: ModelInfo[];
  /** Whose credential listed them; `builtin` is the catalog's own list. */
  source: 'account' | 'deployment' | 'builtin';
  /** What went wrong with the account's credential, when it has one. */
  account?: ModelListProblem;
  /** What went wrong with the deployment's credential, when it was tried. */
  deployment?: ModelListProblem;
}

/** Whose list is wanted: the account, its own credential, and the deployment's to fall back on. */
export interface ModelListRequest {
  account: string;
  own?: ModelCredential | undefined;
  deployment?: ModelCredential | undefined;
}

/** The list to show when nothing could even be asked. */
export function builtinList(): ModelList {
  return { models: knownModels('claude'), source: 'builtin', account: { reason: 'unavailable' } };
}

/**
 * Live lists by account and credential. An account never reads a list another
 * account's request fetched, and a new credential never reads the old one's.
 */
const cache = new Map<string, { at: number; models: ModelInfo[] }>();

function cacheKey(account: string, cred: ModelCredential): string {
  return `${account.toLowerCase()}\n${createHash('sha256').update(`${cred.kind}\n${cred.secret}`).digest('hex')}`;
}

/**
 * The Claude models to offer an account, newest first: what its own credential
 * lists, else what the deployment's does, else the built-in list. Never throws.
 */
export async function listModels(req: ModelListRequest): Promise<ModelList> {
  const problems: Pick<ModelList, 'account' | 'deployment'> = {};
  for (const source of ['account', 'deployment'] as const) {
    const cred = source === 'account' ? req.own : req.deployment;
    if (!cred?.secret) continue;
    const r = await liveModels(req.account, cred);
    if (Array.isArray(r)) return { models: r, source, ...problems };
    problems[source] = r;
  }
  return { models: knownModels('claude'), source: 'builtin', ...problems };
}

async function liveModels(account: string, cred: ModelCredential): Promise<ModelInfo[] | ModelListProblem> {
  const key = cacheKey(account, cred);
  const kept = cache.get(key);
  if (kept && Date.now() - kept.at < TTL_MS) return kept.models;
  const r = await fetchModels(cred);
  if (Array.isArray(r)) {
    cache.delete(key);
    cache.set(key, { at: Date.now(), models: r });
    const oldest = cache.keys().next().value;
    if (cache.size > CACHE_MAX && oldest !== undefined) cache.delete(oldest);
    return r;
  }
  // An old list still beats none while Anthropic is away, but not once the
  // credential it was fetched with has been refused.
  if (r.reason === 'rejected') cache.delete(key);
  return r.reason === 'unavailable' && kept ? kept.models : r;
}

async function fetchModels(cred: ModelCredential): Promise<ModelInfo[] | ModelListProblem> {
  try {
    const headers: Record<string, string> =
      cred.kind === 'anthropic_api_key'
        ? { 'x-api-key': cred.secret, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${cred.secret}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' };
    const res = await fetch(`${ANTHROPIC}/v1/models?limit=100`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 401 || res.status === 403) return { reason: 'rejected', status: res.status };
    if (!res.ok) return { reason: 'unavailable' };
    const body = (await res.json()) as { data?: Array<{ id?: string; display_name?: string; created_at?: string }> };
    const released = (m: { created_at?: string }): number => Date.parse(m.created_at ?? '') || 0;
    const models = (body.data ?? [])
      .filter((m) => typeof m.id === 'string' && m.id.startsWith('claude-'))
      .sort((a, b) => released(b) - released(a))
      .map((m) => ({ id: m.id as string, name: m.display_name || (m.id as string) }));
    return models.length ? models : { reason: 'unavailable' };
  } catch {
    return { reason: 'unavailable' };
  }
}

// --- Codex (OpenAI) lane: live model catalog, no hardcoded ids. ---

export interface CodexModelCredential {
  kind: 'openai_api_key' | 'chatgpt_token';
  secret: string;
}

// Exclude non-chat modalities by capability, not by naming specific ids, so the
// list never goes stale as OpenAI ships new models. A ChatGPT subscription token
// cannot list the platform catalog at all (that needs a platform API key), so
// those accounts just use "Codex default" and codex picks the current model.
const CODEX_EXCLUDE =
  /embedding|whisper|tts|dall-?e|moderation|audio|image|realtime|transcribe|davinci|babbage|ada|curie|-instruct|guardrail|omni-moderation|text-|computer-use/i;

/**
 * The live OpenAI model list for the codex dropdown (empty for ChatGPT tokens
 * and on any failure). Never throws. Not cached: the list is per-account (each
 * OpenAI org exposes different models, incl. fine-tunes) so a shared cache would
 * leak one account's models to another, and it's only read on the connections
 * page, which is not a hot path.
 */
export async function listCodexModels(cred?: CodexModelCredential): Promise<ModelInfo[]> {
  // Only a platform API key can enumerate /v1/models; a ChatGPT access token
  // authenticates the codex CLI against a different backend and 401s here.
  if (!cred?.secret || cred.kind !== 'openai_api_key') return [];
  try {
    const res = await fetch(`${OPENAI}/v1/models`, { headers: { Authorization: `Bearer ${cred.secret}` } });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return (body.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === 'string' && !CODEX_EXCLUDE.test(id))
      .sort()
      .map((id) => ({ id, name: id }));
  } catch {
    return [];
  }
}
