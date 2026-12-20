/**
 * The console UI kit: small markup builders every view shares, so a pill or a
 * card reads the same on every page. Pure functions of their arguments.
 */
import type { RunRow } from './types.ts';
import { escapeAttr, escapeHtml } from './format.ts';

/** The bare wordless mark. `draw` runs the stroke-on animation once. */
function LOGO(size: number, draw = false): string {
  return `<svg class="mark${draw ? ' draw' : ''}" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="M6 32H15L22 15 30 49 36 25 40 32H46" fill="none" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><rect x="50" y="25.5" width="7.5" height="13" rx="1.5"/></svg>`;
}

/** Mark plus wordmark, the lockup used in the rail and on the sign-in page. */
export function LOGO_LOCKUP(size: number, draw = false): string {
  return `<span class="logo">${LOGO(size, draw)}<span class="word"><b>quell</b><span class="q">bot</span></span></span>`;
}

/**
 * Icon set. The stroke glyphs are Lucide (ISC) restroked to a uniform 1.7; the
 * three brand marks are Simple Icons (CC0) and are filled rather than stroked.
 * Colour comes from `currentColor`, so tint by setting `color` on the parent,
 * never by putting fill/stroke on the glyph.
 */
const ICONS: Record<string, { d: string; fill?: true }> = {
  activity: {
    d: `<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>`,
  },
  'arrow-right': { d: `<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>` },
  bell: {
    d: `<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>`,
  },
  book: { d: `<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/>` },
  'chart-column': { d: `<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>` },
  check: { d: `<path d="M20 6 9 17l-5-5"/>` },
  'circle-alert': { d: `<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>` },
  'circle-check': { d: `<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>` },
  copy: {
    d: `<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>`,
  },
  'external-link': {
    d: `<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>`,
  },
  'git-pull-request': {
    d: `<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><line x1="6" x2="6" y1="9" y2="21"/>`,
  },
  'key-round': {
    d: `<path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>`,
  },
  'layout-grid': {
    d: `<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>`,
  },
  'link-2': { d: `<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>` },
  mail: { d: `<path d="m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7"/><rect x="2" y="4" width="20" height="16" rx="2"/>` },
  'message-square': { d: `<path d="M22 17a2 2 0 0 1-2 2H6l-4 4V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z"/>` },
  moon: { d: `<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>` },
  plus: { d: `<path d="M5 12h14"/><path d="M12 5v14"/>` },
  search: { d: `<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>` },
  settings: {
    d: `<path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915"/><circle cx="12" cy="12" r="3"/>`,
  },
  sun: {
    d: `<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>`,
  },
  terminal: { d: `<path d="M12 19h8"/><path d="m4 17 6-6-6-6"/>` },
  x: { d: `<path d="M18 6 6 18"/><path d="m6 6 12 12"/>` },
  zap: {
    d: `<path d="M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z"/>`,
  },
  github: {
    fill: true,
    d: `<title>GitHub</title><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/>`,
  },
  anthropic: {
    fill: true,
    d: `<title>Anthropic</title><path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/>`,
  },
  flydotio: {
    fill: true,
    d: `<title>Fly.io</title><path d="M11.987 0c-2.45-.01-5.002.925-6.541 2.897-1.17 1.502-1.664 3.474-1.49 5.356.29 2.112 1.476 3.96 2.676 5.672a41.5 41.5 0 0 0 4.216 4.831c-1.063.832-1.943 2.286-1.357 3.644.821 2.32 4.665 2.05 5.122-.372.39-1.288-.694-2.533-1.428-3.309 2.388-2.431 4.706-5.036 6.17-8.145.595-1.32.902-2.802.614-4.24-.28-2.341-1.823-4.473-3.967-5.46C14.76.266 13.364.016 11.987 0m-.236 1.577v15.534C9.881 13.483 7.724 9.266 8.73 5.069c.35-1.539 1.253-3.309 3.02-3.492m1.996.04c1.534.357 3.031 1.096 3.906 2.48 1.3 1.93 1.318 4.55.1 6.521-1.268 2.395-3.06 4.463-4.916 6.415 1.472-2.974 3.074-6.106 3.182-9.5-.043-2.08-.438-4.612-2.272-5.916M11.97 20.103c.848.342 1.597 1.983.153 2.173-.664.15-1.367-.599-.995-1.222.213-.355.488-.73.842-.95"/>`,
  },
};

export function icon(name: string, size = 17, cls = ''): string {
  const i = ICONS[name];
  if (!i) return '';
  return `<svg data-icon="${name}"${i.fill ? ' data-fill' : ''} width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false"${cls ? ` class="${cls}"` : ''}>${i.d}</svg>`;
}

/** One health tile: kicker, metric, optional delta, note, and a child chart. */
export function statCard(o: { kicker: string; value: string; delta?: string; deltaTone?: string; note?: string; child?: string }): string {
  return `<div class="statcard">
    <div class="kick">${o.kicker}</div>
    <div class="statrow"><span class="statnum">${o.value}</span>${o.delta ? `<span class="delta ${o.deltaTone ?? ''}">${o.delta}</span>` : ''}</div>
    ${o.note ? `<div class="statnote">${o.note}</div>` : ''}
    ${o.child ? `<div class="statchild">${o.child}</div>` : ''}
  </div>`;
}

