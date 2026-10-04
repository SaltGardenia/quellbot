/**
 * Security response headers.
 *
 * Applied to every response at the server edge rather than per-route, so a new
 * endpoint is covered the day it is added instead of the day someone remembers.
 */
import type { ServerResponse } from 'node:http';

/**
 * The Content Security Policy.
 *
 * `unsafe-inline` for scripts and styles is a real weakening and is called out
 * rather than hidden. The console's stylesheet and script are files served
 * from its own origin, but its markup still carries inline `style` attributes
 * and inline `onclick` handlers, which a hash- or nonce-based policy would
 * block. What the policy still buys:
 *
 *  - `frame-ancestors 'none'` stops the console being framed, which is the
 *    clickjacking path to its settings and delete buttons.
 *  - `form-action 'self'` stops an injected form posting a session-authenticated
 *    request to somebody else's server. Chrome checks this directive against
 *    the REDIRECT TARGET of a form submission too, so a form that should land
 *    on another host has to be a plain GET link instead.
 *  - `object-src 'none'` and `base-uri 'self'` close two classic injection paths.
 *  - `connect-src 'self'` means an injected script cannot beacon data out.
 *
 * Google Fonts is allowed because every page loads its typefaces from there.
 */
export function contentSecurityPolicy(formAction: readonly string[] = ["'self'"]): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https://avatars.githubusercontent.com",
    "connect-src 'self'",
    `form-action ${formAction.join(' ')}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join('; ');
}

const CSP = contentSecurityPolicy();

/**
 * Let one page's forms post to GitHub as well. Only the first-boot GitHub App
 * setup page needs this: GitHub's manifest flow starts with a form POST to
 * github.com, and no other page may send a form anywhere but here.
 */
export function allowFormPostToGitHub(res: ServerResponse): void {
  res.setHeader('Content-Security-Policy', contentSecurityPolicy(["'self'", 'https://github.com']));
}

/**
 * Set the security headers for one response.
 *
 * `https` gates HSTS only. Sending Strict-Transport-Security over plain HTTP is
 * ignored by browsers by spec, but sending it from a local dev server that a
 * developer reaches at http://localhost would pin their browser to HTTPS for
 * localhost and break every other project on that port.
 */
export function setSecurityHeaders(res: ServerResponse, https: boolean): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Belt and braces with frame-ancestors: older browsers honour only this one.
  res.setHeader('X-Frame-Options', 'DENY');
  // Full URLs must not leak cross-origin. Runner callbacks and connect links
  // carry a token in the query string, so a leaked Referer is a leaked capability.
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}
