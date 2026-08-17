/**
 * The model gateway (R14, Constitution III + V), made real.
 *
 * The agent (a `claude` CLI pointed at ANTHROPIC_BASE_URL=<this>) sends its
 * Messages API calls here with a per-run bearer token. The gateway:
 *   1. validates the run token and checks the budget,
 *   2. swaps the bearer token for the deployment's real credential (OAuth
 *      subscription token or API key) — the real credential never reaches the
 *      sandbox,
 *   3. forwards the request verbatim to api.anthropic.com (so the CLI's own
 *      Claude Code identity headers satisfy OAuth validation),
 *   4. streams the response back while metering real token usage, and debits
 *      the run's budget atomically.
 *
 * `extractUsage` is pure and unit-tested; the HTTP handler wires it up.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CredentialProvider, GatewayTokenStore, RunStore, TokenUsage } from '../ports/index.ts';
import { sha256 } from '../shared/crypto.ts';
import { computeCostCents } from '../shared/cost.ts';

const UPSTREAM = 'https://api.anthropic.com';

/**
 * Extract token usage from an Anthropic response body. Handles both a
 * non-streaming JSON body and a streamed SSE transcript. Returns null if no
 * usage could be found.
 */
export function extractUsage(body: string, contentType: string): TokenUsage | null {
  if (contentType.includes('application/json')) {
    try {
      const json = JSON.parse(body) as { usage?: RawUsage };
      return json.usage ? mapUsage(json.usage) : null;
    } catch {
      return null;
    }
  }
  // SSE: scan `data: {json}` lines for message_start (input + cache) and the
  // final message_delta (cumulative output_tokens).
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let seen = false;
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === '[DONE]' || payload.length === 0) continue;
    let evt: { type?: string; message?: { usage?: RawUsage }; usage?: RawUsage };
    try {
      evt = JSON.parse(payload);
    } catch {
      continue;
    }
    if (evt.type === 'message_start' && evt.message?.usage) {
      const u = evt.message.usage;
      input = u.input_tokens ?? 0;
      cacheRead = u.cache_read_input_tokens ?? 0;
      cacheWrite = u.cache_creation_input_tokens ?? 0;
      output = u.output_tokens ?? 0;
      seen = true;
    } else if (evt.type === 'message_delta' && evt.usage?.output_tokens !== undefined) {
      output = evt.usage.output_tokens;
      seen = true;
    }
  }
  if (!seen) return null;
  return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}
function mapUsage(u: RawUsage): TokenUsage {
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function errorJson(res: ServerResponse, status: number, type: string, message: string): void {
  const body = JSON.stringify({ type: 'error', error: { type, message } });
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}

export interface GatewayDeps {
  gatewayTokens: GatewayTokenStore;
  store: RunStore;
  credential: CredentialProvider;
  log?: (msg: string) => void;
}

/**
 * Handle one gateway request. `subpath` is everything after `/gateway`
 * (e.g. `/v1/messages`).
 */
export async function handleGatewayProxy(
  req: IncomingMessage,
  res: ServerResponse,
  subpath: string,
  deps: GatewayDeps,
): Promise<void> {
  const log = deps.log ?? (() => {});
  const auth = req.headers['authorization'];
  const runToken = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!runToken) return errorJson(res, 401, 'authentication_error', 'missing run token');

  const state = await deps.gatewayTokens.lookup(sha256(runToken));
  if (!state) return errorJson(res, 401, 'authentication_error', 'unknown run token');
  if (state.revoked) return errorJson(res, 401, 'authentication_error', 'run token revoked');
  if (state.expiresAt.getTime() < Date.now()) return errorJson(res, 401, 'authentication_error', 'run token expired');
  if (state.spentCents >= state.budgetCents) {
    await deps.gatewayTokens.revoke(state.runId);
    return errorJson(res, 402, 'quellbot_budget_exceeded', 'run budget exhausted');
  }

  const secret = deps.credential.secret();
  if (!secret) return errorJson(res, 502, 'configuration_error', 'no model credential configured');

  const body = await readBody(req);
  let model = 'unknown';
  try {
    model = (JSON.parse(body.toString('utf8')) as { model?: string }).model ?? 'unknown';
  } catch {
    /* non-JSON (e.g. token counting); leave as unknown */
  }

  // Build upstream headers: forward the CLI's identity verbatim, swap auth.
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (['host', 'connection', 'content-length', 'authorization', 'x-api-key', 'accept-encoding'].includes(key)) continue;
    if (typeof v === 'string') headers.set(k, v);
  }
  headers.set('anthropic-version', (req.headers['anthropic-version'] as string) ?? '2023-06-01');
  if (deps.credential.kind() === 'anthropic_api_key') {
    headers.set('x-api-key', secret);
  } else {
    headers.set('authorization', `Bearer ${secret}`);
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${UPSTREAM}${subpath}`, { method: req.method ?? 'POST', headers, body });
  } catch (err) {
    log(`[gateway] upstream fetch failed: ${(err as Error).message}`);
    return errorJson(res, 502, 'api_error', 'upstream request failed');
  }

  const contentType = upstream.headers.get('content-type') ?? 'application/json';
  res.writeHead(upstream.status, { 'content-type': contentType });

  // Stream to the client while buffering to extract usage.
  let transcript = '';
  const decoder = new TextDecoder();
  if (upstream.body) {
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
      transcript += decoder.decode(value, { stream: true });
    }
  }
  res.end();

  if (upstream.ok) {
    const usage = extractUsage(transcript, contentType);
    if (usage) {
      const cost = computeCostCents(usage, model);
      const debit = await deps.gatewayTokens.debit(sha256(runToken), cost);
      await deps.store.addCost(state.runId, cost);
      log(`[gateway] ${model} +${usage.inputTokens}in/${usage.outputTokens}out = ${cost}c${debit.ok ? '' : ' (budget hit -> revoked)'}`);
      if (!debit.ok) {
        await deps.gatewayTokens.revoke(state.runId);
        await deps.store.bumpCounter('budget_aborts');
      }
    }
  }
}
