/**
 * Email layout and templates.
 *
 * Email clients are not browsers. They strip <style> blocks, ignore flexbox and
 * grid, and several still lay out with tables, so everything here is a table
 * with inline styles. That is why this looks like 2005 HTML: it is the format
 * that survives Gmail, Outlook and Apple Mail unchanged.
 *
 * Every message goes through `shell()` so there is one place to change the
 * branding, and so a new template cannot forget the footer or the preheader.
 */

const ACCENT = '#5c7d08'; // the light-theme accent: readable on white mail
const INK = '#111210';
const DIM = '#625f58';
const FAINT = '#9a968c';
const LINE = '#e7e4dd';

export interface Cta {
  label: string;
  url: string;
}

export interface ShellArgs {
  /** The <h1>. Say what happened, not "Hello". */
  heading: string;
  /**
   * The grey line under the subject in an inbox list. Without it, clients
   * scrape the first text in the body, which is usually the logo.
   */
  preheader: string;
  /** Body HTML: already-escaped fragments only. */
  body: string;
  cta?: Cta | undefined;
  /** Small print under the rule. Explains why they got this. */
  footnote: string;
}

/** Wrap body content in the shared quellbot layout. */
export function shell(a: ShellArgs): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#f6f5f2;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${INK};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(a.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid ${LINE};border-radius:16px;overflow:hidden;">
    <tr><td style="padding:28px 32px 4px;">
      <div style="font-weight:800;font-size:21px;letter-spacing:-0.02em;">quell<span style="color:${ACCENT};">bot</span></div>
    </td></tr>
    <tr><td style="padding:8px 32px 0;">
      <h1 style="font-size:21px;line-height:1.3;margin:12px 0 10px;font-weight:700;letter-spacing:-0.02em;">${escapeHtml(a.heading)}</h1>
      ${a.body}
      ${a.cta ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 4px;"><tr><td style="background:${ACCENT};border-radius:10px;">
        <a href="${escapeAttr(a.cta.url)}" style="display:inline-block;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 24px;">${escapeHtml(a.cta.label)}</a>
      </td></tr></table>` : ''}
    </td></tr>
    <tr><td style="padding:22px 32px 28px;">
      <hr style="border:none;border-top:1px solid ${LINE};margin:0 0 14px;">
      <p style="font-size:12px;line-height:1.6;color:${FAINT};margin:0;">${a.footnote}</p>
    </td></tr>
  </table>
</body></html>`;
}

/** A paragraph in the body voice. */
export function p(html: string): string {
  return `<p style="font-size:15px;line-height:1.65;color:${DIM};margin:0 0 14px;">${html}</p>`;
}

/** A short labelled list, for "what happens next" style content. */
export function steps(items: string[]): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 8px;">${items
    .map(
      (it, i) => `<tr>
      <td valign="top" style="padding:0 10px 10px 0;width:22px;">
        <div style="width:22px;height:22px;border-radius:6px;background:#f2efe9;color:${DIM};font-size:12px;font-weight:700;text-align:center;line-height:22px;">${i + 1}</div>
      </td>
      <td valign="top" style="padding:0 0 10px;font-size:14.5px;line-height:1.6;color:${DIM};">${it}</td>
    </tr>`,
    )
    .join('')}</table>`;
}

/** An inset panel, for quoting what quellbot actually did. */
export function panel(html: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 16px;background:#faf9f6;border:1px solid ${LINE};border-radius:10px;">
    <tr><td style="padding:14px 16px;font-size:14px;line-height:1.6;color:${DIM};">${html}</td></tr>
  </table>`;
}

export function strong(text: string): string {
  return `<strong style="color:${INK};font-weight:600;">${escapeHtml(text)}</strong>`;
}

