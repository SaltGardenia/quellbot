import type { DashboardDeps } from '../types.ts';
import { HEAD, minimalPage } from '../layout.ts';
import { escapeAttr, escapeHtml } from '../format.ts';
import { icon, LOGO_LOCKUP } from '../components.ts';

/** One row of a NumberedSteps list; `last` drops the connecting stem. */
function numStep(n: number, title: string, detail: string, last = false): string {
  return `<div class="s"><div class="rail"><span class="n">${n}</span>${last ? '' : '<span class="stem"></span>'}</div><div class="b"><div class="t">${title}</div><div class="d">${detail}</div></div></div>`;
}

export function signinPage(deps: DashboardDeps, theme: 'dark' | 'light', next: string | null = null): string {
  const misconfigured = !deps.clientId || !deps.clientSecret;
  // No App at all: the fix is the one-step setup, not a message to an operator.
  const noApp = Boolean(deps.githubApp && !deps.githubApp.configured);
  const ghHref = `/auth/github${next ? `?next=${encodeURIComponent(next)}` : ''}`;
  const left = `<h1>Sign in to quellbot</h1>
    <p class="lead">Sign in with your GitHub account. Anyone in a GitHub account or organisation this quellbot serves can manage it; there is no password and no separate invitation.</p>
    ${
      noApp
        ? `<div class="card bad-note">This server has no GitHub App yet, so there is nothing to sign in with.</div><a class="ghbtn mt14" href="/setup/github-app">${icon('github', 20)} Create the GitHub App</a>`
        : misconfigured
          ? `<div class="card bad-note">This deployment hasn't finished OAuth setup yet - an operator must set the GitHub App client secret.</div>`
          : `<a class="ghbtn" href="${escapeAttr(ghHref)}">${icon('github', 20)} Continue with GitHub</a>`
    }
    <div class="hr-label"><span></span><span class="mono">What happens next</span><span></span></div>
    <div class="numsteps">
      ${numStep(1, 'Install the GitHub App', 'Pick the repositories quellbot may work on.')}
      ${numStep(2, 'Connect a model credential', 'Claude or Codex, your own account, verified live.')}
      ${numStep(3, 'Connect your Fly.io account', 'Runs happen in an ephemeral machine you own.', true)}
    </div>`;
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in · quellbot</title>${HEAD}</head><body>
<div class="signin">
  <div class="signin-left">
    <div class="signin-brand">${LOGO_LOCKUP(23, true)}</div>
    <button class="iconbtn signin-theme" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${icon('sun')}</span><span class="ic-moon">${icon('moon')}</span></button>
    <div class="signin-card">${left}</div>
  </div>
  <div class="signin-right">
    <div class="glow"></div>
    <div class="showcase">
      <div class="kick accent">Issue → pull request</div>
      <h2>The whole loop, on your own infrastructure.</h2>
      <p class="lead">Every model run happens in an ephemeral machine in your own cloud, with your own credential, and is destroyed when the run ends.</p>
      <div class="card sc-card p0">
        <div class="sc-bar"><span class="d"></span><span class="d"></span><span class="d"></span><span class="mono sm faint ml6">acme/api · issue #412</span></div>
        <div class="sc-body"><div class="pipe compact">
          <div class="pipe-s ok"><div class="pipe-rail"><span class="pipe-n">✓</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Triggered</div><div class="pipe-d">slug matched · issue #412</div></div></div>
          <div class="pipe-s active"><div class="pipe-rail"><span class="pipe-n">•</span><span class="pipe-stem"></span></div><div class="pipe-b"><div class="pipe-t">Agent working</div><div class="pipe-d">in your Fly account</div></div></div>
          <div class="pipe-s pending"><div class="pipe-rail"><span class="pipe-n"></span></div><div class="pipe-b"><div class="pipe-t">Pull request opened</div><div class="pipe-d">you review and merge</div></div></div>
        </div></div>
      </div>
    </div>
  </div>
</div></body></html>`;
}

/**
 * What someone sees when they signed in with GitHub but belong to no account
 * this instance serves. No session is kept for them.
 */
export function noAccessPage(user: string, theme: 'dark' | 'light'): string {
  return minimalPage(
    'No access to this quellbot',
    `You signed in as <b>@${escapeHtml(user)}</b>, which is not a member of any GitHub account or organisation this quellbot serves. Ask whoever runs it to add your organisation to <code>ALLOWED_OWNERS</code> and install the GitHub App there, or <a href="/auth/logout">sign out</a> and sign in as another GitHub account.`,
    theme,
    false,
  );
}
