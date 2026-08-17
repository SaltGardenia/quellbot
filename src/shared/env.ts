/**
 * Environment loading with a fail-fast, named-error contract. Missing required
 * values stop the process at boot with a clear message rather than failing
 * deep in a request (Constitution VIII: a fresh deployer gets clear feedback).
 */
import type { CredentialKind } from '../domain/types.ts';

export interface Env {
  port: number;
  githubWebhookSecret: string;
  modelCredential: string | null;
  modelCredentialKind: CredentialKind;
  opsToken: string | null;
  runnerBackend: string;
  defaultModelTier: 'sonnet' | 'opus';
  logLevel: string;
}

export class MissingEnvError extends Error {
  constructor(names: string[]) {
    super(`Missing required environment variables: ${names.join(', ')}`);
    this.name = 'MissingEnvError';
  }
}

function credentialKind(raw: string | undefined): CredentialKind {
  return raw === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token';
}

/**
 * Load env for the server. `requireSecrets` is false in dev/demo mode so the
 * HTTP edge can boot and be probed without a full deployment.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env, requireSecrets = true): Env {
  const missing: string[] = [];
  const require = (name: string): string => {
    const v = source[name];
    if (!v) {
      missing.push(name);
      return '';
    }
    return v;
  };

  const githubWebhookSecret = requireSecrets ? require('GITHUB_WEBHOOK_SECRET') : source['GITHUB_WEBHOOK_SECRET'] ?? 'dev-webhook-secret';

  if (requireSecrets && missing.length > 0) throw new MissingEnvError(missing);

  return {
    port: Number.parseInt(source['PORT'] ?? '8788', 10),
    githubWebhookSecret,
    modelCredential: source['MODEL_CREDENTIAL'] ?? null,
    modelCredentialKind: credentialKind(source['MODEL_CREDENTIAL_KIND']),
    opsToken: source['OPS_TOKEN'] ?? null,
    runnerBackend: source['RUNNER_BACKEND'] ?? 'local-docker',
    defaultModelTier: source['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet',
    logLevel: source['LOG_LEVEL'] ?? 'info',
  };
}

/** Deployment credential provider backed by env (D7/D8: no custody). */
export function envCredentialProvider(env: Env): {
  isConfigured(): boolean;
  kind(): CredentialKind;
  costModel(): 'metered' | 'subscription';
  secret(): string | null;
  markInvalid(): void;
} {
  let invalid = false;
  return {
    isConfigured: () => !invalid && env.modelCredential !== null && env.modelCredential.length > 0,
    kind: () => env.modelCredentialKind,
    // API keys are billed per token (metered); OAuth is subscription-covered.
    costModel: () => (env.modelCredentialKind === 'anthropic_api_key' ? 'metered' : 'subscription'),
    secret: () => (invalid ? null : env.modelCredential),
    markInvalid: () => {
      invalid = true;
    },
  };
}
