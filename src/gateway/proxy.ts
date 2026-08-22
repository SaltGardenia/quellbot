/**
 * The model gateway (R14, Constitution III + V), made real.
 *
 * The agent (a `claude` CLI pointed at ANTHROPIC_BASE_URL=<this>) sends its
 * Messages API calls here with a per-run bearer token. The gateway:
 *   1. validates the run token and checks the budget,
 *   2. swaps the bearer token for the deployment's real credential (OAuth
 *      subscription token or API key) - the real credential never reaches the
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
import { computeCostCents, isPriced } from '../shared/cost.ts';
import { enforcementFor } from './policy.ts';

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
  /** Runaway guard for subscription runs: max model calls per run. */
  maxCalls: number;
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

  const enforcement = enforcementFor(deps.credential.costModel());
  const pre = enforcement.precheck({ ...state, maxCalls: deps.maxCalls });
  if (pre.stop) {
    await deps.gatewayTokens.revoke(state.runId);
    if (pre.reason) await deps.store.recordAbort(state.runId, pre.reason);
    return errorJson(res, 402, `quellbot_${pre.reason}`, 'run stopped by enforcement policy');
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

  // Classify upstream failures so the run ends cleanly instead of the agent
  // crashing into a generic error.
  if (upstream.status === 401 || upstream.status === 403) {
    await deps.store.recordAbort(state.runId, 'credential_invalid');
    deps.credential.markInvalid();
    await deps.store.bumpCounter('provider_errors');
    log(`[gateway] upstream ${upstream.status}: credential invalid -> marked dead`);
  } else if (upstream.status === 429) {
    await deps.store.recordAbort(state.runId, 'rate_limited');
    log(`[gateway] upstream 429: usage/rate limit`);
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
      // A dynamically-selected model may not be in the price table; meter it at
      // 0 rather than throwing mid-stream (cost is still visible via the CLI's
      // own reported total elsewhere).
      const cost = isPriced(model) ? computeCostCents(usage, model) : 0;
      const next = await deps.gatewayTokens.record(sha256(runToken), cost);
      await deps.store.addCost(state.runId, cost);
      // A successful call clears any soft rate-limit flag from earlier retries.
      await deps.store.recordAbort(state.runId, '');
      let note = '';
      if (next) {
        const dec = enforcement.afterCall({
          spentCents: next.spentCents,
          callCount: next.callCount,
          budgetCents: next.budgetCents,
          maxCalls: deps.maxCalls,
        });
        if (dec.stop) {
          await deps.gatewayTokens.revoke(state.runId);
          if (dec.reason) await deps.store.recordAbort(state.runId, dec.reason);
          await deps.store.bumpCounter('budget_aborts');
          note = ` (${dec.reason} -> revoked)`;
        }
      }
      log(`[gateway] ${model} +${usage.inputTokens}in/${usage.outputTokens}out = ${cost}c${note}`);
    }
  }
}
