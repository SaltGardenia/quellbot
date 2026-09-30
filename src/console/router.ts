/**
 * The quellbot console: a server-rendered, dependency-free web app for one
 * team's instance, built on the design system in `design/DESIGN.md`.
 *
 * This file is the route table and the gate in front of it. The pieces:
 *
 *  - `routes/`: what each URL does (sign-in, connections, settings, alerts,
 *    pages), as tables of method + path + handler.
 *  - `render.ts` loads a page's data; `views/` turn it into HTML, one file per
 *    page; `layout.ts`, `components.ts` and `format.ts` are what they share.
 *  - `assets/`: the stylesheet and script, served as real files.
 *  - `data.ts`: the data provider, the only place run rows are read.
 *
 * Connections are verified live against the provider APIs ("test on
 * connect"). Sign-in is GitHub OAuth.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DashboardDeps } from './types.ts';
import type { AppCtx, BaseCtx, Route, SignedInCtx } from './http.ts';
import { findRoute, html, isXhr, json, readBody, redirect, safeAppPath, sameOrigin, themeCookie } from './http.ts';
import { sessionLogin } from './session.ts';
import { minimalPage } from './layout.ts';
import { signinPage } from './views/signin.ts';
import { SITE_ROUTES } from './routes/auth.ts';
import { CONNECTION_ROUTES } from './routes/connections.ts';
import { SETTINGS_ROUTES } from './routes/settings.ts';
import { ALERT_ROUTES } from './routes/alerts.ts';
import { OPEN_ROUTES, PAGE_ROUTES } from './routes/pages.ts';

/** Every route that needs a signed-in account, in match order. */
const SIGNED_IN_ROUTES: ReadonlyArray<Route<SignedInCtx>> = [
  ...CONNECTION_ROUTES,
  ...SETTINGS_ROUTES,
  ...ALERT_ROUTES,
  ...PAGE_ROUTES,
];

/**
 * Handle a console request. Returns false when the path is not the console's,
 * so the caller can answer it instead.
 */
export async function handleDashboard(req: IncomingMessage, res: ServerResponse, deps: DashboardDeps): Promise<boolean> {
  const url = new URL(req.url ?? '/', deps.publicUrl);
  const path = url.pathname;
  const base: BaseCtx = { req, res, deps, url, path, secure: /^https:\/\//.test(deps.publicUrl) };

  const site = findRoute(SITE_ROUTES, req.method, path);
  if (site) {
    await site.handle(base);
    return true;
  }
  if (path === '/app' || path.startsWith('/app/')) {
    await handleApp(base);
    return true;
  }
  return false;
}

async function handleApp(base: BaseCtx): Promise<void> {
  const { req, res, deps, url, path } = base;
  const theme = themeCookie(req);
  // CSRF: every state-changing dashboard request in one place, so a new
  // endpoint is covered the day it is added rather than the day someone
  // remembers to guard it. Connecting a credential, changing a budget and
  // disabling a repo are all reachable by POST from this session.
  if (req.method === 'POST' && !sameOrigin(req.headers as { origin?: string; referer?: string }, deps.publicUrl, true)) {
    if (isXhr(req)) return json(res, 403, { ok: false, detail: 'Request blocked: it did not come from quellbot.' });
    html(res, 403, minimalPage('Blocked', 'That request did not come from quellbot. Go back and try again.', theme));
    return;
  }
  // Read the form ONCE here and refuse an oversized one before any handler
  // runs, so no handler can observe the "every checkbox unticked" illusion.
  let body: Record<string, string> = {};
  if (req.method === 'POST') {
    const parsed = await readBody(req);
    if (parsed === null) {
      if (isXhr(req)) return json(res, 413, { ok: false, detail: 'That form was too large.' });
      html(res, 413, minimalPage('Too large', 'That form was too large to process. Shorten the fields and try again.', theme));
      return;
    }
    body = parsed;
  }
  const app: AppCtx = { ...base, theme, body };
  const open = findRoute(OPEN_ROUTES, req.method, path);
  if (open) return open.handle(app);

  // The account must still EXIST. A session cookie is self-contained, so it
  // stays valid for its whole TTL after the rows behind it are gone (an
  // operator removed the account from the database), and a handler that
  // writes through ensureAccount would recreate it with no OAuth round trip.
  // Requiring the account is safe because the callback creates it before it
  // ever issues a cookie.
  const sessionUser = sessionLogin(req, deps.sessionSecret);
  const account = sessionUser ? deps.tenant.getAccount(sessionUser) : undefined;
  const login = sessionUser && account ? sessionUser : null;
  if (!login) {
    // A fetch caller cannot do anything with a page of sign-in HTML, and a
    // 200 carrying it reads as success.
    if (isXhr(req)) return json(res, 401, { ok: false, detail: 'Your session has ended. Reload the page and sign in again.' });
    // Remember where the visitor was headed (a deep link into the console)
    // so the GitHub button resumes there instead of dumping them on the
    // overview to hunt for the page again.
    const wanted = req.method === 'GET' ? safeAppPath(url.pathname + url.search) : null;
    html(res, 200, signinPage(deps, theme, wanted));
    return;
  }

  const route = findRoute(SIGNED_IN_ROUTES, req.method, path);
  if (route) return route.handle({ ...app, login });
  redirect(res, '/app');
}
