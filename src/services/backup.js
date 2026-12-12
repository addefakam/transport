// Automatic & on-demand database backups (consistent online snapshot via VACUUM INTO).
import fs from 'node:fs';
import path from 'node:path';
import { plainAll } from '../db.js';
import { audit } from '../audit.js';
import { settingNum, notFound } from '../util.js';

export function createBackup(ctx, user = null, kind = 'manual') {
  if (!ctx.backupDir) throw new Error('backup directory not configured');
  fs.mkdirSync(ctx.backupDir, { recursive: true });
  const stamp = ctx.clock().toISOString().replace(/[:.]/g, '-');
  const file = `backup-${stamp}-${kind}.db`;
  const full = path.join(ctx.backupDir, file);
  ctx.db.prepare('VACUUM INTO ?').run(full);
  const size = fs.statSync(full).size;
  ctx.db.prepare('INSERT INTO backups(file,size,kind,created_by,created_at) VALUES (?,?,?,?,?)')
    .run(file, size, kind, user?.id ?? null, ctx.clock().toISOString());
  audit(ctx, user, 'backup.create', 'backup', file, { size, kind });
  pruneBackups(ctx);
  return { file, size };
}

export function pruneBackups(ctx) {
  const keep = settingNum(ctx.db, 'backup_retention', 14);
  const rows = plainAll(ctx.db.prepare('SELECT * FROM backups ORDER BY created_at DESC').all());
  for (const r of rows.slice(keep)) {
    try { fs.unlinkSync(path.join(ctx.backupDir, r.file)); } catch { /* already gone */ }
    ctx.db.prepare('DELETE FROM backups WHERE id = ?').run(r.id);
  }
}

export function listBackups(ctx) {
  return plainAll(ctx.db.prepare(`SELECT b.*, u.full_name created_by_name FROM backups b LEFT JOIN users u ON u.id = b.created_by
                                  ORDER BY b.created_at DESC`).all())
    .map((b) => ({ ...b, exists: fs.existsSync(path.join(ctx.backupDir, b.file)) }));
}

export function backupFile(ctx, file) {
  const row = ctx.db.prepare('SELECT file FROM backups WHERE file = ?').get(String(file));
  if (!row || !/^backup-[\w-]+\.db$/.test(row.file)) throw notFound('BACKUP_NOT_FOUND', 'Backup hin argamne');
  return path.join(ctx.backupDir, row.file);
}

/** Runs an automatic backup if the last one is older than the configured interval. */
export function maybeAutoBackup(ctx) {
  const hours = settingNum(ctx.db, 'backup_interval_hours', 24);
  if (hours <= 0) return null;
  const last = ctx.db.prepare('SELECT MAX(created_at) at FROM backups').get().at;
  if (last && ctx.clock().getTime() - Date.parse(last) < hours * 3600_000) return null;
  return createBackup(ctx, null, 'auto');
}
