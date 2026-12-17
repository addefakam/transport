// Backups. Neon keeps continuous point-in-time restore history for the
// database itself; in addition the system administrator can download a
// complete, consistent JSON export (gzip) at any time. Each export is logged.
import zlib from 'node:zlib';
import { audit } from '../audit.js';

// Tables exported, in dependency order. Sessions and the live feed are transient.
export const EXPORT_TABLES = ['meta', 'settings', 'users', 'routes', 'route_fee_history', 'vehicles', 'vehicle_change_requests',
  'vehicle_events', 'daily_counters', 'transactions', 'tx_adjustments', 'exit_attempts', 'entries', 'inspections',
  'inspection_photos', 'alerts', 'transport_surveys', 'survey_revisions', 'city_vehicles', 'city_vehicle_revisions', 'city_vehicle_photos',
  'audit_log', 'backups'];
const BINARY = new Set(['inspection_photos', 'city_vehicle_photos']);

/** Build a gzip'd JSON export inside one REPEATABLE READ snapshot. */
export async function exportDatabase(ctx, user = null, ip = null) {
  const stamp = ctx.clock().toISOString().replace(/[:.]/g, '-');
  const file = `export-${stamp}.json.gz`;
  const tables = {};
  await ctx.db.tx(async (t) => {
    await t.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const name of EXPORT_TABLES) {
      // never export the bootstrap admin's starting password (kept in meta until first change)
      const rows = await t.all(name === 'meta' ? "SELECT * FROM meta WHERE key != 'initial_admin_password' ORDER BY 1" : `SELECT * FROM ${name} ORDER BY 1`);
      // Password hashes are kept (salted scrypt) so a restore is complete; photos are base64.
      tables[name] = BINARY.has(name) ? rows.map((r) => ({ ...r, data: Buffer.from(r.data).toString('base64') })) : rows;
    }
  });
  const body = JSON.stringify({ format: 'station-export', version: 1, created_at: ctx.clock().toISOString(), tables });
  const gz = zlib.gzipSync(body);
  await ctx.db.run('INSERT INTO backups(file,size,kind,created_by,created_at) VALUES (?,?,?,?,?)',
    file, gz.length, 'export', user?.id ?? null, ctx.clock().toISOString());
  await audit(ctx, user, 'backup.export', 'backup', file, { size: gz.length, rows: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])) }, ip);
  return { file, size: gz.length, data: gz };
}

export async function listBackups(ctx) {
  return ctx.db.all(`SELECT b.*, u.full_name created_by_name FROM backups b LEFT JOIN users u ON u.id = b.created_by
                     ORDER BY b.created_at DESC LIMIT 200`);
}
