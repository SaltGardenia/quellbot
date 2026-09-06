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
import type { PrState } from '../domain/types.ts';
import type {
  Activity,
  ActivityStore,
  CredentialProvider,
  FeedScope,
  RunRecord,
  RunStore,
} from '../ports/index.ts';
import type { FeedCounts, FeedPage } from '../domain/feed.ts';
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
  defaults: { monthlyCapCents: number; maxModelCallsPerRun: number };
  /** Fly infra rate (USD/sec); omitted means the library default, 0 disables. */
  flyRate?: number;
  /**
   * What a pull request looks like on GitHub right now, or null when that
   * cannot be established. Wired in main.ts from the App credentials and the
   * same REST client the rest of the server uses; omitted (tests, a deployment
   * with no App key) means the console renders the state it has stored, which
   * is never worse than today's behaviour.
   */
  prLookup?: (pr: { installationId: bigint; repo: string; prNumber: number }) => Promise<PrState | null>;
}

/**
 * A review, CI triage or reply rendered as a run detail.
 *
 * These carry no pipeline: nothing was cloned, no diff was gated, no branch was
 * pushed. The fields that only describe a fix run are therefore empty rather
 * than faked, and the detail view branches on `kind` to lay them out.
 */
function activityDetail(a: Activity): RunDetail {
  return {
    id: a.id,
    repo: a.repo,
    issue: a.prNumber ?? 0,
    title: a.note,
    status: a.kind,
    model: a.model,
    costCents: a.costCents,
    createdAt: a.createdAt.toISOString(),
    finishedAt: a.createdAt.toISOString(),
    prNumber: a.prNumber ?? null,
    kind: a.kind,
    ...(a.url ? { url: a.url } : {}),
    events: [],
    policyVerdict: null,
    report: null,
    baseBranch: '',
    branchName: null,
  };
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
      prState: r.prState,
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
   * And the only outcome that still wants a human. `pr_opened` records what was
   * true when the run finished and is never revisited, so on its own it kept
   * listing pull requests merged or closed days ago as waiting on a review. The
   * list and the tile above it both narrow by this, so the number and the rows
   * can never disagree.
   */
  const WAITING_PR_STATES: readonly PrState[] = ['open'];
  /** How long a checked pull request is trusted before it is asked about again,
   *  so refreshing the Overview does not re-ask GitHub the same five questions. */
  const PR_STATE_TTL_MS = 10 * 60_000;
  /** The most pull requests one render will ask GitHub about. The card shows
   *  five, and this is what keeps the fan-out bounded whatever it grows to. */
  const MAX_PR_CHECKS = 5;

  /** The card's rows and the tile's number, from one narrowing so they agree. */
  function waitingReads(scope: FeedScope): [Promise<FeedPage<RunRecord>>, Promise<FeedCounts>] {
    const narrowing = { statuses: [WAITING_STATUS], prStates: WAITING_PR_STATES };
    return [
      store.listRunsPage(scope, { limit: WAITING_LIMIT, filter: 'all', ...narrowing }),
      // The list is capped for rendering; the tile reports how many there
      // really are, which counting the capped list would under-report.
      store.countRuns(scope, narrowing),
    ];
  }

  /**
   * Bring the handful of rows the card is about to render up to date with
   * GitHub, and keep what we learn.
   *
   * The `pull_request` webhook is the fast path, but it cannot be the only one:
   * a delivery can be dropped, the App may have been installed after the merge,
   * and every row that predates this column has never been told anything. So
   * the rows on their way to the screen are verified, which is also how the
   * existing ledger heals with no migration to run.
   *
   * Three things stop that being a cost:
   *  - only rows this render would show, capped at MAX_PR_CHECKS, so the
   *    fan-out is bounded however big the list gets;
   *  - only rows not already checked within PR_STATE_TTL_MS, so a page refresh
   *    asks GitHub nothing;
   *  - a failure is not an answer. A lookup that throws or cannot name the
   *    repository leaves the row exactly as it is, so a GitHub outage renders a
   *    slightly stale card and NEVER hides a pull request genuinely waiting on
   *    someone.
   *
   * Answers true when something changed, which is the only case the caller has
   * to read the list again for.
   */
  async function refreshPrStates(rows: readonly RunRecord[]): Promise<boolean> {
    const lookup = deps.prLookup;
    if (!lookup) return false;
    const now = clock.now();
    const stale = rows
      .filter((r) => r.prNumber !== null && repoNames.has(String(r.repoId)))
      .filter((r) => r.prStateAt === null || now.getTime() - r.prStateAt.getTime() >= PR_STATE_TTL_MS)
      .slice(0, MAX_PR_CHECKS);
    if (!stale.length) return false;
    const changed = await Promise.all(stale.map(async (r) => {
      const prNumber = r.prNumber as number;
      try {
        const state = await lookup({ installationId: r.installationId, repo: repoNames.get(String(r.repoId))!, prNumber });
        if (!state) return false;
        // Written even when the state is unchanged: the timestamp is what stops
        // the next render asking about the same pull request all over again.
        await store.setPrState({ installationId: r.installationId, repoId: r.repoId, prNumber, state, at: now });
        return state !== r.prState;
      } catch {
        return false; // an outage is not an answer; the row stays as it is
      }
    }));
    return changed.some(Boolean);
  }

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
      const [waitingPage, waitingCount] = waitingReads(scope);
      const [runCounts, actCounts, runUse, actUse, recent, firstWaiting, firstWaitingCounts] = await Promise.all([
        store.countRuns(scope),
        activity.countActivity(scope),
        store.runUsage(scope, usageQuery),
        activity.activityUsage(scope, usageQuery),
        feedPage(scope, { filter: 'all', limit: RECENT_LIMIT }),
        waitingPage,
        waitingCount,
      ]);
      let waiting = firstWaiting;
      let waitingCounts = firstWaitingCounts;
      // Verified only now, against the few rows about to be rendered. If one of
      // them turns out to be merged or closed the list is read again, so the
      // card refills to five and the tile still matches it; when nothing
      // changed (the common case) this costs one comparison.
      if (await refreshPrStates(waiting.rows)) [waiting, waitingCounts] = await Promise.all(waitingReads(scope));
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
      // Two ledgers answer to one id space here. A fix or build run lives in
      // `runs`; a review, CI triage or reply lives in `activity`. The store
      // recognises an id that cannot be one of its keys and answers null, so
      // neither lookup swallows errors: a database outage stays an error the
      // console reports, rather than a page claiming the row does not exist.
      const r = await store.getRun(id);
      if (!r || !ownedBy(r, login)) {
        const a = await activity.get(login, id);
        return a ? activityDetail(a) : null;
      }
      const events = (await store.listRunEvents(id, 50)).map((e) => ({ ts: e.ts.toISOString(), kind: e.kind, detail: e.detail }));
      const row = toRow(r);
      return {
        ...row,
        events,
        policyVerdict: r.policyVerdict ?? null,
        report: r.report ?? null,
        baseBranch: r.baseBranch,
        branchName: r.branchName ?? null,
        infraUsd: flyRunCostUsd(runDurationSec(row), deps.flyRate),
        subsidized: accountSubsidized(login),
      };
    },
  };;

  return data;
}
