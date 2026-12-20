import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_BASELINE_NAME,
  LEGACY_BASELINE_VERSION,
  MIGRATION_LOCK_KEY,
  loadLegacyBaseline,
  loadMigrations,
  parseMigrations,
  runMigrations,
  type Migration,
  type MigrationClient,
  type MigrationTx,
} from '../src/db/migrate.ts';

const BASELINE = '-- legacy baseline body';
const M = (version: number, name: string): Migration => ({
  version,
  name: `${String(version).padStart(4, '0')}_${name}`,
  sql: `-- body of ${name}`,
});
const THREE = [M(1, 'initial'), M(2, 'add_x'), M(3, 'add_y')];

/**
 * A stand-in for Postgres with just enough behaviour for the runner: an
 * advisory lock, a schema_migrations table whose writes only land on commit,
 * a primary key on version, and a switch for "the old schema.sql tables exist".
 */
class FakeDb {
  /** Committed schema_migrations rows: version -> name. */
  readonly recorded = new Map<number, string>();
  /** Committed migration bodies, in the order they ran. */
  readonly ran: string[] = [];
  legacyTables = false;
  failOn: string | undefined;
  lockHolders = 0;
  maxLockHolders = 0;
  private lockTail: Promise<void> = Promise.resolve();

  client(): MigrationClient {
    return {
      transaction: async <T>(fn: (tx: MigrationTx) => Promise<T>): Promise<T> => {
        const inserts = new Map<number, string>();
        const bodies: string[] = [];
        let release: (() => void) | undefined;
        const tx: MigrationTx = {
          exec: async (text) => {
            await new Promise((r) => setImmediate(r)); // let concurrent runners interleave
            if (text.includes('pg_advisory_xact_lock')) {
              assert.ok(text.includes(String(MIGRATION_LOCK_KEY)));
              const prev = this.lockTail;
              let unlock!: () => void;
              this.lockTail = new Promise<void>((r) => (unlock = r));
              await prev;
              this.lockHolders++;
              this.maxLockHolders = Math.max(this.maxLockHolders, this.lockHolders);
              release = () => {
                this.lockHolders--;
                unlock();
              };
              return;
            }
            if (text.startsWith('set local') || text.startsWith('create table if not exists schema_migrations')) return;
            if (text === this.failOn) throw new Error('syntax error at or near "oops"');
            bodies.push(text);
          },
          rows: async (text, params = []) => {
            if (text.startsWith('select version, name from schema_migrations')) {
              return [...this.recorded].sort(([a], [b]) => a - b).map(([version, name]) => ({ version, name }));
            }
            if (text.includes('to_regclass')) return [{ legacy: this.legacyTables }];
            if (text.startsWith('insert into schema_migrations')) {
              const [version, name] = params as [number, string];
              if (this.recorded.has(version) || inserts.has(version)) throw new Error('duplicate key value violates unique constraint');
              inserts.set(version, name);
              return [];
            }
            throw new Error(`unexpected query: ${text}`);
          },
        };
        try {
          const out = await fn(tx);
          for (const [v, n] of inserts) this.recorded.set(v, n); // commit
          this.ran.push(...bodies);
          return out;
        } finally {
          release?.(); // commit or rollback both end the transaction-scoped lock
        }
      },
    };
  }
}

test('parseMigrations: orders by version and skips files that are not SQL', () => {
  const out = parseMigrations([
    { file: '0010_later.sql', sql: 'c' },
    { file: 'README.md', sql: '' },
    { file: '0002_second.sql', sql: 'b' },
    { file: '0001_initial.sql', sql: 'a' },
  ]);
  assert.deepEqual(
    out.map((m) => [m.version, m.name, m.sql]),
    [
      [1, '0001_initial', 'a'],
      [2, '0002_second', 'b'],
      [10, '0010_later', 'c'],
    ],
  );
});

test('parseMigrations: a misnamed file, a shared version or version 0000 is refused', () => {
  assert.throws(() => parseMigrations([{ file: '1_initial.sql', sql: '' }]), /NNNN_name\.sql/);
  assert.throws(() => parseMigrations([{ file: '0001_Initial.sql', sql: '' }]), /NNNN_name\.sql/);
  assert.throws(
    () =>
      parseMigrations([
        { file: '0002_a.sql', sql: '' },
        { file: '0002_b.sql', sql: '' },
      ]),
    /share version 0002/,
  );
  assert.throws(() => parseMigrations([{ file: '0000_x.sql', sql: '' }]), /reserved/);
});

