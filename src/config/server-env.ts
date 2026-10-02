/**
 * The control plane's settings, read from the environment once at boot.
 *
 * Every environment variable the server reads is read here, into one typed
 * object the composition root hands out. Nothing below the entry file reaches
 * into `process.env`, so a test builds this object (or a partial of it) instead
 * of mutating global state.
 */
import { readFileSync } from 'node:fs';
import { loadPrivateKey } from '../adapters/github/app-auth.ts';
import { mailerOptionsFromEnv, type MailerOptions } from '../adapters/mail/mailer.ts';
import type { CredentialKind } from '../domain/types.ts';
import { type LogFormat, type LogLevel, parseLogFormat, parseLogLevel } from '../shared/log.ts';
import { repoUrlFrom } from './project.ts';
import { deploymentDefaults, type DeploymentDefaults } from './resolve.ts';

type Source = Record<string, string | undefined>;

/** The Fly runner the deployment itself configures; any field may be absent. */
export interface DeploymentFly {
  apiToken?: string | undefined;
  app?: string | undefined;
  image?: string | undefined;
}

/** The Docker runner's settings, read whether or not it is the backend in use. */
export interface DockerRunnerSettings {
  /** DOCKER_HOST: the daemon's socket or tcp address; the default socket when unset. */
  host: string | undefined;
  /** The sandbox image each container starts from. */
  image: string;
  /** The bridge network runner containers join. */
  network: string;
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
  /** Run containers as this user instead of the image's own. */
  user: string | undefined;
  /** Stream every line of container output to the log (redacted). */
  streamLogs: boolean;
}

/** The sandbox image the Docker runner uses when SANDBOX_IMAGE names none. */
export const DEFAULT_DOCKER_SANDBOX_IMAGE = 'ghcr.io/abdulmunimjemal/quellbot-sandbox:latest';

export interface ServerConfig {
  port: number;
  webhookSecret: string;
  /** Encrypts stored credentials and signs sessions. */
  secretKey: string;
  appId: string | undefined;
  /** The App private key PEM, or '' when none is configured. */
  privateKey: string;
  /** Release tag baked into the image by the deploy workflow; 'dev' outside a release build. */
  appVersion: string;
  /**
   * Where agent work runs. The control plane never runs a model or a CLI
   * itself, so when no runner resolves the feature is off, with a comment or a
   * log line saying why.
   */
  runnerBackend: string;
  publicUrl: string;
  /**
   * Where a runner sandbox reaches the control plane (task, result and
   * writeback callbacks). Defaults to the public URL; a Docker runner on the
   * same host usually needs an address on the Docker network instead.
   */
  runnerCallbackUrl: string | undefined;
  docker: DockerRunnerSettings;
  databaseUrl: string | undefined;
  appSlug: string;
  /** The @-handle replies answer to, lowercased. */
  botHandle: string;
  /** Fly infra rate (USD/sec). Undefined means the library default; 0 leaves infra cost out. */
  flyRate: number | undefined;
  oauth: { clientId: string; clientSecret: string };
  /**
   * ALLOWED_OWNERS: the GitHub users and organisations this instance serves,
   * lowercased. Undefined means only the account that owns the GitHub App.
   */
  allowedOwners: string[] | undefined;
  installUrl: string;
  /** What the console pre-fills in the Fly connection form. */
  consoleFlyDefaults: { app: string; image: string };
  /** The deployment's own runner (FLY_API_TOKEN, FLY_SANDBOX_APP, SANDBOX_IMAGE_DIGEST). */
  deploymentFly: DeploymentFly;
  /** The image the connect CLI falls back to when it names none. */
  defaultSandboxImage: string | undefined;
  defaultModelTier: 'sonnet' | 'opus';
  repoUrl: string;
  defaults: DeploymentDefaults;
  mail: MailerOptions;
  /**
   * The deployment-wide model credential (MODEL_CREDENTIAL and
   * MODEL_CREDENTIAL_KIND), the fallback when an account has none.
   */
  modelCredential: { secret: string; kind: CredentialKind };
  /** LOG_LEVEL (debug, info, warn, error; info by default) and LOG_FORMAT (text or json). */
  log: { level: LogLevel; format: LogFormat };
  /** Running on Fly (FLY_APP_NAME set), where missing secrets are fatal. */
  production: boolean;
}

/** The runner backends quellbot knows. */
export const KNOWN_RUNNER_BACKENDS: readonly string[] = ['fly-machines', 'docker'];

/** A positive number from the environment, or the default when unset or not one. */
function positive(raw: string | undefined, fallback: number): number {
  const n = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * A comma-separated list of GitHub logins, lowercased and without repeats.
 * Blank, or only commas and spaces, reads as unset.
 */
export function parseOwnerList(raw: string | undefined): string[] | undefined {
  const list = [
    ...new Set(
      (raw ?? '')
        .split(',')
        .map((s) => s.trim().replace(/^@/, '').toLowerCase())
        .filter(Boolean),
    ),
  ];
  return list.length ? list : undefined;
}

/** The Docker runner's settings from the environment. */
export function readDockerSettings(env: Source): DockerRunnerSettings {
  return {
    host: env['DOCKER_HOST']?.trim() || undefined,
    image: env['SANDBOX_IMAGE']?.trim() || DEFAULT_DOCKER_SANDBOX_IMAGE,
    network: env['DOCKER_RUNNER_NETWORK']?.trim() || 'quellbot-runners',
    cpus: positive(env['DOCKER_RUNNER_CPUS'], 1),
    memoryMb: Math.round(positive(env['DOCKER_RUNNER_MEMORY_MB'], 1024)),
    pidsLimit: Math.round(positive(env['DOCKER_RUNNER_PIDS'], 512)),
    user: env['DOCKER_RUNNER_USER']?.trim() || undefined,
    streamLogs: env['DOCKER_RUNNER_LOGS']?.trim() === 'all',
  };
}

/**
 * Load a `.env` file into the environment without a dependency. Variables that
 * are already set win. A missing file is fine.
 */
export function loadDotEnv(path = '.env', env: Source = process.env): void {
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && env[m[1]!] === undefined) env[m[1]!] = m[2]!;
    }
  } catch {
    /* .env optional */
  }
}

