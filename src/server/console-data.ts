/**
 * The console's data provider: what `/app` reads, and the only place run and
 * activity rows are turned into what the dashboard renders.
 *
 * STRICT tenant isolation. An account only ever sees rows on installations it
 * owns; admin status grants team management, never visibility into another
 * tenant's runs, spend or budgets (the system-wide view lives on /ops). That
 * rule is enforced by scoping the QUERY, not by filtering its result: every
 * read below takes a FeedScope built from the account's own installations, so
 * there is no code path on which another tenant's row is fetched at all.
 *
 * It also never reads an account's whole history. Pages are keyset-paginated
 * and bounded; the tiles, sparkline and spend cards come from aggregates the
 * store computed. A tenant with thousands of runs costs what a tenant with
 * three does.
 *
 * Extracted from main.ts so it can be driven directly in tests against the
 * memory adapters, which is the same code the server wires to Postgres.
 */
import type { Clock } from '../ports/index.ts';
import type {
  Activity,
  ActivityStore,
  CredentialProvider,
  FeedScope,
  RunRecord,
  RunStore,
} from '../ports/index.ts';
import type { TenantStore } from '../tenant/store.ts';
import type { DashboardData, RunDetail, RunRow, RunsPage, RunsQuery } from './dashboard.ts';
import { addCounts, addUsage, decodeFeedPosition, encodeFeedPosition, mergeFeedPage } from '../domain/feed.ts';
import { flyRunCostUsd } from '../shared/cost.ts';
import { monthKey } from '../orchestrator/trigger.ts';

/** Everything the provider reads. All ports, so tests wire the memory adapters. */
export interface ConsoleDataDeps {
  store: RunStore;
  activity: ActivityStore;
  tenant: TenantStore;
  /** The deployment credential, the fallback when an account has none of its own. */
  credential: CredentialProvider;
  clock: Clock;
  /** repo id -> "owner/repo", the in-process cache webhooks keep warm. */
  repoNames: Map<string, string>;
  defaults: { monthlyCapCents: number; perRunCapCents: number; maxModelCallsPerRun: number };
  /** Fly infra rate (USD/sec); omitted means the library default, 0 disables. */
  flyRate?: number;
}

