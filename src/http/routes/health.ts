/**
 * GET /healthz: the deploy smoke check and the platform's liveness probe.
 */
import { json } from '../respond.ts';
import type { Route } from '../server.ts';

export interface HealthDeps {
  /** Whether the database answers. The in-memory store always does. */
  dbPing: () => Promise<boolean>;
  version: string;
  appConfigured: boolean;
  credentialConfigured: () => boolean;
  /** How long to wait for the database before calling it down. */
  timeoutMs?: number;
}

export function healthRoute(deps: HealthDeps): Route {
  return {
    matches: (req, { url }) => req.method === 'GET' && url === '/healthz',
    handle(_req, res) {
      // A machine that cannot reach Postgres must not pass the deploy smoke check.
      void Promise.race([deps.dbPing(), new Promise<boolean>((r) => setTimeout(() => r(false), deps.timeoutMs ?? 2000))]).then((db) =>
        json(res, db ? 200 : 503, {
          ok: db,
          service: 'quellbot',
          version: deps.version,
          db,
          appConfigured: deps.appConfigured,
          credential: deps.credentialConfigured(),
        }),
      );
    },
  };
}
