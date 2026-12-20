/**
 * `quellbot doctor`: check a deployment end to end and say, in plain words,
 * what is right, what is risky and what is broken.
 *
 * It reads the same settings the server reads (src/config/server-env.ts) and
 * then checks, in order: the environment, the database and its migrations,
 * the GitHub App and its installations, webhook delivery, the runner, and the
 * model credentials. Every check is read-only. It never prints a secret, only
 * whether one is set and whether it works.
 *
 * Every outside system is reached through `DoctorDeps`, so a test drives each
 * check with fakes and the real CLI fills in the defaults.
 */
import { createPrivateKey } from 'node:crypto';
import postgres from 'postgres';
import {
  type AppHookConfig,
  type AppInfo,
  getApp,
  getAppHookConfig,
  type HookDelivery,
  type Installation,
  listHookDeliveries,
  listInstallations,
  loadPrivateKey,
  mintAppJwt,
} from '../adapters/github/app-auth.ts';
import { appGaps, appUrls } from '../adapters/github/app-manifest.ts';
import { verifyFly as liveVerifyFly, type VerifyResult } from '../adapters/providers/verify.ts';
import { DockerEngine, dockerEndpoint, dockerUnreachable as liveDockerUnreachable } from '../adapters/runner/docker-engine.ts';
import { callbackBaseFor, isHostLocalUrl } from '../adapters/runner/select.ts';
import { APP_SETTINGS, loadServerConfig, readServerConfig, type ServerConfig } from '../config/server-env.ts';
import { KNOWN_RUNNER_BACKENDS, SETTINGS } from '../config/settings.ts';
import { loadMigrations, type Migration } from '../db/migrate.ts';
import { decryptSecret } from '../shared/crypto.ts';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface Check {
  section: string;
  name: string;
  status: CheckStatus;
  detail: string;
  /** What to do about a warning or a failure. */
  fix?: string;
}

/** The little the doctor needs from a database. */
export interface DoctorDb {
  query(text: string): Promise<Record<string, unknown>[]>;
  close(): Promise<void>;
}

/** The GitHub calls the doctor makes, all with the App's JWT. */
export interface DoctorGitHub {
  app(jwt: string): Promise<AppInfo>;
  installations(jwt: string): Promise<Installation[]>;
  hookConfig(jwt: string): Promise<AppHookConfig>;
  deliveries(jwt: string): Promise<HookDelivery[]>;
}

export interface DoctorDeps {
  env: Record<string, string | undefined>;
  /** Read a private key file (GITHUB_APP_PRIVATE_KEY_PATH). */
  readKey?: (path: string) => string;
  openDb?: (url: string) => DoctorDb;
  github?: DoctorGitHub;
  /** Null when the Docker daemon answers, otherwise why not. */
  dockerUnreachable?: (host: string | undefined) => Promise<string | null>;
  /** Whether the image is already on the Docker host; null when that cannot be told. */
  dockerImagePresent?: (host: string | undefined, image: string) => Promise<boolean | null>;
  verifyFly?: (token: string, app: string) => Promise<VerifyResult>;
  migrations?: readonly Migration[];
  now?: () => Date;
}

const liveGitHub: DoctorGitHub = {
  app: getApp,
  installations: listInstallations,
  hookConfig: getAppHookConfig,
  deliveries: (jwt) => listHookDeliveries(jwt),
};

function liveDb(url: string): DoctorDb {
  const sql = postgres(url, { max: 1, connect_timeout: 8, idle_timeout: 2, onnotice: () => {} });
  return {
    query: async (text) => [...(await sql.unsafe(text))] as Record<string, unknown>[],
    close: () => sql.end({ timeout: 2 }),
  };
}

async function liveImagePresent(host: string | undefined, image: string): Promise<boolean | null> {
  try {
    const res = await new DockerEngine(dockerEndpoint(host)).call('GET', `/images/${encodeURIComponent(image)}/json`, undefined, 5_000);
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    return null;
  } catch {
    return null;
  }
}

