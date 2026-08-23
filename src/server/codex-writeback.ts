/**
 * Credential writeback slots (feature 009).
 *
 * A run may rotate the ChatGPT OAuth chain inside the machine. That rotation
 * must come back, or the account is left holding a spent refresh token. The
 * control plane mints a slot per run and passes its URL into the machine; the
 * machine POSTs the on-disk auth.json there when it finishes.
 *
 * The slot remembers which chain the run STARTED from, so the write can be a
 * compare-and-swap: a late writeback from a stale run can never clobber a newer
 * chain.
 */
import { GrantStore } from './short-lived-tokens.ts';
import { generateToken } from '../shared/crypto.ts';

export interface WritebackTarget {
  account: string;
  /** The chain handed to the run; the CAS expectation. */
  startedFrom: string;
}

export class CodexWritebackSlots {
  private readonly grants: GrantStore<WritebackTarget>;

  /** `ttlMs` should outlast the longest run that could rotate a chain. */
  constructor(ttlMs = 90 * 60_000, now?: () => number) {
    this.grants = new GrantStore<WritebackTarget>({ ttlMs, maxUses: 1, ...(now ? { now } : {}) });
  }

  create(account: string, startedFrom: string): { id: string; token: string } {
    const id = generateToken();
    const token = generateToken();
    // The id is public (it is in a URL path); the token is the proof, so the
    // grant is keyed on both together.
    this.grants.issue(`${id}:${token}`, { account: account.toLowerCase(), startedFrom });
    return { id, token };
  }

  /** The account + CAS expectation behind a slot, or null if it is not valid. */
  resolve(id: string, token: string): WritebackTarget | null {
    return this.grants.resolve(`${id}:${token}`);
  }

  /** Burn a slot after use (one rotation per run). */
  consume(id: string, token: string): void {
    this.grants.markUsed(`${id}:${token}`);
  }
}
