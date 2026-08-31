/**
 * Email layout and templates: the Quellbot Emails design.
 *
 * One layout, every message: logo row, a mono kicker naming the event, one
 * sentence that carries the whole point, a mono data block, one action. 600px
 * wide, single column, no images. Dark text on light is deliberate: email is
 * the one surface quellbot does not own, so it defers to the inbox. Every
 * value a machine produced is mono. One button per email, never two.
 *
 * Email clients are not browsers. They strip <style> blocks and ignore flexbox
 * and grid, so everything here is a table with inline styles. Every message
 * goes through `shell()` so there is one place to change the branding, and so
 * a new template cannot forget the footer or the preheader.
 */

/* The light theme of the design tokens (tokens.css), as literals: mail cannot
 * read CSS variables. Change the accent here when it changes there. */
const ACCENT = '#5c7d08';
const ON_ACCENT = '#ffffff';
const WARN = '#a3760f';
const BAD = '#c9392a';
const INK = '#141412';
const DIM = '#5d5d55';
const FAINT = '#84847a';
const LINE = '#d8d8cf';
const PANEL2 = '#ecece6';
const BG = '#f4f4f0';
const SANS = "Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "'Geist Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

export type Tone = 'accent' | 'warn' | 'bad';

export interface Cta {
  label: string;
  url: string;
}

export interface ShellArgs {
  /** Mono, uppercase, names the event. Coloured by tone. */
  kicker?: string | undefined;
  tone?: Tone | undefined;
  /** The one sentence that carries the whole point. */
  heading: string;
  /**
   * The grey line under the subject in an inbox list. Without it, clients
   * scrape the first text in the body, which is usually the logo.
   */
  preheader: string;
  /** Body HTML: already-escaped fragments only. */
  body: string;
  /** Label / value rows. Values are machine-produced, so they set in mono. */
  data?: Array<[string, string]> | undefined;
  /** A single bar, for budgets. */
  progress?: { pct: number; tone: Tone } | undefined;
  cta?: Cta | undefined;
  /** Small print under the rule. Explains why they got this. */
  footnote: string;
}

function toneColor(t: Tone | undefined): string {
  return t === 'warn' ? WARN : t === 'bad' ? BAD : ACCENT;
}

