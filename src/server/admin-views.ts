/**
 * The operator's pages: /app/admin (Pulse) and /app/admin/runs.
 *
 * Rendered in the same shell as the rest of the console and built from the same
 * primitives, so there is one design system rather than a second one that drifts
 * (which is exactly what happened to /ops: its own palette, its own markup, and
 * an unescaped innerHTML render).
 *
 * Every value on these pages comes from another tenant's data, so every value
 * is escaped on the way out: escapeHtml for text, escapeAttr inside attributes.
 */
import type { AdminPulse, AdminRunFilter } from '../domain/admin.ts';
import { ADMIN_RUN_FILTERS, ADMIN_RUN_FILTER_LABELS, encodeRunCursor, laneOf } from '../domain/admin.ts';
import type { AdminPlans, AdminRunsView } from './admin-data.ts';
import {
  escapeAttr,
  escapeHtml,
  emptyState,
  humanCount,
  money,
  pill,
  rel,
  dur,
  sparkline,
  statCard,
} from './dashboard.ts';

/** How many runs one admin page shows. */
export const ADMIN_RUNS_PAGE_SIZE = 30;
/** How many back-cursors a URL is allowed to carry, as on the console feed. */
const CURSOR_STACK_MAX = 40;

/**
 * A period-over-period delta.
 *
 * `more` says which direction is good, because the same arithmetic reads as
 * healthy for signups and alarming for failures. A previous window of zero has
 * no percentage (dividing by it yields Infinity, and "+∞%" on the first day is
 * noise), so it renders as the absolute change instead.
 */
function delta(now: number, prev: number, more: 'good' | 'bad'): { text: string; tone: string } | null {
  if (now === prev) return null;
  const up = now > prev;
  const tone = (up ? more === 'good' : more === 'bad') ? 'ok' : 'bad';
  if (prev === 0) return { text: `${up ? '+' : ''}${now - prev}`, tone };
  const pct = Math.round(((now - prev) / prev) * 100);
  return { text: `${pct > 0 ? '+' : ''}${pct}%`, tone };
}

function statWithDelta(o: { kicker: string; value: string; now: number; prev: number; more: 'good' | 'bad'; note?: string; child?: string }): string {
  const d = delta(o.now, o.prev, o.more);
  return statCard({
    kicker: o.kicker,
    value: o.value,
    ...(d ? { delta: d.text, deltaTone: d.tone } : {}),
    ...(o.note ? { note: o.note } : {}),
    ...(o.child ? { child: o.child } : {}),
  });
}

/** The Pulse / All runs switch, so the rail keeps one Admin entry. */
function adminTabs(active: 'pulse' | 'runs'): string {
  const tab = (id: 'pulse' | 'runs', href: string, label: string) =>
    `<a class="chip${active === id ? ' on' : ''}" href="${href}">${label}</a>`;
  return `<div class="chips mb16">${tab('pulse', '/app/admin', 'Pulse')}${tab('runs', '/app/admin/runs', 'All runs')}</div>`;
}

