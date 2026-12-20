/**
 * Render one console page: fetch what the view needs, then wrap it in the
 * shell. The only place page data is loaded; the views themselves are pure.
 */
import type { Alert } from '../ports/index.ts';
import { builtinList, type ModelInfo } from '../adapters/providers/models.ts';
import type { Ctx, InstallStatus, View } from './types.ts';
import { humanCount, monthLabel } from './format.ts';
import { shell } from './layout.ts';
import { viewOverview } from './views/overview.ts';
import { runsQueryFrom, viewRuns } from './views/runs.ts';
import { viewRunDetail } from './views/run.ts';
import { viewRepos } from './views/repos.ts';
import { viewConnections } from './views/connections.ts';
import { viewTriggers } from './views/triggers.ts';
import { viewUsage } from './views/usage.ts';
import { viewAlerts } from './views/alerts.ts';
import { viewSetup } from './views/setup.ts';
import { viewProfile } from './views/profile.ts';

export async function renderConsole(view: View, ctx: Ctx): Promise<string> {
  const { deps, account } = ctx;
  const snap = await deps.data.snapshot(account);
  const activeCount = snap.counts.active;
  const unread = await deps.alerts.unreadCount(account).catch(() => 0);
  // The bell popover lists alerts, so it only costs a query when there is
  // something unread to list; a quiet account pays nothing for it.
  const alerts = unread ? (await deps.alerts.list(account).catch((): Alert[] => [])).filter((a) => !a.readAt).slice(0, 5) : [];

  let body = '';
  if (view === 'run' && ctx.runId) {
    const detail = await deps.data.run(account, ctx.runId);
    body = detail
      ? viewRunDetail(detail)
      : `<a href="/app/runs" class="backlink mb16"><span class="arr">←</span>All runs</a><div class="card"><div class="b">Run not found</div><p class="dim sm mt6">It may belong to another account, or it was a review, CI triage, or reply, which live on GitHub rather than here.</p></div>`;
  } else if (view === 'runs') {
    const query = runsQueryFrom(ctx.url);
    const [page, inst] = await Promise.all([
      deps.data.runs(account, query),
      // The repository picker offers the account's installed repos, the same
      // list the Repositories page shows; a failed check just means no picker.
      deps.verifyInstall(account).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' })),
    ]);
    body = viewRuns(page, query, inst, ctx.url);
  } else if (view === 'repos') {
    // Both catalogs: the defaults card and the per-repo modal are lane-aware,
    // so each lane needs its own list. A failed fetch is an empty catalog, not
    // a failed page.
    const [inst, models, codexModels] = await Promise.all([
      deps.verifyInstall(account).catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' })),
      deps.listModels(account).catch(builtinList),
      deps.listCodexModels(account).catch((): ModelInfo[] => []),
    ]);
    body = viewRepos(deps, account, ctx.url, snap, inst, models, codexModels);
  } else if (view === 'conn') body = await viewConnections(deps, account, ctx.url);
  else if (view === 'triggers') body = viewTriggers(deps, account, ctx.url);
  else if (view === 'usage') body = viewUsage(snap, ctx.url);
  else if (view === 'profile') body = viewProfile(ctx);
  else if (view === 'alerts') body = viewAlerts(await deps.alerts.list(account).catch(() => []), ctx.url);
  else if (view === 'setup') {
    const inst = await deps
      .verifyInstall(account)
      .catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewSetup(deps, account, snap, inst, ctx.url);
  } else {
    const inst = await deps
      .verifyInstall(account)
      .catch((): InstallStatus => ({ installed: false, repos: [], privateRepos: [], detail: '' }));
    body = viewOverview(deps, account, snap, inst);
  }

  const titles: Record<View, [string, string]> = {
    overview: ['Overview', `${activeCount} active · ${humanCount(snap.counts.all, 'run')}`],
    runs: ['Runs', `${activeCount} active · ${humanCount(snap.counts.all, 'run')}`],
    run: ['Run detail', ''],
    repos: ['Repositories', humanCount(deps.tenant.listRepoSettingsForAccount(account).length, 'override')],
    conn: ['Connections', 'verified live'],
    triggers: ['Triggers', 'account defaults'],
    usage: ['Usage & budget', monthLabel()],
    profile: ['Profile', ''],
    alerts: ['Alerts', ''],
    setup: ['Get started', 'first run in minutes'],
  };
  const [title, sub] = titles[view];
  return shell({ view, title, sub, ctx, activeCount, snap, body, unread, alerts });
}
