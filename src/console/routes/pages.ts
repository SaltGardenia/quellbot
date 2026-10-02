/**
 * The console pages, one route each, plus the two routes that answer without
 * a session: the stylesheet and script, and the theme toggle.
 */
import type { AppCtx, Route, SignedInCtx } from '../http.ts';
import type { View } from '../types.ts';
import { html, redirect, THEME } from '../http.ts';
import { ASSET_PATHS, serveAsset } from '../assets.ts';
import { renderConsole } from '../render.ts';

function page(path: string, view: View): Route<SignedInCtx> {
  return {
    path,
    handle: async ({ res, deps, url, account, user, accounts, theme }) => {
      html(res, 200, await renderConsole(view, { account, user, accounts, theme, deps, url, runId: null }));
    },
  };
}

/** Every page, whatever the method: a form posted to a page URL renders it. */
export const PAGE_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [
  page('/app', 'overview'),
  page('/app/runs', 'runs'),
  {
    path: '/app/run/',
    prefix: true,
    handle: async ({ res, deps, url, path, account, user, accounts, theme }) => {
      const runId = decodeURIComponent(path.slice('/app/run/'.length));
      html(res, 200, await renderConsole('run', { account, user, accounts, theme, deps, url, runId }));
    },
  },
  page('/app/repositories', 'repos'),
  page('/app/connections', 'conn'),
  page('/app/triggers', 'triggers'),
  page('/app/usage', 'usage'),
  page('/app/profile', 'profile'),
  page('/app/alerts', 'alerts'),
  page('/app/setup', 'setup'),
];

/** Routes under /app that work signed in or out. */
export const OPEN_ROUTES: ReadonlyArray<Route<AppCtx>> = [
  // The sign-in page needs its stylesheet before there is a session.
  ...ASSET_PATHS.map(
    (path): Route<AppCtx> => ({
      method: 'GET',
      path,
      handle: ({ res, url }) => serveAsset(path, url.searchParams.get('v'), res),
    }),
  ),
  {
    // Theme toggle works signed-in or out (the sign-in page has a toggle too).
    path: '/app/theme',
    handle: ({ res, url, theme }) => {
      const to = url.searchParams.get('to') || '/app';
      const next = theme === 'dark' ? 'light' : 'dark';
      redirect(res, to.startsWith('/app') ? to : '/app', `${THEME}=${next}; SameSite=Lax; Path=/; Max-Age=31536000`);
    },
  },
];
