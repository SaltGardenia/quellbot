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
 * rather than hidden: the console is server-rendered with inline `<style>` and
 * inline `onclick` handlers, so a nonce-based policy would need the whole
 * renderer reworked. What the policy still buys, and what actually matters for
 * a page with a payment button on it:
 *
 *  - `frame-ancestors 'none'` stops the console being framed, which is the
 *    clickjacking path to "Upgrade to Pro" and "Manage subscription".
 *  - `form-action` stops an injected form posting a session-authenticated
 *    request to somebody else's server. One sharp edge, learned the hard way:
 *    Chrome checks this directive against the REDIRECT TARGET of a form
 *    submission too, so `'self'` alone makes the browser silently drop a
 *    POST-then-302-to-Dodo checkout handoff. The billing buttons are plain GET
 *    links for that reason; the Dodo checkout hosts are still allow-listed here
 *    so any future form-based handoff cannot die the same silent death.
 *  - `object-src 'none'` and `base-uri 'self'` close two classic injection paths.
 *  - `connect-src 'self'` means an injected script cannot beacon data out.
 *
 * Google Fonts is allowed because every page loads its typefaces from there.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: https://avatars.githubusercontent.com",
  "connect-src 'self'",
  "form-action 'self' https://checkout.dodopayments.com https://test.checkout.dodopayments.com",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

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
