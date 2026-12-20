/**
 * Wires the console (the dashboard module) to the stores, the App and the
 * deployment's settings.
 */
import type { ServerConfig } from '../config/server-env.ts';
import { hasDeploymentRunner } from '../config/server-env.ts';
import type {
  ActivityStore,
  AlertStore,
  Clock,
  CredentialProvider,
  InstallationClients,
  InstanceAccess,
  RunStore,
} from '../ports/index.ts';
import { logger } from '../shared/log.ts';
import { convertManifestCode } from '../adapters/github/app-manifest.ts';
import { listCodexModels, listModels } from '../adapters/providers/models.ts';
import type { TenantStore } from '../tenant/store.ts';
import { createDashboardData } from '../console/data.ts';
import type { ConnectTokenStore } from './connect-tokens.ts';
import type { DashboardDeps } from '../console/types.ts';
import { createInstallCheck, createPrStateLookup } from './install-status.ts';

export interface ConsoleWiring {
  config: Pick<
    ServerConfig,
    | 'oauth'
    | 'secretKey'
    | 'publicUrl'
    | 'installUrl'
    | 'consoleFlyDefaults'
    | 'deploymentFly'
    | 'runnerBackend'
    | 'repoUrl'
    | 'defaults'
    | 'flyRate'
  >;
  store: RunStore;
  activity: ActivityStore;
  alerts: AlertStore;
  tenant: TenantStore;
  credential: CredentialProvider;
  clock: Clock;
  repoNames: Map<string, string>;
  connectTokens: ConnectTokenStore;
  github: InstallationClients;
  access: InstanceAccess;
}

export function createConsoleDeps(w: ConsoleWiring): DashboardDeps {
  const { config, tenant, credential, clock } = w;
  const data = createDashboardData({
    store: w.store,
    activity: w.activity,
    tenant,
    credential,
    clock,
    repoNames: w.repoNames,
    defaults: config.defaults,
    prLookup: createPrStateLookup(w.github),
    ...(config.flyRate === undefined ? {} : { flyRate: config.flyRate }),
  });
  return {
    tenant,
    access: w.access,
    alerts: w.alerts,
    data,
    clientId: config.oauth.clientId,
    clientSecret: config.oauth.clientSecret,
    sessionSecret: config.secretKey,
    publicUrl: config.publicUrl,
    installUrl: config.installUrl,
    verifyInstall: createInstallCheck({ github: w.github, tenant, clock }),
    flyDefaults: config.consoleFlyDefaults,
    deploymentRunner: hasDeploymentRunner(config),
    runnerBackend: config.runnerBackend,
    // Settings are read once at boot, so "configured" holds for the process's
    // life: the setup pages close the moment a restart picks up an App.
    githubApp: { configured: w.github.configured, convert: (code) => convertManifestCode(code) },
    repoUrl: config.repoUrl,
    listModels: (login: string) => {
      const own = tenant.resolveCredential(login, '');
      const secret = credential.isConfigured() ? credential.secret() : null;
      return listModels({
        account: login,
        own: own ? { kind: own.kind, secret: own.secret } : undefined,
        deployment: secret ? { kind: credential.kind(), secret } : undefined,
      });
    },
    createConnectCode: (login: string) => w.connectTokens.create(login),
    laneStatus: (login: string) => ({
      // Claude runs on the account credential or the deployment default.
      claude: Boolean(tenant.accountCredentialInfo(login)) || credential.isConfigured(),
      // Codex is account-only, and a latched rejection means it cannot run either.
      codex: Boolean(tenant.resolveCodexCredential(login)) && !tenant.codexRejectedAt(login),
    }),
    listCodexModels: (login: string) => {
      const c = tenant.resolveCodexCredential(login);
      return listCodexModels(c ? { kind: c.kind as 'openai_api_key' | 'chatgpt_token', secret: c.secret } : undefined);
    },
    log: logger('console').info,
  };
}
