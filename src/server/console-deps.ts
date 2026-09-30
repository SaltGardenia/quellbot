/**
 * Wires the console (the dashboard module) to the stores, the App and the
 * deployment's settings.
 */
import type { ServerConfig } from '../config/server-env.ts';
import { hasDeploymentRunner } from '../config/server-env.ts';
import type { ActivityStore, AlertStore, Clock, CredentialProvider, RunStore } from '../ports/index.ts';
import { listCodexModels, listModels } from '../shared/models.ts';
import type { TenantStore } from '../tenant/store.ts';
import { createDashboardData } from '../console/data.ts';
import type { ConnectTokenStore } from './connect-tokens.ts';
import type { DashboardDeps } from '../console/types.ts';
import { createInstallCheck, createPrStateLookup } from './install-status.ts';

export interface ConsoleWiring {
  config: Pick<ServerConfig, 'appId' | 'privateKey' | 'oauth' | 'secretKey' | 'publicUrl' | 'installUrl' | 'consoleFlyDefaults' | 'deploymentFly' | 'repoUrl' | 'defaults' | 'flyRate'>;
  store: RunStore;
  activity: ActivityStore;
  alerts: AlertStore;
  tenant: TenantStore;
  credential: CredentialProvider;
  clock: Clock;
  repoNames: Map<string, string>;
  connectTokens: ConnectTokenStore;
}

export function createConsoleDeps(w: ConsoleWiring): DashboardDeps {
  const { config, tenant, credential, clock } = w;
  const data = createDashboardData({
    store: w.store, activity: w.activity, tenant, credential, clock, repoNames: w.repoNames, defaults: config.defaults,
    prLookup: createPrStateLookup({ appId: config.appId, privateKey: config.privateKey, clock }),
    ...(config.flyRate === undefined ? {} : { flyRate: config.flyRate }),
  });
  return {
    tenant,
    alerts: w.alerts,
    data,
    clientId: config.oauth.clientId,
    clientSecret: config.oauth.clientSecret,
    sessionSecret: config.secretKey,
    publicUrl: config.publicUrl,
    installUrl: config.installUrl,
    verifyInstall: createInstallCheck({ appId: config.appId, privateKey: config.privateKey, tenant, clock }),
    flyDefaults: config.consoleFlyDefaults,
    deploymentRunner: hasDeploymentRunner(config),
    repoUrl: config.repoUrl,
    listModels: () => {
      const s = credential.isConfigured() ? credential.secret() : null;
      return listModels(s ? { kind: credential.kind(), secret: s } : undefined);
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
    log: (m: string) => console.log(m),
  };
}
