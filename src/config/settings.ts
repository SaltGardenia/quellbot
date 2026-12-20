/**
 * Every environment variable the server reads, defined once.
 *
 * Each entry says what the variable does, its default, whether a deployment
 * must set it, whether it holds a secret, and how a set value is checked. The
 * loader in `server-env.ts` checks every entry before it builds the settings,
 * and docs/configure/environment.md is generated from this list
 * (`pnpm docs:environment`), so the reference cannot drift from the code.
 */
import { CODEX_EFFORTS } from '../lanes/model-catalog.ts';
import { checkRegistries, DEFAULT_REGISTRIES, REGISTRY_PRESETS } from '../adapters/runner/egress.ts';
import { HARD_CAPS } from './resolve.ts';
import { FLY_USD_PER_SEC_DEFAULT } from '../shared/cost.ts';

export interface SettingGroup {
  id: string;
  title: string;
  /** A paragraph introducing the group on the reference page. */
  intro: string;
}

export interface Setting {
  name: string;
  group: string;
  /** What it does, in Markdown, for the reference page. */
  about: string;
  /** The default, in Markdown, when unset; omitted when unset means "off". */
  default?: string;
  /**
   * A deployment must set it. NODE_ENV=development waives this, using a
   * development value where the server needs one.
   */
  required?: boolean;
  /** Holds a secret: never logged, and never given a constant fallback outside development. */
  secret?: boolean;
  /** Check a set (non-blank) value: an explanation of what is wrong, or null. */
  check?: (value: string) => string | null;
}

export const SETTING_GROUPS: readonly SettingGroup[] = [
  {
    id: 'server',
    title: 'Server',
    intro: 'Where the server listens, the address people and GitHub reach it on, and whether this is a development checkout.',
  },
  {
    id: 'github',
    title: 'GitHub App',
    intro:
      'The GitHub App the server acts as, and the accounts it serves. See [Create the GitHub App](/deploy/github-app) for where each value comes from.',
  },
  {
    id: 'signin',
    title: 'Console sign-in',
    intro: 'The GitHub OAuth client people sign in to the console with. Without one the server runs, but nobody can sign in.',
  },
  {
    id: 'storage',
    title: 'Database and encryption',
    intro: 'Where state is kept, and the key that encrypts stored credentials and signs console sessions.',
  },
  {
    id: 'runner',
    title: 'Runners',
    intro:
      'Where agent work runs. The control plane never runs a model itself: when no runner resolves for an account, the feature is off. See [Runners](/understand/architecture#runners).',
  },
  {
    id: 'docker',
    title: 'Docker runner',
    intro: 'Used only when `RUNNER_BACKEND=docker`. See [Docker](/deploy/docker).',
  },
  {
    id: 'models',
    title: 'Models',
    intro: 'The deployment-wide model credential and default models. Accounts usually connect their own credential in the console.',
  },
  {
    id: 'budgets',
    title: 'Budgets',
    intro: 'Deployment defaults for spend. A value above the hard ceiling is lowered to it. See [Budgets and alerts](/use/budgets).',
  },
  {
    id: 'mail',
    title: 'Alert email',
    intro:
      'Optional. With SMTP or Resend configured, credential and budget alerts are also emailed. SMTP wins when both are set. See [Budgets and alerts](/use/budgets).',
  },
  {
    id: 'logs',
    title: 'Logs',
    intro:
      'The server writes one line per event to standard output (errors and warnings to standard error). Every line passes through the same secret redaction as the stored run events, so a token that ends up in an error message is replaced with `[REDACTED]`.',
  },
];

/** The runner backends quellbot knows. */
export const KNOWN_RUNNER_BACKENDS: readonly string[] = ['fly-machines', 'docker'];

/** The registry names SANDBOX_EGRESS_REGISTRIES knows, as Markdown code. */
function presetList(): string {
  return Object.keys(REGISTRY_PRESETS)
    .map((n) => `\`${n}\``)
    .join(', ');
}

// --- checks ----------------------------------------------------------------

const oneOf =
  (values: readonly string[]) =>
  (v: string): string | null =>
    values.includes(v.trim().toLowerCase()) ? null : `must be one of ${values.join(', ')}`;

