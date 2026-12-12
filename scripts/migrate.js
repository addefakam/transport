// Create / upgrade the database schema (runs during the Vercel build).
import { createDb, migrate } from '../src/db.js';

if (!process.env.DATABASE_URL) {
  console.warn('[migrate] DATABASE_URL not set — skipping (schema is also created on first request).');
  process.exit(0);
}
const db = createDb({ max: 1 });
try {
  await migrate(db);
  console.log('[migrate] schema up to date');
} finally {
  await db.close();
}
