/**
 * Per-caller rate limiting for the control plane.
 *
 * The control plane is one always-on machine (fly.toml pins
 * min_machines_running = 1 and auto_stop off), so an in-process limiter sees
 * every request and needs no shared store. If that ever becomes a fleet, these
 * limits become per-machine and want moving to Postgres or a proxy.
 *
 * A token bucket rather than a fixed window: a window resets on a boundary, so
 * an attacker gets 2x the limit by straddling it, and legitimate bursts get
 * punished arbitrarily depending on where the clock happens to be.
 */
import type { IncomingMessage } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export interface RateDecision {
  ok: boolean;
  /** Seconds until one more request would be allowed. 0 when ok. */
  retryAfterSec: number;
}

interface Bucket {
  tokens: number;
  last: number;
}

/** Stop tracking once we hold this many callers; see sweep(). */
const MAX_KEYS = 20_000;

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  // The most recent bucket shape, so sweep() can tell "back to full" from
  // "still drained" without every caller passing its policy in again.
  private lastCapacity = 1;
  private lastRefillPerSec = 1;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * Spend one token from `key`'s bucket.
   *
   * @param capacity     burst size: how many requests back-to-back are fine
   * @param refillPerSec sustained rate once the burst is spent
   */
  take(key: string, capacity: number, refillPerSec: number): RateDecision {
    const t = this.now();
    this.lastCapacity = capacity;
    this.lastRefillPerSec = refillPerSec;
    const b = this.buckets.get(key) ?? { tokens: capacity, last: t };
    b.tokens = Math.min(capacity, b.tokens + ((t - b.last) / 1000) * refillPerSec);
    b.last = t;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      this.remember(key, b);
      return { ok: true, retryAfterSec: 0 };
    }
    this.remember(key, b);
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / refillPerSec)) };
  }

  private remember(key: string, b: Bucket): void {
    this.buckets.set(key, b);
    if (this.buckets.size > MAX_KEYS) this.sweep();
  }

  /**
   * Bound the map.
   *
   * The previous version deleted any bucket with a token left, which was wrong
   * twice. It did not bound anything: an attacker who drains every identity to
   * zero leaves nothing sweepable and the map grows without limit. And it
   * handed a partially-drained caller their full burst back, which is a free
   * limit reset.
   *
   * So: refill first (time has passed, and a bucket back to FULL is
   * indistinguishable from a caller we have never seen, so forgetting it
   * changes no decision), then drop only those. If that still leaves us over
   * the cap, evict the least recently seen, because a genuine flood of
   * distinct attackers must not be able to exhaust memory.
   */
  private sweep(): void {
    const now = this.now();
    for (const [k, b] of this.buckets) {
      // Refill before judging: a bucket drained a minute ago is full again.
      if (b.tokens + ((now - b.last) / 1000) * this.lastRefillPerSec >= this.lastCapacity) {
        this.buckets.delete(k);
      }
    }
    if (this.buckets.size <= MAX_KEYS) return;
    // Still over. Evict the callers with the MOST tokens left, not the oldest:
    // forgetting a bucket hands that caller a full reset, so the one to forget
    // is whoever is least limited. Oldest-first would have evicted the caller
    // who has been sitting at zero the longest, which is precisely the attacker
    // the limiter exists to hold.
    const byTokens = [...this.buckets.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
    for (const [k] of byTokens.slice(0, this.buckets.size - MAX_KEYS)) this.buckets.delete(k);
  }

  /** Test seam: how many callers are currently tracked. */
  get size(): number {
    return this.buckets.size;
  }
}

/**
 * The caller's IP.
 *
 * Fly's proxy sets Fly-Client-IP itself and it cannot be spoofed by the client,
 * so it is preferred. X-Forwarded-For is deliberately NOT trusted: a client can
 * send any value it likes, so keying limits on it would let one attacker
 * present a fresh identity per request and bypass the limiter entirely. The
 * socket address is the fallback for local development.
 */
