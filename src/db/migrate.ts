/**
 * The database migration runner, used at boot (src/server/main.ts) and by
 * `pnpm migrate` (scripts/migrate.ts).
 *
 *   - Migrations are the numbered files in src/db/migrations (`0001_initial.sql`,
 *     `0002_....sql`, ...), applied once each, in version order.
 *   - Each one runs in its own transaction together with the row that records
 *     it in `schema_migrations`, so a migration is either fully applied and
 *     recorded or not applied at all.
 *   - Every transaction first takes a Postgres advisory lock, so two instances
 *     booting at once apply each migration exactly once: the second waits,
 *     then sees the first one's row and moves on.
 *   - Any failure is thrown, never swallowed. The server refuses to start on a
 *     database it could not bring up to date, on one a newer release has
 *     migrated, and on one whose recorded migration names differ from this
 *     build's files.
 *
 * A database built by the old boot-time schema.sql has the old tables but no
 * `schema_migrations` rows. For that one case the runner applies
 * src/db/legacy-baseline.sql and then 0001 in the same transaction, and records
 * both, which brings it to exactly the shape of a fresh database.
 */
import type postgres from 'postgres';
import { readdirSync, readFileSync } from 'node:fs';

export interface Migration {
  version: number;
  /** The file name without `.sql`, e.g. `0001_initial`. */
  name: string;
  sql: string;
}

/** One transaction, as the runner sees it. */
export interface MigrationTx {
  /** Run SQL text that may hold several statements. */
  exec(text: string): Promise<void>;
  /** Run one statement with `$1`-style parameters and return its rows. */
  rows(text: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

/** The only thing the runner needs from a database client. */
export interface MigrationClient {
  /** Run `fn` in a transaction: commit if it resolves, roll back if it throws. */
  transaction<T>(fn: (tx: MigrationTx) => Promise<T>): Promise<T>;
}

export interface MigrationResult {
  /** Names applied by this call, in order (empty when already up to date). */
  applied: string[];
  /** True when this call carried a database over from the old schema.sql. */
  fromLegacy: boolean;
}

/** Advisory lock key shared by every quellbot instance on one database. */
export const MIGRATION_LOCK_KEY = 7_139_402_611;
/** The version recorded for the legacy baseline; never a file name. */
export const LEGACY_BASELINE_VERSION = 0;
export const LEGACY_BASELINE_NAME = 'legacy-baseline';

const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;

const CREATE_TABLE = `create table if not exists schema_migrations (
  version    int primary key,
  name       text not null,
  applied_at timestamptz not null default now()
)`;

/**
 * Turn migration files into an ordered list. Throws on a `.sql` file whose
 * name does not follow `NNNN_name.sql` or on two files with one version, so a
 * mistake shows up at boot rather than as a silently skipped migration.
 */
export function parseMigrations(files: readonly { file: string; sql: string }[]): Migration[] {
  const out: Migration[] = [];
  const seen = new Map<number, string>();
  for (const { file, sql } of files) {
    if (!file.endsWith('.sql')) continue;
    const m = FILE_NAME.exec(file);
    if (!m) throw new Error(`migration file "${file}" must be named NNNN_name.sql (lowercase, digits, underscores)`);
    const version = Number(m[1]);
    if (version === LEGACY_BASELINE_VERSION) throw new Error(`migration file "${file}": version 0000 is reserved`);
    const clash = seen.get(version);
    if (clash) throw new Error(`migration files "${clash}" and "${file}" share version ${m[1]}`);
    seen.set(version, file);
    out.push({ version, name: file.slice(0, -'.sql'.length), sql });
  }
  return out.sort((a, b) => a.version - b.version);
}

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url);

/** The numbered migrations shipped with this build, in order. */
export function loadMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  return parseMigrations(readdirSync(dir).map((file) => ({ file, sql: readFileSync(new URL(file, dir), 'utf8') })));
}

/** The one-time bridge from the old schema.sql. */
export function loadLegacyBaseline(): string {
  return readFileSync(new URL('./legacy-baseline.sql', import.meta.url), 'utf8');
}

/**
 * Apply every pending migration. Each step is one transaction under the
 * advisory lock, and the applied set is re-read inside it, so a concurrent
 * runner can never apply the same file twice.
 */
