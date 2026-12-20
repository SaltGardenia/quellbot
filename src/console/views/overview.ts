import type { DashboardDeps, InstallStatus, RunRow, Snapshot } from '../types.ts';
import type { RepoUsage } from '../../domain/feed.ts';
import { credLabel, escapeAttr, escapeHtml, humanCount, money, rel } from '../format.ts';
import { emptyState, icon, pill, rowHref, sparkline, statCard, track } from '../components.ts';
import { hasRunner } from '../account.ts';

/**
 * Overview: the dashboard. Four health tiles, the pull requests waiting on a
 * human, and a two-column body of live activity, spend, and model lanes. Every
 * number is derived from the snapshot and the tenant record, never stored, so
 * the page cannot drift from what the account actually is.
 */
export function viewOverview(deps: DashboardDeps, login: string, snap: Snapshot, inst: InstallStatus): string {
  const claudeCred = deps.tenant.accountCredentialInfo(login);
  const codexCred = deps.tenant.accountCodexCredentialInfo(login);
  const missing: string[] = [];
  // Installing the App is a separate GitHub flow from OAuth sign-in; without it
  // no repos are connected and nothing ever runs, so surface it first.
  if (!inst.installed) missing.push('install the GitHub App');
  if (!claudeCred && !codexCred) missing.push('connect a model credential');
  if (!hasRunner(deps, login)) missing.push('connect a Fly.io runner');
  const missingText = missing.length === 2 ? missing.join(' and ') : missing.join(', ');
  const setup = missing.length
    ? `<div class="setupbar">
        <div class="setup-ico">${icon('circle-check', 19)}</div>
        <div class="grow"><div class="setup-t">Finish setting up quellbot</div><div class="dim sm">${missing.length} step${missing.length === 1 ? '' : 's'} left: ${missingText}.</div></div>
        <a class="btn btnp" href="/app/setup">Open setup</a>
      </div>`
    : '';

  // "Waiting on you" is every fix run whose pull request is STILL OPEN, not
  // every run that once opened one: a PR the owner merged or closed is history,
  // not a review request, and it kept sitting here demanding one. The tile
  // beside the list counts the same predicate, so the number and the rows
  // always agree. Both lists arrive bounded from the store; the counts beside
  // them are aggregates, so none of this grows with the account's history.
  const waiting = snap.waiting;
  const usage = snap.usage;
  const spendCents = snap.subsidized ? snap.subsidizedCents : snap.spendCents;
  const spendPct = snap.monthlyCapCents > 0 ? Math.min(100, Math.round((snap.spendCents / snap.monthlyCapCents) * 100)) : 0;

  const services = [
    { icon: 'github', name: 'GitHub App', ok: inst.installed },
    deps.runnerBackend === 'docker'
      ? { icon: 'terminal', name: 'Docker runner', ok: true }
      : { icon: 'flydotio', name: 'Fly.io runner', ok: hasRunner(deps, login) },
  ];
  const lanes = accountLanes(deps, login, snap);
  const unhealthy = [...services, ...lanes].filter((x) => !x.ok).length;

  const tiles = [
    statCard({
      kicker: 'Waiting on you',
      value: String(snap.waitingTotal),
      delta: snap.counts.active ? `${snap.counts.active} in flight` : '',
      deltaTone: 'accent',
      note: 'pull requests to review',
    }),
    statCard({
      kicker: 'Runs &middot; 30d',
      value: String(usage.runs),
      note: `${usage.prs} PR${usage.prs === 1 ? '' : 's'} &middot; ${usage.noFix} no-fix &middot; ${usage.blocked} blocked`,
      child: sparkline(usage.daily),
    }),
    statCard({
      kicker: 'Spend &middot; 30d',
      value: money(spendCents),
      note: snap.subsidized ? 'subscription &middot; not billed' : `of ${money(snap.monthlyCapCents)} monthly cap`,
      child: snap.subsidized ? '' : track(spendPct),
    }),
    statCard({
      kicker: 'Connections',
      value: unhealthy ? `${unhealthy} need attention` : 'All verified',
      note: `${humanCount(lanes.length, 'lane')} &middot; ${humanCount(services.length, 'service')}`,
      child: `<div class="conntile">${[...services, ...lanes]
        .map(
          (x) =>
            `<span class="svc" title="${escapeAttr(x.name)}" style="color:${x.ok ? 'var(--dim)' : 'var(--warn)'}">${icon(x.icon, 15)}<span class="dot" style="background:${x.ok ? 'var(--ok)' : 'var(--warn)'}"></span></span>`,
        )
        .join('')}<a href="/app/connections">Manage &rarr;</a></div>`,
    }),
  ].join('');

  // No slice here: the store already bounds this list (WAITING_LIMIT), and the
  // card holds a ceiling of its own, so a second copy of the number would only
  // be somewhere for the two to disagree.
  const waitingBody = waiting.length
    ? waiting
        .map(
          (r) =>
            `<a class="waitrow" href="https://github.com/${escapeAttr(r.repo)}/pull/${r.prNumber}" target="_blank" rel="noopener">${icon('git-pull-request', 16)}<span class="grow min0"><span class="t block">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</span><span class="m block">${escapeHtml(r.repo)} #${r.prNumber}</span></span><span class="age">${rel(r.createdAt)}</span><span class="go">Review &rarr;</span></a>`,
        )
        .join('')
    : emptyState(
        'Nothing waiting on you',
        'When quellbot opens a pull request it lands here until you review it. It never merges anything itself.',
      );

  const activity = snap.recent.length
    ? snap.recent.map((r) => activityRow(r)).join('')
    : emptyState(
        'Nothing yet',
        'Trigger an issue in an installed repository, or mention quellbot on a pull request. Every run lands here as it happens.',
      );

  return `${setup}
  <div class="stats">${tiles}</div>
  <div class="card p0 mb16 waitcard">
    <div class="cardhead"><span class="cardtitle">Waiting on your review${snap.waitingTotal ? ` <span class="mono sm faint">${snap.waitingTotal}</span>` : ''}</span><a href="/app/runs">All runs &rarr;</a></div>
    <div class="waitlist">${waitingBody}</div>
    <div class="cardnote">quellbot never merges. Approving is yours.</div>
  </div>
  <div class="ovgrid">
    <div class="ovcell">
      <div class="card p0 actcard">
        <div class="cardhead"><span class="cardtitle">Live activity</span><a href="/app/runs">All runs &rarr;</a></div>
        <div class="actlist">${activity}</div>
      </div>
    </div>
    <div class="col">
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Spend by repository</span><a href="/app/usage">Usage &rarr;</a></div>
        ${spendByRepo(usage.byRepo)}
      </div>
      <div class="card">
        <div class="cardhead"><span class="cardtitle">Model lanes</span><a href="/app/connections">Manage &rarr;</a></div>
        ${lanes.map((l) => laneRow(l)).join('')}
        <a class="laneadd" href="/app/connections">${icon('plus', 14)}Add a lane</a>
      </div>
    </div>
  </div>`;
}

