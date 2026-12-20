/**
 * The control plane's settings, read from the environment once at boot.
 *
 * Every environment variable the server reads is defined in `settings.ts` and
 * read here, into one typed object the composition root hands out. Nothing
 * below the entry file reaches into `process.env`, so a test builds this
 * object (or a partial of it) instead of mutating global state.
 *
 * The loader fails closed. Outside NODE_ENV=development a required setting
 * that is missing, or any setting whose value does not parse, stops the
 * server, and every such problem is reported at once rather than one per
 * restart. No secret ever falls back to a constant outside development.
 *
 * One exception, by design: a deployment with no GitHub App at all (none of
 * the App's ID, private key or webhook secret is set) starts in setup mode,
 * so its first-boot page can create the App. Setup mode signs nothing with a
 * constant: the webhook secret is a random value nobody knows, so no delivery
 * can verify until the App's real settings are in place.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadPrivateKey } from '../adapters/github/app-auth.ts';
import { DEFAULT_REGISTRIES, type EgressSettings, registryHosts } from '../adapters/runner/egress.ts';
import { mailerOptionsFromEnv, type MailerOptions } from '../adapters/mail/mailer.ts';
import type { CredentialKind } from '../domain/types.ts';
import { type LogFormat, type LogLevel, parseLogFormat, parseLogLevel } from '../shared/log.ts';
import { type ModelDefaults, modelDefaultsFrom } from '../lanes/model-catalog.ts';
import { RELEASE_SANDBOX_IMAGE, repoUrlFrom } from './project.ts';
import { deploymentDefaults, type DeploymentDefaults } from './resolve.ts';
import { SETTINGS } from './settings.ts';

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

/** The sandbox image the Docker runner uses when SANDBOX_IMAGE names none: this release's. */
export const DEFAULT_DOCKER_SANDBOX_IMAGE = RELEASE_SANDBOX_IMAGE;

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
  /** What runners may reach on the network (SANDBOX_EGRESS, SANDBOX_EGRESS_REGISTRIES). */
  egress: EgressSettings;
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
  /** The deployment's default models (DEFAULT_MODEL_TIER, DEFAULT_MODEL, DEFAULT_MODEL_CODEX, DEFAULT_EFFORT_CODEX). */
  models: ModelDefaults;
  /** TRUST_PROXY: a proxy that sets Fly-Client-IP sits in front of the server. */
  trustProxy: boolean;
  /** LOG_LEVEL (debug, info, warn, error; info by default) and LOG_FORMAT (text or json). */
  log: { level: LogLevel; format: LogFormat };
  /** NODE_ENV=development: required settings may be missing and development secrets stand in. */
  development: boolean;
  /**
   * No GitHub App is configured yet, outside development: the server starts
   * so the first-boot page can create one (see APP_SETTINGS).
   */
  setupMode: boolean;
}

/**
 * The settings that only exist once a GitHub App does. With none of them
 * set, a deployment starts in setup mode instead of refusing to boot.
 */
export const APP_SETTINGS: readonly string[] = [
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_PRIVATE_KEY_PATH',
  'GITHUB_WEBHOOK_SECRET',
];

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

/** What runners may reach, from SANDBOX_EGRESS and SANDBOX_EGRESS_REGISTRIES. Locked unless set to open. */
export function readEgressSettings(env: Source): EgressSettings {
  return {
    mode: env['SANDBOX_EGRESS']?.trim().toLowerCase() === 'open' ? 'open' : 'locked',
    registries: registryHosts(env['SANDBOX_EGRESS_REGISTRIES']?.trim() || DEFAULT_REGISTRIES),
  };
}

/**
 * Load a `.env` file into the environment without a dependency. Variables that
 * are already set win. A missing file is fine.
 */
export function loadDotEnv(path: string, env: Source): void {
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && env[m[1]!] === undefined) env[m[1]!] = m[2]!;
    }
  } catch {
    /* .env optional */
  }
}

/** The secrets a development checkout runs on. Never used outside NODE_ENV=development. */
export const DEV_WEBHOOK_SECRET = 'dev-webhook-secret';
export const DEV_SECRET_KEY = 'dev-secret-key';

/** Shorter than this, SECRET_KEY is accepted with a warning. */
const MIN_SECRET_KEY_LENGTH = 32;

export type ConfigResult = { ok: true; config: ServerConfig; warnings: string[] } | { ok: false; problems: string[]; warnings: string[] };