/** "3m ago", "2h ago": how long ago an instant was. */
function ago(iso: string, now: Date): string {
  const s = Math.max(0, (now.getTime() - Date.parse(iso)) / 1000);
  if (s < 90) return `${Math.round(s)}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172_800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

function short(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);
}

/** The setting a loader problem is about: its first word. */
function settingNamed(problem: string): string {
  return problem.split(/\s/)[0] ?? problem;
}

/**
 * The server's settings as its own loader reads them, and every problem it
 * finds. When the environment would stop the server, the later checks still
 * need settings to work with, so they run on the values that did check out,
 * with development stand-ins for the rest.
 */
function readSettings(
  env: Record<string, string | undefined>,
  readKey: (path: string) => string,
): { cfg: ServerConfig; problems: string[]; warnings: string[]; development: boolean } {
  const first = loadServerConfig(env, readKey);
  const development = env['NODE_ENV']?.trim() === 'development';
  if (first.ok) return { cfg: first.config, problems: [], warnings: first.warnings, development };
  const usable: Record<string, string | undefined> = { ...env, NODE_ENV: 'development' };
  for (const p of first.problems) delete usable[settingNamed(p)];
  const second = loadServerConfig(usable, readKey);
  const fallback = second.ok ? second.config : readServerConfig({ NODE_ENV: 'development' }, () => '');
  // The stand-ins run as development; whether the real environment is in
  // setup mode (no App at all) still comes from the real environment.
  const setupMode = !development && APP_SETTINGS.every((name) => !env[name]?.trim());
  return { cfg: { ...fallback, setupMode }, problems: first.problems, warnings: first.warnings, development };
}

/** Run every check and return them in report order. Never throws. */
export async function runDoctor(deps: DoctorDeps): Promise<Check[]> {
  const env = deps.env;
  const now = deps.now ?? (() => new Date());
  const github = deps.github ?? liveGitHub;
  const checks: Check[] = [];
  const add = (section: string, name: string, status: CheckStatus, detail: string, fix?: string) =>
    checks.push({ section, name, status, detail, ...(fix ? { fix } : {}) });

  // ---------- Environment ----------
  const ENV = 'Environment';
  const { cfg, problems, warnings, development } = readSettings(env, deps.readKey ?? loadPrivateKey);
  const setupUrl = `${cfg.publicUrl}/setup/github-app`;
  /** What to do about a missing or malformed setting, beyond what its definition says. */
  const FIX: Record<string, string> = {
    PUBLIC_URL: 'Set it to the https address this server is reached at, for example https://quellbot.example.com.',
    SECRET_KEY: 'Generate one with `openssl rand -hex 32`, set it once and back it up: it encrypts every stored credential.',
    GITHUB_WEBHOOK_SECRET: `Set it to the App's webhook secret. A new App from ${setupUrl} comes with one.`,
    DATABASE_URL: 'Point it at a Postgres 16 or newer database.',
    GITHUB_APP_ID: `Create the App at ${setupUrl} and copy the values it shows.`,
    GITHUB_APP_PRIVATE_KEY: `Create the App at ${setupUrl}, or generate a key on the App's settings page.`,
    GITHUB_APP_PRIVATE_KEY_PATH: 'Fix the path, or put the key inline in GITHUB_APP_PRIVATE_KEY.',
  };
  const failed = new Set<string>();
  // Every problem the server's own loader finds, in its words: the same
  // definitions (src/config/settings.ts) decide what the server refuses.
  for (const p of problems) {
    const name = settingNamed(p);
    failed.add(name);
    add(ENV, name, 'fail', p.slice(name.length).trim().replace(/\.$/, ''), FIX[name]);
  }
  if (development) {
    add(
      ENV,
      'NODE_ENV',
      'warn',
      'development: missing settings run on development stand-ins',
      'Never expose a development server; unset NODE_ENV for a deployment.',
    );
  }
  for (const s of SETTINGS) {
    if (!s.required || failed.has(s.name)) continue;
    const value = env[s.name]?.trim();
    const secretWarning = warnings.find((w) => w.startsWith('SECRET_KEY'));
    if (!value && cfg.setupMode) add(ENV, s.name, 'fail', 'not set, so the server runs in setup mode until the App exists', FIX[s.name]);
    else if (!value) add(ENV, s.name, 'warn', 'not set; a development stand-in is in use', FIX[s.name]);
    else if (s.name === 'PUBLIC_URL' && value.startsWith('http://'))
      add(
        ENV,
        s.name,
        'warn',
        isHostLocalUrl(value)
          ? `${value} is only reachable from this machine, so GitHub cannot deliver webhooks to it`
          : `${value} is plain http: webhooks and sign-in cookies travel unencrypted`,
        'Serve quellbot over https (see the Domains and HTTPS guide) and set PUBLIC_URL to that address.',
      );
    else if (s.name === 'SECRET_KEY' && secretWarning)
      add(ENV, s.name, 'warn', secretWarning, 'Rotate GITHUB_WEBHOOK_SECRET if the two are equal; otherwise use `openssl rand -hex 32`.');
    else if (s.secret) add(ENV, s.name, 'pass', s.name === 'SECRET_KEY' ? `set (${value.length} characters)` : 'set');
    else add(ENV, s.name, 'pass', value);
  }

  let appKeyOk = false;
  if (!failed.has('GITHUB_APP_PRIVATE_KEY') && !failed.has('GITHUB_APP_PRIVATE_KEY_PATH')) {
    if (!cfg.privateKey && cfg.setupMode) {
      add(ENV, 'GITHUB_APP_PRIVATE_KEY', 'fail', 'not set, and neither is GITHUB_APP_PRIVATE_KEY_PATH', FIX['GITHUB_APP_PRIVATE_KEY']);
    } else if (!cfg.privateKey) {
      add(ENV, 'App private key', 'warn', 'not set; development runs without a GitHub App', FIX['GITHUB_APP_PRIVATE_KEY']);
    } else {
      try {
        createPrivateKey(cfg.privateKey);
        appKeyOk = true;
        add(ENV, 'App private key', 'pass', 'set and parses as a private key');
      } catch (e) {
        add(
          ENV,
          'App private key',
          'fail',
          `set, but it is not a usable private key (${short(e)})`,
          'Paste the whole PEM, including the BEGIN and END lines, with newlines or literal \\n.',
        );
      }
    }
  }

  if (!cfg.oauth.clientId || !cfg.oauth.clientSecret) {
    const missing = [!cfg.oauth.clientId && 'GITHUB_APP_CLIENT_ID', !cfg.oauth.clientSecret && 'GITHUB_OAUTH_CLIENT_SECRET']
      .filter(Boolean)
      .join(' and ');
    add(
      ENV,
      'Console sign-in',
      'fail',
      `${missing} not set, so nobody can sign in to the console`,
      cfg.appId
        ? "Copy the App's client ID, and generate a client secret, on its settings page on GitHub."
        : `Create the App at ${setupUrl}: it prints both.`,
    );
  } else {
    add(ENV, 'Console sign-in', 'pass', `client ${cfg.oauth.clientId}`);
  }

  if (!failed.has('ALLOWED_OWNERS'))
    add(
      ENV,
      'ALLOWED_OWNERS',
      'pass',
      cfg.allowedOwners ? cfg.allowedOwners.map((o) => `@${o}`).join(', ') : 'not set: serves the account that owns the GitHub App',
    );

  // ---------- Database ----------
  const DB = 'Database';
  let db: DoctorDb | null = null;
  if (!cfg.databaseUrl) {
    add(DB, 'Connection', 'skip', 'no DATABASE_URL');
  } else {
    try {
      db = (deps.openDb ?? liveDb)(cfg.databaseUrl);
      const rows = await db.query(`select current_setting('server_version_num')::int as v`);
      const v = Number(rows[0]?.['v'] ?? 0);
      const major = Math.floor(v / 10_000);
      if (major && major < 16)
        add(
          DB,
          'Connection',
          'warn',
          `connected, but Postgres ${major} is older than the 16 quellbot supports`,
          'Upgrade to Postgres 16 or newer.',
        );
      else add(DB, 'Connection', 'pass', `connected (Postgres ${major || 'unknown version'})`);
    } catch (e) {
      add(
        DB,
        'Connection',
        'fail',
        `cannot connect: ${short(e)}`,
        'Check the host, port, password and TLS settings in DATABASE_URL, and that the database accepts connections from here.',
      );
      await db?.close().catch(() => {});
      db = null;
    }
  }
  // Before the first boot the tables do not exist yet; checks that read them
  // skip quietly rather than report a missing table as a fault.
  const schemaReady = db ? await checkMigrations(db, deps.migrations ?? loadMigrations(), add) : false;
  const tables = schemaReady ? db : null;

  // ---------- GitHub App ----------
  const GH = 'GitHub App';
  let jwt: string | null = null;
  if (!cfg.appId || !appKeyOk) {
    add(GH, 'Credentials', 'skip', 'no usable App ID and private key');
  } else {
    try {
      jwt = mintAppJwt(cfg.appId, cfg.privateKey, Math.floor(now().getTime() / 1000));
      const app = await github.app(jwt);
      if (String(app.id) !== cfg.appId) {
        add(
          GH,
          'Credentials',
          'fail',
          `the key belongs to App ${app.id}, but GITHUB_APP_ID is ${cfg.appId}`,
          'Set GITHUB_APP_ID to the id on the App settings page.',
        );
      } else {
        add(GH, 'Credentials', 'pass', `signed in as ${app.name} (${app.slug}, id ${app.id})`);
      }
      if (app.slug !== cfg.appSlug) {
        add(
          GH,
          'GITHUB_APP_SLUG',
          'warn',
          `is "${cfg.appSlug}" but the App's slug is "${app.slug}", so @${cfg.botHandle} mentions and the install link are wrong`,
          `Set GITHUB_APP_SLUG=${app.slug}.`,
        );
      }
      const installs = await github.installations(jwt);
      // Who this instance serves: ALLOWED_OWNERS, or the account that owns the
      // App, exactly as the server decides it (src/server/access.ts).
      const served = new Set((cfg.allowedOwners ?? [app.owner?.login ?? '']).map((o) => o.toLowerCase()).filter(Boolean));
      const servedOrgs = installs.filter((i) => i.account.type === 'Organization' && served.has(i.account.login.toLowerCase()));

      const gaps = appGaps(app);
      // Two permissions only matter some of the time. Email addresses feed the
      // optional alert mail. Members lets organisation members sign in, so it
      // matters as soon as a served organisation has installed the App. Any
      // other missing permission breaks a feature.
      const email = gaps.permissions.filter((p) => p.startsWith('email_addresses:'));
      const members = gaps.permissions.filter((p) => p.startsWith('members:'));
      const repo = gaps.permissions.filter((p) => !email.includes(p) && !members.includes(p));
      if (repo.length || (members.length && servedOrgs.length)) {
        const missing = [...repo, ...(servedOrgs.length ? members : [])];
        add(
          GH,
          'Permissions',
          'fail',
          `missing ${missing.join(', ')}${members.length && servedOrgs.length ? `, so no member of @${servedOrgs[0]!.account.login} can sign in` : ''}`,
          "Raise them under the App's Permissions & events on GitHub, then accept the change on each installation.",
        );
      } else if (email.length || members.length) {
        add(
          GH,
          'Permissions',
          'warn',
          `missing ${[...members, ...email].join(', ')}: ${members.length ? 'organisation members could not sign in if you add an organisation; ' : ''}${email.length ? 'alert mail falls back to the public profile address' : ''}`.replace(
            /; $/,
            '',
          ),
          "Add them under the App's Permissions & events (Organization and Account permissions).",
        );
      } else {
        add(GH, 'Permissions', 'pass', 'every permission quellbot uses, and no workflows permission');
      }
      if (app.permissions?.['workflows']) {
        add(
          GH,
          'No workflows permission',
          'warn',
          `the App holds workflows: ${app.permissions['workflows']}, which quellbot never needs`,
          'Remove it, so the App cannot change your CI.',
        );
      }
      if (gaps.events.length) {
        add(
          GH,
          'Events',
          'fail',
          `not subscribed to ${gaps.events.join(', ')}, so the features they start never run`,
          "Tick them under the App's Permissions & events, Subscribe to events.",
        );
      } else {
        add(GH, 'Events', 'pass', 'subscribed to every event quellbot routes');
      }
      if (!installs.length) {
        add(GH, 'Installations', 'warn', 'the App is not installed anywhere yet', `Install it: ${cfg.installUrl}`);
      } else {
        const list = installs
          .map((i) => `@${i.account.login} (${i.repository_selection === 'all' ? 'all repos' : 'selected repos'})`)
          .join(', ');
        add(GH, 'Installations', 'pass', `${installs.length}: ${list}`);
        const ignored = installs.filter((i) => !served.has(i.account.login.toLowerCase())).map((i) => `@${i.account.login}`);
        if (ignored.length)
          add(
            GH,
            'Served accounts',
            'warn',
            `installed on ${ignored.join(', ')}, which this instance does not serve, so nothing runs there`,
            cfg.allowedOwners
              ? 'Add them to ALLOWED_OWNERS if they are yours, or uninstall the App from them.'
              : 'ALLOWED_OWNERS is unset, so only the App owner is served. List every account to serve in ALLOWED_OWNERS.',
          );
      }
    } catch (e) {
      jwt = null;
      add(
        GH,
        'Credentials',
        'fail',
        `GitHub refused the App: ${short(e)}`,
        'Check that GITHUB_APP_ID and the private key belong to the same App, and that the key has not been deleted.',
      );
    }
  }

  // ---------- Webhooks ----------
  const WH = 'Webhooks';
  if (!jwt) {
    add(WH, 'Delivery', 'skip', 'needs working App credentials');
  } else {
    const expected = appUrls(cfg.publicUrl).webhook;
    try {
      const hook = await github.hookConfig(jwt);
      if (!hook.url) add(WH, 'Webhook URL', 'fail', 'the App has no webhook URL', `Set it to ${expected} under the App's settings.`);
      else if (hook.url.replace(/\/+$/, '') !== expected)
        add(
          WH,
          'Webhook URL',
          'fail',
          `GitHub sends webhooks to ${hook.url}, not to this server (${expected})`,
          `Change the App's webhook URL to ${expected}.`,
        );
      else add(WH, 'Webhook URL', 'pass', hook.url);
    } catch (e) {
      add(WH, 'Webhook URL', 'warn', `could not read the App's webhook settings: ${short(e)}`);
    }
    try {
      const list = await github.deliveries(jwt);
      const failed = (d: HookDelivery) => d.status_code < 200 || d.status_code >= 300;
      const last = list[0];
      if (!last) {
        add(
          WH,
          'Recent deliveries',
          'warn',
          'GitHub has not sent this App any webhook recently',
          'Open an issue or a pull request in an installed repository, then run the doctor again.',
        );
      } else if (failed(last)) {
        add(
          WH,
          'Recent deliveries',
          'fail',
          `the latest (${last.event}, ${ago(last.delivered_at, now())}) got ${last.status_code || 'no answer'}: ${last.status}`,
          last.status_code === 401
            ? "The signature did not verify: GITHUB_WEBHOOK_SECRET differs from the App's webhook secret."
            : "GitHub could not reach the server: check PUBLIC_URL, DNS, the TLS certificate and that the server is up. Redeliver from the App's Advanced tab once fixed.",
        );
      } else {
        const bad = list.filter(failed).length;
        if (bad)
          add(
            WH,
            'Recent deliveries',
            'warn',
            `${bad} of the last ${list.length} failed; the latest (${last.event}, ${ago(last.delivered_at, now())}) arrived`,
            "See the failures on the App's Advanced tab.",
          );
        else
          add(
            WH,
            'Recent deliveries',
            'pass',
            `the last ${list.length} arrived; the latest was ${last.event}, ${ago(last.delivered_at, now())}`,
          );
      }
    } catch (e) {
      add(WH, 'Recent deliveries', 'warn', `could not read the delivery log: ${short(e)}`);
    }
  }

  // ---------- Runner ----------
  await checkRunner(cfg, deps, tables, add);

  // ---------- Model credentials ----------
  await checkCredentials(cfg, tables, add);

  await db?.close().catch(() => {});
  return checks;
}

