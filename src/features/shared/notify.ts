/**
 * Account alerts: shown in the console, and for the actionable kinds sent as
 * one throttled email.
 */
import type { AlertStore, AlertType, Clock } from '../../ports/index.ts';
import type { Mailer } from '../../shared/email.ts';
import type { TenantStore } from '../../tenant/store.ts';

export interface NotifyDeps {
  alerts: AlertStore;
  mailer: Pick<Mailer, 'configured' | 'sendAlertEmail'>;
  tenant: Pick<TenantStore, 'getAccount'>;
  clock: Clock;
  publicUrl: string;
}

export type Notify = (account: string, type: AlertType, message: string, extra?: { repo?: string; runId?: string }) => Promise<void>;

/** At most one email per account and type in this window. */
const EMAIL_THROTTLE_MS = 24 * 3600 * 1000;

/** Raise an account alert and, for actionable types, send one throttled email. Best-effort, never throws. */
export function createNotifier(deps: NotifyDeps): Notify {
  const { alerts, mailer, tenant, clock, publicUrl } = deps;
  return async (account, type, message, extra) => {
    try {
      const alert = await alerts.raise({
        account: account.toLowerCase(),
        type,
        message,
        ...(extra?.repo ? { repo: extra.repo } : {}),
        ...(extra?.runId ? { runId: extra.runId } : {}),
      });
      // Only the actionable types email; the rest are console-only.
      if (type !== 'credential_invalid' && type !== 'budget_cap_reached') return;
      if (!mailer.configured) return;
      const email = tenant.getAccount(account)?.email;
      if (!email) return;
      const last = await alerts.lastEmailedAt(account.toLowerCase(), type);
      if (last && clock.now().getTime() - last.getTime() < EMAIL_THROTTLE_MS) return;
      const r = await mailer.sendAlertEmail(email, type, message, `${publicUrl}/app`);
      if (r.ok) await alerts.markEmailed(alert.id);
      else console.error(`[notify] ${type} email to @${account} failed: ${r.error}`);
    } catch (err) {
      console.error('[notify] failed:', (err as Error).message);
    }
  };
}
