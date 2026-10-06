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
import { describeEgress } from '../adapters/runner/egress.ts';
import { createRunners, dockerBootReport } from '../adapters/runner/select.ts';
import { RunnerTaskRegistry } from '../adapters/runner/task-registry.ts';
import { loadDotEnv, loadServerConfig } from '../config/server-env.ts';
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
import { configureLogging, logger } from '../shared/log.ts';
import { configureModelDefaults } from '../lanes/model-catalog.ts';
import { credentialFromSecret } from '../tenant/credentials.ts';
import { DEFAULT_ACCOUNT_TRIGGERS } from '../tenant/store.ts';
import { CodexWritebackSlots } from './codex-writeback.ts';
import { ConnectTokenStore } from './connect-tokens.ts';
import { createConsoleDeps } from './console-deps.ts';
import { createAccess, githubDirectory } from './access.ts';
import { MigrationFailed, openPersistence, type Persistence } from './persistence.ts';

loadDotEnv('.env', process.env);
const loaded = loadServerConfig(process.env);
const log = logger('boot');
if (!loaded.ok) {
  // Every problem at once, so one restart is enough to fix them all.
  log.error(
    `quellbot cannot start: ${loaded.problems.length} setting${loaded.problems.length === 1 ? ' needs' : 's need'} fixing (see docs/configure/environment.md)`,
  );
  for (const p of loaded.problems) log.error(`  ${p}`);
  process.exit(1);
}
const { config } = loaded;
configureLogging(config.log);
configureModelDefaults(config.models);
for (const w of loaded.warnings) log.warn(w);

const clock = new SystemClock();
const credential = credentialFromSecret(config.modelCredential.secret, config.modelCredential.kind);

let db: Persistence;
try {
  db = await openPersistence({ databaseUrl: config.databaseUrl, secretKey: config.secretKey, clock, log: log.info });
} catch (e) {
  if (!(e instanceof MigrationFailed)) throw e;
  log.error(`database migration failed: ${e.message}`);
  process.exit(1);
}
const { store, alerts, activity, tenant } = db;

// repo id -> "owner/repo", hydrated so PR links resolve after a restart and
// kept warm as webhooks arrive.
const repoNames = new Map<string, string>(Object.entries(await store.repoNameMap()));

// Terminate runs a restart orphaned BEFORE accepting webhooks, so a re-trigger
// in the boot window cannot coalesce onto a run about to be terminated.
const github = createInstallationClients({ appId: config.appId, privateKey: config.privateKey, clock });
await reconcileInterruptedRuns({ store, repoNames, github });

const mailer = createMailer(config.mail);
const runnerTasks = new RunnerTaskRegistry();
const codexWriteback = new CodexWritebackSlots();
const connectTokens = new ConnectTokenStore();

const startWork = createFeatures({
  tenant,
  store,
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
    egress: config.egress,
    runnerTasks,
    codexWriteback,
    limits: { maxTurns: config.defaults.maxModelCallsPerRun, perRunCapCents: config.defaults.perRunCapCents },
  }),
  budget: createBudgetGate({ tenant, credential, store, activity, clock, defaults: config.defaults }),
  notify: createNotifier({ alerts, mailer, tenant, clock, publicUrl: config.publicUrl }),
});
// Which GitHub accounts this instance serves, and who may manage each.
const access = createAccess({ allowedOwners: config.allowedOwners, directory: githubDirectory(github), clock });
const dashboard = createConsoleDeps({
  config,
  store,
  activity,
  alerts,
  tenant,
  credential,
  clock,
  repoNames,
  connectTokens,
  github,
  access,
});

// In setup mode there is no App to ask who owns it yet; the boot warning
// above already points at the setup page.
if (!config.setupMode)
  void access.servedOwners().then(
    (owners) =>
      log.info(
        `serving accounts: ${owners.map((o) => `@${o}`).join(', ')}${config.allowedOwners ? '' : ' (the GitHub App owner, as ALLOWED_OWNERS is unset)'}`,
      ),
    () => {}, // access has logged why it could not tell
  );
log.info(`alert email: ${mailer.summary}`);
log.info(`runner: ${config.runnerBackend}`);
(config.egress.mode === 'open' ? log.warn : log.info)(describeEgress(config.egress));
if (config.runnerBackend === 'docker') {
  const report = await dockerBootReport(config);
  for (const line of report.info) log.info(line);
  for (const p of report.problems) log.error(p);
}
log.info(`model credential: ${credential.isConfigured() ? credential.kind() : 'UNSET (runs will be refused)'}`);

const rateLimited = rateGuard(undefined, { trustProxy: config.trustProxy });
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
      servesOwner: (owner) => access.servesOwner(owner),
      routing: {
        botHandle: config.botHandle,
        defaultSlugs: DEFAULT_ACCOUNT_TRIGGERS.slugs,
        triggers: (owner, repoFullName) => tenant.resolveTriggers(owner, repoFullName, { slugs: DEFAULT_ACCOUNT_TRIGGERS.slugs }),
      },
    }),
    ...runnerCallbackRoutes({ runnerTasks, codexWriteback, tenant, rateLimited, requireEgressLock: config.egress.mode === 'locked' }),
    connectRoute({ connectTokens, tenant, rateLimited, defaultSandboxImage: config.defaultSandboxImage }),
  ],
});

// Background work is dispatched with `void ...`; an unhandled rejection there should
// be logged, not silently swallowed, and must never take the whole server down. The
// logger redacts token-shaped strings, so a stack cannot carry a credential out.
const crash = logger('fatal');
process.on('unhandledRejection', (reason) => {
  crash.error(`unhandledRejection: ${(reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)).slice(0, 500)}`);
});
// An uncaught exception leaves the process in an unknown state: log it and exit so
// the platform restarts a clean instance (Fly restarts the machine automatically).
process.on('uncaughtException', (err) => {
  crash.error(`uncaughtException: ${(err.stack ?? err.message).slice(0, 500)}`);
  process.exit(1);
});

server.listen(config.port, () => {
  log.info(`quellbot ${config.appVersion} listening on :${config.port} (app=${config.appId ?? 'unset'}, runner=${config.runnerBackend})`);
  log.info('point GitHub (or a smee tunnel) at POST /webhooks/github');
});
