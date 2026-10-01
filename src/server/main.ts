/**
 * The composition root: read the settings, open the stores, wire the features
 * and the routes, and start listening. Nothing else happens here; every piece
 * it wires takes its dependencies as parameters and is tested on its own.
 *
 * The control plane never runs a model or a CLI: every model call happens on a
 * runner machine. Point GitHub (or a smee tunnel) at POST /webhooks/github.
 *
 * Run: `pnpm dev` (after `.env` is populated).
 */
import { createInstallationClients } from '../adapters/github/installation-client.ts';
import { createMailer } from '../adapters/mail/mailer.ts';
import { SystemClock } from '../adapters/memory/store.ts';
import { createRunners, dockerBootReport } from '../adapters/runner/select.ts';
import { RunnerTaskRegistry } from '../adapters/runner/task-registry.ts';
import { DEFAULT_CONFIG } from '../config/schema.ts';
import { bootProblems, KNOWN_RUNNER_BACKENDS, loadDotEnv, readServerConfig } from '../config/server-env.ts';
import { createFeatures } from '../features/index.ts';
import { createBudgetGate } from '../features/shared/budget.ts';
import { createNotifier } from '../features/shared/notify.ts';
import { rateGuard } from '../http/rate-limit.ts';
import { connectRoute } from '../http/routes/connect.ts';
import { consoleRoute } from '../http/routes/console.ts';
import { githubWebhookRoute } from '../http/routes/github-webhook.ts';
import { healthRoute } from '../http/routes/health.ts';
import { runnerCallbackRoutes } from '../http/routes/runner-callbacks.ts';
import { createHttpServer } from '../http/server.ts';
import { reconcileInterruptedRuns } from '../orchestrator/reconcile.ts';
import { redactString } from '../shared/redact.ts';
import { credentialFromSecret } from '../tenant/credentials.ts';
import { CodexWritebackSlots } from './codex-writeback.ts';
import { ConnectTokenStore } from './connect-tokens.ts';
import { createConsoleDeps } from './console-deps.ts';
import { MigrationFailed, openPersistence, type Persistence } from './persistence.ts';

loadDotEnv('.env');
const config = readServerConfig(process.env);
const problems = bootProblems(process.env, config);
for (const p of problems.fatal) console.error(`[fatal] ${p}`);
if (problems.fatal.length) process.exit(1);
for (const w of problems.warnings) console.error(`[warn] ${w}`);

const clock = new SystemClock();
const credential = credentialFromSecret(config.modelCredential.secret, config.modelCredential.kind);

let db: Persistence;
try {
  db = await openPersistence({ databaseUrl: config.databaseUrl, secretKey: config.secretKey, clock, log: (line) => console.log(line) });
} catch (e) {
  if (!(e instanceof MigrationFailed)) throw e;
  console.error(`[fatal] database migration failed: ${e.message}`);
  process.exit(1);
}
const { store, gatewayTokens, alerts, activity, tenant } = db;

// repo id -> "owner/repo", hydrated so PR links resolve after a restart and
// kept warm as webhooks arrive.
const repoNames = new Map<string, string>(Object.entries(await store.repoNameMap()));

// Terminate runs a restart orphaned BEFORE accepting webhooks, so a re-trigger
// in the boot window cannot coalesce onto a run about to be terminated.
const github = createInstallationClients({ appId: config.appId, privateKey: config.privateKey, clock });
await reconcileInterruptedRuns({ store, gatewayTokens, repoNames, github });

const mailer = createMailer(config.mail);
const runnerTasks = new RunnerTaskRegistry();
const codexWriteback = new CodexWritebackSlots();
const connectTokens = new ConnectTokenStore();

const startWork = createFeatures({
  tenant,
  store,
  gatewayTokens,
  activity,
  credential,
  clock,
  repoNames,
  github,
  config,
  defaults: config.defaults,
  runners: createRunners({
    tenant,
    runnerBackend: config.runnerBackend,
    deploymentFly: config.deploymentFly,
    docker: config.docker,
    publicUrl: config.publicUrl,
    runnerCallbackUrl: config.runnerCallbackUrl,
    runnerTasks,
    codexWriteback,
  }),
  budget: createBudgetGate({ tenant, credential, store, activity, clock, defaults: config.defaults }),
  notify: createNotifier({ alerts, mailer, tenant, clock, publicUrl: config.publicUrl }),
});
const dashboard = createConsoleDeps({ config, store, activity, alerts, tenant, credential, clock, repoNames, connectTokens, github });

console.log(`  alert email: ${mailer.summary}`);
if (KNOWN_RUNNER_BACKENDS.includes(config.runnerBackend)) console.log(`  runner: ${config.runnerBackend}`);
if (config.runnerBackend === 'docker') {
  const report = await dockerBootReport(config);
  for (const line of report.info) console.log(line);
  for (const p of report.problems) console.error(p);
} else if (!KNOWN_RUNNER_BACKENDS.includes(config.runnerBackend))
  console.error(
    `[runner] RUNNER_BACKEND=${config.runnerBackend} is not a runner quellbot knows (${KNOWN_RUNNER_BACKENDS.join(', ')}); builds, reviews, CI triage and replies are off`,
  );
console.log(`  model credential: ${credential.isConfigured() ? credential.kind() : 'UNSET (runs will be refused)'}`);

const rateLimited = rateGuard();
const server = createHttpServer({
  publicUrl: config.publicUrl,
  routes: [
    consoleRoute({ dashboard, rateLimited }),
    healthRoute({
      dbPing: db.dbPing,
      version: config.appVersion,
      appConfigured: github.configured,
      credentialConfigured: () => credential.isConfigured(),
    }),
    githubWebhookRoute({
      secret: config.webhookSecret,
      store,
      rateLimited,
      start: startWork,
      routing: {
        botHandle: config.botHandle,
        defaultSlugs: DEFAULT_CONFIG.trigger.slugs,
        triggers: (owner, repoFullName) => tenant.resolveTriggers(owner, repoFullName, { slugs: DEFAULT_CONFIG.trigger.slugs }),
      },
    }),
    ...runnerCallbackRoutes({ runnerTasks, codexWriteback, tenant, rateLimited }),
    connectRoute({ connectTokens, tenant, rateLimited, defaultSandboxImage: config.defaultSandboxImage }),
  ],
});

// Redact token-shaped strings so an error message can never carry a credential into logs.
function redactErr(s: string): string {
  return redactString(s).replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]');
}
// Background work is dispatched with `void ...`; an unhandled rejection there should
// be logged, not silently swallowed, and must never take the whole server down.
process.on('unhandledRejection', (reason) => {
  console.error(
    '[fatal] unhandledRejection:',
    redactErr(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)).slice(0, 500),
  );
});
// An uncaught exception leaves the process in an unknown state: log it and exit so
// the platform restarts a clean instance (Fly restarts the machine automatically).
process.on('uncaughtException', (err) => {
  console.error('[fatal] uncaughtException:', redactErr(err.stack ?? err.message).slice(0, 500));
  process.exit(1);
});

server.listen(config.port, () => {
  console.log(
    `quellbot ${config.appVersion} listening on :${config.port}  (app=${config.appId ?? 'unset'}, runner=${config.runnerBackend})`,
  );
  console.log(`  POST /webhooks/github   <- point your smee tunnel here`);
});
