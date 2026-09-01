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
import type { AccountSort, AdminPulse, AdminRunFilter } from '../domain/admin.ts';
import {
  ACCOUNT_FILTERS,
  ACCOUNT_FILTER_LABELS,
  ADMIN_RUN_FILTERS,
  ADMIN_RUN_FILTER_LABELS,
  encodeRunCursor,
  laneOf,
} from '../domain/admin.ts';
import type { AccountDetail, AccountFlag, AccountsPage, AccountsQuery, AdminPlans, AdminRunsView } from './admin-data.ts';
import { ACCOUNTS_PAGE_SIZE, ACCOUNT_FLAG_LABELS, ACCOUNT_PAGE_SIZES } from './admin-data.ts';
import { planNeedsAttention } from '../tenant/plan.ts';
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
function delta(now: number, prev: number, more: 'good' | 'bad', unit = ''): { text: string; tone: string } | null {
  if (now === prev) return null;
  const up = now > prev;
  const tone = (up ? more === 'good' : more === 'bad') ? 'ok' : 'bad';
  // No previous window to divide by. The absolute change, and for a tile that
  // already shows a percentage the unit says which kind: "+15" beside "15%"
  // could be fifteen points or fifteen runs.
  if (prev === 0) return { text: `${up ? '+' : ''}${now - prev}${unit}`, tone };
  const pct = Math.round(((now - prev) / prev) * 100);
  return { text: `${pct > 0 ? '+' : ''}${pct}%`, tone };
}

function statWithDelta(o: { kicker: string; value: string; now: number; prev: number; more: 'good' | 'bad'; unit?: string; note?: string; child?: string }): string {
  const d = delta(o.now, o.prev, o.more, o.unit ?? '');
  return statCard({
    kicker: o.kicker,
    value: o.value,
    ...(d ? { delta: d.text, deltaTone: d.tone } : {}),
    ...(o.note ? { note: o.note } : {}),
    ...(o.child ? { child: o.child } : {}),
  });
}

/** The section switch, so the rail keeps one Admin entry. */
function adminTabs(active: 'pulse' | 'accounts' | 'runs'): string {
  const tab = (id: typeof active, href: string, label: string) =>
    `<a class="chip${active === id ? ' on' : ''}" href="${href}">${label}</a>`;
  return `<div class="chips mb16">${tab('pulse', '/app/admin', 'Pulse')}${tab('accounts', '/app/admin/accounts', 'Accounts')}${tab('runs', '/app/admin/runs', 'All runs')}</div>`;
}

/** A flag badge, in the tone that says how much it matters. */
function flagPill(flag: AccountFlag): string {
  const m = ACCOUNT_FLAG_LABELS[flag];
  return `<span class="pill ${m.tone}"><span class="dot"></span>${m.label}</span>`;
}

/** How long ago, against the page's own clock rather than the browser's. */
function since(at: Date | null | undefined, now: Date): string {
  if (!at) return 'never';
  const s = Math.max(0, (now.getTime() - at.getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 864e2) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 864e2)}d ago`;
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
      unit: ' pts',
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

  // Two columns that each own their whole height. Failures sit under the chart
  // that explains them rather than spanning the page beneath both, which left a
  // slab of dead space in this column whenever the chart was short.
  return `${adminTabs('pulse')}${stats}${second}
  <div class="grid2">
    <div class="col">
      <div class="card p0"><div class="cardpad bb"><div class="cardtitle">Why runs end badly</div></div><div class="cardpad">${errors}</div></div>
      <div class="card p0"><div class="cardpad bb"><div class="cardhead" style="margin-bottom:0"><div class="cardtitle">Recent failures</div><a href="/app/admin/runs?filter=failed">All failed runs</a></div></div><div class="admscroll">${failures}</div></div>
    </div>
    <div class="card p0"><div class="cardpad bb"><div class="cardhead" style="margin-bottom:0"><div class="cardtitle">Newest accounts</div><a href="/app/admin/accounts?sort=newest">All accounts</a></div></div><div class="admscroll">${signups}</div></div>
  </div>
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

/**
 * The accounts list: an operator's working surface rather than a feed.
 *
 * A real table, because that is what the job is. The operator is comparing
 * accounts against each other on the same axes (what they spend, when they were
 * last here, what is wrong with them), and a stack of prose rows makes you read
 * every one to compare any two. Columns line up, numbers are tabular, and the
 * headers are the sort control, so the thing you want to order by is the thing
 * you click.
 *
 * One toolbar rather than four stacked rows of chips: search, buckets, and a
 * page size, with the sort living in the headers.
 */
