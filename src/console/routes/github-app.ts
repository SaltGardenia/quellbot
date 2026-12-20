/**
 * First boot: create this instance's GitHub App with GitHub's manifest flow.
 *
 * Both pages answer only while the server has no App configured, and before
 * any sign-in exists (sign-in itself needs the App's OAuth client). They store
 * nothing: the callback shows the new App's credentials once, and the
 * operator puts them in the server's environment and restarts it.
 *
 * Why show rather than store: these pages are open to anyone who can reach the
 * server during first boot. If the callback saved what it received, whoever
 * finished the flow first could wire an App of their own into this server,
 * with a webhook secret and sign-in client they control. Showing the values
 * changes nothing on the server; only someone who can already set its
 * environment can make them count. It also keeps one rule for every secret
 * the server reads: it comes from the environment, never from the database.
 */
import { appManifest, isOwnerName, manifestPostUrl } from '../../adapters/github/app-manifest.ts';
import { allowFormPostToGitHub } from '../../http/headers.ts';
import { generateToken, timingSafeEqualStr } from '../../shared/crypto.ts';
import type { BaseCtx, Route } from '../http.ts';
import { cookie, cookies, html, json, themeCookie } from '../http.ts';
import { githubAppCreatedPage, githubAppProblemPage, githubAppSetupPage } from '../views/github-app.ts';

/** Binds GitHub's redirect to the browser that started the flow. */
export const APP_STATE_COOKIE = 'qb_app_state';
/** GitHub's manifest code is valid for an hour; the state lives as long. */
const STATE_TTL_SEC = 3600;

/** Whether the setup pages may answer: a server with an App never offers them. */
function open(c: BaseCtx): boolean {
  const app = c.deps.githubApp;
  if (app && !app.configured) return true;
  json(c.res, 404, { error: 'not_found' });
  return false;
}

/**
 * A default App name. GitHub App names are unique across GitHub, so plain
 * "quellbot" is taken; this suggests one from the owner or the server's host.
 */
export function suggestedAppName(publicUrl: string, org: string): string {
  let hint = org;
  if (!hint) {
    try {
      const labels = new URL(publicUrl).hostname.split('.');
      hint = labels.find((l) => l && !['quellbot', 'www', 'localhost', 'app', 'console'].includes(l)) ?? '';
    } catch {
      hint = '';
    }
  }
  if (!hint || /^\d+$/.test(hint))
    hint = generateToken()
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, 5)
      .toLowerCase();
  return `${hint}-quellbot`.slice(0, 34);
}

/** A name GitHub will take: printable, at most 34 characters. */
function cleanName(v: string | null): string {
  return (v ?? '')
    .replace(/[^\w .-]/g, '')
    .trim()
    .slice(0, 34);
}

function setupPage(c: BaseCtx): void {
  if (!open(c)) return;
  const { res, req, url, deps, secure } = c;
  const rawOrg = (url.searchParams.get('org') ?? '').trim();
  const org = isOwnerName(rawOrg) ? rawOrg : '';
  const name = cleanName(url.searchParams.get('name')) || suggestedAppName(deps.publicUrl, org);
  const state = generateToken();
  allowFormPostToGitHub(res);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Set-Cookie', cookie(APP_STATE_COOKIE, state, STATE_TTL_SEC, secure));
  html(
    res,
    200,
    githubAppSetupPage({
      publicUrl: deps.publicUrl,
      name,
      org,
      manifestJson: JSON.stringify(appManifest(deps.publicUrl, name)),
      postUrl: manifestPostUrl(state, org || undefined),
      theme: themeCookie(req),
    }),
  );
}

async function finishSetup(c: BaseCtx): Promise<void> {
  if (!open(c)) return;
  const { res, req, url, deps } = c;
  const theme = themeCookie(req);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const expected = cookies(req)[APP_STATE_COOKIE];
  res.setHeader('Cache-Control', 'no-store');
  // A code from someone else's flow would hand this browser credentials for an
  // App that person controls. Only the browser that started the flow may
  // finish it.
  if (!code || !state || !expected || !timingSafeEqualStr(state, expected)) {
    html(
      res,
      400,
      githubAppProblemPage(
        'This link did not start here',
        'GitHub sent back a code this browser did not ask for, or the setup took longer than an hour. Start the setup again from this browser.',
        theme,
      ),
    );
    return;
  }
  try {
    const app = await deps.githubApp!.convert(code);
    deps.log?.(`github app setup: created App ${app.slug} (id ${app.id}); credentials shown once, not stored`);
    res.setHeader('Set-Cookie', `${APP_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    html(res, 200, githubAppCreatedPage(app, theme));
  } catch (err) {
    deps.log?.(`github app setup: code exchange failed: ${(err as Error).message}`);
    html(
      res,
      502,
      githubAppProblemPage(
        'GitHub did not hand over the App',
        'The App may already exist on GitHub, but its credentials could not be fetched (each code works once, within an hour). Delete the half-made App under Settings, Developer settings, GitHub Apps, and start again.',
        theme,
      ),
    );
  }
}

export const GITHUB_APP_ROUTES: ReadonlyArray<Route<BaseCtx>> = [
  { method: 'GET', path: '/setup/github-app', handle: setupPage },
  { method: 'GET', path: '/setup/github-app/callback', handle: finishSetup },
];