/** A filled progress bar. `size` is '', 'sm' or 'lg'; `fill` a `.fill-*` class. */
export function track(pct: number, fill = 'fill-accent', size = ''): string {
  return `<div class="track${size ? ' ' + size : ''}"><span style="width:${Math.max(0, Math.min(100, pct))}%" class="${fill}"></span></div>`;
}

/**
 * Daily run counts, oldest first; the last bar lights up when today has runs.
 * The buckets are aggregated by the store, not counted from rows, so the chart
 * is honest for an account with thousands of runs rather than for the newest
 * page of them.
 */
export function sparkline(days: readonly number[]): string {
  if (!days.length) return '';
  const max = Math.max(1, ...days);
  const last = days.length - 1;
  return `<div class="spark">${days
    .map((v, i) => `<span class="${i === last && v > 0 ? 'on' : ''}" style="height:${Math.max(8, Math.round((v / max) * 100))}%"></span>`)
    .join('')}</div>`;
}

/**
 * Where a feed row goes when clicked.
 *
 * Every row in the feed has a detail page now, a review and a reply included,
 * so this is uniform: the console is the hub and the detail page carries the
 * link out to GitHub. Rows used to send anything that was not a fix run to a
 * run id that could not exist, which rendered "Run not found" on activity the
 * account plainly owns.
 */
export function rowHref(r: RunRow): string {
  return `/app/run/${encodeURIComponent(r.id)}`;
}

/** A hover/focus explainer bubble next to a label. */
export function hint(text: string): string {
  return `<span class="hint-q"><span class="q" tabindex="0" role="button" aria-label="${escapeAttr(text)}">?</span><span class="tip" role="tooltip">${escapeHtml(text)}</span></span>`;
}

export function pill(status: string): string {
  const m = statusMeta(status);
  // An unknown status is shown as itself, so it is escaped like any stored text.
  return `<span class="pill ${m.tone}${m.live ? ' live' : ''}"><span class="dot"></span>${escapeHtml(m.label)}</span>`;
}
export function statusMeta(status: string): { label: string; tone: 'ok' | 'warn' | 'bad' | 'dim'; live: boolean } {
  const map: Record<string, { label: string; tone: 'ok' | 'warn' | 'bad' | 'dim'; live?: boolean }> = {
    queued: { label: 'Queued', tone: 'dim', live: true },
    preparing: { label: 'Preparing', tone: 'warn', live: true },
    running: { label: 'Running', tone: 'warn', live: true },
    policy_check: { label: 'Policy check', tone: 'warn', live: true },
    publishing: { label: 'Publishing', tone: 'warn', live: true },
    pr_opened: { label: 'PR opened', tone: 'ok' },
    review: { label: 'Reviewed', tone: 'ok' },
    ci_triage: { label: 'CI triage', tone: 'warn' },
    reply: { label: 'Replied', tone: 'dim' },
    hotfix: { label: 'Hotfix PR', tone: 'ok' },
    no_fix: { label: 'No fix', tone: 'dim' },
    policy_blocked: { label: 'Policy blocked', tone: 'bad' },
    budget_exceeded: { label: 'Budget exceeded', tone: 'bad' },
    crashed: { label: 'Crashed', tone: 'bad' },
    credential_invalid: { label: 'Credential invalid', tone: 'bad' },
    rate_limited: { label: 'Rate limited', tone: 'bad' },
    superseded: { label: 'Superseded', tone: 'dim' },
  };
  const m = map[status] ?? { label: status, tone: 'dim' as const };
  return { label: m.label, tone: m.tone, live: Boolean(m.live) };
}
export function statusTone(status: string): 'ok' | 'warn' | 'bad' | 'dim' {
  return statusMeta(status).tone;
}
export function isLive(status: string): boolean {
  return statusMeta(status).live;
}
export function emptyState(title: string, body: string): string {
  return `<div class="empty"><div class="t">${title}</div><div class="b">${body}</div></div>`;
}

/** The one-line result banner a form redirect lands on, read from the query. */
export function flash(url: URL): string {
  const q = url.searchParams;
  const msg = q.get('msg') ?? '';
  const m = escapeHtml(msg);
  if (q.get('claude') === 'ok') return banner('ok', `Claude connected. ${m}`);
  if (q.get('claude') === 'bad') return banner('bad', `Claude token not saved - ${m}`);
  if (q.get('claude') === 'cleared') return banner('', 'Claude credential disconnected.');
  if (q.get('fly') === 'ok') return banner('ok', `Fly.io connected. ${m}`);
  if (q.get('fly') === 'partial') return banner('warn', m);
  if (q.get('fly') === 'bad') return banner('bad', `Fly not saved - ${m}`);
  if (q.get('fly') === 'cleared') return banner('', 'Fly.io disconnected.');
  if (q.get('codex') === 'ok') return banner('ok', `Codex connected. ${m}`);
  if (q.get('codex') === 'bad') return banner('bad', `Codex key not saved - ${m}`);
  if (q.get('codex') === 'cleared') return banner('', 'Codex credential disconnected.');
  if (q.get('lane') === 'ok') return banner('ok', 'Model defaults saved.');
  if (q.get('lane') === 'bad') return banner('bad', m);
  if (q.get('repo') === 'ok') return banner('ok', 'Repository settings saved.');
  if (q.get('repo') === 'bad') return banner('bad', m);
  return '';
}
export function banner(tone: string, msg: string): string {
  return `<div class="banner ${tone}"><div class="msg">${msg}</div></div>`;
}