export function viewAdminAccounts(page: AccountsPage, q: AccountsQuery): string {
  const href = (o: Partial<AccountsQuery>): string => {
    const p = new URLSearchParams();
    const filter = o.filter ?? q.filter;
    const sort = o.sort ?? q.sort;
    const search = o.q === undefined ? q.q : o.q;
    const limit = o.limit ?? q.limit;
    const n = o.page ?? 1;
    if (filter !== 'all') p.set('filter', filter);
    if (sort !== 'recent') p.set('sort', sort);
    if (search) p.set('q', search);
    if (limit !== ACCOUNTS_PAGE_SIZE) p.set('per', String(limit));
    if (n > 1) p.set('page', String(n));
    const s = p.toString();
    return s ? `/app/admin/accounts?${s}` : '/app/admin/accounts';
  };

  const chips = ACCOUNT_FILTERS.map((f) => {
    const n = page.counts[f] ?? 0;
    // Changing the bucket restarts paging: page 4 of one bucket is not a
    // position in another.
    return `<a class="chip${q.filter === f ? ' on' : ''}" href="${escapeAttr(href({ filter: f, page: 1 }))}">${ACCOUNT_FILTER_LABELS[f]}${n ? ` <span class="mono sm faint">${n}</span>` : ''}</a>`;
  }).join('');

  /**
   * A column header, and where it sorts, the control for sorting by it.
   *
   * aria-sort belongs on the columnheader, not on the link inside it: assistive
   * technology is not required to honour it anywhere else.
   */
  const th = (label: string, sort: AccountSort | null, cls = ''): string => {
    if (!sort) return `<div role="columnheader" class="admth ${cls}">${label}</div>`;
    const on = q.sort === sort;
    return `<div role="columnheader" class="admth-h ${cls}"${on ? ' aria-sort="descending"' : ''}>
      <a class="admth admth-s${on ? ' on' : ''}" href="${escapeAttr(href({ sort, page: 1 }))}">${label}${on ? ' <span class="arrow" aria-hidden="true">&darr;</span>' : ''}<span class="sr-only">, sort by ${label.toLowerCase()}</span></a>
    </div>`;
  };

  const head = `<div role="row" class="admrow admhead">
    ${th('Account', null, 'c-who')}
    ${th('Plan', null, 'c-plan')}
    ${th('Attention', null, 'c-flags')}
    ${th('Runs', 'runs', 'c-n')}
    ${th('Spend', 'spend', 'c-n')}
    ${th('Joined', 'newest', 'c-when')}
    ${th('Active', 'recent', 'c-when')}
  </div>`;

  const rows = page.rows.length
    ? page.rows
        .map((r) => {
          const plan = r.deletedAt
            ? '<span class="pill dim"><span class="dot"></span>Deleted</span>'
            : r.plan === 'pro'
              ? `<span class="pill ok"><span class="dot"></span>${escapeHtml(r.planId === 'pro-yearly' ? 'Yearly' : 'Pro')}</span>`
              : '<span class="pill dim"><span class="dot"></span>Free</span>';
          const flags = r.flags.length
            ? r.flags.map(flagPill).join('')
            : '<span class="faint xs">&mdash;</span>';
          // The row is a row and the login is a link, rather than an anchor
          // wearing role="row": that override replaces the native link role, so
          // a screen reader announced a focusable row that never said it
          // navigated anywhere. The anchor stretches over the row with a
          // pseudo-element, so clicking anywhere still opens the account while
          // the link keeps its own semantics and its own focus.
          return `<div role="row" class="admrow">
      <span role="rowheader" class="c-who min0"><span class="who block"><a class="rowlink" href="/app/admin/accounts/${encodeURIComponent(r.login)}">@${escapeHtml(r.login)}</a>${r.isAdmin ? ' <span class="mono xs faint">admin</span>' : ''}</span>
      <span class="sub block mono">${escapeHtml(r.email ?? r.invitedBy)}</span></span>
      <span role="cell" class="c-plan">${plan}</span>
      <span role="cell" class="c-flags">${flags}</span>
      <span role="cell" class="c-n"><span class="num">${r.ledger.runs}</span><span class="sub block mono">${r.installations} inst &middot; ${r.repos} ovr</span></span>
      <span role="cell" class="c-n"><span class="num">${money(r.ledger.costCents)}</span><span class="sub block mono">${r.ledger.prs} PR &middot; ${r.ledger.failed} bad</span></span>
      <span role="cell" class="c-when mono" data-l="joined">${since(r.createdAt, page.now)}</span>
      <span role="cell" class="c-when mono" data-l="active">${since(r.ledger.lastActiveAt, page.now)}</span></div>`;
        })
        .join('')
    : emptyState('No accounts here', q.q ? 'Nothing matches that search.' : 'Nothing in this bucket yet.');

  const perPage = ACCOUNT_PAGE_SIZES.map(
    (n: number) => `<a class="chip xs${q.limit === n ? ' on' : ''}" href="${escapeAttr(href({ limit: n, page: 1 }))}">${n}</a>`,
  ).join('');

  // Always present, even on one page: an operator needs to know how many there
  // are and where they are, and a control that appears and disappears is one
  // you have to look for.
  const from = page.total === 0 ? 0 : (page.page - 1) * q.limit + 1;
  const to = Math.min(page.total, page.page * q.limit);
  const pager = `<div class="admfoot">
    <span class="dim sm">${page.total === 0 ? 'No accounts' : `${from}&ndash;${to} of ${humanCount(page.total, 'account')}`}</span>
    <span class="grow"></span>
    <span class="dim xs">Per page</span><span class="chips inline">${perPage}</span>
    ${page.pages > 1
      ? `<a class="btn btns sm${page.page > 1 ? '' : ' off'}" href="${escapeAttr(href({ page: page.page - 1 }))}"${page.page > 1 ? '' : ' aria-hidden="true" tabindex="-1"'}>&larr; Previous</a>
         <span class="dim sm mono">${page.page}/${page.pages}</span>
         <a class="btn btns sm${page.page < page.pages ? '' : ' off'}" href="${escapeAttr(href({ page: page.page + 1 }))}"${page.page < page.pages ? '' : ' aria-hidden="true" tabindex="-1"'}>Next &rarr;</a>`
      : ''}
  </div>`;

  const toolbar = `<div class="admtools">
    <form method="GET" action="/app/admin/accounts" class="searchbox" role="search">
      ${q.filter !== 'all' ? `<input type="hidden" name="filter" value="${escapeAttr(q.filter)}">` : ''}
      ${q.sort !== 'recent' ? `<input type="hidden" name="sort" value="${escapeAttr(q.sort)}">` : ''}
      ${q.limit !== ACCOUNTS_PAGE_SIZE ? `<input type="hidden" name="per" value="${escapeAttr(String(q.limit))}">` : ''}
      <input type="search" name="q" placeholder="Search a login or email&hellip;" aria-label="Search accounts" maxlength="120" autocomplete="off" value="${escapeAttr(q.q ?? '')}">
    </form>
    <div class="chips inline">${chips}</div>
    ${q.q ? `<a class="btn btns sm" href="${escapeAttr(href({ q: '', page: 1 }))}">Clear search</a>` : ''}
  </div>`;

  // The pager sits outside role="table": a table's children may only be rows
  // and rowgroups, and a footer among them is invalid.
  return `${adminTabs('accounts')}
  ${toolbar}
  <div class="card p0 admtable">
    <div role="table" aria-label="Accounts">${head}<div role="rowgroup">${rows}</div></div>
    ${pager}
  </div>`;
}

