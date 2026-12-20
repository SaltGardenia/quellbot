# 0001. The control plane is plain `node:http`, with no web framework

**Status:** Accepted

## Context

The control plane answers a small, fixed set of requests: GitHub webhooks, runner callbacks, the connect CLI, a health check, and a server-rendered console. The webhook path has one hard requirement: the HMAC signature must be checked on the exact raw bytes before anything parses the body. The first design picked Hono for its small size and typed routing. The project is maintained by very few people, and every dependency is code someone has to keep current and trust.

## Decision

Use Node's own `node:http`. A route is a plain object, `{ matches, handle }`, and `createHttpServer` in `src/http/server.ts` takes the first route that claims a request. Security headers, the canonical-host redirect, body limits and slow-client timeouts are a few lines each in `src/http/`. The console renders HTML strings on the server, with its stylesheet and script served as files.

## Consequences

- The raw body is in hand before any parsing, so signature-first is the natural order, not a framework override.
- Every route is a function of its dependencies, so tests start the real server on port 0 with in-memory stores and send real requests.
- No framework upgrade can change routing, body parsing or header behaviour underneath us.
- We write the small things ourselves: cookie parsing, form bodies, a token-bucket rate limiter. Each is short and tested, and must stay that way.
- A contributor used to Express or Hono has a short read of `src/http/` before they are at home.

## Alternatives considered

- **Hono.** Small and well typed, but a dependency for routing a dozen paths, and raw-body access for HMAC is an extra step.
- **Express or Fastify.** Larger, with plugin ecosystems we would not use and a body parser we would have to work around for webhooks.
- **A full-stack framework for the console.** Brings a build step into a server that has none, for a handful of pages.