type Add = (section: string, name: string, status: CheckStatus, detail: string, fix?: string) => void;

/** Report the migration state. True when the schema exists (fully or partly migrated). */
async function checkMigrations(db: DoctorDb, migrations: readonly Migration[], add: Add): Promise<boolean> {
  const DB = 'Database';
  try {
    const [t] = await db.query(
      `select to_regclass('public.schema_migrations') is not null as m, to_regclass('public.runs') is not null as r`,
    );
    if (!t?.['m']) {
      if (t?.['r'])
        add(
          DB,
          'Migrations',
          'warn',
          'a database from before numbered migrations; the next boot carries it over',
          'Take a backup, then start the server (or run `pnpm migrate`).',
        );
      else
        add(
          DB,
          'Migrations',
          'warn',
          'an empty database; the server creates the schema on its first boot',
          'Start the server, or run `pnpm migrate`.',
        );
      return false;
    }
    const rows = await db.query('select version, name from schema_migrations order by version');
    const known = new Map(migrations.map((m) => [m.version, m.name]));
    const recorded = new Map(rows.map((r) => [Number(r['version']), String(r['name'])]));
    const newer = [...recorded].filter(([v]) => v !== 0 && !known.has(v)).map(([, n]) => n);
    const diverged = [...recorded].filter(([v, n]) => known.has(v) && known.get(v) !== n).map(([, n]) => n);
    const pending = migrations.filter((m) => !recorded.has(m.version)).map((m) => m.name);
    if (newer.length) {
      add(
        DB,
        'Migrations',
        'fail',
        `the database has ${newer.join(', ')}, which this release does not ship: a newer release migrated it`,
        'Deploy that release again, or restore the backup taken before the upgrade.',
      );
    } else if (diverged.length) {
      add(
        DB,
        'Migrations',
        'fail',
        `recorded migrations ${diverged.join(', ')} differ from this build's files`,
        'The database was migrated by a different branch. Restore a backup or deploy the matching build.',
      );
    } else if (pending.length) {
      add(
        DB,
        'Migrations',
        'warn',
        `${pending.length} pending: ${pending.join(', ')}`,
        'Take a backup; the server applies them on its next boot (or run `pnpm migrate`).',
      );
    } else {
      add(DB, 'Migrations', 'pass', `up to date (${migrations.at(-1)?.name ?? 'none'})`);
    }
    return true;
  } catch (e) {
    add(DB, 'Migrations', 'fail', `cannot read the migration state: ${short(e)}`);
    return false;
  }
}