export function link(url: string, label: string): string {
  return `<a href="${escapeAttr(url)}" style="color:${ACCENT};text-decoration:none;">${escapeHtml(label)}</a>`;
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
    .replace(/<\/(p|tr|h1|table)>/gi, '\n')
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
  const body = [
    p(`You are signed in as ${strong('@' + opts.login)}. quellbot is an AI teammate for your repositories: it plans and builds fixes as pull requests, reviews every PR against your conventions, and tells you why CI broke.`),
    p(`Three things to connect, and then it works on its own:`),
    steps([
      `${strong('Install the GitHub App')} on the repositories it should watch.`,
      `${strong('Connect a model')}, Claude or Codex. You bring your own credential, so you pay your provider directly and we never mark it up.`,
      `${strong('Connect Fly.io')}. Every run happens in a throwaway machine in your own account, never on ours.`,
    ]),
    p(`After that, open an issue whose title starts with ${strong('quell:')} and quellbot will post a plan, then a pull request. It never merges. You approve everything.`),
  ].join('');
  return {
    subject: 'Welcome to quellbot',
    html: shell({
      heading: 'Welcome to quellbot',
      preheader: 'Connect GitHub, a model, and Fly, and quellbot starts working on its own.',
      body,
      cta: { label: 'Finish setup', url: opts.consoleUrl },
      footnote: `${FOOT_ACCOUNT} New here? The setup guide is at ${link(opts.docsUrl, opts.docsUrl.replace(/^https?:\/\//, ''))}.`,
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
  const body = [
    p(`quellbot just did its first piece of work on ${strong(opts.repo)}.`),
    panel(`${strong(opts.what)}<br><span style="font-size:13px;">${link(opts.url, opts.url.replace(/^https?:\/\//, ''))}</span>`),
    p(`Everything it produces is advisory. It opens pull requests and leaves comments; it never merges, never pushes to your default branch, and never edits your CI.`),
    p(`If the result was not useful, the two settings worth trying first are the ${strong('model lane')} and the ${strong('review profile')}, both under Connections and Triggers.`),
  ].join('');
  return {
    subject: `quellbot: first result on ${opts.repo}`,
    html: shell({
      heading: 'Your first result is in',
      preheader: `${opts.what} on ${opts.repo}.`,
      body,
      cta: { label: 'See it in the console', url: opts.consoleUrl },
      footnote: `${FOOT_ACCOUNT} This one is sent once, the first time quellbot does something. It will not repeat.`,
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
  const body = [
    p(escapeHtml(opts.message)),
    p(
      dead
        ? `Runs are paused until a working credential is connected. Reconnecting takes one command and one browser approval.`
        : `New work is on hold until the cap resets or you raise it. Note that the monthly cap is a ${strong('soft')} stop: for a guaranteed ceiling, set a spend limit with your model provider as well.`,
    ),
  ].join('');
  return {
    subject: dead ? 'quellbot: reconnect your model credential' : 'quellbot: monthly budget cap reached',
    html: shell({
      heading: dead ? 'Your model connection stopped working' : 'Your monthly budget cap was reached',
      preheader: dead ? 'Runs are paused until you reconnect.' : 'New work is on hold until the cap resets.',
      body,
      cta: { label: dead ? 'Reconnect' : 'Review your budget', url: opts.consoleUrl },
      footnote: `${FOOT_ACCOUNT} Alerts are throttled to one per type per day, and you can turn them off by removing your email in the console.`,
    }),
  };
}

/** Admin invitation. */
export function inviteEmail(opts: { inviteUrl: string; invitedBy: string }): { subject: string; html: string } {
  const body = [
    p(`${strong(opts.invitedBy)} invited you to quellbot, an AI teammate that turns issues into reviewed pull requests, reviews every PR, and triages failed CI.`),
    p(`Sign in with GitHub to set it up on your repositories.`),
    p(`<span style="font-size:13px;">Or paste this link into your browser:<br>${link(opts.inviteUrl, opts.inviteUrl)}</span>`),
  ].join('');
  return {
    subject: "You're invited to quellbot",
    html: shell({
      heading: "You're invited",
      preheader: `${opts.invitedBy} invited you to quellbot.`,
      body,
      cta: { label: 'Accept invitation', url: opts.inviteUrl },
      footnote: 'You received this because someone invited you to quellbot. If you were not expecting it, ignore this email.',
    }),
  };
}
