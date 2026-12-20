import type { Ctx } from '../types.ts';
import { escapeAttr, escapeHtml, initials } from '../format.ts';
import { flash, icon } from '../components.ts';
import { reportIssueUrl } from '../account.ts';

/**
 * Profile: who is signed in, which account they are managing (and the others
 * they may switch to), where to report a problem, and the way out. The rail's
 * "Report an issue" link and account picker are hidden on phones, so the
 * profile page carries them too.
 */
export function viewProfile(ctx: Pick<Ctx, 'deps' | 'account' | 'user' | 'accounts' | 'url'>): string {
  const { deps, account: login, user, url } = ctx;
  const acct = deps.tenant.getAccount(login);
  const kind =
    ctx.accounts.find((a) => a.login.toLowerCase() === login.toLowerCase())?.type === 'Organization' ? 'Organisation' : 'Personal account';
  // An in-memory account has no real creation date, so the row is only shown
  // once the store has one to show.
  const since = acct && acct.createdAt.getTime() > 0 ? acct.createdAt.toISOString().slice(0, 10) : '';
  let host = deps.publicUrl;
  try {
    host = new URL(deps.publicUrl).host;
  } catch {
    /* a malformed public URL is not worth a 500 */
  }

  const kv = (k: string, v: string) => `<div class="kv"><span>${k}</span><span>${v}</span></div>`;

  const accountCard = `<div class="card p0">
    <div class="row-c gap12" style="padding:20px 22px">
      <span class="avatar">${escapeHtml(initials(login))}</span>
      <span class="grow min0"><span class="acctname block">@${escapeHtml(login)}</span><span class="acctsub block">${kind} &middot; signed in as @${escapeHtml(user)}</span></span>
    </div>
    <div class="acctkv">
      ${kv('Account', '@' + escapeHtml(login))}
      ${kv('Signed in as', '@' + escapeHtml(user))}
      ${since ? kv('Managed here since', escapeHtml(since)) : ''}
      ${kv('Deployment', escapeHtml(host))}
      ${acct?.email ? kv('Email alerts', escapeHtml(acct.email)) : ''}
    </div>
    <div class="cardfoot">
      <a class="btn btns sm" href="https://github.com/settings/profile" target="_blank" rel="noopener">Manage on GitHub${icon('external-link', 14)}</a>
      <a class="btn btng sm" href="${escapeAttr(reportIssueUrl(deps))}" target="_blank" rel="noopener">Report an issue${icon('external-link', 14)}</a>
      <span class="grow"></span>
      <a class="btn btng sm" href="/auth/logout">Sign out</a>
    </div>
  </div>`;

  const others = ctx.accounts.filter((a) => a.login.toLowerCase() !== login.toLowerCase());
  const switchCard = others.length
    ? `<div class="card">
    <div class="b">Other accounts you can manage</div>
    <p class="dim sm mt6">Each GitHub account or organisation the App is installed on has its own settings, runs and budget.</p>
    ${others
      .map(
        (a) =>
          `<form method="POST" action="/app/api/account" class="row-c gap12 mt14"><input type="hidden" name="account" value="${escapeAttr(a.login)}"><span class="grow">@${escapeHtml(a.login)}${a.type === 'Organization' ? ' <span class="faint sm">organisation</span>' : ''}</span><button class="btn btns sm" type="submit">Switch</button></form>`,
      )
      .join('')}
  </div>`
    : '';

  return `
  ${flash(url)}
  <div class="col">
    ${accountCard}
    ${switchCard}
  </div>`;
}
