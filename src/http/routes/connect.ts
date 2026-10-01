/**
 * POST /api/connect: where `npx quellbot-connect <target> <CODE> --host <URL>`
 * delivers a credential it minted on the user's machine.
 *
 * The bearer is the short-lived connect code the console issued to one
 * signed-in account: it names the account and is checked here, and nothing
 * else identifies the caller.
 */
import type { ConnectTokenStore } from '../../server/connect-tokens.ts';
import { logger } from '../../shared/log.ts';
import { connectCredential, isConnectKind } from '../../tenant/connect-credential.ts';
import type { TenantStore } from '../../tenant/store.ts';
import type { RateGuard } from '../rate-limit.ts';
import { json, readTextBody } from '../respond.ts';
import type { Route } from '../server.ts';

const connectLog = logger('connect');

export interface ConnectRouteDeps {
  connectTokens: ConnectTokenStore;
  tenant: TenantStore;
  rateLimited: RateGuard;
  /** The deployment's sandbox image, used when the CLI names none. */
  defaultSandboxImage?: string | undefined;
  log?: (m: string) => void;
  logError?: (m: string) => void;
}

export function connectRoute(deps: ConnectRouteDeps): Route {
  const log = deps.log ?? connectLog.info;
  const logError = deps.logError ?? connectLog.error;
  return {
    matches: (req, { path }) => req.method === 'POST' && path === '/api/connect',
    handle(req, res) {
      // Unauthenticated until the code is checked, and every attempt verifies the
      // submitted credential upstream, so this is both the costliest anonymous
      // endpoint and the one a connect code could be guessed at.
      if (deps.rateLimited(req, res, 'connect')) return;
      const auth = req.headers['authorization'];
      const code = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      readTextBody(req)
        .then(async (raw) => {
          if (!code)
            return json(res, 401, { error: 'connect_code_required', detail: 'Get your command from the console under Connections.' });
          let body: { kind?: unknown; secret?: unknown; app?: unknown; image?: unknown };
          try {
            body = JSON.parse(raw || '{}');
          } catch {
            return json(res, 400, { error: 'bad_body' });
          }
          const kind = body.kind;
          const secret = typeof body.secret === 'string' ? body.secret.trim() : '';
          if (!isConnectKind(kind) || !secret) return json(res, 400, { error: 'kind_and_secret_required' });

          // The code IS the identity: it was minted for one signed-in account and
          // is short-lived, guess-capped, and use-capped. No GitHub CLI needed.
          const login = deps.connectTokens.resolve(code);
          if (!login)
            return json(res, 401, {
              error: 'invalid_or_expired_code',
              detail: 'That code is expired or wrong. Get a fresh command from the console under Connections.',
            });

          try {
            const v = await connectCredential(deps.tenant, login, kind, secret, {
              ...(typeof body.app === 'string' ? { app: body.app } : {}),
              ...(typeof body.image === 'string' ? { image: body.image } : {}),
              ...(deps.defaultSandboxImage ? { defaultImage: deps.defaultSandboxImage } : {}),
            });
            if (!v.ok) return json(res, 400, { error: 'rejected', detail: v.detail });
            deps.connectTokens.markUsed(code); // only after it actually worked
            log(`${kind} connected for @${login} via the CLI`);
            return json(res, 200, { ok: true, account: login, kind, detail: v.detail });
          } catch (e) {
            logError(`failed: ${(e as Error).message}`);
            return json(res, 500, { error: 'internal' });
          }
        })
        .catch(() => json(res, 400, { error: 'bad_body' }));
    },
  };
}
