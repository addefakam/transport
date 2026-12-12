// Create / upgrade the database schema (runs during the Vercel build).
// A database problem must not fail the deployment: the schema is also
// created on the first API request, and /api/health then reports the
// exact database error. Set MIGRATE_STRICT=1 to make failures fatal.
import { createDb, migrate } from '../src/db.js';
import { databaseErrorHint } from '../src/app.js';

if (!process.env.DATABASE_URL) {
  console.warn('[migrate] DATABASE_URL not set — skipping (schema is also created on first request).');
  process.exit(0);
}

let db;
try {
  db = createDb({ max: 1 });
  await migrate(db);
  console.log('[migrate] schema up to date');
} catch (e) {
  const hint = databaseErrorHint(e) || e.message;
  console.warn(`[migrate] could not migrate during build: ${hint}`);
  console.warn('[migrate] continuing; the app will retry on first request and /api/health will show the error.');
  if (process.env.MIGRATE_STRICT === '1') process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
