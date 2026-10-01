/**
 * One short-lived, unguessable grant, used for two jobs:
 *  - the connect code a user pastes to link a credential (per account);
 *  - the slot a run uses to return a rotated OAuth chain (per run).
 *
 * Both are the same shape: an unguessable key, a TTL, a cap on how many times it
 * can be used, and a payload the holder is allowed to act on. In-memory by
 * design: these live minutes, the control plane is a single always-on instance,
 * and a restart simply invalidates them.
 *
 * There is deliberately no wrong-guess counter. The keys are ~10^12 (a code) or
 * a full random token, against a lifetime of minutes, so guessing is not the
 * threat; the TTL and the use cap are what actually bound a leaked key.
 */
import { randomInt, timingSafeEqual } from 'node:crypto';

/** Unambiguous alphabet: no O/0, I/1, so a code is safe to read aloud or retype. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** A human-typable key, XXXX-XXXX. */
export function humanCode(): string {
  let out = '';
  for (let i = 0; i < 8; i++) out += ALPHABET[randomInt(ALPHABET.length)];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

/** Constant-time compare so a wrong key leaks nothing through timing. */
function sameKey(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

interface Grant<T> {
  key: string;
  payload: T;
  expiresAt: number;
  uses: number;
}

export interface GrantOptions {
  ttlMs: number;
  /** Successful uses before the grant is spent (default 1). */
  maxUses?: number;
  now?: () => number;
}

/** A store of short-lived grants, looked up by the key the holder presents. */
export class GrantStore<T> {
  private readonly grants: Grant<T>[] = [];
  private readonly maxUses: number;
  private readonly now: () => number;
  private readonly opts: GrantOptions;

  constructor(opts: GrantOptions) {
    this.opts = opts;
    this.maxUses = opts.maxUses ?? 1;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Issue a grant under `key`, replacing any grant whose payload matches. */
  issue(key: string, payload: T, supersedes?: (payload: T) => boolean): void {
    this.sweep();
    if (supersedes) this.revokeWhere(supersedes);
    this.grants.push({ key, payload, expiresAt: this.now() + this.opts.ttlMs, uses: 0 });
  }

  /** Drop every grant whose payload matches. */
  revokeWhere(match: (payload: T) => boolean): void {
    for (let i = this.grants.length - 1; i >= 0; i--) if (match(this.grants[i]!.payload)) this.grants.splice(i, 1);
  }

  /** The payload behind a key, or null if it is unknown or expired. */
  resolve(key: string): T | null {
    this.sweep();
    return this.grants.find((g) => sameKey(g.key, key))?.payload ?? null;
  }

  /** Record a successful use; the grant is spent once it hits its use cap. */
  markUsed(key: string): void {
    const i = this.grants.findIndex((g) => sameKey(g.key, key));
    if (i < 0) return;
    if (++this.grants[i]!.uses >= this.maxUses) this.grants.splice(i, 1);
  }

  private sweep(): void {
    const t = this.now();
    for (let i = this.grants.length - 1; i >= 0; i--) if (this.grants[i]!.expiresAt <= t) this.grants.splice(i, 1);
  }
}