/**
 * One account, for when someone emails support.
 *
 * Everything that answers "why is it not working for them": what they have
 * connected, what state their subscription is in, what their last runs did.
 * Read-only, like the rest of this surface.
 */
export function viewAdminAccount(d: AccountDetail, now: Date): string {
  const a = d.account;
  const status = a.subscriptionStatus;
  const kv = (k: string, v: string) => `<div class="kv sans"><span class="k">${k}</span><span class="v">${v}</span></div>`;
  const yesNo = (ok: boolean, yes: string, no: string) =>
    ok ? `<span class="ok">${escapeHtml(yes)}</span>` : `<span class="faint">${escapeHtml(no)}</span>`;

  const identity = `<div class="card"><div class="cardhead"><div class="cardtitle">Account</div>${a.role === 'admin' ? '<span class="pill accent"><span class="dot"></span>Operator</span>' : ''}</div>
    ${kv('Login', `@${escapeHtml(a.login)}`)}
    ${kv('Email', a.email ? escapeHtml(a.email) : '<span class="faint">none on file</span>')}
    ${kv('Joined', escapeHtml(a.createdAt.toISOString().slice(0, 10)))}
    ${kv('Origin', escapeHtml(a.invitedBy))}
    ${kv('Terms', a.termsVersion ? `v${escapeHtml(a.termsVersion)} accepted ${escapeHtml((a.termsAcceptedAt ?? a.createdAt).toISOString().slice(0, 10))}` : '<span class="warn">never accepted</span>')}
    ${a.deletedAt ? kv('Deleted', `<span class="bad">${escapeHtml(a.deletedAt.toISOString().slice(0, 10))}</span>`) : ''}
    ${kv('Installations', String(d.installationIds.length))}
  </div>`;

  const billing = `<div class="card"><div class="cardhead"><div class="cardtitle">Billing</div></div>
    ${kv('Plan', status ? escapeHtml(a.planId === 'pro-yearly' ? 'Pro yearly' : a.planId ?? 'pro') : '<span class="faint">Free, never subscribed</span>')}
    ${kv('Status', status ? `<span class="${planNeedsAttention(status) ? 'bad' : ''}">${escapeHtml(status)}</span>` : '&mdash;')}
    ${kv('Renews', a.subscriptionRenewsAt ? escapeHtml(a.subscriptionRenewsAt.toISOString().slice(0, 10)) : '&mdash;')}
    ${kv('Dodo customer', a.dodoCustomerId ? `<span class="mono">${escapeHtml(a.dodoCustomerId)}</span>` : '&mdash;')}
    ${kv('Dodo subscription', a.dodoSubscriptionId ? `<span class="mono">${escapeHtml(a.dodoSubscriptionId)}</span>` : '&mdash;')}
    ${kv('Monthly cap', d.monthlyCapCents == null ? '<span class="faint">deployment default</span>' : money(d.monthlyCapCents))}
  </div>`;

  const connections = `<div class="card"><div class="cardhead"><div class="cardtitle">Connections</div></div>
    ${kv('Claude', d.claude ? `${escapeHtml(d.claude.kind)} &middot; <span class="mono">${escapeHtml(d.claude.lastFour)}</span>` : yesNo(false, '', 'not connected'))}
    ${kv('Codex', d.codex ? `${escapeHtml(d.codex.kind)} &middot; <span class="mono">${escapeHtml(d.codex.lastFour)}</span>${d.codexRejectedAt ? ' <span class="bad">rejected</span>' : ''}` : yesNo(false, '', 'not connected'))}
    ${kv('Fly runner', d.fly ? `${escapeHtml(d.fly.app)} &middot; <span class="mono">${escapeHtml(d.fly.lastFour)}</span>` : yesNo(false, '', 'not connected'))}
    ${kv('Default lane', escapeHtml(a.defaultLane ?? 'claude'))}
    ${kv('Welcome mail', a.welcomeEmailAt ? escapeHtml(a.welcomeEmailAt.toISOString().slice(0, 10)) : '<span class="faint">not sent</span>')}
    ${kv('First result mail', a.firstResultEmailAt ? escapeHtml(a.firstResultEmailAt.toISOString().slice(0, 10)) : '<span class="faint">not sent</span>')}
  </div>`;

  const repos = d.repos.length
    ? d.repos
        .map(
          (r) =>
            `<div class="actrow"><span class="grow min0"><span class="t block">${escapeHtml(r.repo)}</span><span class="m block">${escapeHtml(r.settings.lane ?? a.defaultLane ?? 'claude')}${r.settings.model ? ` &middot; ${escapeHtml(r.settings.model)}` : ''}</span></span>
      <span class="r">${r.settings.enabled === false ? '<span class="pill dim"><span class="dot"></span>Off</span>' : '<span class="pill ok"><span class="dot"></span>On</span>'}</span></div>`,
        )
        .join('')
    : emptyState('No repository overrides', 'Every repo uses the account defaults.');

  const runs = d.runs.length
    ? d.runs
        .map(
          (r) =>
            `<div class="actrow">${pill(r.status)}
      <span class="grow min0"><span class="t block">${escapeHtml(r.repo)} #${r.issueNumber}${r.prNumber ? ` &rarr; PR #${r.prNumber}` : ''}</span>
      <span class="m block">${escapeHtml(laneOf(r.model))} &middot; ${escapeHtml(r.model.replace('claude-', ''))}${r.errorCode ? ` &middot; ${escapeHtml(r.errorCode)}` : ''}</span></span>
      <span class="r"><span class="cost block">${money(r.costCents)}</span><span class="when block">${since(r.createdAt, now)}</span></span></div>`,
        )
        .join('')
    : emptyState('No runs', 'This account has never triggered one.');

  return `<a href="/app/admin/accounts" class="backlink mb16"><span class="arr">&larr;</span>All accounts</a>
  ${d.flags.length ? `<div class="chips mb16">${d.flags.map(flagPill).join('')}</div>` : ''}
  <div class="stats">
    ${statCard({ kicker: 'Fix runs', value: String(d.ledger.runs), note: `${d.ledger.prs} opened a PR, ${d.ledger.failed} failed` })}
    ${statCard({ kicker: 'Their model spend', value: money(d.ledger.costCents), note: 'all time, billed by their provider' })}
    ${statCard({ kicker: 'Repo overrides', value: String(d.repos.length), note: humanCount(d.installationIds.length, 'installation') })}
    ${statCard({ kicker: 'Last active', value: since(d.ledger.lastActiveAt, now), note: 'either ledger' })}
  </div>
  <div class="grid2">${identity}${billing}</div>
  <div class="grid2 mt16">${connections}
    <div class="card p0"><div class="cardpad bb"><div class="cardtitle">Repositories</div></div><div>${repos}</div></div>
  </div>
  <div class="card p0 mt16"><div class="cardpad bb"><div class="cardhead" style="margin-bottom:0"><div class="cardtitle">Recent runs</div><a href="/app/admin/runs">All runs</a></div></div><div>${runs}</div></div>`;
}
