/**
 * Apply any pending database migrations (src/db/migrations) to the database in
 * DATABASE_URL. Safe to run repeatedly, and safe alongside a booting server:
 * both use the same runner and the same advisory lock. The server also runs
 * this at boot, so this script is for preparing a database ahead of a deploy.
 *   DATABASE_URL=postgres://... pnpm migrate
 */
import postgres from 'postgres';
import { migrate } from '../src/db/migrate.ts';

const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const sql = postgres(url, { onnotice: () => {} });

try {
  const { applied } = await migrate(sql, (line) => console.log(line));
  console.log(applied.length ? `migrations applied: ${applied.join(', ')}` : 'database is up to date');
} catch (e) {
  console.error(`migration failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
