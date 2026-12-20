/**
 * The runner callbacks. An ephemeral runner machine fetches its task, posts
 * back the result (or, for a fix, the files it changed), and returns a rotated
 * ChatGPT sign-in when its run refreshed one. Auth is the per-task or per-slot token in the query string
 * (unguessable, checked in constant time); there is no session or cookie, and
 * the prompt carries no credential.
 */
import { FIX_UPLOAD_MAX_BYTES, parseFixUpload } from '../../adapters/runner/fix-upload.ts';
import { parseSandboxReport } from '../../adapters/runner/run-report.ts';
import type { RunnerTaskRegistry } from '../../adapters/runner/task-registry.ts';
import type { CodexWritebackSlots } from '../../server/codex-writeback.ts';
import { normalizeCodexAuthJson } from '../../lanes/codex-cli.ts';
import { logger } from '../../shared/log.ts';
import type { TenantStore } from '../../tenant/store.ts';
import type { RateGuard } from '../rate-limit.ts';
import { json, queryToken, readTextBody } from '../respond.ts';
import type { Route } from '../server.ts';

export interface RunnerCallbackDeps {
  runnerTasks: RunnerTaskRegistry;
  codexWriteback: CodexWritebackSlots;
  tenant: TenantStore;
  rateLimited: RateGuard;
  /**
   * SANDBOX_EGRESS=locked: hand a task only to a sandbox whose init script
   * says it locked egress down (the X-Quellbot-Egress header). A sandbox from
   * an image older than the lockdown would otherwise run the agent on
   * untrusted text with the network open, without anyone noticing.
   */
  requireEgressLock?: boolean | undefined;
  log?: (m: string) => void;
}

/** The header a sandbox fetches its task with: `locked` once its init script locked egress down. */
export const EGRESS_HEADER = 'x-quellbot-egress';

const TASK = '/runner/task/';
const RESULT = '/runner/result/';
const FIX = '/runner/fix/';
const CODEX_AUTH = '/runner/codex-auth/';

export function runnerCallbackRoutes(deps: RunnerCallbackDeps): Route[] {
  const log = deps.log ?? logger('runner-callback').info;
  const warn = deps.log ?? logger('runner-callback').warn;
  const logError = (m: string, err: unknown) => logger('runner-callback').error(m, { err });
  return [
    {
      // The machine fetches its task: a prompt run's prompts, or a fix run's build prompt.
      matches: (req, { path }) => req.method === 'GET' && path.startsWith(TASK),
      handle(req, res, { path, url }) {
        if (deps.rateLimited(req, res, 'runner')) return;
        const id = path.slice(TASK.length);
        const payload = deps.runnerTasks.fetch(id, queryToken(url));
        if (!payload) return json(res, 404, { error: 'unknown_task' });
        if (deps.requireEgressLock && req.headers[EGRESS_HEADER] !== 'locked') {
          // Settle the run now instead of at its timeout: it will not get a task.
          deps.runnerTasks.refuse(id);
          warn(
            'refused a task to a sandbox that did not lock its egress down: its image is older than this server, or was built without sandbox/init.sh. Rebuild or update the sandbox image (or set SANDBOX_EGRESS=open, which leaves runners unprotected).',
          );
          return json(res, 409, { error: 'egress_not_locked' });
        }
        return json(res, 200, payload);
      },
    },
    {
      // The machine posts its result.
      matches: (req, { path }) => req.method === 'POST' && path.startsWith(RESULT),
      handle(req, res, { path, url }) {
        if (deps.rateLimited(req, res, 'runner')) return;
        const id = path.slice(RESULT.length);
        const token = queryToken(url);
        readTextBody(req)
          .then((raw) => {
            let body: { text?: unknown };
            try {
              body = JSON.parse(raw || '{}');
            } catch {
              return json(res, 400, { error: 'bad_body' });
            }
            if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad_body' });
            // Everything here comes from the runner: the report is bounded
            // and checked by the same reader a fix upload goes through.
            const result = {
              text: typeof body.text === 'string' ? body.text : '',
              ...parseSandboxReport(body as Record<string, unknown>),
            };
            const ok = deps.runnerTasks.submit(id, token, result);
            return json(res, ok ? 200 : 404, { ok });
          })
          .catch(() => json(res, 400, { error: 'bad_body' }));
      },
    },
    {
      // A fix machine posts the files it changed. Only the shape is checked
      // here; the policy gate judges the content before anything reaches a
      // branch.
      matches: (req, { path }) => req.method === 'POST' && path.startsWith(FIX),
      handle(req, res, { path, url }) {
        if (deps.rateLimited(req, res, 'runner')) return;
        const id = path.slice(FIX.length);
        const token = queryToken(url);
        readTextBody(req, FIX_UPLOAD_MAX_BYTES)
          .then((raw) => {
            const upload = parseFixUpload(raw);
            if (!upload) return json(res, 400, { error: 'bad_upload' });
            const ok = deps.runnerTasks.submitFix(id, token, upload);
            return json(res, ok ? 200 : 404, { ok });
          })
          .catch(() => json(res, 400, { error: 'bad_body' }));
      },
    },
    {
      // A run returns its rotated ChatGPT OAuth chain. The write is a
      // compare-and-swap against the chain the run started from, so a late
      // writeback cannot clobber a newer one.
      matches: (req, { path }) => req.method === 'POST' && path.startsWith(CODEX_AUTH),
      handle(req, res, { path, url }) {
        if (deps.rateLimited(req, res, 'runner')) return;
        const id = path.slice(CODEX_AUTH.length);
        const token = queryToken(url);
        readTextBody(req)
          .then(async (raw) => {
            const slot = deps.codexWriteback.resolve(id, token);
            if (!slot) return json(res, 404, { error: 'unknown_slot' });
            let body: { codexAuth?: unknown };
            try {
              body = JSON.parse(raw || '{}');
            } catch {
              return json(res, 400, { error: 'bad_body' });
            }
            const auth = body.codexAuth;
            // Only accept a shape codex can actually load; anything else would
            // replace a working chain with a file the CLI refuses.
            if (!auth || typeof auth !== 'object') return json(res, 400, { error: 'bad_auth' });
            const next = JSON.stringify(auth);
            if (!normalizeCodexAuthJson(next)) return json(res, 400, { error: 'bad_auth' });
            const stored = deps.tenant.resolveCodexCredential(slot.account);
            if (stored && stored.secret === next) {
              deps.codexWriteback.consume(id, token);
              return json(res, 200, { ok: true, changed: false });
            }
            let ok: boolean;
            try {
              ok = await deps.tenant.updateCodexSecretIfUnchanged(slot.account, slot.startedFrom, next);
            } catch (err) {
              // Not stored: keep the slot, so the runner's retry can still land it.
              logError(`could not store the rotated OAuth chain for @${slot.account}`, err);
              return json(res, 503, { error: 'store_unavailable' });
            }
            deps.codexWriteback.consume(id, token);
            if (ok) log(`stored a rotated OAuth chain returned by a run for @${slot.account}`);
            return json(res, 200, { ok: true, changed: ok });
          })
          .catch(() => json(res, 400, { error: 'bad_body' }));
      },
    },
  ];
}
