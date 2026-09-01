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
import type { AdminPulse, AdminRunRow, AdminRunsQuery } from '../domain/admin.ts';
import { mrrCents } from '../domain/admin.ts';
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
