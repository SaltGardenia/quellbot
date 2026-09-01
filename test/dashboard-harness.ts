/**
 * Shared plumbing for driving handleDashboard directly in tests: a fake
 * request with a signed session cookie, a response stub that records what was
 * sent, and a deps object with everything network-y stubbed out.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DashboardData, DashboardDeps, InstallStatus, RunRow, RunsPage, Snapshot } from '../src/server/dashboard.ts';
import { ZERO_COUNTS, ZERO_USAGE } from '../src/domain/feed.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { sessionCookieValue } from '../src/server/dashboard.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';
import type { AdminStore } from '../src/ports/index.ts';
import { fillDays } from '../src/domain/admin.ts';

export const SECRET = 'test-session-secret';

export function fakeReq(
  method: string,
  path: string,
  opts: { login?: string; body?: string | Buffer; extraCookies?: string; contentType?: string; xhr?: boolean } = {},
): IncomingMessage {
  const jar: string[] = [];
  if (opts.login) jar.push(`qb_session=${sessionCookieValue(opts.login, SECRET)}`);
  if (opts.extraCookies) jar.push(opts.extraCookies);
  // A Buffer body stays bytes: a multipart form carries image magic bytes that
  // a utf8 round trip would rewrite.
  const body = Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(opts.body ?? '', 'utf8');
  async function* gen(): AsyncGenerator<Buffer> {
    if (body.length) yield body;
  }
  const req = gen() as unknown as IncomingMessage & { url: string; method: string; headers: Record<string, string> };
  req.url = path;
  req.method = method;
  req.headers = {
    ...(jar.length ? { cookie: jar.join('; ') } : {}),
    origin: 'http://localhost',
    'content-type': opts.contentType ?? 'application/x-www-form-urlencoded',
    ...(opts.xhr ? { 'x-requested-with': 'fetch' } : {}),
  };
  return req;
}

export type TestRes = ServerResponse & { statusCode: number; body: string; headers: Record<string, unknown> };

export function fakeRes(): TestRes {
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, unknown>,
    headersSent: false,
    setHeader(k: string, v: unknown) { this.headers[k.toLowerCase()] = v; },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(headers ?? {})) this.headers[k.toLowerCase()] = v;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string) { if (chunk) this.body += chunk; return this; },
  };
  return res as unknown as TestRes;
}

export const BILLING: NonNullable<DashboardDeps['billing']> = {
  proLabel: '$29/mo',
  yearlyLabel: '$290/yr',
  startCheckout: async (_login, period) => `https://test.checkout.dodopayments.com/session/cks_${period}`,
  portalLink: async () => null,
  cancelSubscription: async () => {},
};

export interface DepsOverrides {
  billing?: DashboardDeps['billing'];
  install?: InstallStatus;
  /** Rows the fake feed serves: the Overview's recent list and the Runs page. */
  runs?: RunRow[];
  /** Snapshot fields the test cares about; the rest read as an idle account. */
  snapshot?: Partial<Snapshot>;
  /** GitHub logins the deployment treats as operators. */
  adminLogins?: string[];
  /** The operator console's data source. Omit to leave the surface switched off. */
  admin?: DashboardDeps['admin'];
}

/** A deployment-wide store with nothing in it, for rendering the admin pages. */
export function emptyAdminStore(): AdminStore {
  return {
    pulse: async (days: number) => ({
      signups: { total: 0, deleted: 0, window: 0, prevWindow: 0, daily: fillDays([], days, new Date()) },
      runs: {
        window: 0, prevWindow: 0, failedWindow: 0, failedPrevWindow: 0, prsWindow: 0, costCentsWindow: 0,
        daily: fillDays([], days, new Date()), failedDaily: fillDays([], days, new Date()),
      },
      activity: { window: 0, prevWindow: 0, costCentsWindow: 0 },
      activeAccounts: 0,
      recentSignups: [],
      recentFailures: [],
      errorBuckets: [],
    }),
    runsPage: async () => ({ rows: [], counts: { all: 0, active: 0, failed: 0, prs: 0 }, next: null }),
    accountLedgers: async () => new Map(),
  };
}

/**
 * An idle account's snapshot. Tests override only the fields they assert on,
 * so adding a field to Snapshot does not mean editing every test that renders
 * a page.
 */
export function fakeSnapshot(over: Partial<Snapshot> = {}): Snapshot {
  return {
    counts: { ...ZERO_COUNTS },
    usage: { ...ZERO_USAGE },
    recent: [],
    waiting: [],
    waitingTotal: 0,
    spendCents: 0, monthlyCapCents: 0, maxCalls: 0,
    subsidized: false, subsidizedCents: 0, infraUsd: 0,
    ...over,
  };
}

/**
 * A DashboardData over a fixed row list: counts and the Overview's recent list
 * follow from the rows, and `runs` hands back one unpaged page of them. Enough
 * for rendering tests; pagination itself is exercised against the real store in
 * runs-pagination.test.ts.
 */
export function fakeData(rows: RunRow[] = [], over: Partial<Snapshot> = {}): DashboardData {
  const snap = fakeSnapshot({
    counts: { ...ZERO_COUNTS, all: rows.length, fixes: rows.length },
    usage: { ...ZERO_USAGE, runs: rows.length },
    recent: rows.slice(0, 8),
    waiting: rows.filter((r) => r.prNumber && r.status === 'pr_opened').slice(0, 5),
    waitingTotal: rows.filter((r) => r.prNumber && r.status === 'pr_opened').length,
    ...over,
  });
  return {
    snapshot: async () => snap,
    runs: async (): Promise<RunsPage> => ({ rows, counts: snap.counts, next: null }),
    run: async () => null,
  };
}

export function makeDeps(tenant: TenantStore, o: DepsOverrides = {}): DashboardDeps {
  const install = o.install ?? { installed: true, repos: [], detail: '' };
  return {
    tenant,
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    adminLogins: new Set<string>((o.adminLogins ?? []).map((l) => l.toLowerCase())),
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => install,
    listModels: async () => [],
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'TEST-CODE', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: false }),
    data: fakeData(o.runs ?? [], o.snapshot ?? {}),
    alerts: { unreadCount: async () => 0, list: async () => [] } as unknown as DashboardDeps['alerts'],
    ...(o.billing ? { billing: o.billing } : {}),
    ...(o.admin ? { admin: o.admin } : {}),
  };
}

/** A store whose account has already accepted the current terms. */
export function consented(login: string): TenantStore {
  const tenant = new TenantStore(SECRET);
  tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
  return tenant;
}
