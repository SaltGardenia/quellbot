/**
 * Request and response plumbing for the console routes: cookies, form bodies,
 * the CSRF origin check, and the three ways a handler answers.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DashboardDeps } from './types.ts';
import type { InstallationAccount } from '../ports/index.ts';
import { readCappedBody } from '../http/body.ts';

/** What every console route is handed. */
export interface BaseCtx {
  req: IncomingMessage;
  res: ServerResponse;
  deps: DashboardDeps;
  url: URL;
  path: string;
  /**
   * Whether cookies may carry the Secure flag.
   *
   * Taken from the deployment's own PUBLIC_URL rather than per-request,
   * because a request's own scheme is http behind Fly's TLS-terminating proxy
   * and would make production look insecure. Local dev on http://localhost
   * must NOT set Secure or the browser drops the cookie and sign-in silently
   * fails.
   */
  secure: boolean;
}

/** A request under /app that passed the origin check and had its form read. */
export interface AppCtx extends BaseCtx {
  theme: 'dark' | 'light';
  /** The parsed form for a POST, `{}` otherwise. */
  body: Record<string, string>;
}

/** A request from someone signed in, acting on one installation account. */
export interface SignedInCtx extends AppCtx {
  /** The GitHub login of the person signed in. */
  user: string;
  /** The installation account this request reads and changes, lowercased. */
  account: string;
  /** Every account this person may manage, for the account switcher. */
  accounts: readonly InstallationAccount[];
}

/** One entry in a route table. No method means any method. */
export interface Route<C> {
  method?: 'GET' | 'POST';
  path: string;
  /** Match every path under `path` rather than `path` alone. */
  prefix?: boolean;
  handle: (c: C) => void | Promise<void>;
}

/** The first route in `routes` that matches, in table order. */
export function findRoute<C>(routes: ReadonlyArray<Route<C>>, method: string | undefined, path: string): Route<C> | undefined {
  return routes.find((r) => (!r.method || r.method === method) && (r.prefix ? path.startsWith(r.path) : path === r.path));
}

export const THEME = 'qb_theme';

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers['cookie'] ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Read a dashboard form body. Capped: these are settings forms and pasted
 * credentials, so 1MB is already generous, and without a limit a signed-in
 * (or merely session-less) caller can make the process buffer arbitrarily much.
 * Oversized bodies read as empty, which every caller already treats as a
 * missing field rather than a valid value.
 */
const MAX_FORM_BYTES = 1_000_000;

/**
 * Read a dashboard form body, or null when it is too large.
 *
 * NULL, not `{}`. Handlers read checkboxes as "present or not", so an empty
 * object is indistinguishable from a form with every box unticked: an oversized
 * body used to silently save slugOn=false, autoBuild=false and labelingOn=false,
 * meaning a megabyte pasted into one field turned three features off instead of
 * being rejected. Callers must treat null as refuse, never as "no fields set".
 */
export async function readBody(req: IncomingMessage): Promise<Record<string, string> | null> {
  try {
    const raw = await readCappedBody(req, MAX_FORM_BYTES);
    return Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
  } catch {
    return null;
  }
}

/** A client fetch sends this header so the endpoint answers 204 instead of a redirect (no page reload). */
export function isXhr(req: IncomingMessage): boolean {
  return (req.headers['x-requested-with'] ?? '') === 'fetch';
}

/**
 * CSRF defence for state-changing requests: the browser must say the request
 * came from our own origin.
 *
 * The session cookie is SameSite=Lax, which already stops a cross-site form
 * POST from carrying it, so this is the second lock rather than the only one.
 * `requireHeader` decides what an absent Origin AND Referer means, and both
 * answers are correct for their surface:
 *
 *  - Browser surfaces (`/app`) pass true. Every browser sends Origin on a
 *    cross-site POST, so absence is not a normal browser request and trusting
 *    it lets anything that strips the header walk through the gate.
 *  - Non-browser callers (the connect CLI on /api/connect) pass false: curl and
 *    Node send neither header, and they cannot be induced to carry a victim's
 *    cookie, which is the whole premise of CSRF.
 */
export function sameOrigin(
  headers: { origin?: string | undefined; referer?: string | undefined },
  publicUrl: string,
  requireHeader = false,
): boolean {
  const claimed = headers.origin || headers.referer;
  if (!claimed) return !requireHeader;
  try {
    return new URL(claimed).origin === new URL(publicUrl).origin;
  } catch {
    return false; // an unparseable Origin is a forgery attempt, not a bare client
  }
}

export function redirect(res: ServerResponse, location: string, setCookie?: string | string[]): void {
  const headers: Record<string, string | string[]> = { location };
  if (setCookie) headers['set-cookie'] = setCookie;
  res.writeHead(302, headers);
  res.end();
}
export function html(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

/** An answer with a status and no body, for a fetch caller. */
export function empty(res: ServerResponse, status: number): void {
  res.writeHead(status);
  res.end();
}

/**
 * An answer with a status and a one-line plain-text message, for a fetch
 * caller that shows it. Plain text and nosniff, so the browser can never read
 * the message as markup.
 */
export function text(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(message),
  });
  res.end(message);
}

export function cookie(name: string, value: string, maxAge: number, secure: boolean): string {
  // Secure keeps the session cookie off any plaintext request. Without it a
  // single http:// link to the console leaks a valid session to the network.
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
export function themeCookie(req: IncomingMessage): 'dark' | 'light' {
  return cookies(req)[THEME] === 'light' ? 'light' : 'dark';
}

/**
 * Validate a "where to go after sign-in" destination. Anything but a printable
 * console-local path is dropped: an absolute URL or exotic characters would
 * turn the sign-in flow into an open redirect or a header-injection vector.
 */
export function safeAppPath(v: string | null | undefined): string | null {
  if (!v || v.length > 512 || !v.startsWith('/app')) return null;
  if (/[^\x20-\x7e]/.test(v)) return null;
  return v;
}

/** `path` with `key=value` appended to its query string. */
export function withParam(path: string, param: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${param}`;
}