export function clientIp(req: IncomingMessage, trustProxy = TRUST_PROXY, originSecret = CF_ORIGIN_SECRET): string {
  // Behind Cloudflare, Fly's header carries a Cloudflare edge address and the
  // visitor is in CF-Connecting-IP. That header is only honoured when the
  // request also carries the origin secret a Cloudflare rule attaches, so a
  // client that reaches Fly directly cannot forge it.
  if (originSecret && fromCloudflare(req, originSecret)) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
  }
  // Only when we KNOW a proxy sets it. Off the proxy the header is just another
  // client-supplied string, and honouring it would let one attacker present a
  // fresh identity per request and bypass every limit, including the
  // connect-code and ops-token brute-force guards.
  if (trustProxy) {
    const fly = req.headers['fly-client-ip'];
    if (typeof fly === 'string' && fly) return fly;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

/** Whether the request arrived through Cloudflare, proven by the shared origin secret. */
export function fromCloudflare(req: IncomingMessage, originSecret = CF_ORIGIN_SECRET): boolean {
  if (!originSecret) return false;
  const h = req.headers['x-origin-secret'];
  if (typeof h !== 'string' || h.length !== originSecret.length) return false;
  return timingSafeEqual(Buffer.from(h), Buffer.from(originSecret));
}

/**
 * Shared secret that a Cloudflare request-header rule adds as X-Origin-Secret.
 * Unset means no Cloudflare in front: CF-Connecting-IP is ignored entirely.
 */
export const CF_ORIGIN_SECRET = process.env['CF_ORIGIN_SECRET']?.trim() || '';
/** When true, requests that did not come through Cloudflare are refused (except the health check). */
export const CF_ORIGIN_REQUIRED = process.env['CF_ORIGIN_REQUIRED'] === 'true';

/**
 * Whether a trusted proxy sits in front of us and sets Fly-Client-IP.
 *
 * Inferred from FLY_APP_NAME, which the Fly runtime injects and a client
 * cannot influence. Absent (local dev, any other host) means the header is
 * untrusted and only the socket address counts.
 */
export const TRUST_PROXY = Boolean(process.env['FLY_APP_NAME']);

/**
 * Limits per route class, chosen by what a request COSTS us, not by how it
 * feels. Anything that makes an outbound call on an unauthenticated request is
 * the expensive case and is held tightest.
 */
export const LIMITS = {
  /** OAuth start + callback. The callback makes two GitHub API calls per hit, so
   *  an open flood would burn our GitHub rate limit as well as our CPU. */
  auth: { capacity: 10, refillPerSec: 10 / 60 },
  /** `npx quellbot-connect`: verifies a credential upstream on every attempt,
   *  and is also the one place a connect code could be guessed at. */
  connect: { capacity: 10, refillPerSec: 10 / 60 },
  /** Signed-in credential tests; each is an outbound call to Anthropic/OpenAI/Fly. */
  verify: { capacity: 20, refillPerSec: 20 / 60 },
  /** The feedback widget. Signed in, but it sends mail with attachments on
   *  every hit, so one session can spend our mail quota and fill the support
   *  inbox. Held far tighter than ordinary app traffic: a burst of three, then
   *  one every two minutes, which is more than anyone reporting a bug needs. */
  feedback: { capacity: 3, refillPerSec: 1 / 120 },
  /** Ordinary signed-in dashboard traffic: SSR pages and DB reads. */
  app: { capacity: 120, refillPerSec: 2 },
  /** Webhooks: GitHub can legitimately burst, and the signature check rejects
   *  forgeries cheaply, so this is a ceiling on absurdity, not a throttle. */
  webhook: { capacity: 300, refillPerSec: 10 },
  /** Runner callbacks. A real machine fetches its prompt once and posts once,
   *  so this is generous for honest use while capping how fast anyone can throw
   *  guesses at a task token. */
  runner: { capacity: 60, refillPerSec: 1 },
  /** The ops console. Its token arrives in the query string and is compared on
   *  every hit, so without a limit it is simply a password to be brute-forced. */
  ops: { capacity: 20, refillPerSec: 20 / 60 },
} as const;
