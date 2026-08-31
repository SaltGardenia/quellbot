/**
 * Transactional email via Resend's REST API (no SDK, keeps the zero-dep core).
 * The sending domain must be verified in Resend; quellbot sends from MAIL_FROM
 * (e.g. "quellbot <quellbot@example.com>").
 *
 * When RESEND_API_KEY is unset the mailer is a no-op that reports
 * `configured: false`, so callers can skip the send instead of failing.
 */
import { welcomeEmail, firstResultEmail, alertEmail, proReceiptEmail, accountDeletedEmail, subscriptionCancelledEmail, feedbackEmail, toText } from './email-render.ts';
import { feedbackCategoryLabel, feedbackPromise, type FeedbackReport } from './feedback.ts';

const RESEND_API = 'https://api.resend.com';

export interface SendArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
  /**
   * Files to attach, carried inline as base64 in the JSON body, which is the
   * only shape Resend's API takes. That makes the request as large as the
   * files, so callers must cap what they pass; nothing here is streamed.
   */
  attachments?: Array<{ filename: string; content: string }>;
}

export interface Mailer {
  readonly configured: boolean;
  readonly from: string;
  send(a: SendArgs): Promise<{ ok: boolean; id?: string; error?: string }>;
  sendAlertEmail(to: string, kind: 'credential_invalid' | 'budget_cap_reached', message: string, consoleUrl: string): Promise<{ ok: boolean; error?: string }>;
  /** Sent once when an account is created. */
  sendWelcome(to: string, login: string, consoleUrl: string, docsUrl: string): Promise<{ ok: boolean; error?: string }>;
  /** Sent once, the first time quellbot does real work on a repo. */
  sendFirstResult(to: string, a: { login: string; what: string; repo: string; url: string; consoleUrl: string }): Promise<{ ok: boolean; error?: string }>;
  /** Sent once, when a subscription first becomes active. */
  sendProReceipt(to: string, a: Parameters<typeof proReceiptEmail>[0]): Promise<{ ok: boolean; error?: string }>;
  /** Sent when a deletion is accepted, to the address the account held. */
  sendAccountDeleted(to: string, a: Parameters<typeof accountDeletedEmail>[0]): Promise<{ ok: boolean; error?: string }>;
  /** Sent when a subscription moves to cancelled, whoever started it. */
  sendSubscriptionCancelled(to: string, a: Parameters<typeof subscriptionCancelledEmail>[0]): Promise<{ ok: boolean; error?: string }>;
  /** A report from the console's feedback widget, to the support inbox. */
  sendFeedback(to: string, report: FeedbackReport, consoleUrl: string): Promise<{ ok: boolean; error?: string }>;
}

export interface MailerOptions {
  apiKey?: string | undefined;
  from?: string | undefined;
  replyTo?: string | undefined;
}

export function createMailer(opts: MailerOptions): Mailer {
  const apiKey = opts.apiKey?.trim();
  const from = opts.from?.trim() || 'quellbot <onboarding@resend.dev>';
  const replyTo = opts.replyTo?.trim();
  const configured = Boolean(apiKey);

  async function send(a: SendArgs): Promise<{ ok: boolean; id?: string; error?: string }> {
    if (!apiKey) return { ok: false, error: 'email_not_configured' };
    try {
      const res = await fetch(`${RESEND_API}/emails`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          from,
          to: a.to,
          subject: a.subject,
          html: a.html,
          ...(a.text ? { text: a.text } : {}),
          ...(a.replyTo || replyTo ? { reply_to: a.replyTo ?? replyTo } : {}),
          ...(a.attachments?.length ? { attachments: a.attachments } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
      if (!res.ok) return { ok: false, error: body.message ?? body.name ?? `resend ${res.status}` };
      return body.id ? { ok: true, id: body.id } : { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Send a rendered template, always with a text alternative. */
  async function sendTemplate(to: string, tpl: { subject: string; html: string }, extra: Partial<SendArgs> = {}): Promise<{ ok: boolean; error?: string }> {
    const r = await send({ to, subject: tpl.subject, html: tpl.html, text: toText(tpl.html), ...extra });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }

  async function sendAlertEmail(to: string, kind: 'credential_invalid' | 'budget_cap_reached', message: string, consoleUrl: string) {
    return sendTemplate(to, alertEmail({ kind, message, consoleUrl }));
  }

  async function sendWelcome(to: string, login: string, consoleUrl: string, docsUrl: string) {
    return sendTemplate(to, welcomeEmail({ login, consoleUrl, docsUrl }));
  }

  async function sendFirstResult(to: string, a: { login: string; what: string; repo: string; url: string; consoleUrl: string }) {
    return sendTemplate(to, firstResultEmail(a));
  }

  async function sendProReceipt(to: string, a: Parameters<typeof proReceiptEmail>[0]) {
    return sendTemplate(to, proReceiptEmail(a));
  }

  async function sendAccountDeleted(to: string, a: Parameters<typeof accountDeletedEmail>[0]) {
    return sendTemplate(to, accountDeletedEmail(a));
  }

  async function sendSubscriptionCancelled(to: string, a: Parameters<typeof subscriptionCancelledEmail>[0]) {
    return sendTemplate(to, subscriptionCancelledEmail(a));
  }

  /**
   * Support's copy of a feedback report.
   *
   * Reply-to is the reporter's own address when the account has one, so
   * answering the mail answers them rather than starting a second thread. The
   * screenshots ride as base64 attachments; the caller has already capped and
   * type-checked them.
   */
  async function sendFeedback(to: string, r: FeedbackReport, consoleUrl: string) {
    const tpl = feedbackEmail({
      categoryLabel: feedbackCategoryLabel(r.category),
      message: r.message,
      login: r.login,
      plan: r.plan,
      email: r.email,
      page: r.page,
      version: r.version,
      imageCount: r.images.length,
      promise: feedbackPromise(r.plan),
      consoleUrl,
    });
    return sendTemplate(to, tpl, {
      ...(r.email ? { replyTo: r.email } : {}),
      ...(r.images.length
        ? { attachments: r.images.map((im) => ({ filename: im.filename, content: im.bytes.toString('base64') })) }
        : {}),
    });
  }

  return { configured, from, send, sendAlertEmail, sendWelcome, sendFirstResult, sendProReceipt, sendAccountDeleted, sendSubscriptionCancelled, sendFeedback };
}
