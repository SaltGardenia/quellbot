/**
 * Switching the installation account the console shows, for someone who may
 * manage more than one (their own account and an organisation, say).
 */
import type { Route, SignedInCtx } from '../http.ts';
import { cookie, redirect } from '../http.ts';
import { ACCOUNT_COOKIE } from '../session.ts';

function switchAccount({ res, body, accounts, secure }: SignedInCtx): void {
  const wanted = (body['account'] ?? '').trim().toLowerCase();
  // Only an account this person may manage can be chosen; anything else is
  // ignored and the console stays where it was.
  const hit = accounts.find((a) => a.login.toLowerCase() === wanted);
  if (!hit) {
    redirect(res, '/app');
    return;
  }
  redirect(res, '/app', cookie(ACCOUNT_COOKIE, hit.login.toLowerCase(), 31_536_000, secure));
}

export const ACCOUNT_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [{ method: 'POST', path: '/app/api/account', handle: switchAccount }];
