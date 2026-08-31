/**
 * Dodo Payments: checkout, the customer portal, and webhook verification.
 *
 * Dodo is a Merchant of Record, so it is the legal seller on every transaction
 * and handles sales-tax registration, calculation, remittance, and card-network
 * disputes. That is why there is no tax engine here.
 *
 * WHY NOT THE OFFICIAL SDK: this repo ships two runtime dependencies on purpose
 * (Constitution VI), and already hand-writes the GitHub REST client, App JWT
 * minting, and GitHub webhook HMAC verification. The Dodo surface we need is
 * three calls and one signature check, so the SDK would be the single largest
 * dependency in the tree for the smallest slice of its API. The one genuine
 * risk in hand-rolling is the signature check, which is why it is implemented
 * against the Standard Webhooks spec below and covered by tests, including the
 * two mistakes that make a hand-rolled version silently wrong.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const LIVE = 'https://live.dodopayments.com';
const TEST = 'https://test.dodopayments.com';

export type DodoEnv = 'live_mode' | 'test_mode';

export interface DodoConfig {
  apiKey: string;
  webhookKey: string;
  /** Pro billed monthly. */
  proProductId: string;
  /** Pro billed yearly: the SAME entitlement on a different period. */
  proYearlyProductId: string;
  env: DodoEnv;
}

/**
 * Read the Dodo config from the environment, or null when billing is not
 * configured.
 *
 * Null must stay a first-class state: local development and CI have no Dodo
 * account, so with no config every feature is available rather than everyone
 * being gated at the free tier. It is also the switch that keeps billing off
 * until the operator deliberately turns it on.
 *
 * Live mode requires opting in explicitly. Dodo's own SDK defaults to live,
 * which means a missing or misspelled variable charges real cards; here the
 * unset case is test mode and only the exact string 'live_mode' selects live.
 */
export function dodoConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DodoConfig | null {
  const apiKey = env['DODO_PAYMENTS_API_KEY'] ?? '';
  const webhookKey = env['DODO_PAYMENTS_WEBHOOK_KEY'] ?? '';
  const proProductId = env['DODO_PRO_PRODUCT_ID'] ?? '';
  const proYearlyProductId = env['DODO_PRO_YEARLY_PRODUCT_ID'] ?? '';
  // All four or nothing: a deployment selling only one period would render a
  // pricing page with a dead button, which is worse than billing being off.
  if (!apiKey || !webhookKey || !proProductId || !proYearlyProductId) return null;
  return { apiKey, webhookKey, proProductId, proYearlyProductId, env: env['DODO_PAYMENTS_ENVIRONMENT'] === 'live_mode' ? 'live_mode' : 'test_mode' };
}

export function dodoBaseUrl(env: DodoEnv): string {
  return env === 'live_mode' ? LIVE : TEST;
}

interface DodoCall {
  method?: 'POST' | 'PATCH';
  body?: unknown;
  /** Injected by tests only; production always uses the global fetch. */
  fetchImpl?: typeof fetch;
}

