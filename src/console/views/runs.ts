import type { InstallStatus, RunRow, RunsPage, RunsQuery } from '../types.ts';
import { FEED_FILTERS, FEED_FILTER_LABELS, asFeedFilter } from '../../domain/feed.ts';
import { dur, escapeAttr, escapeHtml, humanCount, money, rel, utcDay } from '../format.ts';
import { isLive, pill, rowHref, statusMeta, statusTone } from '../components.ts';

/** Rows per page of the run feed. Keyset-paginated, so this is a real bound. */
const RUNS_PAGE_SIZE = 25;

/** How many previous-page cursors a URL carries before "Newer" walks back to
 *  the newest page instead. Keeps a deep-paged link from growing without end. */
const CURSOR_STACK_MAX = 40;

/**
 * Read `/app/runs?...` into the store query. Every value is length-capped:
 * these reach a SQL predicate, and an unbounded search string is a way to make
 * one account's page expensive for everybody.
 */
export function runsQueryFrom(url: URL): RunsQuery {
  const p = url.searchParams;
  const trimmed = (key: string, max: number) => (p.get(key) ?? '').trim().slice(0, max);
  const repo = trimmed('repo', 140);
  const q = trimmed('q', 120);
  const before = trimmed('before', 200);
  return {
    filter: asFeedFilter(p.get('filter')),
    limit: RUNS_PAGE_SIZE,
    ...(repo ? { repo } : {}),
    ...(q ? { q } : {}),
    ...(before ? { before } : {}),
  };
}

/** A `/app/runs` link that keeps the current narrowing and swaps the position. */
function runsHref(query: RunsQuery, stack: string[], before: string | null): string {
  const p = new URLSearchParams();
  if (query.filter !== 'all') p.set('filter', query.filter);
  if (query.repo) p.set('repo', query.repo);
  if (query.q) p.set('q', query.q);
  if (before) p.set('before', before);
  for (const c of stack) p.append('p', c);
  const qs = p.toString();
  return qs ? `/app/runs?${qs}` : '/app/runs';
}

/**
 * The run stream: every card is one thing quellbot produced, newest first, one
 * bounded page at a time. The chip counts come from the same narrowing as the
 * rows, so what a chip promises is what clicking it shows.
 */
