/**
 * The in-memory tenant repository, for tests and for a server started
 * without DATABASE_URL. It keeps its own copies of every row, so a store
 * built over it twice reads back exactly what was written, the way a
 * database would, and a caller can never change a stored row by holding on
 * to the object it saved.
 */
import type {
  Account,
  AccountTriggers,
  CodexCredential,
  FlyConfig,
  RepoSettings,
  StoredCredential,
  TenantRepository,
  TenantRows,
} from '../../ports/index.ts';

const copy = <T>(v: T): T => structuredClone(v);

export class MemoryTenantRepository implements TenantRepository {
  private readonly accounts = new Map<string, Account>();
  private readonly installations = new Map<number, string>();
  private readonly credentials = new Map<string, StoredCredential>();
  private readonly codex = new Map<string, CodexCredential>();
  private readonly fly = new Map<string, FlyConfig>();
  private readonly triggers = new Map<string, AccountTriggers>();
  private readonly repos = new Map<string, RepoSettings>();

  async load(): Promise<TenantRows> {
    return {
      accounts: [...this.accounts.values()].map(copy),
      installations: [...this.installations].map(([installationId, accountLogin]) => ({ installationId, accountLogin })),
      credentials: [...this.credentials].map(([login, credential]) => ({ login, credential: copy(credential) })),
      codexCredentials: [...this.codex].map(([login, credential]) => ({ login, credential: copy(credential) })),
      fly: [...this.fly].map(([login, fly]) => ({ login, fly: copy(fly) })),
      triggers: [...this.triggers].map(([login, triggers]) => ({ login, triggers: copy(triggers) })),
      repos: [...this.repos].map(([repo, settings]) => ({ repo, settings: copy(settings) })),
    };
  }

  async saveAccount(account: Account): Promise<void> {
    const kept = this.accounts.get(account.login);
    this.accounts.set(account.login, { ...copy(account), createdAt: kept?.createdAt ?? account.createdAt });
  }

  async linkInstallation(installationId: number, accountLogin: string): Promise<void> {
    this.installations.set(installationId, accountLogin);
  }

  async saveCredential(login: string, credential: StoredCredential | null): Promise<void> {
    if (credential) this.credentials.set(login, copy(credential));
    else this.credentials.delete(login);
  }

  async saveCodexCredential(login: string, credential: CodexCredential | null): Promise<void> {
    if (credential) this.codex.set(login, copy(credential));
    else this.codex.delete(login);
  }

  async swapCodexCredential(
    login: string,
    isCurrent: (stored: CodexCredential) => boolean,
    next: (stored: CodexCredential) => CodexCredential,
  ): Promise<{ swapped: boolean; stored: CodexCredential | null }> {
    // One synchronous step: nothing else can run between the check and the write.
    const stored = this.codex.get(login);
    if (!stored) return { swapped: false, stored: null };
    if (!isCurrent(copy(stored))) return { swapped: false, stored: copy(stored) };
    const replacement = copy(next(copy(stored)));
    this.codex.set(login, replacement);
    return { swapped: true, stored: copy(replacement) };
  }

  async markCodexRejected(login: string, at: Date): Promise<void> {
    const stored = this.codex.get(login);
    if (stored) stored.rejectedAt = new Date(at);
  }

  async saveFly(login: string, fly: FlyConfig | null): Promise<void> {
    if (fly) this.fly.set(login, copy(fly));
    else this.fly.delete(login);
  }

  async saveTriggers(login: string, triggers: AccountTriggers): Promise<void> {
    this.triggers.set(login, copy(triggers));
  }

  async saveRepoSettings(repo: string, settings: RepoSettings): Promise<void> {
    this.repos.set(repo, copy(settings));
  }
}
