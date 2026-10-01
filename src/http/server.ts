/**
 * The HTTP edge (node:http only): security headers on every response, the
 * canonical-host redirect, then the first route in the table that claims the
 * request. Anything unclaimed is a JSON 404.
 *
 * Routes are plain objects built by the factories in `routes/`, each taking its
 * dependencies as parameters, so a test can start this server on port 0 with
 * in-memory stores and drive it with real requests.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { setSecurityHeaders } from './headers.ts';
import { json, redirect } from './respond.ts';

export interface RequestContext {
  /** The raw request URL, query string included. */
  url: string;
  /** The URL without its query string. */
  path: string;
}

export interface Route {
  /** Whether this route answers the request. The first match wins. */
  matches(req: IncomingMessage, ctx: RequestContext): boolean;
  /** Answer it. Must send a response, now or later. */
  handle(req: IncomingMessage, res: ServerResponse, ctx: RequestContext): void;
}

export interface HttpServerOptions {
  /** Where the console is served. An https origin turns on the host redirect. */
  publicUrl: string;
  routes: readonly Route[];
}

/** Whether a URL is an https origin: the one case cookies, HSTS and the redirect assume. */
export function isHttps(url: string): boolean {
  return /^https:\/\//.test(url);
}

export function createHttpServer(opts: HttpServerOptions): Server {
  const https = isHttps(opts.publicUrl);
  /** The host the console answers as. Every other hostname redirects to it. */
  const canonicalHost = (() => {
    try {
      return new URL(opts.publicUrl).host;
    } catch {
      return '';
    }
  })();
  const base = opts.publicUrl.replace(/\/+$/, '');

  const server = createServer((req, res) => {
    // Every response, before any routing, so a new endpoint cannot be added
    // without them.
    setSecurityHeaders(res, https);
    const url = req.url ?? '/';
    const path = url.split('?')[0] ?? '/';
    // A stray hostname (the raw fly.dev one, an old bookmark) is not the console:
    // send browsers to the canonical host. Machine callers are untouched: only
    // GET and HEAD redirect, and webhooks, runner callbacks and the health check
    // are exempt so nothing configured against another hostname breaks.
    const host = req.headers.host ?? '';
    if (
      https &&
      canonicalHost &&
      host &&
      host !== canonicalHost &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      path !== '/healthz' &&
      !path.startsWith('/webhooks') &&
      !path.startsWith('/runner')
    ) {
      redirect(res, `${base}${url}`);
      return;
    }
    const ctx = { url, path };
    const route = opts.routes.find((r) => r.matches(req, ctx));
    if (route) route.handle(req, res, ctx);
    else json(res, 404, { error: 'not_found' });
  });

  // Slow-client protection (slowloris and friends): a connection that dribbles
  // headers or a body, or idles on keep-alive, is closed rather than held open
  // against the machine's connection ceiling.
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  return server;
}