async function checkRunner(cfg: ServerConfig, deps: DoctorDeps, db: DoctorDb | null, add: Add): Promise<void> {
  const RUN = 'Runner';
  const callback = cfg.runnerCallbackUrl ?? cfg.publicUrl;
  if (!KNOWN_RUNNER_BACKENDS.includes(cfg.runnerBackend)) {
    add(
      RUN,
      'RUNNER_BACKEND',
      'fail',
      `"${cfg.runnerBackend}" is not a runner quellbot knows`,
      `Use one of: ${KNOWN_RUNNER_BACKENDS.join(', ')}.`,
    );
    return;
  }
  add(RUN, 'RUNNER_BACKEND', 'pass', cfg.runnerBackend);

  if (cfg.runnerBackend === 'docker') {
    const d = cfg.docker;
    try {
      dockerEndpoint(d.host);
    } catch (e) {
      add(RUN, 'Docker', 'fail', short(e), 'Set DOCKER_HOST to unix:///var/run/docker.sock or a tcp:// address, or leave it unset.');
      return;
    }
    const unreachable = await (deps.dockerUnreachable ?? liveDockerUnreachable)(d.host);
    if (unreachable) {
      add(
        RUN,
        'Docker',
        'fail',
        `cannot reach the Docker Engine at ${d.host ?? '/var/run/docker.sock'}: ${unreachable}`,
        'Mount the socket into the quellbot container and add its group (DOCKER_GID, see `stat -c %g /var/run/docker.sock`).',
      );
    } else {
      add(RUN, 'Docker', 'pass', `the Docker Engine answers at ${d.host ?? '/var/run/docker.sock'}`);
      const present = await (deps.dockerImagePresent ?? liveImagePresent)(d.host, d.image);
      if (present === false)
        add(
          RUN,
          'Sandbox image',
          'warn',
          `${d.image} is not on this host yet, so the first run waits for a large download`,
          `Pull it now: docker pull ${d.image}`,
        );
      else if (present === true) add(RUN, 'Sandbox image', 'pass', d.image);
    }
    if (callbackBaseFor('docker', callback)) add(RUN, 'Callback URL', 'pass', `runner containers call back to ${callback}`);
    else
      add(
        RUN,
        'Callback URL',
        'fail',
        `runner containers cannot call back to ${callback} (it is neither https nor an address on this host)`,
        'Set RUNNER_CALLBACK_URL, for example http://quellbot:8080 in Docker Compose.',
      );
    return;
  }

  // Fly Machines.
  const f = cfg.deploymentFly;
  const set = [f.apiToken && 'FLY_API_TOKEN', f.app && 'FLY_SANDBOX_APP', f.image && 'SANDBOX_IMAGE_DIGEST'].filter(Boolean) as string[];
  if (set.length === 3) {
    const r = await (deps.verifyFly ?? liveVerifyFly)(f.apiToken!, f.app!);
    add(
      RUN,
      'Fly runner',
      r.ok ? 'pass' : 'fail',
      r.detail,
      r.ok ? undefined : 'Create a deploy token for the sandbox app with `fly tokens create deploy -a <sandbox-app>`.',
    );
  } else if (set.length) {
    const missing = ['FLY_API_TOKEN', 'FLY_SANDBOX_APP', 'SANDBOX_IMAGE_DIGEST'].filter((n) => !set.includes(n));
    add(
      RUN,
      'Fly runner',
      'fail',
      `only partly configured: ${missing.join(', ')} not set`,
      'Set all three, or none and connect Fly per account in the console.',
    );
  } else {
    let own = 0;
    if (db) {
      try {
        own = Number((await db.query('select count(*)::int as n from account_fly'))[0]?.['n'] ?? 0);
      } catch {
        own = 0;
      }
    }
    if (own)
      add(RUN, 'Fly runner', 'pass', `no deployment-wide runner; ${own} account${own === 1 ? ' has' : 's have'} connected their own`);
    else
      add(
        RUN,
        'Fly runner',
        'warn',
        'no runner yet, so plans, builds, reviews and replies are off',
        'Set FLY_API_TOKEN, FLY_SANDBOX_APP and SANDBOX_IMAGE_DIGEST, or connect Fly in the console under Connections.',
      );
  }
  if (callbackBaseFor('fly-machines', callback)) add(RUN, 'Callback URL', 'pass', `Fly Machines call back to ${callback}`);
  else
    add(
      RUN,
      'Callback URL',
      'fail',
      `Fly Machines cannot call back to ${callback}: it must be https`,
      'Serve quellbot over https and set PUBLIC_URL to it.',
    );
}