test('the shipped migrations start at 0001_initial and leave no gaps', () => {
  const shipped = loadMigrations();
  assert.equal(shipped[0]?.name, '0001_initial');
  assert.deepEqual(
    shipped.map((m) => m.version),
    shipped.map((_, i) => i + 1),
  );
  assert.match(loadLegacyBaseline(), /drop table if exists invites/);
});

test('the shipped migrations remove soft-deleted accounts before dropping the hosted-service columns', () => {
  // Executed against a real database (fresh and legacy) in
  // pg.integration.test.ts; this pins the order that makes it safe.
  const drop = loadMigrations().find((m) => m.name === '0002_drop_hosted_account_state');
  assert.ok(drop, '0002_drop_hosted_account_state ships');
  const purge = drop.sql.indexOf('where deleted_at is not null');
  const dropDeletedAt = drop.sql.indexOf('drop column if exists deleted_at');
  assert.ok(purge >= 0 && dropDeletedAt > purge, 'the soft-deleted accounts are read before the column goes');
  for (const col of ['deleted_at', 'terms_accepted_at', 'terms_version']) {
    assert.match(drop.sql, new RegExp(`alter table accounts drop column if exists ${col};`));
  }
  for (const table of [
    'installations_map',
    'account_credentials',
    'account_codex_credentials',
    'account_fly',
    'account_triggers',
    'repo_settings',
    'alerts',
    'activity',
    'runs',
    'gateway_tokens',
    'accounts',
  ]) {
    assert.match(drop.sql, new RegExp(`delete from ${table}\\s`), `${table} is purged of the deleted accounts' rows`);
  }
});

test('the shipped migrations drop the lifecycle email stamps and nothing else', () => {
  // Executed against a real database in pg.integration.test.ts.
  const drop = loadMigrations().find((m) => m.name === '0003_drop_lifecycle_email_columns');
  assert.ok(drop, '0003_drop_lifecycle_email_columns ships');
  const statements = drop.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(statements, [
    'alter table accounts drop column if exists welcome_email_at;',
    'alter table accounts drop column if exists first_result_email_at;',
  ]);
});

test('the shipped migrations drop the gateway tokens and the abort reason and nothing else', () => {
  // Executed against a real database in pg.integration.test.ts.
  const drop = loadMigrations().find((m) => m.name === '0005_drop_gateway_leftovers');
  assert.ok(drop, '0005_drop_gateway_leftovers ships');
  const statements = drop.sql.split('\n').filter((l) => l.trim() && !l.trim().startsWith('--'));
  assert.deepEqual(statements, ['drop table if exists gateway_tokens;', 'alter table runs drop column if exists abort_reason;']);
});

test('runMigrations: a legacy database runs the baseline, 0001 and the shipped follow-ups in that order', async () => {
  const db = new FakeDb();
  db.legacyTables = true;
  const shipped = loadMigrations();
  const out = await runMigrations(db.client(), shipped, BASELINE);
  assert.deepEqual(out.applied, [LEGACY_BASELINE_NAME, ...shipped.map((m) => m.name)]);
  assert.ok(out.applied.includes('0002_drop_hosted_account_state'));
  assert.deepEqual(db.ran, [BASELINE, ...shipped.map((m) => m.sql)]);
});

test('runMigrations: a fresh database gets every migration once, in order, and a rerun is a no-op', async () => {
  const db = new FakeDb();
  const first = await runMigrations(db.client(), THREE, BASELINE);
  assert.deepEqual(first, { applied: ['0001_initial', '0002_add_x', '0003_add_y'], fromLegacy: false });
  assert.deepEqual(db.ran, ['-- body of initial', '-- body of add_x', '-- body of add_y']);
  assert.deepEqual(
    [...db.recorded],
    [
      [1, '0001_initial'],
      [2, '0002_add_x'],
      [3, '0003_add_y'],
    ],
  );

  const again = await runMigrations(db.client(), THREE, BASELINE);
  assert.deepEqual(again, { applied: [], fromLegacy: false });
  assert.equal(db.ran.length, 3);
});

