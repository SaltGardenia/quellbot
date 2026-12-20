/**
 * The first-boot pages: create this instance's GitHub App from a manifest,
 * then show the credentials GitHub returned, once, as environment variables.
 */
import { APP_EVENTS, APP_PERMISSIONS, type AppCredentials, appEnvVars, appUrls } from '../../adapters/github/app-manifest.ts';
import { icon, LOGO_LOCKUP } from '../components.ts';
import { escapeAttr, escapeHtml, safeHref } from '../format.ts';
import { HEAD } from '../layout.ts';

/** What each permission is for, in the words the setup page shows. */
const WHY: Record<string, string> = {
  contents: 'read your code and config, commit gated fixes to its own quellbot/ branches',
  issues: 'react, comment and label on issues',
  pull_requests: 'open pull requests, post reviews and replies',
  checks: 'see which checks failed on a pull request',
  actions: 'read failed CI jobs and their logs',
  metadata: 'basic repository data (GitHub requires it)',
  members: 'let organisation members sign in to the console',
  email_addresses: 'your verified address, for optional alert mail',
};

function frame(title: string, card: string, side: string, theme: 'dark' | 'light', wide = false): string {
  return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · quellbot</title>${HEAD}</head><body>
<div class="signin">
  <div class="signin-left">
    <div class="signin-brand">${LOGO_LOCKUP(23, true)}</div>
    <button class="iconbtn signin-theme" onclick="qbTheme()" title="Toggle theme"><span class="ic-sun">${icon('sun')}</span><span class="ic-moon">${icon('moon')}</span></button>
    <div class="signin-card${wide ? ' wide' : ''}">${card}</div>
  </div>
  <div class="signin-right"><div class="glow"></div><div class="showcase">${side}</div></div>
</div></body></html>`;
}

function permissionList(): string {
  const rows = Object.entries(APP_PERMISSIONS)
    .map(
      ([name, level]) =>
        `<li><span class="mono">${escapeHtml(name)}</span><span class="pill ${level === 'write' ? 'warn' : 'dim'}">${escapeHtml(level)}</span><span class="dim">${escapeHtml(WHY[name] ?? '')}</span></li>`,
    )
    .join('');
  return `<ul class="permlist">${rows}</ul>`;
}

/**
 * The page that posts the manifest. Choosing an owner re-renders it (a plain
 * GET form, no script), because the manifest goes to a different GitHub URL
 * for an organisation than for a personal account.
 */
export function githubAppSetupPage(o: {
  publicUrl: string;
  name: string;
  org: string;
  manifestJson: string;
  postUrl: string;
  theme: 'dark' | 'light';
}): string {
  const urls = appUrls(o.publicUrl);
  const https = /^https:\/\//.test(o.publicUrl);
  const card = `<h1>Create your GitHub App</h1>
    <p class="lead">quellbot talks to GitHub as an App that you own. This creates it in one step, with exactly the permissions and events this server uses, pointed at <span class="mono">${escapeHtml(o.publicUrl)}</span>.</p>
    ${
      https
        ? ''
        : `<div class="card bad-note mb14">PUBLIC_URL is not https. GitHub will still create the App, but it can only deliver webhooks to an address it can reach. Set PUBLIC_URL to this server's public https address first, then reload this page.</div>`
    }
    <form method="GET" action="/setup/github-app" class="setupform">
      <div class="field"><label for="org">Owner</label>
        <input id="org" name="org" class="mono" value="${escapeAttr(o.org)}" placeholder="leave empty for your personal account" maxlength="39" autocomplete="off" spellcheck="false">
        <div class="faint sm mt6">An organisation name creates the App there (you must be an owner). Empty creates it on your own account.</div></div>
      <div class="field mt14"><label for="name">App name</label>
        <input id="name" name="name" value="${escapeAttr(o.name)}" maxlength="34" autocomplete="off" spellcheck="false">
        <div class="faint sm mt6">Unique across GitHub. People mention it as <span class="mono">@${escapeHtml(o.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}</span>.</div></div>
      <button class="btn btns sm mt14" type="submit">Update</button>
    </form>
    <form method="POST" action="${escapeAttr(o.postUrl)}" class="mt20">
      <input type="hidden" name="manifest" value="${escapeAttr(o.manifestJson)}">
      <button class="ghbtn" type="submit">${icon('github', 20)} Create the App on GitHub</button>
    </form>
    <div class="hr-label"><span></span><span class="mono">Where GitHub will call</span><span></span></div>
    <dl class="kvlist">
      <dt>Webhooks</dt><dd class="mono">${escapeHtml(urls.webhook)}</dd>
      <dt>Sign-in callback</dt><dd class="mono">${escapeHtml(urls.signInCallback)}</dd>
      <dt>Back here after</dt><dd class="mono">${escapeHtml(urls.redirect)}</dd>
    </dl>
    <p class="faint sm mt14">This page only works while the server has no GitHub App configured. Nothing is saved on the server: you will copy the credentials into its environment yourself.</p>`;
  const side = `<div class="kick accent">What the App may do</div>
    <h2>Only what quellbot uses.</h2>
    <p class="lead">It never asks for <span class="mono">workflows</span>, so it cannot change your CI, and it is private to its owner. Runners only ever get a read-only token for one repository.</p>
    ${permissionList()}
    <div class="hr-label tight"><span></span><span class="mono">Events</span><span></span></div>
    <p class="mono sm dim">${APP_EVENTS.map(escapeHtml).join(' · ')}</p>`;
  return frame('Create your GitHub App', card, side, o.theme);
}

/** The env file lines for these credentials. */
export function envFileText(c: AppCredentials): string {
  return appEnvVars(c)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

/** The same values as one `fly secrets set` command. */
export function flySecretsText(c: AppCredentials): string {
  const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
  return `fly secrets set -a <your-app> \\\n${appEnvVars(c)
    .map(([k, v]) => `  ${k}=${quote(v)}`)
    .join(' \\\n')}`;
}

/** The one time the new App's credentials are shown. */
export function githubAppCreatedPage(c: AppCredentials, theme: 'dark' | 'light'): string {
  const copy = (id: string, text: string, label: string) =>
    `<div class="envhead"><span class="mono sm dim">${label}</span><button class="btn btns sm" type="button" onclick="qbCopy('${id}',this)">${icon('copy', 14)}Copy</button></div><pre class="envblock" id="${id}">${escapeHtml(text)}</pre>`;
  const install = `https://github.com/apps/${encodeURIComponent(c.slug)}/installations/new`;
  const card = `<h1>Your App is ready</h1>
    <p class="lead"><b>${escapeHtml(c.name)}</b> now exists on GitHub${c.owner ? ` under @${escapeHtml(c.owner)}` : ''}. Put these values in the server's environment and restart it. This page is the only time they are shown; nothing was stored on the server.</p>
    ${
      c.webhookSecret
        ? ''
        : `<div class="card bad-note mb14">GitHub returned no webhook secret. Set one under the App's settings on GitHub, and the same value as GITHUB_WEBHOOK_SECRET.</div>`
    }
    ${copy('env-file', envFileText(c), 'Docker Compose or pnpm dev: add to .env')}
    ${copy('fly-cmd', flySecretsText(c), 'Fly.io: run in your terminal')}
    <div class="hr-label"><span></span><span class="mono">Then</span><span></span></div>
    <ol class="nextlist">
      <li>Restart quellbot so it reads the new values. This page stops working once it does.</li>
      <li><a href="${escapeAttr(install)}">Install the App</a> on the repositories quellbot should work on.</li>
      <li>Sign in to the <a href="/app">console</a> and connect a model.</li>
    </ol>
    <p class="faint sm mt14">Treat the private key like a password. If it leaks, generate a new one in the <a href="${escapeAttr(safeHref(c.htmlUrl))}">App's settings</a> and delete the old one.</p>`;
  const side = `<div class="kick accent">Check it worked</div>
    <h2>Run the doctor.</h2>
    <p class="lead">After the restart, <span class="mono">quellbot doctor</span> signs in as the App, lists its installations, and checks every permission and event against what quellbot needs.</p>
    <pre class="envblock">docker compose exec quellbot \\
  node src/cli/quellbot.ts doctor</pre>`;
  return frame('Your App is ready', card, side, theme, true);
}

/** A setup step that could not finish, with the way back. */
export function githubAppProblemPage(title: string, detail: string, theme: 'dark' | 'light'): string {
  const card = `<h1>${escapeHtml(title)}</h1><p class="lead">${escapeHtml(detail)}</p><a class="btn btnp sm" href="/setup/github-app">Start again</a>`;
  return frame(title, card, '', theme);
}