async function checkCredentials(cfg: ServerConfig, db: DoctorDb | null, add: Add): Promise<void> {
  const CRED = 'Model credentials';
  let found = 0;
  if (cfg.modelCredential.secret) {
    found++;
    add(CRED, 'Deployment-wide', 'pass', `MODEL_CREDENTIAL is set (${cfg.modelCredential.kind})`);
  }
  if (db) {
    try {
      // Every encrypted value the server stores, so a changed SECRET_KEY shows
      // up here rather than as a run that cannot find its credential.
      const rows = await db.query(
        `select 'claude' as lane, ciphertext as c from account_credentials
         union all select 'codex', ciphertext from account_codex_credentials
         union all select 'fly', api_token_ciphertext from account_fly
         union all select 'repo', cred_ciphertext from repo_settings where cred_ciphertext is not null
         union all select 'repo fly', fly_api_token_ciphertext from repo_settings where fly_api_token_ciphertext is not null`,
      );
      const models = rows.filter((r) => r['lane'] !== 'fly' && r['lane'] !== 'repo fly');
      const unreadable = rows.filter((r) => decryptSecret(String(r['c']), cfg.secretKey) === null).length;
      const claude = rows.filter((r) => r['lane'] === 'claude').length;
      const codex = rows.filter((r) => r['lane'] === 'codex').length;
      found += models.length;
      if (models.length)
        add(CRED, 'Connected in the console', 'pass', `${claude} Claude, ${codex} Codex, ${models.length - claude - codex} per repository`);
      if (unreadable) {
        add(
          CRED,
          'Encryption key',
          'fail',
          `${unreadable} of ${rows.length} stored credentials cannot be decrypted with this SECRET_KEY`,
          'SECRET_KEY changed since they were saved. Put the old value back, or reconnect those credentials.',
        );
      } else if (rows.length) {
        add(CRED, 'Encryption key', 'pass', `all ${rows.length} stored credentials decrypt with this SECRET_KEY`);
      }
    } catch (e) {
      add(CRED, 'Connected in the console', 'warn', `could not read stored credentials: ${short(e)}`);
    }
  }
  if (!found) {
    add(
      CRED,
      'Any model',
      'warn',
      'no Claude or OpenAI credential anywhere yet, so nothing can run',
      'Sign in to the console and connect one under Connections.',
    );
  }
}

