/**
 * POST /webhooks/github: verify, de-duplicate, route, answer 202 at once, then
 * start the work in the background.
 *
 * The order is the security contract: the signature is checked on the raw body
 * before anything parses it, and a replayed delivery id stops here before any
 * side effect, so a forged or repeated delivery never reaches a handler.
 */
import type { RunStore } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { routeWebhook, type RouteContext, type WebhookWork } from '../../webhooks/route.ts';
import { verifyWebhook } from '../../webhooks/verify.ts';
import type { RateGuard } from '../rate-limit.ts';
import { json, readTextBody } from '../respond.ts';
import type { Route } from '../server.ts';

const webhookLog = logger('webhook');

export interface GithubWebhookDeps {
  secret: string;
  store: Pick<RunStore, 'bumpCounter' | 'claimDelivery'>;
  routing: RouteContext;
  /** Start one piece of routed work. Must not throw; the work runs in the background. */
  start: (work: WebhookWork) => void;
  rateLimited: RateGuard;
  /**
   * Whether this instance serves installations owned by a login. A delivery
   * for any other owner is answered and logged, and starts nothing.
   */
  servesOwner: (owner: string) => Promise<boolean>;
  logError?: (m: string, err: unknown) => void;
}

/**
 * GitHub's own ceiling for a webhook payload is 25MB (a push with many commits
 * gets close), so this is deliberately looser than the default body cap.
 */
const MAX_WEBHOOK_BYTES = 26_000_000;

export function githubWebhookRoute(deps: GithubWebhookDeps): Route {
  const logError = deps.logError ?? ((m, err) => webhookLog.error(m, { err }));
  return {
    matches: (req, { url }) => req.method === 'POST' && url === '/webhooks/github',
    handle(req, res) {
      if (deps.rateLimited(req, res, 'webhook')) return;
      handle(req, res).catch((err) => {
        logError('handling failed', err);
        json(res, 500, { error: 'internal' });
      });
    },
  };

  async function handle(req: Parameters<Route['handle']>[0], res: Parameters<Route['handle']>[1]): Promise<void> {
    const raw = await readTextBody(req, MAX_WEBHOOK_BYTES);
    const headers = {
      signature256: req.headers['x-hub-signature-256'] as string | undefined,
      event: req.headers['x-github-event'] as string | undefined,
      deliveryGuid: req.headers['x-github-delivery'] as string | undefined,
    };

    const verified = verifyWebhook(deps.secret, raw, headers);
    if (!verified.ok) {
      await deps.store.bumpCounter('webhook_bad_signature');
      return json(res, 401, { error: verified.reason });
    }
    const fresh = await deps.store.claimDelivery(headers.deliveryGuid!);
    if (!fresh) return json(res, 202, { status: 'duplicate_delivery' });

    let payload: WebhookPayload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json(res, 202, { status: 'unparseable' });
    }

    const owner = installationOwner(payload);
    if (owner && !(await deps.servesOwner(owner))) {
      webhookLog.warn(
        `ignored a ${headers.event ?? 'webhook'} delivery for @${owner}: not an account this instance serves (ALLOWED_OWNERS)`,
      );
      return json(res, 202, { status: 'ignored_owner' });
    }

    // Acknowledge fast; the work runs in the background.
    const routed = routeWebhook(headers.event, payload, deps.routing);
    json(res, 202, routed.response);
    for (const work of routed.work) deps.start(work);
  }
}

/**
 * The account a delivery's installation belongs to. Every repository an
 * installation can see is owned by the installation's account, so a
 * repository event names it as the repository owner.
 */
export function installationOwner(payload: WebhookPayload): string | undefined {
  return payload.installation?.account?.login ?? payload.repository?.owner?.login;
}
