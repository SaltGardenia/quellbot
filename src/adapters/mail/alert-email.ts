/**
 * Alert email layout and templates.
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
      .map(
        ([k, v]) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="padding:8px 0;font-size:12.5px;color:${FAINT};white-space:nowrap;">${escapeHtml(k)}</td>
        <td align="right" style="padding:8px 0 8px 16px;font-family:${MONO};font-size:12.5px;color:${INK};">${v}</td>
      </tr></table>`,
      )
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
      ${
        a.cta
          ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 4px;"><tr><td style="background:${ACCENT};border-radius:8px;">
        <a href="${escapeAttr(a.cta.url)}" style="display:inline-block;color:${ON_ACCENT};text-decoration:none;font-weight:700;font-size:13.5px;padding:12px 20px;">${escapeHtml(a.cta.label)}</a>
      </td></tr></table>`
          : ''
      }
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

/** A machine-produced value, set in mono. */
function mono(text: string): string {
  return `<span style="font-family:${MONO};color:${INK};">${escapeHtml(text)}</span>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string);
}
function escapeAttr(s: string): string {
  return s.replace(/["<>&]/g, (c) => ({ '"': '&quot;', '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string);
}

/** Strip tags for the plain-text alternative. Every send has one: a message
 *  with no text part scores worse with spam filters and is unreadable in
 *  text-only clients. */
export function toText(html: string): string {
  return (
    html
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
      .trim()
  );
}

const FOOT_ACCOUNT = 'You are receiving this because your GitHub account signs in to this quellbot instance.';

/** Health alerts. One template, keyed on what the user has to DO about it. */
export function alertEmail(opts: { kind: 'credential_invalid' | 'budget_cap_reached'; message: string; consoleUrl: string }): {
  subject: string;
  html: string;
} {
  const dead = opts.kind === 'credential_invalid';
  if (dead) {
    return {
      subject: 'quellbot: reconnect your model credential',
      html: shell({
        kicker: 'Credential · action needed',
        tone: 'bad',
        heading: 'Your model credential stopped working. Reconnect it to resume runs.',
        preheader: 'Runs are paused until you reconnect.',
        body: p(
          `${escapeHtml(opts.message)} Runs on that lane are paused: nothing failed and nothing is lost. Triggers keep queueing and resume the moment a valid credential lands.`,
        ),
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