const LABEL: Record<CheckStatus, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };
const COLOR: Record<CheckStatus, string> = { pass: '32', warn: '33', fail: '31', skip: '90' };

/** The report as terminal text, one section per heading, with a summary line. */
export function renderReport(checks: readonly Check[], opts: { color: boolean; version: string; publicUrl: string }): string {
  const paint = (code: string, s: string) => (opts.color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const width = Math.min(26, Math.max(...checks.map((c) => c.name.length), 10));
  const lines: string[] = [paint('1', `quellbot doctor`) + paint('90', `  ${opts.version}  ${opts.publicUrl}`), ''];
  let section = '';
  for (const c of checks) {
    if (c.section !== section) {
      if (section) lines.push('');
      section = c.section;
      lines.push(paint('1', section));
    }
    lines.push(`  ${paint(COLOR[c.status], LABEL[c.status])}  ${c.name.padEnd(width)}  ${c.detail}`);
    if (c.fix && (c.status === 'warn' || c.status === 'fail'))
      lines.push(`  ${' '.repeat(4)}  ${' '.repeat(width)}  ${paint('90', `-> ${c.fix}`)}`);
  }
  const n = (s: CheckStatus) => checks.filter((c) => c.status === s).length;
  lines.push('', `${paint('32', `${n('pass')} passed`)}, ${paint('33', `${n('warn')} to look at`)}, ${paint('31', `${n('fail')} failed`)}`);
  return lines.join('\n') + '\n';
}

/** What the report's header names: the release and the address, read like the server reads them. */
export function reportTarget(env: Record<string, string | undefined>): { version: string; publicUrl: string } {
  const { cfg } = readSettings(env, () => '');
  return { version: cfg.appVersion, publicUrl: cfg.publicUrl };
}

/** 1 when any check failed, so a script or CI step can stop on it. */
export function exitCodeFor(checks: readonly Check[]): number {
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}
