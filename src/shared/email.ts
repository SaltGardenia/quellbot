/**
 * Transactional email via Resend's REST API (no SDK, keeps the zero-dep core).
 * Used for admin invitations. The sending domain must be verified in Resend;
 * quellbot sends from MAIL_FROM (e.g. "quellbot <quellbot@example.com>").
 *
 * When RESEND_API_KEY is unset the mailer is a no-op that reports
 * `configured: false`, so the dashboard can fall back to showing the raw
 * invite link instead of failing.
 */
const RESEND_API = 'https://api.resend.com';

export interface SendArgs {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

export interface Mailer {
  readonly configured: boolean;
  readonly from: string;
  send(a: SendArgs): Promise<{ ok: boolean; id?: string; error?: string }>;
  sendInvite(to: string, inviteUrl: string, invitedBy: string): Promise<{ ok: boolean; error?: string }>;
  sendAlertEmail(to: string, kind: 'credential_invalid' | 'budget_cap_reached', message: string, consoleUrl: string): Promise<{ ok: boolean; error?: string }>;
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
        body: JSON.stringify({
          from,
          to: a.to,
          subject: a.subject,
          html: a.html,
          ...(a.text ? { text: a.text } : {}),
          ...(a.replyTo || replyTo ? { reply_to: a.replyTo ?? replyTo } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
      if (!res.ok) return { ok: false, error: body.message ?? body.name ?? `resend ${res.status}` };
      return body.id ? { ok: true, id: body.id } : { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async function sendInvite(to: string, inviteUrl: string, invitedBy: string): Promise<{ ok: boolean; error?: string }> {
    const r = await send({
      to,
      subject: "You're invited to quellbot",
      html: inviteHtml(inviteUrl, invitedBy),
      text: `You've been invited to quellbot by ${invitedBy}.\n\nGet started: ${inviteUrl}\n\nquellbot turns bug issues into pull requests with a Claude agent.`,
    });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }

  async function sendAlertEmail(to: string, kind: 'credential_invalid' | 'budget_cap_reached', message: string, consoleUrl: string): Promise<{ ok: boolean; error?: string }> {
    const title = kind === 'credential_invalid' ? 'Action needed: your Claude connection stopped working' : 'Action needed: your monthly budget cap was reached';
    const r = await send({
      to,
      subject: kind === 'credential_invalid' ? 'quellbot: reconnect your Claude token' : 'quellbot: monthly budget cap reached',
      html: alertHtml(title, message, consoleUrl),
      text: `${title}\n\n${message}\n\nOpen the console: ${consoleUrl}`,
    });
    return { ok: r.ok, ...(r.error ? { error: r.error } : {}) };
  }

  return { configured, from, send, sendInvite, sendAlertEmail };
}

/** Branded HTML invitation. Inline styles only (email clients strip <style>). */
function inviteHtml(inviteUrl: string, invitedBy: string): string {
  const accent = '#e0531f';
  const ink = '#111210';
  const dim = '#625f58';
  return `<!doctype html><html><body style="margin:0;background:#f6f5f2;padding:32px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${ink};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e7e4dd;border-radius:16px;overflow:hidden;">
    <tr><td style="padding:28px 32px 8px;">
      <div style="font-weight:800;font-size:22px;letter-spacing:-0.02em;">quell<span style="color:${accent};">bot</span></div>
    </td></tr>
    <tr><td style="padding:8px 32px 0;">
      <h1 style="font-size:22px;line-height:1.25;margin:12px 0 6px;">You're invited</h1>
      <p style="font-size:15px;line-height:1.6;color:${dim};margin:0 0 20px;">
        <strong style="color:${ink};">${escapeHtml(invitedBy)}</strong> invited you to quellbot, a bot that turns bug issues
        into reviewed pull requests with a Claude agent. Sign in with GitHub to set it up on your repos.
      </p>
      <a href="${escapeAttr(inviteUrl)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 22px;border-radius:10px;">Accept invitation</a>
      <p style="font-size:13px;line-height:1.6;color:${dim};margin:22px 0 0;">
        Or paste this link into your browser:<br>
        <a href="${escapeAttr(inviteUrl)}" style="color:${accent};word-break:break-all;">${escapeHtml(inviteUrl)}</a>
      </p>
    </td></tr>
    <tr><td style="padding:24px 32px 28px;">
      <hr style="border:none;border-top:1px solid #eee;margin:0 0 14px;">
      <p style="font-size:12px;line-height:1.5;color:#9a968c;margin:0;">
        You received this because someone invited you to a quellbot deployment. If you weren't expecting it, you can ignore this email.
      </p>
    </td></tr>
  </table>
</body></html>`;
}

function alertHtml(title: string, message: string, consoleUrl: string): string {
  const accent = '#e0531f';
  const ink = '#111210';
  const dim = '#625f58';
  return `<!doctype html><html><body style="margin:0;background:#f6f5f2;padding:32px 16px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${ink};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e7e4dd;border-radius:16px;overflow:hidden;">
    <tr><td style="padding:28px 32px 8px;">
      <div style="font-weight:800;font-size:22px;letter-spacing:-0.02em;">quell<span style="color:${accent};">bot</span></div>
    </td></tr>
    <tr><td style="padding:8px 32px 0;">
      <h1 style="font-size:20px;line-height:1.3;margin:12px 0 6px;">${escapeHtml(title)}</h1>
      <p style="font-size:15px;line-height:1.6;color:${dim};margin:0 0 20px;">${escapeHtml(message)}</p>
      <a href="${escapeAttr(consoleUrl)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 22px;border-radius:10px;">Open the console</a>
    </td></tr>
    <tr><td style="padding:24px 32px 28px;">
      <hr style="border:none;border-top:1px solid #eee;margin:0 0 14px;">
      <p style="font-size:12px;line-height:1.5;color:#9a968c;margin:0;">You received this because you own a quellbot account. Manage alerts in the console.</p>
    </td></tr>
  </table>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
function escapeAttr(s: string): string {
  return s.replace(/["<>&]/g, (c) => ({ '"': '&quot;', '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string));
}
