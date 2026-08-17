/**
 * Multi-tenant state for the internal SaaS: invitations, accounts, sessions,
 * per-account Claude credentials, and per-repo overrides. In-memory for v1
 * (the shape maps cleanly onto Postgres tables later). Credentials are stored
 * encrypted (AES-256-GCM); the plaintext exists only transiently in the
 * gateway/runner at run time.
 */
import { encryptSecret, decryptSecret } from '../shared/crypto.ts';
import type { CredentialKind } from '../domain/types.ts';

export interface StoredCredential {
  kind: CredentialKind;
  ciphertext: string;
  lastFour: string; // for display, e.g. "…AAAA"
  updatedAt: Date;
}

export interface RepoSettings {
  modelTier?: 'sonnet' | 'opus';
  budgetCents?: number;
  /** Optional repo-level credential override (wins over the account's). */
  credential?: StoredCredential;
  /** Arbitrary env the deployer wants injected for this repo's runs. */
  env?: Record<string, string>;
}

export interface Account {
  login: string;
  invitedBy: string;
  createdAt: Date;
}

export class TenantStore {
  private readonly invites = new Set<string>();
  private readonly accounts = new Map<string, Account>();
  private readonly accountCred = new Map<string, StoredCredential>();
  private readonly repoSettings = new Map<string, RepoSettings>(); // key: owner/repo
  private readonly installations = new Map<number, string>(); // installationId -> accountLogin

  constructor(private readonly encKey: string) {}

  // --- invitations ---
  invite(login: string, by = 'system'): void {
    this.invites.add(login.toLowerCase());
    void by;
  }
  isInvited(login: string): boolean {
    return this.invites.has(login.toLowerCase());
  }
  listInvites(): string[] {
    return [...this.invites];
  }

  // --- accounts (created on first successful invited login) ---
  ensureAccount(login: string, invitedBy = 'invite'): Account {
    const existing = this.accounts.get(login.toLowerCase());
    if (existing) return existing;
    const acct: Account = { login, invitedBy, createdAt: new Date(0) };
    this.accounts.set(login.toLowerCase(), acct);
    return acct;
  }
  getAccount(login: string): Account | undefined {
    return this.accounts.get(login.toLowerCase());
  }

  // --- installation ownership ---
  linkInstallation(installationId: number, accountLogin: string): void {
    this.installations.set(installationId, accountLogin.toLowerCase());
  }
  accountForInstallation(installationId: number): string | undefined {
    return this.installations.get(installationId);
  }

  // --- account credential ---
  setAccountCredential(login: string, kind: CredentialKind, plaintext: string): void {
    this.accountCred.set(login.toLowerCase(), this.wrap(kind, plaintext));
  }
  clearAccountCredential(login: string): void {
    this.accountCred.delete(login.toLowerCase());
  }
  accountCredentialInfo(login: string): { kind: CredentialKind; lastFour: string } | null {
    const c = this.accountCred.get(login.toLowerCase());
    return c ? { kind: c.kind, lastFour: c.lastFour } : null;
  }

  // --- per-repo settings ---
  getRepoSettings(repoFullName: string): RepoSettings {
    return this.repoSettings.get(repoFullName.toLowerCase()) ?? {};
  }
  setRepoSettings(repoFullName: string, patch: Partial<RepoSettings>): void {
    const cur = this.repoSettings.get(repoFullName.toLowerCase()) ?? {};
    this.repoSettings.set(repoFullName.toLowerCase(), { ...cur, ...patch });
  }
  setRepoCredential(repoFullName: string, kind: CredentialKind, plaintext: string): void {
    this.setRepoSettings(repoFullName, { credential: this.wrap(kind, plaintext) });
  }

  /**
   * Resolve the model credential for a run: repo override -> account -> null.
   * Returns the decrypted secret + kind + which source it came from.
   */
  resolveCredential(
    accountLogin: string | undefined,
    repoFullName: string,
  ): { secret: string; kind: CredentialKind; source: 'repo' | 'account' } | null {
    const repo = this.repoSettings.get(repoFullName.toLowerCase());
    if (repo?.credential) {
      const s = decryptSecret(repo.credential.ciphertext, this.encKey);
      if (s) return { secret: s, kind: repo.credential.kind, source: 'repo' };
    }
    if (accountLogin) {
      const acct = this.accountCred.get(accountLogin.toLowerCase());
      if (acct) {
        const s = decryptSecret(acct.ciphertext, this.encKey);
        if (s) return { secret: s, kind: acct.kind, source: 'account' };
      }
    }
    return null;
  }

  private wrap(kind: CredentialKind, plaintext: string): StoredCredential {
    return {
      kind,
      ciphertext: encryptSecret(plaintext, this.encKey),
      lastFour: '…' + plaintext.slice(-4),
      updatedAt: new Date(0),
    };
  }
}