test('runMigrations: only the migrations a database has not recorded are applied', async () => {
  const db = new FakeDb();
  db.recorded.set(1, '0001_initial');
  db.legacyTables = true; // tables exist, but so does history: not a legacy database
  const out = await runMigrations(db.client(), THREE, BASELINE);
  assert.deepEqual(out.applied, ['0002_add_x', '0003_add_y']);
  assert.ok(!db.ran.includes(BASELINE));
});

test('runMigrations: a database from the old schema.sql gets the baseline and 0001 together, then the rest', async () => {
  const db = new FakeDb();
  db.legacyTables = true;
  const out = await runMigrations(db.client(), THREE, BASELINE);
  assert.deepEqual(out, { applied: [LEGACY_BASELINE_NAME, '0001_initial', '0002_add_x', '0003_add_y'], fromLegacy: true });
  assert.deepEqual(db.ran, [BASELINE, '-- body of initial', '-- body of add_x', '-- body of add_y']);
  assert.equal(db.recorded.get(LEGACY_BASELINE_VERSION), LEGACY_BASELINE_NAME);

  const again = await runMigrations(db.client(), THREE, BASELINE);
  assert.deepEqual(again.applied, []);
});

test('runMigrations: a failing migration is thrown with its name, and nothing after it runs', async () => {
  const db = new FakeDb();
  db.failOn = '-- body of add_x';
  await assert.rejects(runMigrations(db.client(), THREE, BASELINE), /migration 0002_add_x failed: syntax error/);
  // 0001 committed in its own transaction; 0002 rolled back; 0003 never tried.
  assert.deepEqual([...db.recorded.keys()], [1]);
  assert.deepEqual(db.ran, ['-- body of initial']);

  db.failOn = undefined;
  assert.deepEqual((await runMigrations(db.client(), THREE, BASELINE)).applied, ['0002_add_x', '0003_add_y']);
});

test('runMigrations: a failing baseline leaves a legacy database untouched', async () => {
  const db = new FakeDb();
  db.legacyTables = true;
  db.failOn = BASELINE;
  await assert.rejects(runMigrations(db.client(), THREE, BASELINE), /migration legacy-baseline failed/);
  assert.equal(db.recorded.size, 0);
  assert.deepEqual(db.ran, []);
});

test('runMigrations: two instances booting at once apply each migration exactly once', async () => {
  const db = new FakeDb();
  db.legacyTables = true;
  const [a, b] = await Promise.all([runMigrations(db.client(), THREE, BASELINE), runMigrations(db.client(), THREE, BASELINE)]);
  assert.equal(db.maxLockHolders, 1);
  assert.deepEqual(db.ran, [BASELINE, '-- body of initial', '-- body of add_x', '-- body of add_y']);
  assert.deepEqual([...a.applied, ...b.applied].sort(), [LEGACY_BASELINE_NAME, '0001_initial', '0002_add_x', '0003_add_y'].sort());
});

test('runMigrations: a database a newer release migrated is refused, before anything runs', async () => {
  const db = new FakeDb();
  for (const m of THREE) db.recorded.set(m.version, m.name);
  db.recorded.set(4, '0004_newer');
  await assert.rejects(runMigrations(db.client(), THREE, BASELINE), /does not ship \(0004_newer\).*newer release/);
  // Also when this build still has pending work of its own.
  const partial = new FakeDb();
  partial.recorded.set(1, '0001_initial');
  partial.recorded.set(4, '0004_newer');
  await assert.rejects(runMigrations(partial.client(), THREE, BASELINE), /does not ship/);
  assert.deepEqual(partial.ran, []);
});

test('runMigrations: a recorded version under another name (diverged branches) is refused', async () => {
  const db = new FakeDb();
  db.recorded.set(1, '0001_initial');
  db.recorded.set(2, '0002_other');
  await assert.rejects(runMigrations(db.client(), THREE, BASELINE), /version 2 as "0002_other" but this build ships "0002_add_x"/);
  assert.deepEqual(db.ran, []);

  const baseline = new FakeDb();
  baseline.recorded.set(LEGACY_BASELINE_VERSION, 'something-else');
  await assert.rejects(runMigrations(baseline.client(), THREE, BASELINE), /version 0 is "something-else"/);
});
