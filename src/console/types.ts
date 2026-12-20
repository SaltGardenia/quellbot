/**
 * The data the console renders and the dependencies it runs on. The data
 * provider (`data.ts`) builds these; the views only read them.
 */
import type { TenantStore } from '../tenant/store.ts';
import type { AlertStore, InstallationAccount, InstanceAccess } from '../ports/index.ts';
import type { FeedCounts, FeedFilter, FeedUsage } from '../domain/feed.ts';
import type { ModelInfo, ModelList } from '../adapters/providers/models.ts';
import type { PrState } from '../domain/types.ts';
import type { AppCredentials } from '../adapters/github/app-manifest.ts';

export interface InstallStatus {
  installed: boolean;
  repoCount?: number;
  repos?: string[];
  /** Lowercased full names of the PRIVATE repos, so the console can mark them. */
  privateRepos?: string[];
  detail: string;
}

/** A run as the console renders it (built by main.ts from the run store). */
export interface RunRow {
  id: string;
  repo: string;
  issue: number;
  title: string;
  status: string;
  model: string;
  costCents: number;
  createdAt: string; // ISO
  finishedAt: string | null;
  prNumber: number | null;
  /** What that pull request became. Absent on an activity row, which never
   *  opened one. */
  prState?: PrState;
  subPhase?: string | null;
  kind?: string; // review | ci_triage | reply | hotfix; absent = a fix run
  url?: string; // external link (GitHub PR/commit) for non-fix activity
}

export interface RunDetail extends RunRow {
  events: Array<{ ts: string; kind: string; detail: Record<string, unknown> }>;
  policyVerdict: unknown;
  report: unknown;
  baseBranch: string;
  branchName: string | null;
  infraUsd?: number; // estimated Fly infra cost for this run
  subsidized?: boolean; // model cost was covered by a flat subscription
  /** The prompts that produced it, such as `build@3`; absent on a row from before they were recorded. */
  prompt?: string;
}

/**
 * Everything the console needs about an account that is NOT a page of rows.
 *
 * This used to carry the account's whole run list, which meant every page paid
 * for every run the account had ever done and a busy tenant silently lost its
 * newest rows off the end of a 200-row window. It now carries aggregates the
 * store computed, plus two deliberately small row lists for the Overview.
 */
export interface Snapshot {
  /** Feed row counts per chip bucket, over the account's whole history. */
  counts: FeedCounts;
  /** Trailing-window totals: the Overview tiles, the sparkline, spend by repo. */
  usage: FeedUsage;
  /** The newest rows, for the Overview's live feed. Bounded, never the feed. */
  recent: RunRow[];
  /** Fix runs whose pull request is still open, newest first. Bounded for
   *  rendering, and narrowed by the same predicate as `waitingTotal`. */
  waiting: RunRow[];
  /** How many there are in total, which is what the tile reports: `waiting` is
   *  capped, so counting it would under-report a busy account. */
  waitingTotal: number;
  spendCents: number; // billed model spend this month (the capped figure)
  monthlyCapCents: number;
  maxCalls: number;
  subsidized: boolean; // account pays a flat Claude subscription (OAuth), not metered API
  subsidizedCents: number; // model cost this month when subsidized: shown for visibility, never capped
  infraUsd: number; // estimated Fly infra cost this month (est, not billed by quellbot)
}

/** What `/app/runs` asks for: one page of the feed, narrowed by the chips. */
export interface RunsQuery {
  filter: FeedFilter;
  /** Exact "owner/repo" from the repository picker. */
  repo?: string;
  /** Free text from the topbar search box. */
  q?: string;
  /** Opaque cursor token from `?before=`; absent means the newest page. */
  before?: string;
  limit: number;
}

/** One page of the feed plus the chip counts for the same narrowing. */
export interface RunsPage {
  rows: RunRow[];
  /** Counts under the current repo/search narrowing, so the chips add up. */
  counts: FeedCounts;
  /** Cursor token for the next (older) page; null at the end of the feed. */
  next: string | null;
}

export interface DashboardData {
  snapshot(login: string): Promise<Snapshot>;
  /** One account-scoped page of the run feed. Never reads the whole ledger. */
  runs(login: string, query: RunsQuery): Promise<RunsPage>;
  run(login: string, id: string): Promise<RunDetail | null>;
}

export interface DashboardDeps {
  tenant: TenantStore;
  /** Which accounts this instance serves and who may manage each. */
  access: InstanceAccess;
  data: DashboardData;
  alerts: AlertStore;
  clientId: string;
  clientSecret: string;
  sessionSecret: string;
  publicUrl: string;
  installUrl: string;
  verifyInstall: (login: string) => Promise<InstallStatus>;
  /** The Claude models to offer an account, and where the list came from. */
  listModels: (login: string) => Promise<ModelList>;
  /** Whether each lane can actually run for this account, so the UI never
   * offers a lane that would fail. Claude may fall back to a deployment
   * credential; codex is account-only. */
  laneStatus: (login: string) => { claude: boolean; codex: boolean };
  /** Mint a short-lived code for the `npx quellbot-connect` onboarding command. */
  createConnectCode: (login: string) => { code: string; expiresInSec: number };
  /** Live OpenAI model list for an account's codex lane (empty for ChatGPT tokens). */
  listCodexModels: (login: string) => Promise<ModelInfo[]>;
  flyDefaults: { app: string; image: string };
  /**
   * The quellbot repository, for the console's "Report an issue" link. Unset
   * means the upstream project.
   */
  repoUrl?: string;
  /**
   * Whether the deployment runs work for every account itself: the Docker
   * runner, or a Fly runner of its own that an account uses when it has not
   * connected one.
   */
  deploymentRunner?: boolean;
  /** RUNNER_BACKEND, so the console names the runner this deployment really uses. */
  runnerBackend?: string;
  /**
   * The first-boot GitHub App setup. The setup pages answer only while
   * `configured` is false; absent, they never answer.
   */
  githubApp?: {
    /** Whether this server already has an App ID and private key. */
    configured: boolean;
    /** Exchange the manifest flow's one-time code for the new App's credentials. */
    convert: (code: string) => Promise<AppCredentials>;
  };
  log?: (m: string) => void;
}

/** One console page. */
export type View = 'overview' | 'setup' | 'runs' | 'run' | 'repos' | 'conn' | 'triggers' | 'usage' | 'profile' | 'alerts';

/** What every page renderer is handed. */
export interface Ctx {
  /** The installation account the page shows. */
  account: string;
  /** The person signed in. */
  user: string;
  /** Every account that person may manage. */
  accounts: readonly InstallationAccount[];
  theme: 'dark' | 'light';
  deps: DashboardDeps;
  url: URL;
  runId: string | null;
}
