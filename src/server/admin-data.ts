/**
 * The read API behind /app/admin.
 *
 * The mirror of ./console-data.ts, and its deliberate opposite: that module
 * scopes every read to one account because tenant isolation is a predicate
 * there, and this one reads across every tenant because the operator's job is
 * to see the deployment. The two never share a query builder, so the isolated
 * path cannot acquire a bypass by accident.
 *
 * Every function here is read-only, and every route that reaches them is gated
 * by isAdminLogin (see handleDashboard).
 *
 * Facts come from whichever store actually owns them: time series and ledger
 * aggregates from AdminStore (SQL in production), and subscription state from
 * TenantStore, whose account map is hydrated at boot and kept write-through, so
 * plan counts cost no query.
 */
import type { AdminStore } from '../ports/index.ts';
import type { TenantStore } from '../tenant/store.ts';
import type { AccountFilter, AccountLedger, AccountSort, AdminPulse, AdminRunRow, AdminRunsQuery } from '../domain/admin.ts';
import { ZERO_LEDGER, mrrCents } from '../domain/admin.ts';
import type { Account, RepoSettings } from '../tenant/store.ts';
import type { PlanId } from '../tenant/plan.ts';
import type { CredentialKind } from '../domain/types.ts';
import { planForStatus, planNeedsAttention, statusEntitlesPro } from '../tenant/plan.ts';

/** The window every Pulse tile and chart is drawn against. */
export const PULSE_DAYS = 30;

/** Subscription state across the whole deployment. */
export interface AdminPlans {
  /** Accounts entitled to Pro right now, by billing period. */
  byPlan: Record<string, number>;
  pro: number;
  free: number;
  /** Derived from list prices, never from a billed amount. See mrrCents. */
  mrrCents: number;
  /** Subscriptions in a state the operator should look at (on_hold, failed). */
  needsAttention: number;
  /** Entitled today but will not renew. */
  cancelling: number;
  /** Renewals falling inside the next 14 days. */
  renewingSoon: number;
}

/** How many accounts one page of the list shows by default. */
export const ACCOUNTS_PAGE_SIZE = 25;

/** The page sizes an operator can pick. Capped, because this list is sorted and
 *  sliced in the process rather than in the database. */
export const ACCOUNT_PAGE_SIZES = [25, 50, 100] as const;

/** Something about an account that wants a person to look at it. */
export type AccountFlag =
  | 'payment_failed'
  | 'payment_retrying'
  | 'codex_rejected'
  | 'no_model_credential'
  | 'no_runner';

export const ACCOUNT_FLAG_LABELS: Record<AccountFlag, { label: string; tone: 'bad' | 'warn' | 'dim' }> = {
  payment_failed: { label: 'Payment failed', tone: 'bad' },
  payment_retrying: { label: 'Payment retrying', tone: 'warn' },
  codex_rejected: { label: 'Codex disconnected', tone: 'bad' },
  no_model_credential: { label: 'No model', tone: 'dim' },
  no_runner: { label: 'No runner', tone: 'dim' },
};

export interface AccountsQuery {
  filter: AccountFilter;
  sort: AccountSort;
  q?: string;
  page: number;
  limit: number;
}

export interface AccountRow {
  login: string;
  createdAt: Date;
  invitedBy: string;
  email?: string;
  plan: PlanId;
  subscriptionStatus?: string;
  planId?: string;
  renewsAt?: Date;
  deletedAt?: Date;
  isAdmin: boolean;
  ledger: AccountLedger;
  installations: number;
  repos: number;
  flags: AccountFlag[];
}

export interface AccountsPage {
  rows: AccountRow[];
  total: number;
  page: number;
  pages: number;
  counts: Record<AccountFilter, number>;
  /** The instant the page was built, so "last active" is relative to one clock. */
  now: Date;
}

/** Everything the support view shows about one account. */
export interface AccountDetail {
  account: Account;
  ledger: AccountLedger;
  flags: AccountFlag[];
  claude: { kind: CredentialKind; lastFour: string } | null;
  codex: { kind: string; lastFour: string } | null;
  codexRejectedAt: Date | null;
  fly: { app: string; image: string; lastFour: string } | null;
  installationIds: bigint[];
  repos: Array<{ repo: string; settings: RepoSettings }>;
  runs: AdminRunView[];
  monthlyCapCents: number | null;
}

