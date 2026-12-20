/**
 * Sign-in: the GitHub OAuth round trip that creates the session, and sign-out.
 * These answer outside /app, before any session exists.
 */
import type { BaseCtx, Route } from '../http.ts';
import { cookie, cookies, html, redirect, safeAppPath, themeCookie } from '../http.ts';
import { generateToken, timingSafeEqualStr } from '../../shared/crypto.ts';
import { ACCOUNT_COOKIE, chooseAccount, SESSION_COOKIE, sessionCookieValue } from '../session.ts';
import { minimalPage } from '../layout.ts';
import { noAccessPage, signinPage } from '../views/signin.ts';

const STATE = 'qb_state';
/** Where to land after sign-in; set by /auth/github?next=, honored once. */
const NEXT = 'qb_next';

/**
 * The address to send alert mail to.
 *
 * Prefers the primary VERIFIED address from /user/emails. Unverified addresses
 * are skipped deliberately: sending to one means mailing an address the owner
 * has never proven they control, which is both a deliverability problem and a
 * way to have quellbot send mail to a stranger. Falls back to the public
 * profile address, then to nothing, and never throws: a failure here must not
 * be able to break sign-in.
 */
async function primaryVerifiedEmail(accessToken: string, publicEmail: string | null): Promise<string | null> {
  try {
    const res = await fetch('https://api.github.com/user/emails', {
      headers: { authorization: `Bearer ${accessToken}`, 'user-agent': 'quellbot', accept: 'application/vnd.github+json' },
    });
    if (res.ok) {
      const list = (await res.json()) as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
      const hit = list.find((e) => e.primary && e.verified && e.email) ?? list.find((e) => e.verified && e.email);
      if (hit?.email) return hit.email;
    }
  } catch {
    /* fall through to the public address */
  }
  return publicEmail;
}

function startSignIn({ req, res, deps, url, secure }: BaseCtx): void {
  if (!deps.clientId || !deps.clientSecret) {
    html(
      res,
      500,
      minimalPage(
        'Sign-in is unavailable',
        'Sign-in is not set up on this deployment yet. This is on our side, not yours; ask whoever runs this quellbot to set up the GitHub OAuth app.',
        themeCookie(req),
      ),
    );
    return;
  }
  const state = generateToken().slice(0, 24);
  const setCookies = [cookie(STATE, state, 600, secure)];
  // Where to land after sign-in (a deep link into the console).
  // Only console-local paths are ever honored, or this is an open redirect.
  // It rides a short-lived cookie because GitHub owns the query string for
  // the whole OAuth round-trip.
  const next = safeAppPath(url.searchParams.get('next'));
  if (next) setCookies.push(cookie(NEXT, next, 600, secure));
  const authorize = new URL('https://github.com/login/oauth/authorize');
  authorize.searchParams.set('client_id', deps.clientId);
  authorize.searchParams.set('redirect_uri', `${deps.publicUrl}/auth/github/callback`);
  authorize.searchParams.set('state', state);
  // Without this the token cannot read /user/emails, and GitHub only returns
  // an address on /user if the user made it public, which most have not. The
  // address is where the optional alert mail goes; without the scope that
  // feature would silently do nothing for nearly everyone.
  authorize.searchParams.set('scope', 'user:email');
  redirect(res, authorize.toString(), setCookies);
}

async function finishSignIn({ req, res, deps, url, secure }: BaseCtx): Promise<void> {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const jar = cookies(req);
  const jarState = jar[STATE];
  if (!code || !state || !jarState || !timingSafeEqualStr(state, jarState)) {
    html(res, 400, signinPage(deps, themeCookie(req)));
    return;
  }
  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: deps.clientId, client_secret: deps.clientSecret, code }),
    });
    const tok = (await tokenRes.json()) as { access_token?: string };
    if (!tok.access_token) throw new Error('no access token');
    const userRes = await fetch('https://api.github.com/user', {
      headers: { authorization: `Bearer ${tok.access_token}`, 'user-agent': 'quellbot', accept: 'application/vnd.github+json' },
    });
    const user = (await userRes.json()) as { login?: string; email?: string | null };
    if (!user.login) throw new Error('no user');
    const login = user.login;
    const email = await primaryVerifiedEmail(tok.access_token, user.email ?? null);

    // Who may sign in is decided now, with a fresh answer from GitHub: someone
    // who belongs to no account this instance serves gets a clear page and no
    // session at all.
    deps.access.forget(login);
    const accounts = await deps.access.accountsFor(login);
    const account = chooseAccount(accounts, jar[ACCOUNT_COOKIE], login);
    if (!account) {
      deps.log?.(`sign-in refused: @${login} is not a member of an account this instance serves`);
      html(res, 403, noAccessPage(login, themeCookie(req)));
      return;
    }
    const isNewAccount = !deps.tenant.getAccount(account.login);
    await deps.tenant.ensureAccount(account.login);
    // Alert mail for a personal account goes to its owner's verified address.
    // An organisation has no single person to mail, so its alerts stay in the
    // console.
    const own = accounts.find((a) => a.login.toLowerCase() === login.toLowerCase());
    if (own && email) await deps.tenant.ensureAccount(own.login, { email });
    // A destination captured at /auth/github (a deep link into the console)
    // wins. Otherwise an account nobody has opened before starts on the
    // guided setup, and anyone returning goes back to the overview.
    const next = safeAppPath(jar[NEXT]);
    redirect(res, next ?? (isNewAccount ? '/app/setup' : '/app'), [
      cookie(SESSION_COOKIE, sessionCookieValue(login, deps.sessionSecret), 604800, secure),
      `${STATE}=; Path=/; Max-Age=0`,
      `${NEXT}=; Path=/; Max-Age=0`,
    ]);
  } catch (err) {
    deps.log?.(`sign-in failed: ${(err as Error).message}`);
    html(
      res,
      502,
      minimalPage(
        'Sign-in failed',
        'GitHub did not complete the sign-in. Try again; if it keeps happening, ask whoever runs this quellbot to check the server log.',
        themeCookie(req),
      ),
    );
  }
}

function signOut({ res, secure }: BaseCtx): void {
  // Attributes must match the cookie that was set, Secure included, or the
  // browser treats this as a different cookie and the session survives logout.
  redirect(res, '/app', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`);
}

/** Every route outside /app. */
export const SITE_ROUTES: ReadonlyArray<Route<BaseCtx>> = [
  // A server with no GitHub App yet has nothing to sign in to: first boot
  // lands on the App setup.
  { path: '/', handle: ({ res, deps }) => redirect(res, deps.githubApp && !deps.githubApp.configured ? '/setup/github-app' : '/app') },
  { path: '/auth/github', handle: startSignIn },
  { path: '/auth/github/callback', handle: finishSignIn },
  { path: '/auth/logout', handle: signOut },
];