function integer(min: number, max = Number.MAX_SAFE_INTEGER) {
  return (v: string): string | null => {
    const n = Number(v.trim());
    return Number.isInteger(n) && n >= min && n <= max
      ? null
      : `must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ' up'}`;
  };
}

function positiveNumber(v: string): string | null {
  const n = Number(v.trim());
  return Number.isFinite(n) && n > 0 ? null : 'must be a number above 0';
}

function nonNegativeNumber(v: string): string | null {
  const n = Number(v.trim());
  return Number.isFinite(n) && n >= 0 ? null : 'must be a number, 0 or more';
}

function httpUrl(v: string): string | null {
  try {
    const u = new URL(v.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? null : 'must be an http or https URL';
  } catch {
    return 'must be an http or https URL';
  }
}

function postgresUrl(v: string): string | null {
  return /^postgres(ql)?:\/\//.test(v.trim()) ? null : 'must be a postgres:// connection URL';
}

const GITHUB_LOGIN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i;

function ownerList(v: string): string | null {
  const bad = v
    .split(',')
    .map((s) => s.trim().replace(/^@/, ''))
    .filter((s) => s && !GITHUB_LOGIN.test(s));
  return bad.length ? `holds names that are not GitHub logins: ${bad.join(', ')}` : null;
}

function digits(v: string): string | null {
  return /^\d+$/.test(v.trim()) ? null : 'must be the numeric App ID';
}

function pemKey(v: string): string | null {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v.replace(/\\n/g, '\n')) ? null : 'must be a PEM private key';
}

const BOOLEAN = ['true', 'false'];

// --- the settings ----------------------------------------------------------