export function viewRuns(page: RunsPage, query: RunsQuery, inst: InstallStatus, url: URL): string {
  const chips = FEED_FILTERS.map((id) => {
    const n = page.counts[id];
    // A bucket with nothing in it is noise, unless it is "All" or the one the
    // user is standing in (which must stay clickable to show it is empty).
    if (id !== 'all' && n === 0 && query.filter !== id) return '';
    const href = runsHref({ ...query, filter: id }, [], null);
    return `<a href="${escapeAttr(href)}" class="chip${query.filter === id ? ' on' : ''}">${FEED_FILTER_LABELS[id]}${n ? ` <span class="mono sm faint">${n}</span>` : ''}</a>`;
  }).join('');

  // The repository picker offers what the account has installed, plus whatever
  // it is currently filtered to (so a link to a since-removed repo still reads).
  const repos = [...new Set([...(inst.repos ?? []), ...(query.repo ? [query.repo] : [])])].sort();
  const picker = repos.length
    ? `<form class="repopick" method="GET" action="/app/runs">
        ${query.filter === 'all' ? '' : `<input type="hidden" name="filter" value="${escapeAttr(query.filter)}">`}
        ${query.q ? `<input type="hidden" name="q" value="${escapeAttr(query.q)}">` : ''}
        <label class="sr-only" for="runrepo">Repository</label>
        <select id="runrepo" name="repo" onchange="this.form.submit()">
          <option value=""${query.repo ? '' : ' selected'}>All repositories</option>
          ${repos.map((r) => `<option value="${escapeAttr(r)}"${query.repo?.toLowerCase() === r.toLowerCase() ? ' selected' : ''}>${escapeHtml(r)}</option>`).join('')}
        </select>
        <noscript><button class="btn btns sm" type="submit">Filter</button></noscript>
      </form>`
    : '';

  const body = page.rows.length
    ? dayGroups(page.rows)
        .map(([day, list]) => `<div class="dayk kick">${day}</div>${list.map((r) => streamCard(r)).join('')}`)
        .join('')
    : `<div class="card"><div class="empty">${emptyBody(page, query)}</div></div>`;

  // Both bounds matter: the stack comes straight off the URL, and it is written
  // back into every link on the page.
  const stack = url.searchParams
    .getAll('p')
    .filter((c) => c.length <= 200)
    .slice(-CURSOR_STACK_MAX);
  const newerTo = query.before ? runsHref(query, stack.slice(0, -1), stack[stack.length - 1] ?? null) : null;
  const olderTo = page.next ? runsHref(query, query.before ? [...stack, query.before].slice(-CURSOR_STACK_MAX) : stack, page.next) : null;
  const pager =
    newerTo || olderTo
      ? `<div class="streampager">
        <a class="btn btns sm${newerTo ? '' : ' off'}" href="${escapeAttr(newerTo ?? '/app/runs')}"${newerTo ? '' : ' aria-hidden="true" tabindex="-1"'}>&larr; Newer</a>
        <span class="pgnote dim sm">${page.rows.length ? `Page ${stack.length + (query.before ? 1 : 0) + 1} &middot; ${humanCount(page.counts[query.filter], 'run')}` : ''}</span>
        <a class="btn btns sm${olderTo ? '' : ' off'}" href="${escapeAttr(olderTo ?? '/app/runs')}"${olderTo ? '' : ' aria-hidden="true" tabindex="-1"'}>Older &rarr;</a>
      </div>`
      : '';

  return `${searchNote(query)}<div class="streamtools"><div class="chips">${chips}</div>${picker}</div><div class="stream">${body}</div>${pager}`;
}

/** A line saying what the page is narrowed to, with a way back out of it. */
function searchNote(query: RunsQuery): string {
  if (!query.q && !query.repo) return '';
  const bits = [
    ...(query.q ? [`matching &ldquo;${escapeHtml(query.q)}&rdquo;`] : []),
    ...(query.repo ? [`in ${escapeHtml(query.repo)}`] : []),
  ];
  return `<div class="row-c gap8 dim sm" style="margin:0 0 12px">
    <span>Showing runs ${bits.join(' ')}.</span>
    <a href="${escapeAttr(runsHref({ filter: query.filter, limit: query.limit }, [], null))}">Clear</a>
  </div>`;
}

/** The right "nothing here" copy for why this page came back empty. */
function emptyBody(page: RunsPage, query: RunsQuery): string {
  if (query.q || query.repo) {
    return `<div class="t">Nothing matches this search</div><div class="b mt4">Try a different repository or search term.</div>`;
  }
  if (page.counts.all) return `<div class="t">Nothing matches this filter</div><div class="b mt4">Try another filter.</div>`;
  return `<div class="t">Nothing yet</div><div class="b mt4">Trigger an issue in an installed repository, or mention quellbot on a pull request. Every run lands here as it happens.</div>`;
}

/**
 * Group a page's rows by calendar day (UTC), not by elapsed 24h windows: a run
 * at 23:30 yesterday is "Yesterday" at 00:30 today. Grouping is per page, so a
 * day that straddles a page boundary simply gets its header again.
 */
function dayGroups(rows: readonly RunRow[]): Array<[string, RunRow[]]> {
  const now = Date.now();
  const dayKey = (iso: string) => {
    const d = Math.round((utcDay(now) - utcDay(Date.parse(iso))) / 864e5);
    if (d <= 0) return 'Today';
    if (d === 1) return 'Yesterday';
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  };
  const groups: Array<[string, RunRow[]]> = [];
  for (const r of rows) {
    const k = dayKey(r.createdAt);
    const g = groups[groups.length - 1];
    if (g && g[0] === k) g[1].push(r);
    else groups.push([k, [r]]);
  }
  return groups;
}