export function viewAdminPulse(p: AdminPulse, plans: AdminPlans, days: number): string {
  const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);
  const runFailPct = pct(p.runs.failedWindow, p.runs.window);
  const prevFailPct = pct(p.runs.failedPrevWindow, p.runs.prevWindow);
  const spend = p.runs.costCentsWindow + p.activity.costCentsWindow;
  const work = p.runs.window + p.activity.window;

  const stats = `<div class="stats">
    ${statWithDelta({
      kicker: `Signups &middot; ${days}d`,
      value: String(p.signups.window),
      now: p.signups.window,
      prev: p.signups.prevWindow,
      more: 'good',
      note: `${p.signups.total} total${p.signups.deleted ? `, ${p.signups.deleted} deleted` : ''}`,
      child: sparkline(p.signups.daily.map((d) => d.n)),
    })}
    ${statCard({
      kicker: `Active accounts &middot; ${days}d`,
      value: String(p.activeAccounts),
      note: p.signups.total > 0 ? `${pct(p.activeAccounts, p.signups.total)}% of all accounts` : 'no accounts yet',
    })}
    ${statCard({
      kicker: 'Pro subscribers',
      value: String(plans.pro),
      note: `${money(plans.mrrCents)} MRR, derived from list prices`,
    })}
    ${statWithDelta({
      kicker: `Work &middot; ${days}d`,
      value: String(work),
      // Both ledgers, because both are in the value above: comparing fix runs
      // alone would move the number without moving the delta whenever review or
      // triage volume changed.
      now: work,
      prev: p.runs.prevWindow + p.activity.prevWindow,
      more: 'good',
      note: `${humanCount(p.runs.window, 'fix run')}, ${p.activity.window} review/triage/reply`,
      child: sparkline(p.runs.daily.map((d) => d.n)),
    })}
  </div>`;

  const second = `<div class="stats">
    ${statWithDelta({
      kicker: `Failed runs &middot; ${days}d`,
      value: `${runFailPct}%`,
      // Rates, not counts. Twenty failures in two hundred runs is the same
      // health as ten in a hundred, and comparing the counts would call that a
      // doubling.
      now: runFailPct,
      prev: prevFailPct,
      more: 'bad',
      note: `${p.runs.failedWindow} of ${p.runs.window}`,
      child: sparkline(p.runs.failedDaily.map((d) => d.n)),
    })}
    ${statCard({
      kicker: `Pull requests &middot; ${days}d`,
      value: String(p.runs.prsWindow),
      note: p.runs.window > 0 ? `${pct(p.runs.prsWindow, p.runs.window)}% of fix runs opened one` : 'no runs yet',
    })}
    ${statCard({
      kicker: `Customer model spend &middot; ${days}d`,
      value: money(spend),
      note: 'billed to their provider, never to us',
    })}
    ${statCard({
      kicker: 'Needs attention',
      value: String(plans.needsAttention + plans.cancelling),
      note: `${plans.needsAttention} payment problem, ${plans.cancelling} cancelling, ${plans.renewingSoon} renewing in 14d`,
    })}
  </div>`;

  const errors = p.errorBuckets.length
    ? (() => {
        const max = p.errorBuckets[0]?.n ?? 1;
        const total = p.errorBuckets.reduce((n, b) => n + b.n, 0);
        return `<div class="spendlist">${p.errorBuckets
          .slice(0, 8)
          .map(
            (b, i) =>
              `<div><div class="hd"><span class="nm">${escapeHtml(b.code)}</span><span class="amt">${b.n}</span></div><span class="bar${i === 0 ? ' top' : ''}" style="width:${Math.max(3, Math.round((b.n / max) * 100))}%"></span></div>`,
          )
          .join('')}<div class="ft"><span class="k">${days} days</span><span class="v">${total}</span></div></div>`;
      })()
    : emptyState('No failures', `Nothing has ended badly in ${days} days.`);

  const signups = p.recentSignups.length
    ? p.recentSignups
        .map(
          (s) =>
            `<div class="actrow"><span class="grow min0"><span class="t block">@${escapeHtml(s.login)}</span><span class="m block">${escapeHtml(s.invitedBy)}</span></span>
            <span class="r"><span class="when block">${s.createdAt.getTime() > 0 ? rel(s.createdAt.toISOString()) : 'this boot'}</span></span></div>`,
        )
        .join('')
    : emptyState('No accounts yet', 'The first sign-in creates one.');

  const failures = p.recentFailures.length
    ? p.recentFailures
        .map(
          (r) =>
            `<a class="actrow" href="/app/admin/runs?filter=failed"><span class="grow min0"><span class="t block">${escapeHtml(r.repo)} #${r.issueNumber}</span><span class="m block">${escapeHtml(r.errorCode ?? r.status)}</span></span>
            <span class="r"><span class="when block">${rel(r.createdAt.toISOString())}</span></span></a>`,
        )
        .join('')
    : emptyState('Nothing failing', 'No run has ended in a bad state.');

  return `${adminTabs('pulse')}${stats}${second}
  <div class="grid2">
    <div class="card p0"><div class="cardpad bb"><div class="cardtitle">Why runs end badly</div></div><div class="cardpad">${errors}</div></div>
    <div class="card p0"><div class="cardpad bb"><div class="cardtitle">Newest accounts</div></div><div>${signups}</div></div>
  </div>
  <div class="card p0 mt16"><div class="cardpad bb"><div class="cardhead" style="margin-bottom:0"><div class="cardtitle">Recent failures</div><a href="/app/admin/runs?filter=failed">All failed runs</a></div></div><div>${failures}</div></div>
  <p class="dim xs mt12">Every figure is deployment-wide and read-only. MRR multiplies live subscriptions by list price: it knows nothing about discounts, refunds, proration or tax.</p>`;
}

/**
 * The system-wide run list.
 *
 * Keyset paging, like the console's own feed, so this stays affordable when the
 * ledger has a hundred thousand rows: forward is a cursor, backward is the
 * stack of cursors already visited, carried as repeated `?p=`.
 */
