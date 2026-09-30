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
import { mailerOptionsFromEnv, type MailerOptions } from '../shared/email.ts';
import { loadEnv, type Env } from '../shared/env.ts';
import { repoUrlFrom } from '../shared/project.ts';
import { deploymentDefaults, type DeploymentDefaults } from './resolve.ts';

type Source = Record<string, string | undefined>;

/** The Fly runner the deployment itself configures; any field may be absent. */
export interface DeploymentFly {
  apiToken?: string | undefined;
  app?: string | undefined;
  image?: string | undefined;
}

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
  databaseUrl: string | undefined;
  appSlug: string;
  /** The @-handle replies answer to, lowercased. */
  botHandle: string;
  /** Fly infra rate (USD/sec). Undefined means the library default; 0 leaves infra cost out. */
  flyRate: number | undefined;
  oauth: { clientId: string; clientSecret: string };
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
  /** The deployment-wide model credential settings. */
  modelEnv: Env;
  /** Running on Fly (FLY_APP_NAME set), where missing secrets are fatal. */
  production: boolean;
}

/** The runner backends quellbot knows. */
export const KNOWN_RUNNER_BACKENDS: readonly string[] = ['fly-machines'];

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
    databaseUrl: env['DATABASE_URL'],
    appSlug,
    botHandle: (env['BOT_HANDLE'] ?? appSlug).toLowerCase(),
    flyRate: rate !== undefined && Number.isFinite(rate) ? rate : undefined,
    oauth: {
      clientId: env['GITHUB_OAUTH_CLIENT_ID'] ?? env['GITHUB_APP_CLIENT_ID'] ?? '',
      clientSecret: env['GITHUB_OAUTH_CLIENT_SECRET'] ?? '',
    },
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
    modelEnv: loadEnv(env, false),
    production: Boolean(env['FLY_APP_NAME']),
  };
}

/** Whether the deployment configures a complete Fly runner of its own. */
export function hasDeploymentRunner(cfg: Pick<ServerConfig, 'deploymentFly'>): boolean {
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
export function bootProblems(env: Source, cfg: Pick<ServerConfig, 'production' | 'secretKey' | 'webhookSecret'>): { fatal: string[]; warnings: string[] } {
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