/** One row of the admin run list, with the account resolved. */
export interface AdminRunView extends AdminRunRow {
  /** The account that owns the installation, or null if we have no mapping. */
  login: string | null;
}

export interface AdminRunsView {
  rows: AdminRunView[];
  counts: Record<string, number>;
  next: { createdAt: Date; id: string } | null;
}

export class AdminData {
  constructor(
    private readonly store: AdminStore,
    private readonly tenant: TenantStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  pulse(days = PULSE_DAYS): Promise<AdminPulse> {
    return this.store.pulse(days);
  }

  /**
   * Live subscription state, counted off the in-memory account map.
   *
   * "Entitled" is statusEntitlesPro, which deliberately includes `on_hold` (the
   * dunning window) and `cancelled` (paid through the end of the period), so
   * this counts who can use Pro today, not who will pay next month. The MRR
   * beside it uses the same set, which makes it an optimistic figure; the
   * cancelling and needsAttention counts are what qualify it.
   */
  plans(): AdminPlans {
    const byPlan: Record<string, number> = {};
    let pro = 0;
    let free = 0;
    let needsAttention = 0;
    let cancelling = 0;
    let renewingSoon = 0;
    const now = this.now();
    const soon = new Date(now.getTime() + 14 * 86_400_000);
    for (const acct of this.tenant.listAccounts()) {
      if (acct.deletedAt) continue;
      const status = acct.subscriptionStatus;
      if (planForStatus(status) === 'pro') {
        pro += 1;
        // planId distinguishes the billing period; an entitled account that
        // never recorded one is counted as monthly, the cheaper assumption.
        const plan = acct.planId === 'pro-yearly' ? 'pro-yearly' : 'pro';
        byPlan[plan] = (byPlan[plan] ?? 0) + 1;
      } else {
        free += 1;
      }
      if (planNeedsAttention(status)) needsAttention += 1;
      if (status === 'cancelled' && statusEntitlesPro(status)) cancelling += 1;
      // A renewal that is actually going to happen, inside the window, in the
      // future. `cancelled` is entitled to the end of the period but will never
      // renew, and without a lower bound a stale timestamp from six months ago
      // counts as "renewing soon" forever.
      if (
        acct.subscriptionRenewsAt &&
        acct.subscriptionRenewsAt > now &&
        acct.subscriptionRenewsAt <= soon &&
        status !== 'cancelled' &&
        statusEntitlesPro(status)
      ) renewingSoon += 1;
    }
    return { byPlan, pro, free, mrrCents: mrrCents(byPlan), needsAttention, cancelling, renewingSoon };
  }

  /**
   * One page of the accounts list.
   *
   * Paged by slicing a sorted array rather than by keyset, unlike the run feed.
   * That is not an oversight: the account map is already fully in memory
   * (TenantStore hydrates it at boot), the ledger totals arrive as one grouped
   * query whatever the page, and the sort keys the operator wants (spend, last
   * active) are computed from the join rather than indexed. Keyset paging buys
   * nothing here and would cost the ability to sort.
   */
  async accounts(query: AccountsQuery): Promise<AccountsPage> {
    const ledgers = await this.store.accountLedgers();
    const now = this.now();
    const q = query.q?.trim().toLowerCase() ?? '';

    const all: AccountRow[] = this.tenant.listAccounts().map((a) => {
      const key = a.login.toLowerCase();
      const status = a.subscriptionStatus;
      const ledger = ledgers.get(key) ?? { ...ZERO_LEDGER };
      return {
        login: a.login,
        createdAt: a.createdAt,
        invitedBy: a.invitedBy,
        ...(a.email ? { email: a.email } : {}),
        plan: planForStatus(status),
        ...(status ? { subscriptionStatus: status } : {}),
        ...(a.planId ? { planId: a.planId } : {}),
        ...(a.subscriptionRenewsAt ? { renewsAt: a.subscriptionRenewsAt } : {}),
        ...(a.deletedAt ? { deletedAt: a.deletedAt } : {}),
        isAdmin: a.role === 'admin',
        ledger,
        installations: this.tenant.installationsForAccount(key).length,
        repos: this.tenant.listRepoSettingsForAccount(key).length,
        flags: this.flagsFor(key, a.deletedAt ? undefined : status),
      };
    });

    const matching = all.filter((r) => {
      if (q && !r.login.toLowerCase().includes(q) && !(r.email ?? '').toLowerCase().includes(q)) return false;
      switch (query.filter) {
        // Deleted accounts are their own bucket rather than a badge in every
        // other one: an operator counting customers is not counting them.
        case 'deleted': return Boolean(r.deletedAt);
        case 'pro': return !r.deletedAt && r.plan === 'pro';
        case 'free': return !r.deletedAt && r.plan === 'free';
        case 'attention': return !r.deletedAt && r.flags.length > 0;
        default: return !r.deletedAt;
      }
    });

    const ms = (d: Date | null | undefined) => (d ? d.getTime() : 0);
    matching.sort((a, b) => {
      switch (query.sort) {
        case 'newest': return ms(b.createdAt) - ms(a.createdAt);
        case 'spend': return b.ledger.costCents - a.ledger.costCents;
        case 'runs': return b.ledger.runs - a.ledger.runs;
        default: return ms(b.ledger.lastActiveAt) - ms(a.ledger.lastActiveAt);
      }
    });

    // Clamp to what actually exists. Narrowing the list while on page 3 would
    // otherwise answer "page 3 of 1" with no rows, hiding the match that is
    // sitting on page 1.
    const pages = Math.max(1, Math.ceil(matching.length / query.limit));
    const page = Math.min(Math.max(1, query.page), pages);
    const start = (page - 1) * query.limit;
    return {
      rows: matching.slice(start, start + query.limit),
      total: matching.length,
      page,
      pages,
      counts: {
        all: all.filter((r) => !r.deletedAt).length,
        pro: all.filter((r) => !r.deletedAt && r.plan === 'pro').length,
        free: all.filter((r) => !r.deletedAt && r.plan === 'free').length,
        attention: all.filter((r) => !r.deletedAt && r.flags.length > 0).length,
        deleted: all.filter((r) => Boolean(r.deletedAt)).length,
      },
      now,
    };
  }

  /**
   * What is wrong with this account, in the operator's words.
   *
   * Only things that need someone to do something. A free account with no
   * credential has not failed at anything, so "cannot run" is reported for an
   * account that has connected nothing at all, which is the stalled-onboarding
   * signal, not a fault.
   */
  private flagsFor(login: string, status: string | undefined): AccountFlag[] {
    const flags: AccountFlag[] = [];
    if (planNeedsAttention(status)) flags.push(status === 'failed' ? 'payment_failed' : 'payment_retrying');
    if (this.tenant.codexRejectedAt(login)) flags.push('codex_rejected');
    const hasModel = Boolean(this.tenant.accountCredentialInfo(login) ?? this.tenant.accountCodexCredentialInfo(login));
    if (!hasModel) flags.push('no_model_credential');
    if (!this.tenant.accountFlyInfo(login)) flags.push('no_runner');
    return flags;
  }

  /** Everything about one account, for support. Null when there is no such account. */
  async account(login: string): Promise<AccountDetail | null> {
    const acct = this.tenant.getAccount(login);
    if (!acct) return null;
    const key = acct.login.toLowerCase();
    const installationIds = this.tenant.installationsForAccount(key).map((id) => BigInt(id));
    const [ledgers, runs] = await Promise.all([
      this.store.accountLedgers(),
      this.store.runsPage({ limit: 15, filter: 'all', installationIds }),
    ]);
    return {
      account: acct,
      ledger: ledgers.get(key) ?? { ...ZERO_LEDGER },
      flags: this.flagsFor(key, acct.deletedAt ? undefined : acct.subscriptionStatus),
      claude: this.tenant.accountCredentialInfo(key),
      codex: this.tenant.accountCodexCredentialInfo(key),
      codexRejectedAt: this.tenant.codexRejectedAt(key),
      fly: this.tenant.accountFlyInfo(key),
      installationIds,
      repos: this.tenant.listRepoSettingsForAccount(key),
      runs: runs.rows.map((r) => ({ ...r, login: acct.login })),
      monthlyCapCents: acct.monthlyCapCents ?? null,
    };
  }

  async runs(query: AdminRunsQuery): Promise<AdminRunsView> {
    const page = await this.store.runsPage(query);
    return {
      rows: page.rows.map((r) => ({
        ...r,
        login: this.tenant.accountForInstallation(Number(r.installationId)) ?? null,
      })),
      counts: page.counts,
      next: page.next,
    };
  }

  /** The account behind an installation, for a run row's owner column. */
  loginFor(installationId: bigint): string | null {
    return this.tenant.accountForInstallation(Number(installationId)) ?? null;
  }
}