export async function runMigrations(
  client: MigrationClient,
  migrations: readonly Migration[],
  legacyBaseline: string,
  log: (line: string) => void = () => {},
): Promise<MigrationResult> {
  const result: MigrationResult = { applied: [], fromLegacy: false };
  const known = new Map(migrations.map((m) => [m.version, m.name]));

  for (;;) {
    const step = await client.transaction(async (tx) => {
      await tx.exec(`select pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
      // `if not exists` on a table that exists raises a NOTICE on every boot.
      await tx.exec('set local client_min_messages = warning');
      await tx.exec(CREATE_TABLE);
      const history = await tx.rows('select version, name from schema_migrations order by version');
      checkHistory(history, known);
      const done = new Set(history.map((r) => Number(r['version'])));

      const next = migrations.find((m) => !done.has(m.version));
      if (!next) return null;

      let fromLegacy = false;
      if (done.size === 0) {
        const rows = await tx.rows(`select to_regclass('runs') is not null as legacy`);
        fromLegacy = rows[0]?.['legacy'] === true;
      }
      if (fromLegacy) {
        await apply(tx, LEGACY_BASELINE_VERSION, LEGACY_BASELINE_NAME, legacyBaseline);
      }
      await apply(tx, next.version, next.name, next.sql);
      return { name: next.name, fromLegacy };
    });
    if (!step) break;
    if (step.fromLegacy) {
      result.fromLegacy = true;
      result.applied.push(LEGACY_BASELINE_NAME);
      log(`  [migrate] applied ${LEGACY_BASELINE_NAME} (carried the database over from the old schema.sql)`);
    }
    result.applied.push(step.name);
    log(`  [migrate] applied ${step.name}`);
  }
  return result;
}

/**
 * Refuse a history this build cannot vouch for. A version it does not ship
 * means a newer release migrated the database (a rollback): that schema may
 * have dropped or renamed something this code reads, so starting would only
 * move the failure into request handling. A known version under another name
 * means two branches used the same number for different migrations, and the
 * file this build would skip was never applied.
 */
function checkHistory(history: readonly Record<string, unknown>[], known: ReadonlyMap<number, string>): void {
  const unknown: string[] = [];
  for (const row of history) {
    const version = Number(row['version']);
    const name = String(row['name']);
    if (version === LEGACY_BASELINE_VERSION) {
      if (name !== LEGACY_BASELINE_NAME) throw new Error(`schema_migrations version 0 is "${name}", expected "${LEGACY_BASELINE_NAME}"`);
      continue;
    }
    const expected = known.get(version);
    if (expected === undefined) unknown.push(name);
    else if (expected !== name) {
      throw new Error(
        `schema_migrations records version ${version} as "${name}" but this build ships "${expected}"; the two releases diverged`,
      );
    }
  }
  if (unknown.length) {
    throw new Error(
      `database has migrations this build does not ship (${unknown.join(', ')}); it was upgraded by a newer release, so deploy that release or restore the backup taken before the upgrade`,
    );
  }
}

async function apply(tx: MigrationTx, version: number, name: string, sql: string): Promise<void> {
  try {
    await tx.exec(sql);
  } catch (e) {
    throw new Error(`migration ${name} failed: ${(e as Error).message}`, { cause: e });
  }
  await tx.rows('insert into schema_migrations (version, name) values ($1, $2)', [version, name]);
}

/** Adapt a `postgres` client to the runner. */
export function pgMigrationClient(sql: postgres.Sql): MigrationClient {
  return {
    transaction: <T>(fn: (tx: MigrationTx) => Promise<T>) =>
      sql.begin((tx) =>
        fn({
          exec: async (text) => {
            await tx.unsafe(text);
          },
          rows: async (text, params = []) => [...(await tx.unsafe(text, params as never[]))],
        }),
      ) as Promise<T>,
  };
}

/** Bring the database behind `sql` up to date with the migrations in this build. */
export function migrate(sql: postgres.Sql, log: (line: string) => void = () => {}): Promise<MigrationResult> {
  return runMigrations(pgMigrationClient(sql), loadMigrations(), loadLegacyBaseline(), log);
}
