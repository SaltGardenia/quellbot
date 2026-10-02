/**
 * The console session: a signed cookie naming the person signed in and when
 * it was issued, and a plain cookie naming the account they last chose.
 */
import type { IncomingMessage } from 'node:http';
import type { InstallationAccount } from '../ports/index.ts';
import { signCookie, verifyCookie } from '../shared/crypto.ts';
import { cookies } from './http.ts';

export const SESSION_COOKIE = 'qb_session';
/**
 * The installation account the console shows. Not signed: it is only a
 * preference, checked against the accounts the person may manage on every
 * request, so a forged value can only pick among those.
 */
export const ACCOUNT_COOKIE = 'qb_account';

/** How long a session stays valid after it was issued. */
const SESSION_TTL_MS = 7 * 864e5;

/** The signed session value carries its issue time, so a captured cookie stops working after the TTL even though the secret never rotates. */
export function sessionCookieValue(login: string, sessionSecret: string, now = Date.now()): string {
  return signCookie(`${login}|${now}`, sessionSecret);
}
export function sessionLogin(req: IncomingMessage, sessionSecret: string, now = Date.now()): string | null {
  const c = cookies(req)[SESSION_COOKIE];
  const v = c ? verifyCookie(c, sessionSecret) : null;
  if (!v) return null;
  const bar = v.lastIndexOf('|');
  if (bar <= 0) return null; // legacy cookie without an issue time: sign in again
  const issued = Number(v.slice(bar + 1));
  if (!Number.isFinite(issued) || issued > now || now - issued > SESSION_TTL_MS) return null;
  return v.slice(0, bar);
}

/**
 * The account a request acts on: the one the person last chose when they may
 * still manage it, else their own personal account, else the first. Null when
 * they may manage none.
 */
export function chooseAccount(
  accounts: readonly InstallationAccount[],
  preferred: string | undefined,
  user: string,
): InstallationAccount | null {
  const find = (login: string | undefined) => (login ? accounts.find((a) => a.login.toLowerCase() === login.toLowerCase()) : undefined);
  return find(preferred) ?? find(user) ?? accounts[0] ?? null;
}
