import type { DashboardDeps } from '../types.ts';
import { escapeAttr, escapeHtml, initials } from '../format.ts';
import { flash, icon } from '../components.ts';
import { reportIssueUrl } from '../account.ts';

/**
 * Profile: who is signed in, where to report a problem, and the way out. The
 * rail's "Report an issue" link is hidden on phones, so the profile page
 * carries it too.
 */
export function viewProfile(deps: DashboardDeps, login: string, url: URL): string {
  const acct = deps.tenant.getAccount(login);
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
      <span class="grow min0"><span class="acctname block">@${escapeHtml(login)}</span><span class="acctsub block">Signed in with GitHub</span></span>
    </div>
    <div class="acctkv">
      ${kv('GitHub', '@' + escapeHtml(login))}
      ${since ? kv('Member since', escapeHtml(since)) : ''}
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

  return `
  ${flash(url)}
  <div class="col">
    ${accountCard}
  </div>`;
}
