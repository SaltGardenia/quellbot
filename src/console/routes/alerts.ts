/**
 * Alerts: dismissing one, or every unread one.
 */
import type { Route, SignedInCtx } from '../http.ts';
import { redirect, safeAppPath } from '../http.ts';

async function dismiss({ res, deps, account, body }: SignedInCtx): Promise<void> {
  const id = (body['id'] ?? '').trim();
  if (id) await deps.alerts.dismiss(account, id); // account-scoped inside the store
  redirect(res, '/app/alerts');
}

async function dismissAll({ res, deps, account, body }: SignedInCtx): Promise<void> {
  // The store has no bulk dismiss, so this walks the account's own list.
  // `dismiss` is account-scoped inside the store, so nothing else is touched.
  const open = await deps.alerts.list(account);
  for (const a of open) if (!a.readAt) await deps.alerts.dismiss(account, a.id);
  redirect(res, safeAppPath(body['next']) ?? '/app/alerts');
}

export const ALERT_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [
  { method: 'POST', path: '/app/api/alerts/dismiss', handle: dismiss },
  { method: 'POST', path: '/app/api/alerts/dismiss-all', handle: dismissAll },
];
