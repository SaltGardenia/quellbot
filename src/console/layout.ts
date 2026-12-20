/**
 * The page chrome: the document head, the signed-in shell (rail, topbar,
 * alerts popover) and the bare page used for errors.
 */
import type { Alert } from '../ports/index.ts';
import type { Ctx, Snapshot, View } from './types.ts';
import { escapeAttr, escapeHtml, initials, money, rel } from './format.ts';
import { icon, LOGO_LOCKUP } from './components.ts';
import { hasRunner, reportIssueUrl } from './account.ts';
import { CONSOLE_CSS, CONSOLE_JS } from './assets.ts';

/**
 * The head every console page shares. The stylesheet and the script are real
 * files served from /app/assets, versioned by content hash so a browser can
 * cache them for good and still picks up a new release at once. The script is
 * deferred, so it runs once the whole page is parsed and every element it
 * looks for exists.
 */
export const HEAD = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath d='M6 32H15L22 15 30 49 36 25 40 32H46' fill='none' stroke='%23C6F232' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3Crect x='50' y='25.5' width='7.5' height='13' rx='1.5' fill='%23C6F232'/%3E%3C/svg%3E"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Geist:wght@300..800&family=Geist+Mono:wght@400;500;600&display=swap" rel="stylesheet"><link rel="stylesheet" href="${CONSOLE_CSS.href}"><script src="${CONSOLE_JS.href}" defer></script>`;

export function shell(o: {
  view: View;
  title: string;
  sub: string;
  ctx: Ctx;
  activeCount: number;
  snap: Snapshot;
  body: string;
  unread: number;
  alerts: Alert[];
}): string {
  const { ctx, snap } = o;
  const { account: login, theme } = ctx;
  // "Get started" leads the nav until the account can actually run something:
  // a model, a runner, and at least one run. Cheap tenant reads only; the live
  // GitHub install check stays on the setup page itself.
  const setupOpen =
    (!ctx.deps.tenant.accountCredentialInfo(login) && !ctx.deps.tenant.accountCodexCredentialInfo(login)) ||
    !hasRunner(ctx.deps, login) ||
    snap.counts.all === 0;
  const spendPct = o.snap.monthlyCapCents > 0 ? Math.min(100, Math.round((o.snap.spendCents / o.snap.monthlyCapCents) * 100)) : 0;
  const nav = (v: View | 'run', href: string, label: string, icon: string, extra = '') => {
    // A detail page keeps its list's entry lit: /app/run/:id belongs to Runs.
    const on = o.view === v || (v === 'runs' && o.view === 'run');
    return `<a href="${href}" class="navlink${on ? ' on' : ''}" aria-label="${label}"${on ? ' aria-current="page"' : ''}>${icon}<span>${label}</span>${extra}</a>`;
  };
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>quellbot &middot; ${escapeHtml(o.title)}</title>${HEAD}</head><body>
<div class="app">
  <aside class="side">
    <div class="side-logo">${LOGO_LOCKUP(23)}</div>
    <nav class="nav">
      ${setupOpen ? nav('setup', '/app/setup', 'Get started', icon('circle-check')) : ''}
      ${nav('overview', '/app', 'Overview', icon('layout-grid'))}
      ${nav('runs', '/app/runs', 'Runs', icon('activity'), o.activeCount ? `<span class="navbadge">${o.activeCount}</span>` : '')}
      ${nav('repos', '/app/repositories', 'Repositories', icon('book'))}
      ${nav('usage', '/app/usage', 'Usage & budget', icon('chart-column'))}
      <div class="navsect">Settings</div>
      ${nav('conn', '/app/connections', 'Connections', icon('link-2'))}
      ${nav('triggers', '/app/triggers', 'Triggers', icon('zap'))}
      ${nav('alerts', '/app/alerts', 'Alerts', icon('bell'), o.unread ? `<span class="navbadge">${o.unread}</span>` : '')}
    </nav>
    <div class="side-foot">
      <div class="spendcard">
        <div class="spendtop"><span class="dim">This month</span><span>${money(snap.subsidized ? snap.subsidizedCents : snap.spendCents)}</span></div>
        ${
          snap.subsidized
            ? `<div class="spendfoot mt4">subscription &middot; not billed</div>`
            : `<div class="track"><span style="width:${spendPct}%" class="fill-accent"></span></div><div class="spendfoot">${spendPct}% of ${money(snap.monthlyCapCents)} monthly cap</div>`
        }
      </div>
      ${accountSwitcher(ctx)}
      <div class="acct">
        <a class="acct-link" href="/app/profile">
          <span class="avatar">${escapeHtml(initials(login))}</span>
          <span class="acct-id"><span class="acct-login block">@${escapeHtml(login)}</span>${
            ctx.user.toLowerCase() === login.toLowerCase() ? '' : `<span class="acct-as block">as @${escapeHtml(ctx.user)}</span>`
          }</span>
        </a>
        <a href="/auth/logout" class="signout">Sign out</a>
      </div>
      <div class="helprow"><a href="${escapeAttr(reportIssueUrl(ctx.deps))}" target="_blank" rel="noopener">Report an issue</a></div>
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <h1>${escapeHtml(o.title)}</h1>${o.sub ? `<span class="hsub">${escapeHtml(o.sub)}</span>` : ''}
      <div class="grow"></div>
      <form class="searchbox" method="GET" action="/app/runs" role="search"><input name="q" type="search" placeholder="Search runs, repos&hellip;" aria-label="Search runs" value="${escapeAttr(ctx.url.pathname === '/app/runs' ? (ctx.url.searchParams.get('q') ?? '') : '')}" maxlength="120" autocomplete="off"><button type="submit" aria-label="Search">${icon('search', 14)}</button></form>
      <button class="iconbtn" onclick="qbTheme()" title="Toggle theme" aria-label="Toggle theme"><span class="ic-sun">${icon('sun')}</span><span class="ic-moon">${icon('moon')}</span></button>
      <button class="iconbtn" id="bell" onclick="qbBell()" title="Alerts" aria-label="Alerts">${icon('bell')}${o.unread ? '<span class="dot"></span>' : ''}</button>
      <a class="topdoc" href="https://quellbot.dev" target="_blank" rel="noopener">Docs${icon('external-link', 13)}</a>
    </header>
    <div class="popover" id="notifpop" hidden>
      <div class="popover-head"><span>Alerts</span>${
        o.unread
          ? `<form method="POST" action="/app/api/alerts/dismiss-all"><input type="hidden" name="next" value="${escapeAttr(ctx.url.pathname)}"><button class="linkbtn" type="submit">Mark all read</button></form>`
          : `<a href="/app/alerts" class="faint">All alerts</a>`
      }</div>
      ${
        o.alerts.length
          ? o.alerts
              .map(
                (a) =>
                  `<a href="/app/alerts" class="popoverrow">${icon('circle-alert')}<span class="min0"><span class="t block">${escapeHtml(a.message)}</span><span class="m block mono">${a.repo ? escapeHtml(a.repo) + ' &middot; ' : ''}${rel(a.createdAt.toISOString())}</span></span></a>`,
              )
              .join('')
          : `<div class="popoverrow faint sm">Nothing needs your attention.</div>`
      }
    </div>
    <main>${o.body}</main>
  </div>
</div>
</body></html>`;
}

