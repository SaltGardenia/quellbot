/**
 * Open the stores: Postgres when DATABASE_URL is set (durable and safe across
 * restarts), otherwise in memory for development and tests.
 */
import postgres from 'postgres';
import { MemoryActivityStore, MemoryAlertStore, MemoryGatewayTokenStore, MemoryRunStore } from '../adapters/memory/store.ts';
import { PgActivityStore, PgAlertStore, PgGatewayTokenStore, PgRunStore } from '../adapters/postgres/stores.ts';
import { PgTenantRepository } from '../adapters/postgres/tenant.ts';
import { migrate } from '../db/migrate.ts';
import type { ActivityStore, AlertStore, Clock, GatewayTokenStore, RunStore } from '../ports/index.ts';
import { TenantStore } from '../tenant/store.ts';

export interface Persistence {
  store: RunStore;
  gatewayTokens: GatewayTokenStore;
  alerts: AlertStore;
  activity: ActivityStore;
  tenant: TenantStore;
  /** Liveness probe for /healthz; the in-memory store is always reachable. */
  dbPing: () => Promise<boolean>;
}

/** The schema could not be brought up to date. */
export class MigrationFailed extends Error {
  override readonly name = 'MigrationFailed';
}

/**
 * Open and, for Postgres, migrate and hydrate the stores. A database that
 * cannot be migrated throws MigrationFailed: serving on a half-shaped schema
 * would fail later, and less clearly, so the caller treats it as fatal.
 */
export async function openPersistence(opts: {
  databaseUrl: string | undefined;
  secretKey: string;
  clock: Clock;
  log: (line: string) => void;
}): Promise<Persistence> {
  const { clock, log } = opts;
  if (!opts.databaseUrl) {
    const p: Persistence = {
      store: new MemoryRunStore(clock),
      gatewayTokens: new MemoryGatewayTokenStore(),
      alerts: new MemoryAlertStore(clock),
      activity: new MemoryActivityStore(clock),
      tenant: new TenantStore(opts.secretKey, undefined, () => clock.now()),
      dbPing: async () => true,
    };
    log('persistence: in-memory (set DATABASE_URL to persist)');
    return p;
  }
  const sql = postgres(opts.databaseUrl);
  // Bring the schema up to date before anything reads it.
  let applied: readonly unknown[];
  try {
    ({ applied } = await migrate(sql, log));
  } catch (e) {
    throw new MigrationFailed((e as Error).message);
  }
  log(`migrations: ${applied.length ? `applied ${applied.length}` : 'up to date'}`);
  const tenant = new TenantStore(opts.secretKey, new PgTenantRepository(sql), () => clock.now());
  await tenant.load();
  log('persistence: postgres');
  return {
    store: new PgRunStore(sql),
    gatewayTokens: new PgGatewayTokenStore(sql),
    alerts: new PgAlertStore(sql),
    activity: new PgActivityStore(sql),
    tenant,
    dbPing: () =>
      sql`select 1`.then(
        () => true,
        () => false,
      ),
  };
}