/** One run in the live feed. */
function activityRow(r: RunRow): string {
  const inner = `${pill(r.status)}
    <span class="grow min0"><span class="t block">${escapeHtml(r.title || 'Run ' + r.id.slice(0, 8))}</span><span class="m block">${escapeHtml(r.repo)} &middot; ${escapeHtml(r.model.replace('claude-', ''))}</span></span>
    <span class="r"><span class="cost block">${money(r.costCents)}</span><span class="when block">${rel(r.createdAt)}</span></span>`;
  return `<a class="actrow" href="${rowHref(r)}">${inner}</a>`;
}

/** Spend split by repository, largest first, with the leader in the accent. */
function spendByRepo(byRepo: readonly RepoUsage[]): string {
  const rows = byRepo.filter((r) => r.costCents > 0).slice(0, 6);
  if (!rows.length) return emptyState('No spend yet', 'Costs appear here once runs complete.');
  const max = rows[0]!.costCents || 1;
  const total = rows.reduce((n, r) => n + r.costCents, 0);
  return `<div class="spendlist">${rows
    .map(
      (r, i) =>
        `<div><div class="hd"><span class="nm">${escapeHtml(r.repo)}</span><span class="amt">${money(r.costCents)}</span></div><span class="bar${i === 0 ? ' top' : ''}" style="width:${Math.max(3, Math.round((r.costCents / max) * 100))}%"></span></div>`,
    )
    .join('')}
    <div class="ft"><span class="k">30 days</span><span class="v">${money(total)}</span></div>
  </div>`;
}

/** A model lane as the console describes it: credential, health, and run share. */
interface LaneInfo {
  id: 'claude' | 'codex';
  name: string;
  icon: string;
  value: string;
  ok: boolean;
  isDefault: boolean;
  share: number | null;
}

/**
 * The lanes worth showing: every lane with a credential, plus the account
 * default even when its credential is missing, because a default lane that
 * cannot run is exactly the thing the card exists to surface.
 */
function accountLanes(deps: DashboardDeps, login: string, snap: Snapshot): LaneInfo[] {
  const claude = deps.tenant.accountCredentialInfo(login);
  const codex = deps.tenant.accountCodexCredentialInfo(login);
  const def = deps.tenant.getAccount(login)?.defaultLane === 'codex' ? 'codex' : 'claude';
  const total = snap.usage.runs;
  const onCodex = snap.usage.codex;
  const share = (n: number) => (total ? Math.round((n / total) * 100) : null);
  const out: LaneInfo[] = [];
  if (claude || def === 'claude')
    out.push({
      id: 'claude',
      name: 'Claude',
      icon: 'anthropic',
      ok: Boolean(claude),
      isDefault: def === 'claude',
      value: claude ? `${escapeHtml(credLabel(claude.kind))} &middot; ${escapeHtml(claude.lastFour)}` : 'no credential connected',
      share: claude ? share(total - onCodex) : null,
    });
  if (codex || def === 'codex')
    out.push({
      id: 'codex',
      name: 'Codex',
      icon: 'terminal',
      ok: Boolean(codex),
      isDefault: def === 'codex',
      value: codex ? `${escapeHtml(credLabel(codex.kind))} &middot; ${escapeHtml(codex.lastFour)}` : 'no credential connected',
      share: codex ? share(onCodex) : null,
    });
  return out;
}

function laneRow(l: LaneInfo): string {
  return `<div class="lanerow" style="color:${l.ok ? 'var(--ink)' : 'var(--faint)'}">${icon(l.icon, 17)}
    <span class="grow min0"><span class="row-c gap7"><span class="nm ink">${l.name}</span>${l.isDefault ? '<span class="badge">default</span>' : ''}</span><span class="val block">${l.value}</span></span>
    <span class="rt"><span class="st ${l.ok ? 'ok' : 'warn'} block">${l.ok ? 'connected' : 'reconnect'}</span><span class="share block">${l.share == null ? 'idle' : `${l.share}% of runs`}</span></span>
  </div>`;
}