/**
 * A picker between the accounts the person signed in may manage, shown only
 * when there is more than one. Choosing one posts at once; without script the
 * button does it.
 */
function accountSwitcher(ctx: Ctx): string {
  if (ctx.accounts.length < 2) return '';
  const options = ctx.accounts
    .map((a) => {
      const on = a.login.toLowerCase() === ctx.account.toLowerCase();
      return `<option value="${escapeAttr(a.login)}"${on ? ' selected' : ''}>@${escapeHtml(a.login)}${a.type === 'Organization' ? ' (organisation)' : ''}</option>`;
    })
    .join('');
  return `<form class="acctswitch" method="POST" action="/app/api/account"><label class="faint sm" for="acctswitch">Account</label><select id="acctswitch" name="account" onchange="this.form.submit()">${options}</select><noscript><button class="btn btns sm" type="submit">Switch</button></noscript></form>`;
}

/** A bare page with a title and a message. `backLink` false drops the link back to the console. */
export function minimalPage(title: string, body: string, theme: 'dark' | 'light', backLink = true): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · quellbot</title>${HEAD}</head><body>
<div class="signin"><div class="signin-left"><div class="signin-brand">${LOGO_LOCKUP(23, true)}</div><div class="signin-card"><h1>${escapeHtml(title)}</h1><p class="lead">${body}</p>${backLink ? '<p class="dim sm mt14"><a href="/app">Back to the console</a></p>' : ''}</div></div><div class="signin-right"><div class="glow"></div></div></div></body></html>`;
}
