/**
 * Shared plumbing for driving handleDashboard directly in tests: a fake
 * request with a signed session cookie, a response stub that records what was
 * sent, and a deps object with everything network-y stubbed out.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DashboardDeps, InstallStatus } from '../src/server/dashboard.ts';
import { TenantStore } from '../src/tenant/store.ts';
import { sessionCookieValue } from '../src/server/dashboard.ts';
import { CURRENT_TERMS_VERSION } from '../src/shared/terms.ts';

export const SECRET = 'test-session-secret';

export function fakeReq(method: string, path: string, opts: { login?: string; body?: string; extraCookies?: string } = {}): IncomingMessage {
  const jar: string[] = [];
  if (opts.login) jar.push(`qb_session=${sessionCookieValue(opts.login, SECRET)}`);
  if (opts.extraCookies) jar.push(opts.extraCookies);
  const body = opts.body ?? '';
  async function* gen(): AsyncGenerator<Buffer> {
    if (body) yield Buffer.from(body, 'utf8');
  }
  const req = gen() as unknown as IncomingMessage & { url: string; method: string; headers: Record<string, string> };
  req.url = path;
  req.method = method;
  req.headers = {
    ...(jar.length ? { cookie: jar.join('; ') } : {}),
    origin: 'http://localhost',
    'content-type': 'application/x-www-form-urlencoded',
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
};

export interface DepsOverrides {
  billing?: DashboardDeps['billing'];
  install?: InstallStatus;
  /** Runs the fake snapshot reports; shape mirrors what the shell renders. */
  runs?: unknown[];
}

export function makeDeps(tenant: TenantStore, o: DepsOverrides = {}): DashboardDeps {
  const install = o.install ?? { installed: true, repos: [], detail: '' };
  const snap = { runs: o.runs ?? [], monthlyCapCents: 0, spendCents: 0, subsidized: false, subsidizedCents: 0 };
  return {
    tenant,
    sessionSecret: SECRET,
    publicUrl: 'http://localhost',
    installUrl: 'http://localhost/install',
    adminLogins: new Set<string>(),
    openSignup: true,
    clientId: 'cid',
    clientSecret: 'csecret',
    flyDefaults: { app: 'app', image: 'img' },
    verifyInstall: async (): Promise<InstallStatus> => install,
    listModels: async () => [],
    listCodexModels: async () => [],
    createConnectCode: () => ({ code: 'TEST-CODE', expiresInSec: 600 }),
    laneStatus: () => ({ claude: true, codex: false }),
    // Only what the exercised code paths touch; the rest satisfies the type.
    mailer: { configured: false } as unknown as DashboardDeps['mailer'],
    data: { snapshot: async () => snap } as unknown as DashboardDeps['data'],
    alerts: { unreadCount: async () => 0, list: async () => [] } as unknown as DashboardDeps['alerts'],
    ...(o.billing ? { billing: o.billing } : {}),
  };
}

/** A store whose account has already accepted the current terms. */
export function consented(login: string): TenantStore {
  const tenant = new TenantStore(SECRET);
  tenant.recordTermsAcceptance(login, CURRENT_TERMS_VERSION);
  return tenant;
}
