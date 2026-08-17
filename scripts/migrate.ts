/**
 * Apply src/db/schema.sql to the database in DATABASE_URL. Idempotent.
 *   DATABASE_URL=postgres://… pnpm migrate
 * Works against local docker Postgres or a personal Supabase connection string.
 */
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/db/schema.sql'), 'utf8');
const sql = postgres(url, { onnotice: () => {} });

try {
  await sql.unsafe(schema);
  const tables = await sql`select count(*)::int as n from information_schema.tables where table_schema = 'public'`;
  console.log(`schema applied. public tables: ${tables[0]!['n']}`);
} finally {
  await sql.end();
}
