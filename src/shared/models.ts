/**
 * Live Claude model catalog. Fetched from Anthropic's /v1/models with the
 * deployment credential and cached in-memory (TTL), so new models appear
 * automatically without a code change. Falls back to a small built-in list
 * only when the API can't be reached (e.g. no credential yet).
 */
const ANTHROPIC = 'https://api.anthropic.com';
const TTL_MS = 6 * 60 * 60 * 1000;

export interface ModelInfo {
  id: string;
  name: string;
}

// Last-resort list if the API is unreachable. Kept minimal and current; the
// live fetch supersedes it whenever a credential is available.
const FALLBACK: ModelInfo[] = [
  { id: 'claude-opus-5', name: 'Claude Opus 5' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
];

let cache: { at: number; models: ModelInfo[] } | null = null;

export interface ModelCredential {
  kind: 'claude_oauth_token' | 'anthropic_api_key';
  secret: string;
}

/** The cached catalog, refreshing from the API when stale. Never throws. */
export async function listModels(cred?: ModelCredential): Promise<ModelInfo[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.models;
  const models = await fetchModels(cred);
  if (models.length) cache = { at: Date.now(), models };
  return models.length ? models : (cache?.models ?? FALLBACK);
}

async function fetchModels(cred?: ModelCredential): Promise<ModelInfo[]> {
  if (!cred?.secret) return cache?.models ?? FALLBACK;
  try {
    const headers: Record<string, string> =
      cred.kind === 'anthropic_api_key'
        ? { 'x-api-key': cred.secret, 'anthropic-version': '2023-06-01' }
        : { authorization: `Bearer ${cred.secret}`, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20' };
    const res = await fetch(`${ANTHROPIC}/v1/models?limit=100`, { headers });
    if (!res.ok) return cache?.models ?? FALLBACK;
    const body = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
    const models = (body.data ?? [])
      .filter((m) => typeof m.id === 'string' && m.id.startsWith('claude-'))
      .map((m) => ({ id: m.id as string, name: m.display_name || (m.id as string) }));
    return models.length ? models : (cache?.models ?? FALLBACK);
  } catch {
    return cache?.models ?? FALLBACK;
  }
}
