/**
 * Optional alert mail: a credential stopped working, or the monthly budget cap
 * was reached. Everything else quellbot has to say lands in the console and on
 * GitHub.
 *
 * Two ways to send, picked from the environment:
 *   - SMTP (`SMTP_HOST` and friends), any provider or a local relay, through
 *     the small client in smtp.ts.
 *   - Resend (`RESEND_API_KEY`), over its REST API with no SDK.
 * With neither set the mailer is off: it reports `configured: false` and
 * callers skip the send instead of failing.
 */
import { alertEmail, toText } from './email-render.ts';
import { sendSmtp, envelopeAddress, type SmtpConfig } from './smtp.ts';

const RESEND_API = 'https://api.resend.com';
/** Resend's shared test sender, which works before a domain is verified. */
const RESEND_DEFAULT_FROM = 'quellbot <onboarding@resend.dev>';

export interface SendArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

export type AlertKind = 'credential_invalid' | 'budget_cap_reached';

export interface Mailer {
  readonly configured: boolean;
  /** One line for the boot log: how mail goes out, or why it is off. */
  readonly summary: string;
  send(a: SendArgs): Promise<{ ok: boolean; error?: string }>;
  sendAlertEmail(to: string, kind: AlertKind, message: string, consoleUrl: string): Promise<{ ok: boolean; error?: string }>;
}

export interface MailerOptions {
  smtp?: SmtpConfig | undefined;
  resendApiKey?: string | undefined;
  from?: string | undefined;
  replyTo?: string | undefined;
  /** Injected in tests; the global fetch otherwise. */
  fetch?: typeof fetch;
  /** Injected in tests; the real SMTP client otherwise. */
  sendSmtp?: typeof sendSmtp;
}

/**
 * Read the mail settings from the environment. SMTP wins when both are set,
 * since naming a host is the more specific choice. A malformed SMTP_PORT or
 * SMTP_SECURE throws, so a typo stops the server at boot instead of leaving
 * mail looking configured while every send fails.
 */
export function mailerOptionsFromEnv(env: Record<string, string | undefined>): MailerOptions {
  const from = env['MAIL_FROM']?.trim() || undefined;
  const replyTo = env['MAIL_REPLY_TO']?.trim() || undefined;
  const host = env['SMTP_HOST']?.trim();
  if (host) {
    const rawPort = env['SMTP_PORT']?.trim() || '587';
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`SMTP_PORT must be a port number, got ${JSON.stringify(rawPort)}`);
    const secureRaw = env['SMTP_SECURE']?.trim().toLowerCase();
    if (secureRaw && !['true', 'false', '1', '0'].includes(secureRaw)) throw new Error(`SMTP_SECURE must be true or false, got ${JSON.stringify(secureRaw)}`);
    const smtp: SmtpConfig = {
      host,
      port,
      ...(secureRaw ? { secure: secureRaw === 'true' || secureRaw === '1' } : {}),
      ...(env['SMTP_USER']?.trim() ? { user: env['SMTP_USER'].trim() } : {}),
      ...(env['SMTP_PASSWORD'] ? { password: env['SMTP_PASSWORD'] } : {}),
    };
    return { smtp, from, replyTo };
  }
  return { resendApiKey: env['RESEND_API_KEY']?.trim() || undefined, from, replyTo };
}

/** A usable sender address, or undefined. */
function usableAddress(v: string | undefined): string | undefined {
  if (!v) return undefined;
  try {
    envelopeAddress(v);
    return v;
  } catch {
    return undefined;
  }
}

export function createMailer(opts: MailerOptions): Mailer {
  const replyTo = opts.replyTo;
  const doFetch = opts.fetch ?? fetch;
  const doSmtp = opts.sendSmtp ?? sendSmtp;

  let summary: string;
  let deliver: ((a: SendArgs) => Promise<{ ok: boolean; error?: string }>) | null = null;

  if (opts.smtp) {
    const smtp = opts.smtp;
    // An SMTP login is usually the mailbox address, so it doubles as the sender.
    const from = usableAddress(opts.from) ?? usableAddress(smtp.user);
    if (!from) {
      summary = 'off (SMTP_HOST is set, but MAIL_FROM is missing or not an email address)';
    } else {
      summary = `on, SMTP via ${smtp.host}:${smtp.port}, from ${from}`;
      deliver = async (a) => {
        try {
          await doSmtp(smtp, { from, to: a.to, subject: a.subject, html: a.html, text: a.text ?? toText(a.html), ...(a.replyTo || replyTo ? { replyTo: a.replyTo ?? replyTo } : {}) });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      };
    }
  } else if (opts.resendApiKey) {
    const apiKey = opts.resendApiKey;
    const from = opts.from || RESEND_DEFAULT_FROM;
    summary = `on, Resend, from ${from}`;
    deliver = async (a) => {
      try {
        const res = await doFetch(`${RESEND_API}/emails`, {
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
          }),
        });
        const body = (await res.json().catch(() => ({}))) as { message?: string; name?: string };
        if (!res.ok) return { ok: false, error: body.message ?? body.name ?? `resend ${res.status}` };
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    };
  } else {
    summary = 'off (set SMTP_HOST or RESEND_API_KEY to send alert mail)';
  }

  async function send(a: SendArgs): Promise<{ ok: boolean; error?: string }> {
    if (!deliver) return { ok: false, error: 'email_not_configured' };
    return deliver(a);
  }

  async function sendAlertEmail(to: string, kind: AlertKind, message: string, consoleUrl: string) {
    const tpl = alertEmail({ kind, message, consoleUrl });
    // Always with a text alternative: a message without one scores worse with
    // spam filters and is unreadable in text-only clients.
    return send({ to, subject: tpl.subject, html: tpl.html, text: toText(tpl.html) });
  }

  return { configured: deliver !== null, summary, send, sendAlertEmail };
}