export function viewAdminRuns(page: AdminRunsView, q: { filter: AdminRunFilter; lane?: 'claude' | 'codex'; repo?: string; before?: string }, url: URL): string {
  const href = (o: { filter?: AdminRunFilter; lane?: string; before?: string | null; stack?: string[] }): string => {
    const p = new URLSearchParams();
    const filter = o.filter ?? q.filter;
    const lane = o.lane === undefined ? q.lane : o.lane;
    if (filter !== 'all') p.set('filter', filter);
    if (lane) p.set('lane', lane);
    if (q.repo) p.set('repo', q.repo);
    if (o.before) p.set('before', o.before);
    for (const c of o.stack ?? []) p.append('p', c);
    const s = p.toString();
    return s ? `/app/admin/runs?${s}` : '/app/admin/runs';
  };

  const chips = ADMIN_RUN_FILTERS.map((f) => {
    // Changing the narrowing restarts paging: a cursor from one filter names a
    // position that need not exist under another.
    const on = q.filter === f;
    const n = page.counts[f] ?? 0;
    return `<a class="chip${on ? ' on' : ''}" href="${escapeAttr(href({ filter: f, before: null, stack: [] }))}">${ADMIN_RUN_FILTER_LABELS[f]}${n ? ` <span class="mono sm faint">${n}</span>` : ''}</a>`;
  }).join('');

  const lanes = (['claude', 'codex'] as const)
    .map(
      (l) =>
        `<a class="chip${q.lane === l ? ' on' : ''}" href="${escapeAttr(href({ lane: q.lane === l ? '' : l, before: null, stack: [] }))}">${l}</a>`,
    )
    .join('');

  const rows = page.rows.length
    ? page.rows
        .map((r) => {
          const owner = r.login ? `@${escapeHtml(r.login)}` : `install ${r.installationId}`;
          return `<div class="actrow">${pill(r.status)}
        <span class="grow min0"><span class="t block">${escapeHtml(r.repo)} #${r.issueNumber}${r.prNumber ? ` &rarr; PR #${r.prNumber}` : ''}</span>
        <span class="m block">${owner} &middot; ${escapeHtml(laneOf(r.model))} &middot; ${escapeHtml(r.model.replace('claude-', ''))}${r.errorCode ? ` &middot; ${escapeHtml(r.errorCode)}` : ''}</span></span>
        <span class="r"><span class="cost block">${money(r.costCents)}</span><span class="when block">${dur(r.createdAt.toISOString(), r.finishedAt ? r.finishedAt.toISOString() : null)} &middot; ${rel(r.createdAt.toISOString())}</span></span></div>`;
        })
        .join('')
    : emptyState('No runs here', 'Nothing matches this narrowing yet.');

  const stack = url.searchParams.getAll('p').filter((c) => c.length <= 200).slice(-CURSOR_STACK_MAX);
  const newerTo = q.before ? href({ before: stack[stack.length - 1] ?? null, stack: stack.slice(0, -1) }) : null;
  const olderTo = page.next
    ? href({
        before: encodeRunCursor(page.next),
        stack: q.before ? [...stack, q.before].slice(-CURSOR_STACK_MAX) : stack,
      })
    : null;
  const pager =
    newerTo || olderTo
      ? `<div class="streampager">
      <a class="btn btns sm${newerTo ? '' : ' off'}" href="${escapeAttr(newerTo ?? '/app/admin/runs')}"${newerTo ? '' : ' aria-hidden="true" tabindex="-1"'}>&larr; Newer</a>
      <span class="pgnote dim sm">${page.rows.length ? `Page ${stack.length + (q.before ? 1 : 0) + 1} &middot; ${humanCount(page.counts[q.filter] ?? 0, 'run')}` : ''}</span>
      <a class="btn btns sm${olderTo ? '' : ' off'}" href="${escapeAttr(olderTo ?? '/app/admin/runs')}"${olderTo ? '' : ' aria-hidden="true" tabindex="-1"'}>Older &rarr;</a>
    </div>`
      : '';

  return `${adminTabs('runs')}
  <div class="chips mb16">${chips}</div>
  <div class="chips mb16">${lanes}</div>
  ${q.repo ? `<p class="dim sm mb12">Filtered to <span class="mono">${escapeHtml(q.repo)}</span>. <a href="/app/admin/runs">Clear</a></p>` : ''}
  <div class="card p0"><div>${rows}</div></div>
  ${pager}`;
}