/** Wrap body content in the shared quellbot layout. */
export function shell(a: ShellArgs): string {
  const data = a.data?.length
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;background:${PANEL2};border:1px solid ${LINE};border-radius:10px;">
    <tr><td style="padding:6px 16px;">${a.data
      .map(([k, v]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="padding:8px 0;font-size:12.5px;color:${FAINT};white-space:nowrap;">${escapeHtml(k)}</td>
        <td align="right" style="padding:8px 0 8px 16px;font-family:${MONO};font-size:12.5px;color:${INK};">${v}</td>
      </tr></table>`)
      .join('')}</td></tr>
  </table>`
    : '';
  const progress = a.progress
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:-8px 0 12px;"><tr><td style="height:6px;border-radius:999px;background:${LINE};font-size:0;line-height:0;">
      <div style="height:6px;width:${Math.max(0, Math.min(100, a.progress.pct))}%;border-radius:999px;background:${toneColor(a.progress.tone)};"></div></td></tr></table>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:${BG};padding:32px 16px;font-family:${SANS};color:${INK};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(a.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid ${LINE};border-radius:12px;overflow:hidden;">
    <tr><td style="padding:34px 36px 0;">
      <div style="font-weight:800;font-size:20px;letter-spacing:-0.03em;line-height:1;">quell<span style="color:${ACCENT};">bot</span></div>
    </td></tr>
    <tr><td style="padding:26px 36px 0;">
      ${a.kicker ? `<div style="font-family:${MONO};font-weight:600;font-size:10.5px;letter-spacing:0.09em;text-transform:uppercase;color:${toneColor(a.tone)};margin:0 0 12px;">${escapeHtml(a.kicker)}</div>` : ''}
      <h1 style="font-size:21px;line-height:1.25;margin:0 0 10px;font-weight:700;letter-spacing:-0.024em;">${escapeHtml(a.heading)}</h1>
      ${a.body}
      ${data}
      ${progress}
      ${a.cta ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 4px;"><tr><td style="background:${ACCENT};border-radius:8px;">
        <a href="${escapeAttr(a.cta.url)}" style="display:inline-block;color:${ON_ACCENT};text-decoration:none;font-weight:700;font-size:13.5px;padding:12px 20px;">${escapeHtml(a.cta.label)}</a>
      </td></tr></table>` : ''}
    </td></tr>
    <tr><td style="padding:26px 36px 34px;">
      <hr style="border:none;border-top:1px solid ${LINE};margin:0 0 16px;">
      <p style="font-size:11.5px;line-height:1.6;color:${FAINT};margin:0;">${a.footnote}</p>
    </td></tr>
  </table>
</body></html>`;
}

/** A paragraph in the body voice. */
export function p(html: string): string {
  return `<p style="font-size:13.5px;line-height:1.65;color:${DIM};margin:0 0 20px;">${html}</p>`;
}

/** A short labelled list, for "what happens next" style content. */
export function steps(items: string[]): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">${items
    .map(
      (it, i) => `<tr>
      <td valign="top" style="padding:0 10px 10px 0;width:22px;">
        <div style="width:22px;height:22px;border-radius:6px;background:${PANEL2};color:${DIM};font-family:${MONO};font-size:11px;font-weight:600;text-align:center;line-height:22px;">${i + 1}</div>
      </td>
      <td valign="top" style="padding:0 0 10px;font-size:13.5px;line-height:1.6;color:${DIM};">${it}</td>
    </tr>`,
    )
    .join('')}</table>`;
}

/** An inset panel, for quoting what quellbot actually did. */
export function panel(html: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:${PANEL2};border:1px solid ${LINE};border-radius:10px;">
    <tr><td style="padding:14px 16px;font-size:13.5px;line-height:1.6;color:${DIM};">${html}</td></tr>
  </table>`;
}

export function strong(text: string): string {
  return `<strong style="color:${INK};font-weight:600;">${escapeHtml(text)}</strong>`;
}

/** A machine-produced value, set in mono. */
export function mono(text: string): string {
  return `<span style="font-family:${MONO};color:${INK};">${escapeHtml(text)}</span>`;
}

export function link(url: string, label: string): string {
  return `<a href="${escapeAttr(url)}" style="color:${ACCENT};text-decoration:underline;">${escapeHtml(label)}</a>`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string);
}
export function escapeAttr(s: string): string {
  return s.replace(/["<>&]/g, (c) => ({ '"': '&quot;', '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string);
}

/** Strip tags for the plain-text alternative. Every send has one: a message
 *  with no text part scores worse with spam filters and is unreadable in
 *  text-only clients. */
export function toText(html: string): string {
  return html
    // Keep the destination: stripping tags first left "Finish setup" with no
    // URL at all in the text alternative, so a text-only client got a CTA that
    // went nowhere.
    .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const clean = label.replace(/<[^>]+>/g, '').trim();
      return clean && !clean.includes(href) ? `${clean} (${href})` : href;
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|tr|h1|table|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

const FOOT_ACCOUNT = 'You are receiving this because you have a quellbot account.';

/** Sent once, when an account is created. */
export function welcomeEmail(opts: { login: string; consoleUrl: string; docsUrl: string }): { subject: string; html: string } {
  return {
    subject: 'Welcome to quellbot',
    html: shell({
      kicker: 'Welcome',
      heading: 'Your account is ready.',
      preheader: 'Three connections, then quellbot works on its own.',
      body: p(`quellbot reviews every pull request, explains red CI, and turns the issues you assign it into pull requests, inside an ephemeral machine in your own cloud. It never merges. Three things to connect, then it works on its own.`),
      data: [
        ['Signed in as', mono('@' + opts.login)],
        ['01', mono('Install the GitHub App')],
        ['02', mono('Connect a model: Claude or Codex')],
        ['03', mono('Connect your Fly.io account')],
      ],
      cta: { label: 'Finish setup', url: opts.consoleUrl },
      footnote: `${FOOT_ACCOUNT} The how-to guide is at ${link(opts.docsUrl, opts.docsUrl.replace(/^https?:\/\//, ''))}.`,
    }),
  };
}

/**
 * Sent once, the first time quellbot actually does something on a repo.
 *
 * This is the moment the product either lands or does not, so it says what was
 * done and links straight to it rather than congratulating anyone.
 */
export function firstResultEmail(opts: {
  login: string;
  what: string;
  repo: string;
  url: string;
  consoleUrl: string;
}): { subject: string; html: string } {
  return {
    subject: `quellbot: first result on ${opts.repo}`,
    html: shell({
      kicker: 'Run complete',
      heading: 'Your first result is in.',
      preheader: `${opts.what} on ${opts.repo}.`,
      body: p(`quellbot just did its first piece of work on ${strong(opts.repo)}. Everything it produces is advisory: it opens pull requests and leaves comments, and never merges, never pushes to your default branch, never edits your CI.`),
      data: [
        ['Repository', mono(opts.repo)],
        ['Result', mono(opts.what)],
        ['Where', link(opts.url, opts.url.replace(/^https?:\/\//, ''))],
      ],
      cta: { label: 'See it on GitHub', url: opts.url },
      footnote: `${FOOT_ACCOUNT} This one is sent once, the first time quellbot does something. Follow every run in the ${link(opts.consoleUrl, 'console')}.`,
    }),
  };
}

/** Health alerts. One template, keyed on what the user has to DO about it. */
export function alertEmail(opts: {
  kind: 'credential_invalid' | 'budget_cap_reached';
  message: string;
  consoleUrl: string;
}): { subject: string; html: string } {
  const dead = opts.kind === 'credential_invalid';
  if (dead) {
    return {
      subject: 'quellbot: reconnect your model credential',
      html: shell({
        kicker: 'Credential · action needed',
        tone: 'bad',
        heading: 'Your model credential stopped working. Reconnect it to resume runs.',
        preheader: 'Runs are paused until you reconnect.',
        body: p(`${escapeHtml(opts.message)} Runs on that lane are paused: nothing failed and nothing is lost. Triggers keep queueing and resume the moment a valid credential lands.`),
        data: [
          ['Status', mono('runs paused')],
          ['Fix', mono('one command, one browser approval')],
        ],
        cta: { label: 'Reconnect', url: opts.consoleUrl },
        footnote: 'Sent for every credential failure, throttled to one a day. It cannot be turned off while runs are paused.',
      }),
    };
  }
  return {
    subject: 'quellbot: monthly budget cap reached',
    html: shell({
      kicker: 'Budget · cap reached',
      tone: 'warn',
      heading: 'Your monthly cap is used up.',
      preheader: 'New work waits until the cap resets or you raise it.',
      body: p(`${escapeHtml(opts.message)} New work waits until the cap resets or you raise it. Runs already in flight finish.`),
      data: [['Spent', mono('100% of the monthly cap')]],
      progress: { pct: 100, tone: 'warn' },
      cta: { label: 'Review caps', url: opts.consoleUrl },
      footnote: `The monthly cap is a soft stop. For a guaranteed dollar ceiling, set a spend limit with your model provider as well. ${FOOT_ACCOUNT}`,
    }),
  };
}

/** Sent once, when a subscription first becomes active. */
export function proReceiptEmail(opts: {
  login: string;
  plan: 'monthly' | 'yearly';
  priceLabel: string;
  renewsAt?: string | undefined;
  consoleUrl: string;
  refundUrl: string;
}): { subject: string; html: string } {
  return {
    subject: "quellbot: you're Pro",
    html: shell({
      kicker: 'Plan · receipt',
      heading: "You're Pro. Private repositories are unlocked.",
      preheader: 'One flat plan covers your whole account and organization.',
      body: p(`One flat plan covers your whole account and organization: no seats, no metering. Model and infra spend stays with your own providers, at their prices.`),
      data: [
        ['Account', mono('@' + opts.login)],
        ['Plan', mono(`Pro ${opts.plan} · ${opts.priceLabel}`)],
        ...(opts.renewsAt ? [['Renews', mono(opts.renewsAt)] as [string, string]] : []),
        ['Merchant', mono('Dodo Payments')],
      ],
      cta: { label: 'Open the console', url: opts.consoleUrl },
      footnote: `Cancel any time from Manage subscription; full refund within 14 days of your first payment. ${link(opts.refundUrl, 'Refund policy')}. Your receipt and invoice come separately from Dodo Payments, the merchant of record.`,
    }),
  };
}

/**
 * Sent when a deletion is accepted, to the address the account held a moment
 * before it was cleared.
 *
 * This is the one message people read line by line, usually because they are
 * checking that something they did not mean to do can be undone. So it says
 * exactly what is already gone, exactly what is not gone yet, and how to stop
 * the rest. It does not reassure, and it does not promise a purge date the
 * schedule does not guarantee.
 */
export function accountDeletedEmail(opts: {
  login: string;
  /** True when a paid subscription was cancelled as part of the deletion. */
  subscriptionCancelled: boolean;
  /** The day the paid period runs to, when there was one. */
  accessEndsOn?: string | undefined;
  consoleUrl: string;
  privacyUrl: string;
}): { subject: string; html: string } {
  return {
    subject: 'quellbot: your account is scheduled for deletion',
    html: shell({
      kicker: 'Account · deletion scheduled',
      tone: 'bad',
      heading: 'Your account is scheduled for deletion.',
      preheader: 'Credentials are already disconnected. Signing in again cancels the rest.',
      body:
        p(`Your model credential and your Fly.io token were deleted the moment you confirmed, and nothing can run on your behalf from now on. The account itself, your run history, and your activity are queued for removal and are purged on a schedule after that, not instantly.`) +
        p(`Two things are ${strong('not')} done for you. The quellbot GitHub App is still installed until you uninstall it from your GitHub settings, and anything quellbot already pushed, such as open pull requests and comments, stays in your repositories.`) +
        (opts.subscriptionCancelled
          ? p(`Your Pro subscription was cancelled as part of this. It will not be charged again${opts.accessEndsOn ? `, and the period you already paid for runs to ${mono(opts.accessEndsOn)}` : ''}. Dodo Payments, our merchant of record, sends its own confirmation.`)
          : '') +
        p(`To stop it, sign in again before the purge runs and the account comes back. You will have to reconnect your credentials, because those are already gone.`),
      data: [
        ['Account', mono('@' + opts.login)],
        ['Deleted now', mono('model credential, Fly token')],
        ['Queued for removal', mono('account, run history, activity')],
        ['Still yours to do', mono('uninstall the GitHub App')],
        ...(opts.subscriptionCancelled ? [['Subscription', mono('cancelled')] as [string, string]] : []),
      ],
      cta: { label: 'Sign in to cancel the deletion', url: opts.consoleUrl },
      footnote: `Sent because a deletion was requested for this account. If that was not you, sign in now to stop it, then check your GitHub security log. What we keep and for how long is in the ${link(opts.privacyUrl, 'privacy policy')}.`,
    }),
  };
}

/**
 * Sent when a subscription moves to cancelled, whichever side started it: the
 * customer portal, or quellbot cancelling on their behalf during a deletion.
 *
 * Cancelled is not the same as gone. quellbot keeps serving Pro until Dodo
 * moves the subscription to expired at the end of the paid period, so the date
 * is the whole content of this email.
 */
export function subscriptionCancelledEmail(opts: {
  login: string;
  /** The day Pro access ends, when the provider told us one. */
  accessEndsOn?: string | undefined;
  consoleUrl: string;
  refundUrl: string;
}): { subject: string; html: string } {
  return {
    subject: 'quellbot: your Pro subscription is cancelled',
    html: shell({
      kicker: 'Plan · cancelled',
      tone: 'warn',
      heading: 'Pro will not renew.',
      preheader: opts.accessEndsOn
        ? `Private repositories keep working until ${opts.accessEndsOn}.`
        : 'Private repositories keep working to the end of the period you paid for.',
      body:
        p(`Nothing is switched off today and nothing is deleted. You keep everything Pro does, private repositories included, ${opts.accessEndsOn ? `until ${strong(opts.accessEndsOn)}` : 'to the end of the period you have already paid for'}. After that the account drops to Free.`) +
        p(`Free is not a trial. quellbot keeps working on your ${strong('public')} repositories, unlimited, with no end date. Only private repositories need Pro.`) +
        p(`Resubscribing is one click in the console, and it picks up where you left off.`),
      data: [
        ['Account', mono('@' + opts.login)],
        ['Plan', mono('Pro · cancelled')],
        ...(opts.accessEndsOn ? [['Private repos until', mono(opts.accessEndsOn)] as [string, string]] : []),
        ['Then', mono('Free · public repositories')],
      ],
      cta: { label: 'Open the console', url: opts.consoleUrl },
      footnote: `${FOOT_ACCOUNT} Invoices and any refund come from Dodo Payments, the merchant of record. ${link(opts.refundUrl, 'Refund policy')}.`,
    }),
  };
}

/**
 * A report sent from the console's feedback widget, to the support inbox.
 *
 * The only template addressed to us rather than to a user, so it leads with
 * what a human needs to act: the words they wrote, then the context they never
 * had to be asked for. The promise is on the mail too, because whoever picks it
 * up has to know which clock they are on.
 */
export function feedbackEmail(opts: {
  categoryLabel: string;
  message: string;
  login: string;
  plan: 'free' | 'pro';
  email?: string | undefined;
  page: string;
  version: string;
  imageCount: number;
  promise: string;
  consoleUrl: string;
}): { subject: string; html: string } {
  const pro = opts.plan === 'pro';
  return {
    subject: `quellbot feedback${pro ? ' (Pro)' : ''}: ${opts.categoryLabel.toLowerCase()} from @${opts.login}`,
    html: shell({
      kicker: `Feedback · ${opts.categoryLabel}`,
      tone: pro ? 'warn' : 'accent',
      heading: `${opts.categoryLabel} from @${opts.login}`,
      preheader: opts.message.slice(0, 140),
      body:
        panel(escapeHtml(opts.message).split('\n').join('<br>')) +
        p(escapeHtml(opts.promise)),
      data: [
        ['Account', mono('@' + opts.login)],
        ['Plan', mono(pro ? 'Pro' : 'Free')],
        ...(opts.email ? [['Email', mono(opts.email)] as [string, string]] : []),
        ['Page', mono(opts.page)],
        ['Console version', mono(opts.version)],
        ['Screenshots', mono(String(opts.imageCount))],
      ],
      footnote: `Sent from the feedback widget in the console at ${link(opts.consoleUrl, opts.consoleUrl.replace(/^https?:\/\//, ''))}.${opts.email ? ' Replying to this message reaches them directly.' : ''}`,
    }),
  };
}
