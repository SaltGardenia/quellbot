/**
 * What the feature handlers are built from. The composition root fills this
 * in once; tests fill it with in-memory stores and fakes.
 */
import type { InstallationClients } from '../../adapters/github/installation-client.ts';
import type { DeploymentDefaults } from '../../config/resolve.ts';
import type { ServerConfig } from '../../config/server-env.ts';
import type { ActivityStore, Clock, CredentialProvider, GatewayTokenStore, RunStore } from '../../ports/index.ts';
import type { TenantStore } from '../../tenant/store.ts';
import type { BudgetGate } from './budget.ts';
import type { Notify } from './notify.ts';
import type { Runners } from './runner.ts';

export interface FeatureDeps {
  tenant: TenantStore;
  store: RunStore;
  gatewayTokens: GatewayTokenStore;
  activity: ActivityStore;
  /** The deployment credential, the fallback when an account has none. */
  credential: CredentialProvider;
  clock: Clock;
  /** repo id -> "owner/repo", kept warm as webhooks arrive, for the console. */
  repoNames: Map<string, string>;
  defaults: DeploymentDefaults;
  budget: BudgetGate;
  notify: Notify;
  /** Clients for a repository, authenticated as the App's installation. */
  github: InstallationClients;
  /** Where agent work runs, and how to run it there. */
  runners: Runners;
  config: Pick<ServerConfig, 'publicUrl' | 'runnerBackend' | 'botHandle' | 'appSlug' | 'defaultModelTier'>;
}
