/**
 * Credential writeback slots (feature 009).
 *
 * A run may rotate the ChatGPT OAuth chain inside the machine. That rotation
 * must come back, or the account is left holding a spent refresh token. The
 * control plane mints a short-lived, token-scoped slot per run and passes its
 * URL into the machine; the machine POSTs the on-disk auth.json there when it
 * finishes.
 *
 * The slot remembers which secret the run STARTED from, so the write can be a
 * compare-and-swap: a late writeback from a stale run can never clobber a newer
 * chain. Slots are in-memory (they live minutes, and a restart simply means the
 * rotation is lost, which degrades to the documented "reconnect" case).
 */
import { generateToken, timingSafeEqualStr } from '../shared/crypto.ts';

interface Slot {
  token: string;
  account: string;
  /** The chain handed to the run; the CAS expectation. */
  startedFrom: string;
  expiresAt: number;
}

export class CodexWritebackSlots {
  private readonly slots = new Map<string, Slot>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Mint a slot for a run. `ttlMs` should outlast the run's own deadline. */
  create(account: string, startedFrom: string, ttlMs: number): { id: string; token: string } {
    this.sweep();
    const id = generateToken();
    const token = generateToken();
    this.slots.set(id, { token, account: account.toLowerCase(), startedFrom, expiresAt: this.now() + ttlMs });
    return { id, token };
  }

  /** Resolve a slot for a write, or null when unknown/expired/bad token. */
  resolve(id: string, token: string): { account: string; startedFrom: string } | null {
    this.sweep();
    const s = this.slots.get(id);
    if (!s || !timingSafeEqualStr(token, s.token)) return null;
    return { account: s.account, startedFrom: s.startedFrom };
  }

  /** Burn a slot after use (one rotation per run). */
  consume(id: string): void {
    this.slots.delete(id);
  }

  get size(): number {
    this.sweep();
    return this.slots.size;
  }

  private sweep(): void {
    const t = this.now();
    for (const [id, s] of this.slots) if (s.expiresAt <= t) this.slots.delete(id);
  }
}
