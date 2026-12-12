// System administration: users & roles, configuration, backups, audit trail.
import { Router } from 'express';
import crypto from 'node:crypto';
import { audit, verifyAudit } from '../audit.js';
import { DEFAULT_SETTINGS, plain, plainAll, tx } from '../db.js';
import { bad, conflict, notFound, str, getSettings } from '../util.js';
import { hashPassword, publicUser, requirePerm, ROLES, validatePasswordPolicy } from '../security.js';
import { backupFile, createBackup, listBackups } from '../services/backup.js';

const NUMERIC_SETTINGS = {
  exit_cooldown_minutes: [1, 1440], idle_days_threshold: [1, 90], revenue_drop_pct: [5, 95], officer_low_pct: [5, 95],
  low_service_pct: [5, 100], analysis_interval_minutes: [1, 1440], backup_interval_hours: [0, 720], backup_retention: [1, 365],
  session_hours: [1, 72], session_idle_minutes: [5, 1440], max_failed_logins: [3, 20], lockout_minutes: [1, 1440],
  operating_start_hour: [0, 23], operating_end_hour: [0, 23]
};

function tempPassword() {
  return `Tmp-${crypto.randomBytes(4).toString('hex')}${Math.floor(Math.random() * 90 + 10)}`;
}

export function adminRoutes(ctx) {
  const r = Router();

  // ------------------------------------------------------------- users
  r.get('/users', requirePerm('users.manage', 'staff.view'), (req, res) => {
    const rows = plainAll(ctx.db.prepare('SELECT * FROM users ORDER BY role, full_name').all()).map(publicUser);
    res.json({ rows });
  });

  r.post('/users', requirePerm('users.manage'), (req, res) => {
    const b = req.body || {};
    const username = str(b.username, { field: 'username', required: true, min: 3, max: 40 });
    if (!/^[a-zA-Z0-9._-]+$/.test(username)) throw bad('VALIDATION', 'username invalid', { field: 'username' });
    const fullName = str(b.full_name, { field: 'full_name', required: true, max: 120 });
    const phone = str(b.phone, { field: 'phone', max: 30 });
    if (!ROLES.includes(b.role)) throw bad('VALIDATION', 'role invalid', { field: 'role' });
    let password = b.password;
    if (password) validatePasswordPolicy(password); else password = tempPassword();
    const id = tx(ctx.db, () => {
      if (ctx.db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw conflict('USERNAME_EXISTS', 'Maqaan fayyadamaa kun duraan jira');
      const res2 = ctx.db.prepare(`INSERT INTO users(username,full_name,phone,role,password_hash,active,must_change_password,created_at)
                                   VALUES (?,?,?,?,?,1,1,?)`).run(username, fullName, phone, b.role, hashPassword(password), ctx.clock().toISOString());
      const nid = Number(res2.lastInsertRowid);
      audit(ctx, req.user, 'user.create', 'user', nid, { username, role: b.role }, req.ip);
      return nid;
    });
    res.status(201).json({ user: publicUser(plain(ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id))), temporary_password: password });
  });

  r.patch('/users/:id', requirePerm('users.manage'), (req, res) => {
    const id = Number(req.params.id);
    const u = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!u) throw notFound('USER_NOT_FOUND', 'Fayyadamaan hin argamne');
    const b = req.body || {};
    const next = {
      full_name: b.full_name !== undefined ? str(b.full_name, { field: 'full_name', required: true, max: 120 }) : u.full_name,
      phone: b.phone !== undefined ? str(b.phone, { field: 'phone', max: 30 }) : u.phone,
      role: b.role !== undefined ? b.role : u.role,
      active: b.active !== undefined ? (b.active ? 1 : 0) : u.active
    };
    if (!ROLES.includes(next.role)) throw bad('VALIDATION', 'role invalid', { field: 'role' });
    if (id === req.user.id && (next.role !== u.role || !next.active)) throw bad('SELF_LOCKOUT', 'Gahee ykn haala ofii kee jijjiiruu hin dandeessu');
    if (u.role === 'system_admin' && (next.role !== 'system_admin' || !next.active)) {
      const others = ctx.db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'system_admin' AND active = 1 AND id != ?").get(id).n;
      if (!others) throw bad('LAST_ADMIN', 'System Administrator dhumaa haquu hin dandeessu');
    }
    tx(ctx.db, () => {
      ctx.db.prepare('UPDATE users SET full_name=?, phone=?, role=?, active=? WHERE id=?').run(next.full_name, next.phone, next.role, next.active, id);
      if (next.role !== u.role || !next.active) ctx.db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(id);
      audit(ctx, req.user, 'user.update', 'user', id, { before: { role: u.role, active: u.active, full_name: u.full_name }, after: next }, req.ip);
    });
    res.json({ user: publicUser(plain(ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id))) });
  });

  r.post('/users/:id/reset-password', requirePerm('users.manage'), (req, res) => {
    const id = Number(req.params.id);
    if (!ctx.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) throw notFound('USER_NOT_FOUND', 'Fayyadamaan hin argamne');
    const pw = tempPassword();
    ctx.db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL WHERE id = ?').run(hashPassword(pw), id);
    ctx.db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(id);
    audit(ctx, req.user, 'user.reset_password', 'user', id, null, req.ip);
    res.json({ temporary_password: pw });
  });

  r.get('/sessions', requirePerm('users.manage'), (req, res) => {
    res.json({ rows: plainAll(ctx.db.prepare(`SELECT s.id, s.created_at, s.last_seen_at, s.expires_at, s.ip, s.user_agent, u.username, u.full_name, u.role
        FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.revoked = 0 AND s.expires_at > ? ORDER BY s.last_seen_at DESC`).all(ctx.clock().toISOString())) });
  });

  // ---------------------------------------------------------- settings
  r.get('/settings', requirePerm('settings.manage'), (req, res) => res.json({ settings: getSettings(ctx.db) }));

  r.put('/settings', requirePerm('settings.manage'), (req, res) => {
    const b = req.body || {};
    const changes = {};
    for (const [k, v] of Object.entries(b)) {
      if (!(k in DEFAULT_SETTINGS)) throw bad('VALIDATION', `unknown setting ${k}`, { field: k });
      if (NUMERIC_SETTINGS[k]) {
        const n = Number(v);
        const [min, max] = NUMERIC_SETTINGS[k];
        if (!Number.isFinite(n) || n < min || n > max) throw bad('VALIDATION', `${k} must be between ${min} and ${max}`, { field: k });
        changes[k] = String(n);
      } else {
        changes[k] = str(v, { field: k, required: true, max: 120 });
      }
    }
    tx(ctx.db, () => {
      const up = ctx.db.prepare('UPDATE settings SET value = ?, updated_by = ?, updated_at = ? WHERE key = ?');
      for (const [k, v] of Object.entries(changes)) up.run(v, req.user.id, ctx.clock().toISOString(), k);
      audit(ctx, req.user, 'settings.update', 'settings', null, changes, req.ip);
    });
    ctx.onSettingsChanged?.();
    res.json({ settings: getSettings(ctx.db) });
  });

  // ----------------------------------------------------------- backups
  r.get('/backups', requirePerm('backups.manage'), (req, res) => res.json({ rows: listBackups(ctx) }));
  r.post('/backups', requirePerm('backups.manage'), (req, res) => res.status(201).json(createBackup(ctx, req.user, 'manual')));
  r.get('/backups/:file', requirePerm('backups.manage'), (req, res) => {
    const p = backupFile(ctx, req.params.file);
    audit(ctx, req.user, 'backup.download', 'backup', req.params.file, null, req.ip);
    res.download(p);
  });

  // ------------------------------------------------------------- audit
  r.get('/audit', requirePerm('audit.view'), (req, res) => {
    const q = req.query;
    const where = [];
    const args = [];
    if (q.username) { where.push('username = ?'); args.push(String(q.username)); }
    if (q.action) { where.push('action LIKE ?'); args.push(`${String(q.action)}%`); }
    if (q.entity) { where.push('entity = ?'); args.push(String(q.entity)); }
    if (q.from) { where.push('at >= ?'); args.push(String(q.from)); }
    if (q.to) { where.push('at <= ?'); args.push(`${String(q.to)}T23:59:59.999Z`); }
    const limit = Math.min(Number(q.limit) || 200, 1000);
    const offset = Number(q.offset) || 0;
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = plainAll(ctx.db.prepare(`SELECT * FROM audit_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset));
    const total = ctx.db.prepare(`SELECT COUNT(*) n FROM audit_log ${w}`).get(...args).n;
    res.json({ rows, total });
  });
  r.get('/audit/verify', requirePerm('audit.view'), (req, res) => res.json(verifyAudit(ctx.db)));

  return r;
}
