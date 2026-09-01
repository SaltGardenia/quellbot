/**
 * The in-memory mirror of PgAdminStore, for dev without a database and for
 * tests.
 *
 * Same contract as the Postgres adapter and the same cross-tenant reach, which
 * is why it lives in its own file too: nothing on the console's account-scoped
 * path may reach either of them.
 */
import type { MemoryActivityStore, MemoryRunStore } from './store.ts';
import type { AdminStore, RunRecord } from '../../ports/index.ts';
import type { AccountLedger, AdminPulse, AdminRunFilter, AdminRunRow, AdminRunsPage, AdminRunsQuery } from '../../domain/admin.ts';
import { ADMIN_RUN_FILTERS, PULSE_LIST_ROWS, ZERO_LEDGER, bucketErrorCode, fillDays, laneOf } from '../../domain/admin.ts';
import { BLOCKED_STATUSES, LIVE_STATUSES } from '../../domain/feed.ts';
import type { TenantStore } from '../../tenant/store.ts';

/** Big enough that the dev store's whole ledger comes back. */
const ALL = 1_000_000;

export class MemoryAdminStore implements AdminStore {
  constructor(
    private readonly runs: MemoryRunStore,
    private readonly activity: MemoryActivityStore,
    private readonly tenant: TenantStore,
    private readonly repoNames: () => Map<string, string>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async allRuns(): Promise<RunRecord[]> {
    return this.runs.listRuns(ALL);
  }

  async pulse(days: number): Promise<AdminPulse> {
    const now = this.now();
    const win = new Date(now.getTime() - days * 86_400_000);
    const prev = new Date(now.getTime() - days * 2 * 86_400_000);
    const runs = await this.allRuns();
    const activity = this.activity.allActivity();
    const accounts = this.tenant.listAccounts();
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const failed = (r: RunRecord) => (BLOCKED_STATUSES as readonly string[]).includes(r.status);

    const inWin = runs.filter((r) => r.createdAt >= win);
    const inPrev = runs.filter((r) => r.createdAt >= prev && r.createdAt < win);
    const actWin = activity.filter((a) => a.createdAt >= win);
    const actPrev = activity.filter((a) => a.createdAt >= prev && a.createdAt < win);

    const bucket = (rows: ReadonlyArray<{ createdAt: Date }>) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(day(r.createdAt), (m.get(day(r.createdAt)) ?? 0) + 1);
      return [...m.entries()].map(([d, n]) => ({ day: d, n }));
    };

    // Failures only, and the status stands in when no code was recorded, so
    // this totals to failedWindow. Same rule as the Postgres adapter.
    const errors = new Map<string, number>();
    for (const r of inWin.filter(failed)) {
      const code = bucketErrorCode(r.errorCode ?? r.abortReason ?? r.status);
      if (code) errors.set(code, (errors.get(code) ?? 0) + 1);
    }

    // Both ledgers key their account differently (runs by installation,
    // activity by login), so the union resolves the installation first.
    const active = new Set<string>();
    for (const r of inWin) {
      const login = this.tenant.accountForInstallation(Number(r.installationId));
      if (login) active.add(login.toLowerCase());
    }
    for (const a of actWin) active.add(a.account.toLowerCase());

    return {
      signups: {
        total: accounts.length,
        deleted: accounts.filter((a) => a.deletedAt).length,
        window: accounts.filter((a) => a.createdAt >= win).length,
        prevWindow: accounts.filter((a) => a.createdAt >= prev && a.createdAt < win).length,
        daily: fillDays(bucket(accounts.filter((a) => a.createdAt >= win)), days, now),
      },
      runs: {
        window: inWin.length,
        prevWindow: inPrev.length,
        failedWindow: inWin.filter(failed).length,
        failedPrevWindow: inPrev.filter(failed).length,
        prsWindow: inWin.filter((r) => r.prNumber != null).length,
        costCentsWindow: inWin.reduce((s, r) => s + r.costCents, 0),
        daily: fillDays(bucket(inWin), days, now),
        failedDaily: fillDays(bucket(inWin.filter(failed)), days, now),
      },
      activity: {
        window: actWin.length,
        prevWindow: actPrev.length,
        costCentsWindow: actWin.reduce((s, a) => s + a.costCents, 0),
      },
      activeAccounts: active.size,
      recentSignups: [...accounts]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, PULSE_LIST_ROWS)
        .map((a) => ({ login: a.login, createdAt: a.createdAt, invitedBy: a.invitedBy })),
      recentFailures: runs.filter(failed).slice(0, PULSE_LIST_ROWS).map((r) => this.toRow(r)),
      errorBuckets: [...errors.entries()].map(([code, n]) => ({ code, n })).sort((x, y) => y.n - x.n),
    };
  }

  async runsPage(query: AdminRunsQuery): Promise<AdminRunsPage> {
    if (query.installationIds && !query.installationIds.length) {
      return { rows: [], counts: zeroCounts(), next: null };
    }
    const names = this.repoNames();
    const all = (await this.allRuns()).filter((r) => {
      if (query.lane && laneOf(r.model) !== query.lane) return false;
      if (query.installationIds && !query.installationIds.some((id) => id === r.installationId)) return false;
      if (query.repo && (names.get(String(r.repoId)) ?? `repo:${r.repoId}`).toLowerCase() !== query.repo.toLowerCase()) return false;
      return true;
    });
    const counts: Record<AdminRunFilter, number> = {
      all: all.length,
      active: all.filter((r) => (LIVE_STATUSES as readonly string[]).includes(r.status)).length,
      failed: all.filter((r) => (BLOCKED_STATUSES as readonly string[]).includes(r.status)).length,
      prs: all.filter((r) => r.prNumber != null).length,
    };
    const filtered = all
      .filter((r) => {
        if (query.filter === 'active') return (LIVE_STATUSES as readonly string[]).includes(r.status);
        if (query.filter === 'failed') return (BLOCKED_STATUSES as readonly string[]).includes(r.status);
        if (query.filter === 'prs') return r.prNumber != null;
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
      .filter((r) => {
        const c = query.before;
        if (!c) return true;
        return r.createdAt < c.createdAt || (r.createdAt.getTime() === c.createdAt.getTime() && r.id < c.id);
      });
    const rows = filtered.slice(0, query.limit).map((r) => this.toRow(r));
    const last = filtered[query.limit - 1];
    return {
      rows,
      counts,
      next: filtered.length > query.limit && last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  async accountLedgers(): Promise<Map<string, AccountLedger>> {
    const out = new Map<string, AccountLedger>();
    const bump = (login: string, f: (l: AccountLedger) => AccountLedger) => {
      const key = login.toLowerCase();
      out.set(key, f(out.get(key) ?? { ...ZERO_LEDGER }));
    };
    for (const r of await this.allRuns()) {
      // A run with no installation mapping has no account to credit.
      const login = this.tenant.accountForInstallation(Number(r.installationId));
      if (!login) continue;
      bump(login, (l) => ({
        runs: l.runs + 1,
        prs: l.prs + (r.prNumber != null ? 1 : 0),
        failed: l.failed + ((BLOCKED_STATUSES as readonly string[]).includes(r.status) ? 1 : 0),
        costCents: l.costCents + r.costCents,
        lastActiveAt: latest(l.lastActiveAt, r.createdAt),
      }));
    }
    for (const a of this.activity.allActivity()) {
      bump(a.account, (l) => ({
        ...l,
        costCents: l.costCents + a.costCents,
        lastActiveAt: latest(l.lastActiveAt, a.createdAt),
      }));
    }
    return out;
  }

  private toRow(r: RunRecord): AdminRunRow {
    return {
      id: r.id,
      installationId: r.installationId,
      repo: this.repoNames().get(String(r.repoId)) ?? `repo:${r.repoId}`,
      issueNumber: r.issueNumber,
      status: r.status,
      subPhase: r.subPhase ?? null,
      model: r.model,
      costCents: r.costCents,
      prNumber: r.prNumber ?? null,
      prState: r.prState ?? null,
      errorCode: r.errorCode ?? r.abortReason ?? null,
      createdAt: r.createdAt,
      finishedAt: r.finishedAt ?? null,
    };
  }
}

function zeroCounts(): Record<AdminRunFilter, number> {
  return Object.fromEntries(ADMIN_RUN_FILTERS.map((f) => [f, 0])) as Record<AdminRunFilter, number>;
}

/** The newer of two instants, either of which may be absent. */
function latest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}