export const SETTINGS: readonly Setting[] = [
  // Server
  {
    name: 'NODE_ENV',
    group: 'server',
    about:
      'Set to `development` on a local checkout: the server then starts without the required settings below, using development values for the webhook secret and the encryption key, and an in-memory store when `DATABASE_URL` is unset. Any other value, or none, is a real deployment, and a missing required setting stops the server.',
    default: 'a real deployment',
  },
  { name: 'PORT', group: 'server', about: 'The port the server listens on.', default: '`8788`', check: integer(1, 65535) },
  {
    name: 'PUBLIC_URL',
    group: 'server',
    about:
      "The server's public address, such as `https://quellbot.example.com`. Sign-in redirects, links in comments and email, and Fly runner callbacks use it, and browsers that reach the console on another address are redirected to it.",
    default: '`http://localhost:<PORT>` in development',
    required: true,
    check: httpUrl,
  },
  {
    name: 'TRUST_PROXY',
    group: 'server',
    about:
      "Set to `true` only when the server is reachable solely through Fly.io's proxy, which sets `Fly-Client-IP` itself; the rate limiter then keys on that header. Anywhere else the header could be forged, so only the connection address counts.",
    default: '`false`',
    check: oneOf(BOOLEAN),
  },
  {
    name: 'APP_VERSION',
    group: 'server',
    about: 'The release tag, baked into the image by the release build and reported by `/healthz`.',
    default: '`dev`',
  },
  {
    name: 'QUELLBOT_REPO_URL',
    group: 'server',
    about: 'The quellbot repository the console\'s "Report an issue" links lead to. Set it when you run a fork.',
    default: '`https://github.com/abdulmunimjemal/quellbot`',
    check: httpUrl,
  },

  // GitHub App
  {
    name: 'GITHUB_APP_ID',
    group: 'github',
    about:
      "The App's numeric ID, from its settings page. Before the App exists, leave it, the private key and the webhook secret all unset: the server then starts in setup mode and serves [the page that creates the App](/deploy/github-app) at `/setup/github-app`.",
    required: true,
    check: digits,
  },
  {
    name: 'GITHUB_APP_PRIVATE_KEY',
    group: 'github',
    about:
      "The App's private key, the whole PEM. Newlines may be written as `\\n`, which suits a secret store. A deployment sets this or `GITHUB_APP_PRIVATE_KEY_PATH`; this one wins when both are set.",
    secret: true,
    check: pemKey,
  },
  {
    name: 'GITHUB_APP_PRIVATE_KEY_PATH',
    group: 'github',
    about: "A file holding the App's private key, instead of `GITHUB_APP_PRIVATE_KEY`.",
  },
  {
    name: 'GITHUB_WEBHOOK_SECRET',
    group: 'github',
    about: "The App's webhook secret. Every delivery's signature is checked against it before anything else happens.",
    required: true,
    secret: true,
  },
  {
    name: 'ALLOWED_OWNERS',
    group: 'github',
    about:
      'A comma-separated list of the GitHub organisations and users this instance serves, such as `acme,octocat`. Installations owned by anyone else are ignored and logged, and only members of these accounts can sign in to the console. See [Who your instance serves](/deploy/github-app#who-your-instance-serves).',
    default: 'the account that owns the GitHub App',
    check: ownerList,
  },
  { name: 'GITHUB_APP_SLUG', group: 'github', about: "The App's slug, from its public page URL.", default: '`quellbot`' },
  {
    name: 'BOT_HANDLE',
    group: 'github',
    about: 'The @-handle quellbot answers to in comments.',
    default: 'the App slug',
  },
  {
    name: 'INSTALL_URL',
    group: 'github',
    about: 'Where the console sends people to install the App.',
    default: '`https://github.com/apps/<GITHUB_APP_SLUG>/installations/new`',
    check: httpUrl,
  },

  // Console sign-in
  {
    name: 'GITHUB_APP_CLIENT_ID',
    group: 'signin',
    about: "The App's own OAuth client ID, used for console sign-in.",
  },
  {
    name: 'GITHUB_OAUTH_CLIENT_ID',
    group: 'signin',
    about: "A separate OAuth app's client ID, instead of the App's own. Wins over `GITHUB_APP_CLIENT_ID`.",
  },
  {
    name: 'GITHUB_OAUTH_CLIENT_SECRET',
    group: 'signin',
    about: 'The client secret that goes with the client ID. The callback URL is `<PUBLIC_URL>/auth/github/callback`.',
    secret: true,
  },

  // Database and encryption
  {
    name: 'DATABASE_URL',
    group: 'storage',
    about:
      'The Postgres connection URL (Postgres 16 or newer). The schema is migrated at boot. In development, leaving it unset keeps everything in memory until the process stops.',
    required: true,
    secret: true,
    check: postgresUrl,
  },
  {
    name: 'SECRET_KEY',
    group: 'storage',
    about:
      'The key that encrypts every stored credential (AES-256-GCM) and signs console sessions. Use a long random value, such as `openssl rand -hex 32`, different from the webhook secret. Changing it later makes every stored credential unreadable, so keep it with your backups.',
    required: true,
    secret: true,
  },

  // Runners
  {
    name: 'RUNNER_BACKEND',
    group: 'runner',
    about: 'Where agent work runs: `fly-machines`, a throwaway Fly.io machine per run, or `docker`, a throwaway container on this host.',
    default: '`fly-machines`',
    check: oneOf(KNOWN_RUNNER_BACKENDS),
  },
  {
    name: 'RUNNER_CALLBACK_URL',
    group: 'runner',
    about:
      'Where a runner reaches the server. A Docker runner on the same host usually needs an address on the Docker network; the Fly runner needs `https`.',
    default: '`PUBLIC_URL`',
    check: httpUrl,
  },
  {
    name: 'SANDBOX_EGRESS',
    group: 'runner',
    about:
      "What a runner may reach on the network. `locked` refuses everything except the run's model provider, `github.com` while the sandbox clones (before the agent starts), the server's callback URL and, for builds, the registries in `SANDBOX_EGRESS_REGISTRIES`; DNS and direct connections are refused too. `open` turns that off and the server logs a warning at boot: use it only to debug, never on repositories strangers can write to. See [Security model](/understand/security#runner-egress).",
    default: '`locked`',
    check: oneOf(['locked', 'open']),
  },
  {
    name: 'SANDBOX_EGRESS_REGISTRIES',
    group: 'runner',
    about: `The package registries a build may download dependencies from, for its tests. A comma-separated list of ${presetList()} (each one its default hosts, listed on [Security model](/understand/security#runner-egress)), and host names: \`registry.example.com\`, \`*.example.com\` or \`host:port\` (port 443 when none is named). \`none\` allows no registry. While a build runs the repository's \`verify.setupCommands\`, these are the only hosts it can reach. Plans, reviews, CI triage and replies never get one.`,
    default: `\`${DEFAULT_REGISTRIES}\``,
    check: checkRegistries,
  },
  {
    name: 'FLY_API_TOKEN',
    group: 'runner',
    about: "A Fly.io token for the deployment's own runner, used by accounts that have not connected one.",
    secret: true,
  },
  { name: 'FLY_SANDBOX_APP', group: 'runner', about: "The Fly app the deployment's own runner machines start in." },
  { name: 'SANDBOX_IMAGE_DIGEST', group: 'runner', about: "The sandbox image the deployment's own runner machines start from." },
  {
    name: 'DEFAULT_SANDBOX_APP',
    group: 'runner',
    about: 'The Fly app name the console suggests when an account connects its own Fly.io runner.',
    default: '`FLY_SANDBOX_APP`, else `quellbot-sandbox`',
  },
  {
    name: 'DEFAULT_SANDBOX_IMAGE',
    group: 'runner',
    about: "The sandbox image an account's own Fly.io runner uses when it names none.",
    default: '`SANDBOX_IMAGE_DIGEST`',
  },
  {
    name: 'FLY_MACHINE_USD_PER_SEC',
    group: 'runner',
    about: 'The Fly.io machine rate the console uses to estimate infrastructure cost. `0` leaves that estimate out.',
    default: `\`${FLY_USD_PER_SEC_DEFAULT}\`, about a shared-cpu-1x machine with 2 GB`,
    check: nonNegativeNumber,
  },

  // Docker runner
  {
    name: 'DOCKER_HOST',
    group: 'docker',
    about:
      'Where the Docker Engine listens: `unix:///path/to/socket`, or `tcp://host:port` without TLS. A remote daemon over TLS is not supported; run quellbot on the Docker host instead.',
    default: '`unix:///var/run/docker.sock`',
  },
  {
    name: 'SANDBOX_IMAGE',
    group: 'docker',
    about:
      'The sandbox image each container starts from. To build your own: `docker build -t quellbot-sandbox:local sandbox`, then set `SANDBOX_IMAGE=quellbot-sandbox:local`.',
    default: "`ghcr.io/abdulmunimjemal/quellbot-sandbox:v<version>`, the sandbox of this server's own release",
  },
  {
    name: 'DOCKER_RUNNER_NETWORK',
    group: 'docker',
    about: 'The bridge network runner containers join. Created if it does not exist.',
    default: '`quellbot-runners`',
  },
  {
    name: 'DOCKER_RUNNER_CPUS',
    group: 'docker',
    about: 'CPUs per container. Fractions such as `1.5` are allowed.',
    default: '`1`',
    check: positiveNumber,
  },
  {
    name: 'DOCKER_RUNNER_MEMORY_MB',
    group: 'docker',
    about: 'Memory per container, in MB. There is no swap on top.',
    default: '`1024`',
    check: integer(64),
  },
  { name: 'DOCKER_RUNNER_PIDS', group: 'docker', about: 'The most processes one container may run.', default: '`512`', check: integer(16) },
  {
    name: 'DOCKER_RUNNER_USER',
    group: 'docker',
    about:
      'Run containers as this user (for example `1001:1001`) instead of the one the image names. Only needed for your own image if it runs as root.',
    default: "the image's user",
  },
  {
    name: 'DOCKER_RUNNER_LOGS',
    group: 'docker',
    about:
      'Set to `all` to stream every line of container output to the server log (redacted). Otherwise only the last 40 lines of a failed run are logged.',
    default: 'failed runs only',
    check: oneOf(['all', 'failed']),
  },

  // Models
  {
    name: 'MODEL_CREDENTIAL',
    group: 'models',
    about:
      'A deployment-wide Claude credential, used by accounts that have not connected their own: a Claude subscription token or an Anthropic API key.',
    secret: true,
  },
  {
    name: 'MODEL_CREDENTIAL_KIND',
    group: 'models',
    about: 'What `MODEL_CREDENTIAL` is: `claude_oauth_token` or `anthropic_api_key`.',
    default: '`claude_oauth_token`',
    check: oneOf(['claude_oauth_token', 'anthropic_api_key']),
  },
  {
    name: 'DEFAULT_MODEL_TIER',
    group: 'models',
    about: 'The Claude tier used when nothing picks a model: `sonnet` or `opus`.',
    default: '`sonnet`',
    check: oneOf(['sonnet', 'opus']),
  },
  {
    name: 'DEFAULT_MODEL',
    group: 'models',
    about: 'An exact Claude model id to use instead of the tier default.',
    default: 'the tier default',
  },
  {
    name: 'DEFAULT_MODEL_CODEX',
    group: 'models',
    about: 'The Codex model used when nothing picks one.',
    default: "Codex's own default",
  },
  {
    name: 'DEFAULT_EFFORT_CODEX',
    group: 'models',
    about: `The Codex reasoning effort used when nothing picks one: ${CODEX_EFFORTS.map((e) => `\`${e}\``).join(', ')}.`,
    default: '`medium`',
    check: oneOf(CODEX_EFFORTS),
  },

  // Budgets
  {
    name: 'DEFAULT_MONTHLY_CAP_CENTS',
    group: 'budgets',
    about: `The monthly cap for an account that has not set its own, in cents. At most ${HARD_CAPS.monthlyCapCents}.`,
    default: '`2000`',
    check: integer(0),
  },
  {
    name: 'DEFAULT_PER_RUN_CAP_CENTS',
    group: 'budgets',
    about: `The most one run on an Anthropic API key may spend, in cents: the runner stops the run when it is reached. A deployment safety limit, not an account setting. At most ${HARD_CAPS.perRunCapCents}.`,
    default: '`100`',
    check: integer(0),
  },
  {
    name: 'DEFAULT_MAX_CONCURRENCY',
    group: 'budgets',
    about: `How many runs may work at once. At most ${HARD_CAPS.maxConcurrency}.`,
    default: '`1`',
    check: integer(0),
  },
  {
    name: 'MAX_MODEL_CALLS_PER_RUN',
    group: 'budgets',
    about:
      'The runaway guard: the most turns (model calls) one build may take before the runner stops it. Plans, reviews and replies take fewer. At most 1000.',
    default: '`40`',
    check: integer(0),
  },

  // Alert email
  { name: 'SMTP_HOST', group: 'mail', about: 'The SMTP server to send alert mail through.' },
  { name: 'SMTP_PORT', group: 'mail', about: 'The SMTP port.', default: '`587`', check: integer(1, 65535) },
  {
    name: 'SMTP_SECURE',
    group: 'mail',
    about: '`true` for TLS from the first byte (usually port 465), `false` for STARTTLS.',
    default: 'by port',
    check: oneOf(['true', 'false', '1', '0']),
  },
  { name: 'SMTP_USER', group: 'mail', about: 'The SMTP user name.' },
  { name: 'SMTP_PASSWORD', group: 'mail', about: 'The SMTP password.', secret: true },
  { name: 'RESEND_API_KEY', group: 'mail', about: 'A Resend API key, to send through Resend instead of SMTP.', secret: true },
  { name: 'MAIL_FROM', group: 'mail', about: 'The sender address, such as `quellbot <alerts@example.com>`.' },
  { name: 'MAIL_REPLY_TO', group: 'mail', about: 'A reply-to address for alert mail.' },

  // Logs
  {
    name: 'LOG_LEVEL',
    group: 'logs',
    about: 'The lowest level written: `debug`, `info`, `warn` or `error`.',
    default: '`info`',
    check: oneOf(['debug', 'info', 'warn', 'error']),
  },
  {
    name: 'LOG_FORMAT',
    group: 'logs',
    about:
      '`text` for lines a person reads, such as `warn [review] acme/api#12 delta compare failed`, or `json` for one JSON object per line with `ts`, `level`, `scope` and `msg`, for a log pipeline.',
    default: '`text`',
    check: oneOf(['text', 'json']),
  },
];

/** The names of every setting, for lookups. */
export const SETTING_NAMES: ReadonlySet<string> = new Set(SETTINGS.map((s) => s.name));
