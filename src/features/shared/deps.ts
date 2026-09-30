/**
 * What the feature handlers are built from. The composition root fills this
 * in once; tests fill it with in-memory stores and fakes.
 */
import type { RunnerTaskRegistry } from '../../adapters/runner/prompt-runner.ts';
import type { DeploymentDefaults } from '../../config/resolve.ts';
import type { ServerConfig } from '../../config/server-env.ts';
import type { ActivityStore, Clock, CredentialProvider, GatewayTokenStore, RunStore } from '../../ports/index.ts';
import type { CodexWritebackSlots } from '../../server/codex-writeback.ts';
import type { TenantStore } from '../../tenant/store.ts';
import type { BudgetGate } from './budget.ts';
import type { Notify } from './notify.ts';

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
  /** In-flight prompt tasks awaiting their runner machine's callback. */
  runnerTasks: RunnerTaskRegistry;
  /** Slots a run uses to return a rotated ChatGPT OAuth chain. */
  codexWriteback: CodexWritebackSlots;
  config: Pick<ServerConfig, 'appId' | 'privateKey' | 'publicUrl' | 'runnerBackend' | 'botHandle' | 'appSlug' | 'deploymentFly' | 'defaultModelTier'>;
}