/** The settings could not be loaded. `problems` lists every reason. */
export class ConfigInvalid extends Error {
  override readonly name = 'ConfigInvalid';
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`the server settings are not valid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.problems = problems;
  }
}

const set = (env: Source, name: string): string | undefined => {
  const v = env[name];
  return v !== undefined && v.trim() !== '' ? v : undefined;
};

/** The first sentence of a setting's description, for a problem line. */
function firstSentence(text: string): string {
  const plain = text.replace(/`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  const end = plain.search(/\.(\s|$)/);
  return end > 0 ? plain.slice(0, end) : plain;
}

/**
 * Check the environment against the settings definition: every required
 * setting present (outside development), every set value well formed.
 */
function checkEnv(
  env: Source,
  waived: (name: string) => boolean,
  readKey: (path: string) => string,
): { problems: string[]; privateKey: string } {
  const problems: string[] = [];
  for (const s of SETTINGS) {
    const value = set(env, s.name);
    if (value === undefined) {
      if (s.required && !waived(s.name)) problems.push(`${s.name} is not set. ${firstSentence(s.about)}.`);
      continue;
    }
    const wrong = s.check?.(value);
    if (wrong) problems.push(`${s.name} ${wrong}${s.secret ? '' : ` (it is ${JSON.stringify(value.trim())})`}.`);
  }

  // The App key arrives inline or as a file; a deployment needs one of the two.
  const inlineKey = set(env, 'GITHUB_APP_PRIVATE_KEY');
  const keyPath = set(env, 'GITHUB_APP_PRIVATE_KEY_PATH');
  let privateKey = '';
  if (inlineKey) privateKey = inlineKey.replace(/\\n/g, '\n');
  else if (keyPath) {
    try {
      privateKey = readKey(keyPath);
    } catch (e) {
      problems.push(`GITHUB_APP_PRIVATE_KEY_PATH names a file that cannot be read (${(e as Error).message}).`);
    }
  } else if (!waived('GITHUB_APP_PRIVATE_KEY')) {
    problems.push(
      "GITHUB_APP_PRIVATE_KEY is not set, and neither is GITHUB_APP_PRIVATE_KEY_PATH. One of them must hold the App's private key.",
    );
  }
  return { problems, privateKey };
}

/**
 * Load the server's settings, or every reason they cannot be loaded.
 * `readKey` loads a private key file (a seam for tests).
 */
