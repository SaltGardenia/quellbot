/**
 * The HTTP edge, on node:http only (zero runtime deps, boots anywhere).
 *
 * This is the control plane's front door. It demonstrates and enforces the
 * security-critical ingest path end to end: verify the webhook signature,
 * claim the delivery GUID for replay-dedup, route the event, and acknowledge
 * fast (real run processing is enqueued to the orchestrator, which needs the
 * live GitHub + runner adapters — see README "Local deploy").
 *
 * Run: `pnpm dev`  then  POST signed payloads to /webhooks/github.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loadEnv, envCredentialProvider } from '../shared/env.ts';
import { verifyWebhook, routeIssueEvent } from './webhook.ts';
import { MemoryRunStore, SystemClock } from '../adapters/memory/store.ts';
import { DEFAULT_CONFIG } from '../config/schema.ts';

const env = loadEnv(process.env, false); // dev mode: boot without full secrets
const clock = new SystemClock();
const store = new MemoryRunStore(clock);
const credential = envCredentialProvider(env);

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readRawBody(req);
  const headers = {
    signature256: req.headers['x-hub-signature-256'] as string | undefined,
    event: req.headers['x-github-event'] as string | undefined,
    deliveryGuid: req.headers['x-github-delivery'] as string | undefined,
  };

  const verified = verifyWebhook(env.githubWebhookSecret, raw, headers);
  if (!verified.ok) {
    await store.bumpCounter('webhook_bad_signature');
    return json(res, 401, { error: verified.reason });
  }

  // Replay dedup on the delivery GUID (Invariant 7).
  const fresh = await store.claimDelivery(headers.deliveryGuid!);
  if (!fresh) return json(res, 202, { status: 'duplicate_delivery' });

  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    return json(res, 202, { status: 'unparseable' });
  }

  const routed = routeIssueEvent(headers.event ?? '', payload, {
    triggerLabel: DEFAULT_CONFIG.trigger.label,
    slugs: DEFAULT_CONFIG.trigger.slugs,
    command: DEFAULT_CONFIG.trigger.command,
  });

  if (!routed) return json(res, 202, { status: 'ignored', event: headers.event });

  // A real deployment enqueues `run.execute` here (evaluateTrigger + executeRun
  // behind the GitHub + runner adapters). In dev we acknowledge the routing so
  // the ingest path is observable without live credentials.
  return json(res, 202, {
    status: 'accepted_for_processing',
    source: routed.source,
    guidance: routed.guidance,
    credentialConfigured: credential.isConfigured(),
  });
}

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  if (req.method === 'GET' && url === '/healthz') {
    return json(res, 200, { ok: true, service: 'quellbot', runner: env.runnerBackend, opsPage: env.opsToken !== null });
  }
  if (req.method === 'POST' && url === '/webhooks/github') {
    handleWebhook(req, res).catch((err) => {
      console.error('[webhook] error', err);
      json(res, 500, { error: 'internal' });
    });
    return;
  }
  json(res, 404, { error: 'not_found' });
});

server.listen(env.port, () => {
  console.log(`quellbot listening on :${env.port}  (runner=${env.runnerBackend}, credential=${credential.isConfigured() ? 'set' : 'unset'})`);
  console.log(`  GET  /healthz`);
  console.log(`  POST /webhooks/github`);
});