function streamCard(r: RunRow): string {
  const fix = !r.kind || r.kind === 'hotfix';
  const href = rowHref(r);
  const kind =
    ({ review: 'Review', ci_triage: 'CI triage', reply: 'Reply', hotfix: 'Hotfix' } as Record<string, string>)[r.kind ?? ''] ?? 'Fix';
  const ref = r.issue ? `${escapeHtml(r.repo)}#${r.issue}` : escapeHtml(r.repo);
  const title = escapeHtml(r.title || 'Run ' + r.id.slice(0, 8));
  const live = isLive(r.status);
  let mid = '';
  let foot = '';
  if (fix) {
    mid = stageStrip(r.status);
    const tail = r.prNumber
      ? `<span class="acc">Pull request #${r.prNumber} ↗</span>`
      : live
        ? `<span class="faint">${r.subPhase ? escapeHtml(r.subPhase) : 'alive'} ${dur(r.createdAt, null)}</span>`
        : statusTone(r.status) === 'bad'
          ? `<span class="bad">${escapeHtml(statusMeta(r.status).label)}</span>`
          : '';
    foot = `<span class="dim">${escapeHtml(r.model.replace('claude-', ''))}</span><span class="dim">${money(r.costCents)}</span>${r.finishedAt ? `<span class="dim">${dur(r.createdAt, r.finishedAt)}</span>` : ''}<span class="grow"></span>${tail}`;
  } else {
    const where =
      r.kind === 'review'
        ? 'posted as a PR review · advisory'
        : r.kind === 'ci_triage'
          ? 'comment on the failing check'
          : r.kind === 'reply'
            ? 'reply on the thread'
            : '';
    foot = `<span class="dim">${where}</span>${r.costCents ? `<span class="dim">${money(r.costCents)}</span>` : ''}<span class="grow"></span>${r.url ? '<span class="acc">Open on GitHub ↗</span>' : ''}`;
  }
  return `<a href="${href}" class="card scard${live ? ' live' : ''}">
    <div class="scard-h"><span class="kick${fix ? ' accent' : ''}">${kind}</span><span class="mono xs faint">${ref}</span><span class="grow"></span><span class="mono xs faint">${rel(r.createdAt)}</span>${pill(r.status)}</div>
    <div class="scard-t">${title}</div>
    ${mid}
    <div class="scard-f mono xs">${foot}</div>
  </a>`;
}

/** Where a fix run is in its five visible stages, as a horizontal strip. */
const STAGE: Record<string, number> = { queued: 0, preparing: 0, running: 1, policy_check: 2, publishing: 3, pr_opened: 5 };
function stageStrip(status: string): string {
  const names = ['Sandbox', 'Agent', 'Policy gate', 'Push', 'PR'];
  const live = isLive(status);
  const tone = statusTone(status);
  let stage = STAGE[status];
  if (stage === undefined) stage = status === 'policy_blocked' ? 2 : 1; // terminal failures stop mid-pipeline
  return `<div class="stages">${names
    .map((n, i) => {
      let cls = '',
        glyph = '';
      if (i < stage) {
        cls = 'done';
        glyph = '✓';
      } else if (i === stage) {
        if (live) cls = 'now';
        else if (tone === 'bad') {
          cls = 'stop';
          glyph = '!';
        } else if (status === 'no_fix') {
          cls = 'done';
          glyph = '✓';
        }
      }
      const sep = i < names.length - 1 ? `<span class="stg-sep${i < stage ? ' done' : ''}"></span>` : '';
      return `<span class="stg ${cls}"><i>${glyph}</i>${n}</span>${sep}`;
    })
    .join('')}</div>`;
}
