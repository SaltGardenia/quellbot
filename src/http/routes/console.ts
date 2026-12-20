/**
 * The console: sign-in, the first-boot GitHub App setup, and every `/app`
 * page, served by the dashboard module.
 */
import { handleDashboard } from '../../console/router.ts';
import type { DashboardDeps } from '../../console/types.ts';
import { logger } from '../../shared/log.ts';
import type { RateGuard } from '../rate-limit.ts';
import { json } from '../respond.ts';
import type { Route } from '../server.ts';

const consoleLog = logger('console');

export function consoleRoute(deps: { dashboard: DashboardDeps; rateLimited: RateGuard; log?: (m: string, err: unknown) => void }): Route {
  const log = deps.log ?? ((m, err) => consoleLog.error(m, { err }));
  return {
    matches: (_req, { path }) =>
      path === '/' || path.startsWith('/auth') || path.startsWith('/setup/') || path === '/app' || path.startsWith('/app/'),
    handle(req, res, { path }) {
      // Sign-in is the expensive unauthenticated path (the callback makes two
      // GitHub API calls per hit) and the one an abuser reaches first, so it is
      // held far tighter than ordinary console traffic.
      const bucket = path.startsWith('/auth') || path.startsWith('/setup/') ? 'auth' : path.startsWith('/app/api/test/') ? 'verify' : 'app';
      if (deps.rateLimited(req, res, bucket)) return;
      handleDashboard(req, res, deps.dashboard)
        .then((handled) => {
          if (!handled && !res.headersSent) json(res, 404, { error: 'not_found' });
        })
        .catch((err) => {
          log('request failed', err);
          if (!res.headersSent) json(res, 500, { error: 'internal' });
        });
    },
  };
}