export function loadServerConfig(env: Source, readKey: (path: string) => string = loadPrivateKey): ConfigResult {
  const development = env['NODE_ENV']?.trim() === 'development';
  const setupMode = !development && APP_SETTINGS.every((name) => set(env, name) === undefined);
  const warnings: string[] = [];
  const { problems, privateKey } = checkEnv(env, (name) => development || (setupMode && APP_SETTINGS.includes(name)), readKey);
  if (problems.length) return { ok: false, problems, warnings };

  // Setup mode has no App to verify webhooks for: a random secret means no
  // delivery can pass until the real one is set. Never a known constant.
  const webhookSecret = set(env, 'GITHUB_WEBHOOK_SECRET') ?? (setupMode ? randomBytes(32).toString('hex') : DEV_WEBHOOK_SECRET);
  const secretKey = set(env, 'SECRET_KEY') ?? DEV_SECRET_KEY;
  if (setupMode) {
    const base = (set(env, 'PUBLIC_URL')?.trim() ?? '').replace(/\/+$/, '');
    warnings.push(`no GitHub App is configured yet: open ${base}/setup/github-app to create one, then set the values it shows`);
  }
  if (development) {
    const standIns = ['GITHUB_WEBHOOK_SECRET', 'SECRET_KEY'].filter((n) => !set(env, n));
    if (standIns.length) warnings.push(`NODE_ENV=development: ${standIns.join(' and ')} use development values; never expose this server`);
  } else {
    if (secretKey === webhookSecret)
      // Not fatal, because rotating SECRET_KEY would orphan every stored credential;
      // rotate GITHUB_WEBHOOK_SECRET (and the App's webhook setting) instead.
      warnings.push('SECRET_KEY equals GITHUB_WEBHOOK_SECRET; rotate the webhook secret so one leak cannot expose both');
    if (secretKey.length < MIN_SECRET_KEY_LENGTH)
      warnings.push(`SECRET_KEY is shorter than ${MIN_SECRET_KEY_LENGTH} characters; a longer random key is much harder to guess`);
  }

  const egress = readEgressSettings(env);
  if (egress.mode === 'open')
    warnings.push(
      'SANDBOX_EGRESS=open: runner egress is NOT locked down. Every runner can reach any host on the internet while it holds the model credential and a clone token, so a prompt-injected agent can send them out. Unset it to lock egress again.',
    );

  const port = Number.parseInt(set(env, 'PORT') ?? '8788', 10);
  const appSlug = set(env, 'GITHUB_APP_SLUG')?.trim() ?? 'quellbot';
  const rawRate = set(env, 'FLY_MACHINE_USD_PER_SEC');
  const oauth = {
    clientId: (set(env, 'GITHUB_OAUTH_CLIENT_ID') ?? set(env, 'GITHUB_APP_CLIENT_ID') ?? '').trim(),
    clientSecret: set(env, 'GITHUB_OAUTH_CLIENT_SECRET')?.trim() ?? '',
  };
  if (!development && !setupMode && (!oauth.clientId || !oauth.clientSecret))
    warnings.push('console sign-in is off: set GITHUB_APP_CLIENT_ID (or GITHUB_OAUTH_CLIENT_ID) and GITHUB_OAUTH_CLIENT_SECRET');

  const config: ServerConfig = {
    port,
    webhookSecret,
    secretKey,
    appId: set(env, 'GITHUB_APP_ID')?.trim(),
    privateKey,
    appVersion: set(env, 'APP_VERSION')?.trim() ?? 'dev',
    runnerBackend: set(env, 'RUNNER_BACKEND')?.trim() ?? 'fly-machines',
    publicUrl: (set(env, 'PUBLIC_URL')?.trim() ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    runnerCallbackUrl: set(env, 'RUNNER_CALLBACK_URL')?.trim(),
    docker: readDockerSettings(env),
    egress,
    databaseUrl: set(env, 'DATABASE_URL')?.trim(),
    appSlug,
    botHandle: (set(env, 'BOT_HANDLE')?.trim() ?? appSlug).toLowerCase(),
    flyRate: rawRate === undefined ? undefined : Number(rawRate),
    oauth,
    allowedOwners: parseOwnerList(env['ALLOWED_OWNERS']),
    installUrl: set(env, 'INSTALL_URL')?.trim() ?? `https://github.com/apps/${appSlug}/installations/new`,
    consoleFlyDefaults: {
      app: set(env, 'DEFAULT_SANDBOX_APP') ?? set(env, 'FLY_SANDBOX_APP') ?? 'quellbot-sandbox',
      image: set(env, 'DEFAULT_SANDBOX_IMAGE') ?? set(env, 'SANDBOX_IMAGE_DIGEST') ?? '',
    },
    deploymentFly: {
      apiToken: set(env, 'FLY_API_TOKEN'),
      app: set(env, 'FLY_SANDBOX_APP'),
      image: set(env, 'SANDBOX_IMAGE_DIGEST'),
    },
    defaultSandboxImage: set(env, 'DEFAULT_SANDBOX_IMAGE'),
    defaultModelTier: set(env, 'DEFAULT_MODEL_TIER')?.trim() === 'opus' ? 'opus' : 'sonnet',
    repoUrl: repoUrlFrom(env),
    defaults: deploymentDefaults(env),
    mail: mailerOptionsFromEnv(env),
    modelCredential: {
      secret: set(env, 'MODEL_CREDENTIAL')?.trim() ?? '',
      kind: set(env, 'MODEL_CREDENTIAL_KIND')?.trim() === 'anthropic_api_key' ? 'anthropic_api_key' : 'claude_oauth_token',
    },
    models: modelDefaultsFrom(env),
    trustProxy: set(env, 'TRUST_PROXY')?.trim().toLowerCase() === 'true',
    log: { level: parseLogLevel(env['LOG_LEVEL']), format: parseLogFormat(env['LOG_FORMAT']) },
    development,
    setupMode,
  };
  return { ok: true, config, warnings };
}

/** Load the server's settings, or throw ConfigInvalid naming every problem. */
export function readServerConfig(env: Source, readKey: (path: string) => string = loadPrivateKey): ServerConfig {
  const r = loadServerConfig(env, readKey);
  if (!r.ok) throw new ConfigInvalid(r.problems);
  return r.config;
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
