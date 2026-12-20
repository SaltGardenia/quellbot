/**
 * Shared plumbing for driving handleDashboard directly in tests: a fake
 * request with a signed session cookie, a response stub that records what was
 * sent, and a deps object with everything network-y stubbed out.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DashboardData, DashboardDeps, InstallStatus, RunRow, RunsPage, Snapshot } from '../src/console/types.ts';
import { ZERO_COUNTS, ZERO_USAGE } from '../src/domain/feed.ts';
import { TenantStore } from '../src/tenant/store.ts';
import type { InstallationAccount, InstanceAccess } from '../src/ports/index.ts';
import { sessionCookieValue } from '../src/console/session.ts';
import { handleDashboard } from '../src/console/router.ts';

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
    setHeader(k: string, v: unknown) {
      this.headers[k.toLowerCase()] = v;
    },
    writeHead(status: number, headers?: Record<string, unknown>) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(headers ?? {})) this.headers[k.toLowerCase()] = v;
      this.headersSent = true;
      return this;
    },
    end(chunk?: string) {
      if (chunk) this.body += chunk;
      return this;
    },
  };
  return res as unknown as TestRes;
}

/**
 * Access as a test wants it: by default every person manages exactly their
 * own personal account, the shape of a single-user instance. `accounts`
 * answers instead when a test needs organisations or no access at all.
 */
export function testAccess(accounts?: (user: string) => InstallationAccount[]): InstanceAccess {
  const of = accounts ?? ((user: string) => [{ login: user.toLowerCase(), type: 'User' as const }]);
  return {
    servedOwners: async () => [],
    servesOwner: async () => true,
    accountsFor: async (user) => of(user),
    forget: () => {},
  };
}

export interface DepsOverrides {
  /** Which accounts a person may manage; see testAccess. */
  accounts?: (user: string) => InstallationAccount[];
  install?: InstallStatus;
  /** Rows the fake feed serves: the Overview's recent list and the Runs page. */
  runs?: RunRow[];
  /** Snapshot fields the test cares about; the rest read as an idle account. */
  snapshot?: Partial<Snapshot>;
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
    spendCents: 0,
    monthlyCapCents: 0,
    maxCalls: 0,
    subsidized: false,
    subsidizedCents: 0,
    infraUsd: 0,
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
    access: testAccess(o.accounts),
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => install,
    listModels: async () => ({ models: [], source: 'account' }),
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'TEST-CODE', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: false }),
    data: fakeData(o.runs ?? [], o.snapshot ?? {}),
    alerts: { unreadCount: async () => 0, list: async () => [] } as unknown as DashboardDeps['alerts'],
  };
}

/** A store holding `login`'s personal installation account, as the console leaves it. */
export async function withAccount(login: string): Promise<TenantStore> {
  const tenant = new TenantStore(SECRET);
  await tenant.ensureAccount(login);
  return tenant;
}

/**
 * Fetch the asset a rendered page links (`css` or `js`) the way a browser
 * would: from the href in the page, with no session.
 */
export async function linkedAsset(page: string, kind: 'css' | 'js'): Promise<TestRes> {
  const re = kind === 'css' ? /<link rel="stylesheet" href="([^"]+)">/ : /<script src="([^"]+)" defer><\/script>/;
  const href = re.exec(page)?.[1];
  if (!href) throw new Error(`the page links no ${kind}`);
  const res = fakeRes();
  await handleDashboard(fakeReq('GET', href), res, makeDeps(new TenantStore(SECRET)));
  return res;
}