async function dodoApi<T>(cfg: DodoConfig, path: string, o: DodoCall = {}): Promise<T> {
  const method = o.method ?? 'POST';
  const res = await (o.fetchImpl ?? fetch)(`${dodoBaseUrl(cfg.env)}${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
    ...(o.body ? { body: JSON.stringify(o.body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Dodo ${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Start a hosted checkout for Pro on the chosen billing period.
 *
 * `metadata.github_login` ties the resulting webhook back to an account, and
 * `metadata.period` records the billing period for the console's display, so
 * the webhook never has to reverse-map a product id (which differs between
 * test and live mode). Email is not reliable as the account link: a GitHub
 * account need not have a public email, and a customer may pay with a
 * different address than the one they signed in with.
 */
export async function createCheckout(
  cfg: DodoConfig,
  opts: { period: 'monthly' | 'yearly'; githubLogin: string; email?: string; returnUrl: string },
): Promise<{ checkoutUrl: string; sessionId: string }> {
  const r = await dodoApi<{ checkout_url?: string; session_id?: string }>(cfg, '/checkouts', {
    body: {
      product_cart: [{ product_id: opts.period === 'yearly' ? cfg.proYearlyProductId : cfg.proProductId, quantity: 1 }],
      ...(opts.email ? { customer: { email: opts.email } } : {}),
      return_url: opts.returnUrl,
      metadata: { github_login: opts.githubLogin.toLowerCase(), period: opts.period },
    },
  });
  if (!r.checkout_url) throw new Error('Dodo returned no checkout_url');
  return { checkoutUrl: r.checkout_url, sessionId: r.session_id ?? '' };
}

/** A hosted portal where the customer manages or cancels their own subscription. */
export async function createPortalSession(
  cfg: DodoConfig,
  customerId: string,
  returnUrl: string,
): Promise<string> {
  const q = new URLSearchParams({ return_url: returnUrl });
  const r = await dodoApi<{ link?: string }>(cfg, `/customers/${encodeURIComponent(customerId)}/customer-portal/session?${q}`);
  if (!r.link) throw new Error('Dodo returned no portal link');
  return r.link;
}

/**
 * Stop a subscription renewing, exactly the way the customer portal does.
 *
 * `cancel_at_next_billing_date` rather than `status: 'cancelled'`, which ends
 * it on the spot: the customer has already paid for the current period, and
 * quellbot treats `cancelled` as still entitled until Dodo moves it to
 * `expired` at the period end. Setting the status directly would take back a
 * period that was paid for.
 *
 * Dodo echoes the subscription back, so the flag is read from the response
 * rather than inferred from the status code: a 200 that did not actually
 * schedule the cancellation is the failure that would otherwise be silent, and
 * a silent one here means someone keeps being charged.
 */
export async function cancelSubscription(
  cfg: DodoConfig,
  subscriptionId: string,
  o: { fetchImpl?: typeof fetch } = {},
): Promise<{ status: string }> {
  const r = await dodoApi<{ cancel_at_next_billing_date?: boolean; status?: string }>(
    cfg,
    `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    { method: 'PATCH', body: { cancel_at_next_billing_date: true }, ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}) },
  );
  if (r.cancel_at_next_billing_date !== true) {
    throw new Error(`Dodo accepted the request but did not schedule the cancellation (status ${r.status ?? 'unknown'})`);
  }
  return { status: r.status ?? '' };
}

/** Tolerance on webhook-timestamp, so a captured delivery cannot be replayed later. */
export const WEBHOOK_TOLERANCE_SEC = 5 * 60;

export interface DodoWebhookHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

/**
 * Verify a Standard Webhooks signature.
 *
 * Three details are what make hand-rolled versions of this wrong:
 *
 *  1. The signed content is `${id}.${timestamp}.${body}`, NOT the body alone.
 *     Signing only the payload is the classic mistake and never matches.
 *  2. The HMAC key is the base64-DECODED bytes after the `whsec_` prefix, not
 *     the printable secret string. Using the string produces a stable, wrong
 *     signature that fails against every real delivery.
 *  3. The header can carry several space-separated `v1,<sig>` entries during a
 *     secret rotation, so all of them must be considered, not just the first.
 *
 * `rawBody` must be the exact bytes received. Parsing and re-serialising JSON
 * changes them (key order, whitespace, unicode escapes) and breaks the signature.
 */
export function verifyDodoWebhook(
  webhookKey: string,
  rawBody: string,
  headers: DodoWebhookHeaders,
  nowMs: number = Date.now(),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) return false;

  // Reject stale or far-future timestamps: without this, a delivery captured
  // off the wire stays replayable forever.
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > WEBHOOK_TOLERANCE_SEC) return false;

  const key = Buffer.from(webhookKey.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`).digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');

  let matched = false;
  for (const part of signature.split(' ')) {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) continue;
    const got = Buffer.from(sig, 'utf8');
    // Compare every candidate, and never short-circuit on the first match, so
    // the work done does not depend on which entry was correct.
    if (got.length === expectedBuf.length && timingSafeEqual(got, expectedBuf)) matched = true;
  }
  return matched;
}

/** The subscription lifecycle states Dodo reports. */
export type DodoSubscriptionStatus = 'pending' | 'active' | 'on_hold' | 'cancelled' | 'failed' | 'expired';

export interface DodoEvent {
  type: string;
  /** ISO timestamp the provider stamped on the event; orders retries. */
  timestamp?: string;
  data?: {
    payload_type?: string;
    subscription_id?: string;
    status?: string;
    next_billing_date?: string;
    metadata?: Record<string, string>;
    customer?: { customer_id?: string; email?: string };
  };
}