export function createDashboardData(deps: ConsoleDataDeps): DashboardData {
  const { store, activity, tenant, credential, clock, repoNames, defaults } = deps;

  /** A run record as the console renders it. */
  function toRow(r: RunRecord): RunRow {
    const report = (r.report ?? {}) as { summary?: string };
    return {
      id: r.id,
      repo: repoNames.get(String(r.repoId)) ?? `repo:${r.repoId}`,
      issue: r.issueNumber,
      title: report.summary ?? `Issue #${r.issueNumber}`,
      status: r.status,
      model: r.model,
      costCents: r.costCents,
      createdAt: r.createdAt.toISOString(),
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
      prNumber: r.prNumber ?? null,
      subPhase: r.subPhase ?? null,
    };
  }
  function ownedBy(r: RunRecord, login: string): boolean {
    return (tenant.accountForInstallation(Number(r.installationId)) ?? '').toLowerCase() === login.toLowerCase();
  }

  /** An activity row as the console renders it (a review, CI triage or reply). */
  function toActRow(a: Activity): RunRow {
    return {
      id: a.id, repo: a.repo, issue: a.prNumber ?? 0, title: a.note, status: a.kind, model: a.model,
      costCents: a.costCents, createdAt: a.createdAt.toISOString(), finishedAt: a.createdAt.toISOString(),
      prNumber: null, kind: a.kind, ...(a.url ? { url: a.url } : {}),
    };
  }

  /**
   * The same ownership rule `ownedBy` applies to one record, resolved once and
   * pushed into the query instead: a fix run belongs to the account its
   * installation is linked to, activity to the account login. Every console read
   * takes one of these, so tenant isolation is a WHERE clause rather than a
   * filter over a system-wide list (which is also why the console no longer has
   * to fetch every run in the deployment to render one page).
   */
  function feedScope(login: string): FeedScope {
    const account = login.toLowerCase();
    return { account, installationIds: tenant.installationsForAccount(account).map((id) => BigInt(id)) };
  }

  /** Days the Overview tiles, the sparkline and the spend cards report on. */
  const USAGE_DAYS = 30;
  /** Rows in the Overview's live feed. Bounded: the Runs page is the full stream. */
  const RECENT_LIMIT = 8;
  /** Pull requests listed under "waiting on your review". */
  const WAITING_LIMIT = 5;
  /** The status a run reaches once it has left a pull request for a human. */
  const WAITING_STATUS = 'pr_opened';

  /**
   * One page of an account's feed: the two ledgers read with the same keyset and
   * merged back into a single time-ordered stream. Each half is asked for `limit`
   * rows, so the cost of a page does not grow with the account's history.
   */
  async function feedPage(scope: FeedScope, query: RunsQuery): Promise<{ rows: RunRow[]; next: string | null }> {
    const before = decodeFeedPosition(query.before) ?? {};
    const common = {
      limit: query.limit,
      filter: query.filter,
      ...(query.repo ? { repo: query.repo } : {}),
      ...(query.q ? { q: query.q } : {}),
    };
    const [runsPage, actPage] = await Promise.all([
      store.listRunsPage(scope, { ...common, ...(before.runs ? { before: before.runs } : {}) }),
      activity.listActivityPage(scope, { ...common, ...(before.activity ? { before: before.activity } : {}) }),
    ]);
    const merged = mergeFeedPage<RunRow>(
      {
        rows: runsPage.rows.map((r) => ({ source: 'runs' as const, cursor: { createdAt: r.createdAt, id: r.id }, row: toRow(r) })),
        nextCursor: runsPage.nextCursor,
      },
      {
        rows: actPage.rows.map((a) => ({ source: 'activity' as const, cursor: { createdAt: a.createdAt, id: a.id }, row: toActRow(a) })),
        nextCursor: actPage.nextCursor,
      },
      query.limit,
      before,
    );
    return { rows: merged.rows, next: merged.next ? encodeFeedPosition(merged.next) : null };
  }

  /** Whether an account's Claude credential is a flat subscription (OAuth), account value else deployment default. */
  function accountSubsidized(login: string): boolean {
    const kind = tenant.accountCredentialInfo(login)?.kind ?? (credential.isConfigured() ? credential.kind() : undefined);
    return kind === 'claude_oauth_token';
  }

  /** Seconds a run took, from its create/finish timestamps (0 while still running). */
  function runDurationSec(r: { createdAt: string; finishedAt: string | null }): number {
    if (!r.finishedAt) return 0;
    return Math.max(0, (Date.parse(r.finishedAt) - Date.parse(r.createdAt)) / 1000);
  }

  const data: DashboardData = {
    // STRICT tenant isolation: an account only ever sees runs on installations it
    // owns - admin status grants team management, never visibility into other
    // tenants' runs, spend, or budgets. (System-wide view lives on /ops.)
    async snapshot(login, _isAdmin) {
      const scope = feedScope(login);
      const usageQuery = { month: monthKey(clock.now()), days: USAGE_DAYS };
      // Aggregates and two small lists. Nothing here reads the account's feed: a
      // tenant with ten thousand runs renders the Overview from the same handful
      // of grouped queries a tenant with three does.
      const [runCounts, actCounts, runUse, actUse, recent, waiting, waitingCounts] = await Promise.all([
        store.countRuns(scope),
        activity.countActivity(scope),
        store.runUsage(scope, usageQuery),
        activity.activityUsage(scope, usageQuery),
        feedPage(scope, { filter: 'all', limit: RECENT_LIMIT }),
        store.listRunsPage(scope, { limit: WAITING_LIMIT, filter: 'all', statuses: [WAITING_STATUS] }),
        // The list is capped for rendering; the tile reports how many there
        // really are, which counting the capped list would under-report.
        store.countRuns(scope, { statuses: [WAITING_STATUS] }),
      ]);
      const usage = addUsage(runUse, actUse);
      const modelSpend = usage.monthCostCents;
      // Subscription (OAuth) spend is flat and prepaid, so it is shown for
      // visibility but never counted against the dollar cap; only real metered
      // API spend is "billed". Fix runs also incur a Fly infra estimate, derived
      // from the machine seconds the run ledger totalled for the month.
      const subsidized = accountSubsidized(login);
      const b = tenant.getBudget(login, defaults);
      return {
        counts: addCounts(runCounts, actCounts),
        usage,
        recent: recent.rows,
        waiting: waiting.rows.map(toRow),
        waitingTotal: waitingCounts.all,
        spendCents: subsidized ? 0 : modelSpend,
        subsidized,
        subsidizedCents: subsidized ? modelSpend : 0,
        infraUsd: flyRunCostUsd(usage.monthInfraSeconds, deps.flyRate),
        monthlyCapCents: b.monthlyCapCents,
        perRunCapCents: b.perRunCapCents,
        maxCalls: b.maxCalls,
      };
    },
    /**
     * One page of the Runs view. Account-scoped and keyset-paginated, so the
     * thousandth-newest run costs the same to reach as the newest, and the chip
     * counts are aggregates over the same narrowing rather than a tally of the
     * rows that happened to fit.
     */
    async runs(login, _isAdmin, query): Promise<RunsPage> {
      const scope = feedScope(login);
      const narrowing = { ...(query.repo ? { repo: query.repo } : {}), ...(query.q ? { q: query.q } : {}) };
      const [page, runCounts, actCounts] = await Promise.all([
        feedPage(scope, query),
        store.countRuns(scope, narrowing),
        activity.countActivity(scope, narrowing),
      ]);
      return { rows: page.rows, counts: addCounts(runCounts, actCounts), next: page.next };
    },
    async run(login, _isAdmin, id): Promise<RunDetail | null> {
      // `id` may be an activity id (review/CI/reply), which is not a fix run.
      // The store recognises an id that cannot be one of its keys and answers
      // null, so this does NOT swallow errors: a database outage stays an
      // error the console reports, rather than a page claiming the run does
      // not exist.
      const r = await store.getRun(id);
      if (!r || !ownedBy(r, login)) return null; // no cross-tenant access, ever
      const events = (await store.listRunEvents(id, 50)).map((e) => ({ ts: e.ts.toISOString(), kind: e.kind, detail: e.detail }));
      const row = toRow(r);
      return {
        ...row,
        events,
        policyVerdict: r.policyVerdict ?? null,
        report: r.report ?? null,
        budgetCents: r.budgetCents,
        baseBranch: r.baseBranch,
        branchName: r.branchName ?? null,
        infraUsd: flyRunCostUsd(runDurationSec(row), deps.flyRate),
        subsidized: accountSubsidized(login),
      };
    },
  };;

  return data;
}
