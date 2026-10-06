/**
 * Account alerts: shown in the console, and for the actionable kinds sent as
 * one throttled email.
 */
import type { AlertStore, AlertType, Clock, EngineRun, Mailer, RunProblem } from '../../ports/index.ts';
import { logger } from '../../shared/log.ts';
import type { TenantStore } from '../../tenant/store.ts';

const log = logger('notify');

export interface NotifyDeps {
  alerts: AlertStore;
  mailer: Pick<Mailer, 'configured' | 'sendAlertEmail'>;
  tenant: Pick<TenantStore, 'getAccount'>;
  clock: Clock;
  publicUrl: string;
}

export type Notify = (account: string, type: AlertType, message: string, extra?: { repo?: string; runId?: string }) => Promise<void>;

/**
 * Raise the alert a run the provider stopped calls for: a rejected credential
 * needs someone to reconnect it, and a rate limit is worth knowing about. A
 * run stopped by its own limits raises nothing here. `what` names the run,
 * for example "A run on acme/app#7".
 */
export async function alertRunProblem(
  notify: Notify,
  account: string,
  problem: RunProblem,
  what: string,
  extra?: { repo?: string; runId?: string },
): Promise<void> {
  if (problem === 'credential_invalid')
    await notify(
      account,
      'credential_invalid',
      `${what} was stopped: the model provider rejected the connected credential (expired or revoked). Reconnect it in the console under Connections.`,
      extra,
    );
  else if (problem === 'rate_limited')
    await notify(account, 'rate_limited', `${what} hit the model provider's rate or usage limit.`, extra);
}

/**
 * A prompt run that raises the alert for a problem its sandbox reported, and
 * answers null when there is no text, so callers keep treating "no text" as
 * "no answer".
 */
export function alertingRun(run: EngineRun, notify: Notify, account: string, repoFullName: string): EngineRun {
  return async (cred, model, systemPrompt, userPrompt, opts) => {
    const r = await run(cred, model, systemPrompt, userPrompt, opts);
    if (r?.problem) await alertRunProblem(notify, account, r.problem, `A run on ${repoFullName}`, { repo: repoFullName });
    return r?.text ? r : null;
  };
}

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
      else log.warn(`${type} email to @${account} failed: ${r.error}`);
    } catch (err) {
      log.error('failed', { err });
    }
  };
}