/** Read the server's settings. `readKey` loads a private key file (a seam for tests). */
export function readServerConfig(env: Source, readKey: (path: string) => string = loadPrivateKey): ServerConfig {
  const port = Number.parseInt(env['PORT'] ?? '8788', 10);
  const webhookSecret = env['GITHUB_WEBHOOK_SECRET'] ?? 'dev-webhook-secret';
  const keyPath = env['GITHUB_APP_PRIVATE_KEY_PATH'];
  // The App private key can be provided inline (GITHUB_APP_PRIVATE_KEY, e.g. a Fly
  // secret) or via a file path (dev). Inline wins so containers need no .pem file.
  const inlineKey = env['GITHUB_APP_PRIVATE_KEY'];
  const privateKey = inlineKey?.trim() ? inlineKey.replace(/\\n/g, '\n') : keyPath ? readKey(keyPath) : '';
  const appSlug = env['GITHUB_APP_SLUG'] ?? 'quellbot';
  const rawRate = env['FLY_MACHINE_USD_PER_SEC'];
  const rate = rawRate === undefined || rawRate === '' ? undefined : Number(rawRate);
  return {
    port,
    webhookSecret,
    secretKey: env['SECRET_KEY'] ?? webhookSecret,
    appId: env['GITHUB_APP_ID'],
    privateKey,
    appVersion: env['APP_VERSION']?.trim() || 'dev',
    runnerBackend: env['RUNNER_BACKEND']?.trim() || 'fly-machines',
    publicUrl: env['PUBLIC_URL'] ?? `http://localhost:${port}`,
    runnerCallbackUrl: env['RUNNER_CALLBACK_URL']?.trim() || undefined,
    docker: readDockerSettings(env),
    databaseUrl: env['DATABASE_URL'],
    appSlug,
    botHandle: (env['BOT_HANDLE'] ?? appSlug).toLowerCase(),
    flyRate: rate !== undefined && Number.isFinite(rate) ? rate : undefined,
    oauth: {
      clientId: env['GITHUB_OAUTH_CLIENT_ID'] ?? env['GITHUB_APP_CLIENT_ID'] ?? '',
      clientSecret: env['GITHUB_OAUTH_CLIENT_SECRET'] ?? '',
    },
    allowedOwners: parseOwnerList(env['ALLOWED_OWNERS']),
    installUrl: env['INSTALL_URL'] ?? `https://github.com/apps/${appSlug}/installations/new`,
    consoleFlyDefaults: {
      app: env['DEFAULT_SANDBOX_APP'] ?? env['FLY_SANDBOX_APP'] ?? 'quellbot-sandbox',
      image: env['DEFAULT_SANDBOX_IMAGE'] ?? env['SANDBOX_IMAGE_DIGEST'] ?? '',
    },
    deploymentFly: {
      apiToken: env['FLY_API_TOKEN'],
      app: env['FLY_SANDBOX_APP'],
      image: env['SANDBOX_IMAGE_DIGEST'],
    },
    defaultSandboxImage: env['DEFAULT_SANDBOX_IMAGE'] || undefined,
    defaultModelTier: env['DEFAULT_MODEL_TIER'] === 'opus' ? 'opus' : 'sonnet',
    repoUrl: repoUrlFrom(env),
    defaults: deploymentDefaults(env),
    mail: mailerOptionsFromEnv(env),
    modelCredential: {
      secret: env['MODEL_CREDENTIAL'] ?? '',
      kind: env['MODEL_CREDENTIAL_KIND'] === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token',
    },
    log: { level: parseLogLevel(env['LOG_LEVEL']), format: parseLogFormat(env['LOG_FORMAT']) },
    production: Boolean(env['FLY_APP_NAME']),
  };
}

/**
 * Whether the deployment runs work itself, for every account: the Docker
 * runner on its own host, or a complete Fly runner of its own.
 */
export function hasDeploymentRunner(cfg: Pick<ServerConfig, 'deploymentFly' | 'runnerBackend'>): boolean {
  if (cfg.runnerBackend === 'docker') return true;
  const f = cfg.deploymentFly;
  return Boolean(f.apiToken && f.app && f.image);
}

/**
 * What is wrong with the configuration before the server may start.
 *
 * On Fly (production) a defaulted or shared key is refused: that one key
 * encrypts every stored credential and signs every session, so a missing secret
 * must be loud, never a silent fallback to a constant.
 */
export function bootProblems(
  env: Source,
  cfg: Pick<ServerConfig, 'production' | 'secretKey' | 'webhookSecret'>,
): { fatal: string[]; warnings: string[] } {
  const fatal: string[] = [];
  const warnings: string[] = [];
  if (cfg.production && (!env['SECRET_KEY'] || !env['GITHUB_WEBHOOK_SECRET'])) {
    fatal.push('SECRET_KEY and GITHUB_WEBHOOK_SECRET must both be set in production');
  }
  if (cfg.production && cfg.secretKey === cfg.webhookSecret) {
    // Not fatal, because rotating SECRET_KEY would orphan every stored credential;
    // rotate GITHUB_WEBHOOK_SECRET (and the App's webhook setting) instead.
    warnings.push('SECRET_KEY equals GITHUB_WEBHOOK_SECRET; rotate the webhook secret so one leak cannot expose both');
  }
  return { fatal, warnings };
}
