/**
 * The console session: a signed cookie naming the account and when it was
 * issued.
 */
import type { IncomingMessage } from 'node:http';
import { signCookie, verifyCookie } from '../shared/crypto.ts';
import { cookies } from './http.ts';

export const SESSION_COOKIE = 'qb_session';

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
