/**
 * The runner callbacks. An ephemeral runner machine fetches its task, posts
 * back the result (or, for a fix, the files it changed), and returns a rotated
 * ChatGPT sign-in when its run refreshed one. Auth is the per-task or per-slot token in the query string
 * (unguessable, checked in constant time); there is no session or cookie, and
 * the prompt carries no credential.
 */
import { FIX_UPLOAD_MAX_BYTES, parseFixUpload } from '../../adapters/runner/fix-upload.ts';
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
  log?: (m: string) => void;
}

const TASK = '/runner/task/';
const RESULT = '/runner/result/';
const FIX = '/runner/fix/';
const CODEX_AUTH = '/runner/codex-auth/';

export function runnerCallbackRoutes(deps: RunnerCallbackDeps): Route[] {
  const log = deps.log ?? logger('runner-callback').info;
  const logError = (m: string, err: unknown) => logger('runner-callback').error(m, { err });
  return [
    {
      // The machine fetches its task: a prompt run's prompts, or a fix run's build prompt.
      matches: (req, { path }) => req.method === 'GET' && path.startsWith(TASK),
      handle(req, res, { path, url }) {
        if (deps.rateLimited(req, res, 'runner')) return;
        const payload = deps.runnerTasks.fetch(path.slice(TASK.length), queryToken(url));
        if (!payload) return json(res, 404, { error: 'unknown_task' });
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
            let body: { text?: unknown; costUsd?: unknown; usage?: { inputTokens?: unknown; outputTokens?: unknown } };
            try {
              body = JSON.parse(raw || '{}');
            } catch {
              return json(res, 400, { error: 'bad_body' });
            }
            const result = {
              text: typeof body.text === 'string' ? body.text : '',
              // costUsd comes from the runner, so it is untrusted. Clamp a
              // finite value into [0,100] rather than dropping it: an
              // unexpectedly large report should still charge the capped cost
              // (not $0), and a negative one can't credit the account.
              // Non-finite is dropped.
              ...(typeof body.costUsd === 'number' && Number.isFinite(body.costUsd)
                ? { costUsd: Math.min(100, Math.max(0, body.costUsd)) }
                : {}),
              ...(body.usage && typeof body.usage.inputTokens === 'number' && typeof body.usage.outputTokens === 'number'
                ? { usage: { inputTokens: body.usage.inputTokens, outputTokens: body.usage.outputTokens } }
                : {}),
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
