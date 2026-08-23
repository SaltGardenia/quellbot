/**
 * Connect codes: the one thing a user needs to link a credential from their own
 * machine.
 *
 * The console shows a ready-to-run command containing a code. The user pastes it
 * wherever their model CLI lives, and the helper posts the credential it mints
 * back to /api/connect. That is the whole onboarding: nothing to install, no
 * separate login, no redirect.
 *
 * A code is only ever a brief bearer of the right to write credentials onto ONE
 * account. One onboarding run may connect codex + claude + fly, so it is good
 * for a few uses inside a short window rather than exactly one.
 */
import { GrantStore, humanCode } from './short-lived-tokens.ts';

const TTL_MS = 10 * 60 * 1000;
const MAX_USES = 3;

export class ConnectTokenStore {
  private readonly grants: GrantStore<string>;

  constructor(now?: () => number) {
    this.grants = new GrantStore<string>({ ttlMs: TTL_MS, maxUses: MAX_USES, ...(now ? { now } : {}) });
  }

  /** Mint a code for an account, superseding any code it already has. */
  create(login: string): { code: string; expiresInSec: number } {
    const account = login.toLowerCase();
    const code = humanCode();
    this.grants.issue(code, account, (existing) => existing === account);
    return { code, expiresInSec: Math.floor(TTL_MS / 1000) };
  }

  /** The account a code belongs to, or null if unknown or expired. */
  resolve(code: string): string | null {
    return this.grants.resolve(code.trim().toUpperCase());
  }

  /** Record a successful credential write against this code. */
  markUsed(code: string): void {
    this.grants.markUsed(code.trim().toUpperCase());
  }
}
