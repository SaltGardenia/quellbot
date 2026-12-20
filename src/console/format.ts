/**
 * Text and number formatting for the console. Pure functions, no markup.
 */

/** Calendar day (UTC) an instant falls in, so grouping is by date, not by elapsed hours. */
export function utcDay(ms: number): number {
  const x = new Date(ms);
  return Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate());
}

/** Plain-English name for a stored credential kind. */
export function credLabel(kind: string): string {
  if (kind === 'claude_oauth_token') return 'oauth token';
  if (kind === 'chatgpt_token') return 'chatgpt subscription';
  if (kind.endsWith('api_key')) return 'api key';
  return kind.replace(/_/g, ' ');
}

export function money(cents: number): string {
  return '$' + (Math.max(0, cents) / 100).toFixed(2);
}
/** Format a small USD amount, keeping sub-cent figures visible (Fly infra estimates). */
export function usd(n: number): string {
  const v = Math.max(0, n);
  if (v > 0 && v < 0.01) return '$' + v.toFixed(4);
  return '$' + v.toFixed(2);
}
export function rel(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 864e2) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 864e2)}d ago`;
}
export function dur(fromIso: string, toIso: string | null): string {
  const end = toIso ? Date.parse(toIso) : Date.now();
  const s = Math.max(0, (end - Date.parse(fromIso)) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  return `${Math.floor(s / 60)}m ${Math.floor(s % 60)}s`;
}
export function initials(s: string): string {
  const base = s
    .replace(/@/g, '')
    .split(/[^a-zA-Z0-9]/)
    .filter(Boolean);
  return ((base[0]?.[0] ?? '') + (base[1]?.[0] ?? base[0]?.[1] ?? '')).toUpperCase() || s.slice(0, 2).toUpperCase();
}
export function humanCount(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
export function monthLabel(): string {
  return new Date().toLocaleString('en-US', { month: 'long', year: 'numeric' });
}
/**
 * Escape text for HTML. Quotes are escaped too, so the result is safe inside
 * a quoted attribute as well as between tags: a helper that is only safe in
 * one of the two is one misplaced call away from an injection.
 */
export function escapeHtml(s: string): string {
  return s.replace(/["'<>&]/g, (c) => ({ '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] as string);
}
/** The same escape, named for where it is used: inside an attribute value. */
export const escapeAttr = escapeHtml;
/**
 * A link target that is safe to put in an `href`: an absolute http(s) URL, or
 * '' for anything else. Escaping keeps a value inside its attribute, but a
 * `javascript:` URL is dangerous without breaking out of anything, so a link
 * built from stored data (a run's GitHub URL, say) goes through this as well
 * as `escapeAttr`.
 */
export function safeHref(url: string | null | undefined): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch {
    return '';
  }
}
