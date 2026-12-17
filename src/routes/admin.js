// System administration: users & roles, configuration, data export, audit trail.
import { Router } from 'express';
import crypto from 'node:crypto';
import { audit, verifyAudit } from '../audit.js';
import { DEFAULT_SETTINGS } from '../db.js';
import { bad, conflict, notFound, str, getSettings } from '../util.js';
import { hashPassword, publicUser, requirePerm, ROLES, validatePasswordPolicy } from '../security.js';
import { exportDatabase, listBackups } from '../services/backup.js';

const NUMERIC_SETTINGS = {
  exit_cooldown_minutes: [1, 1440], idle_days_threshold: [1, 90], revenue_drop_pct: [5, 95], officer_low_pct: [5, 95],
  low_service_pct: [5, 100], analysis_interval_minutes: [1, 1440],
  session_hours: [1, 72], session_idle_minutes: [5, 1440], max_failed_logins: [3, 20], lockout_minutes: [1, 1440],
  operating_start_hour: [0, 23], operating_end_hour: [0, 23], survey_edit_hours: [0, 720], receipt_valid_hours: [0, 168]
};

function tempPassword() {
  return `Tmp-${crypto.randomBytes(4).toString('hex')}${crypto.randomInt(10, 100)}`;
}

export function adminRoutes(ctx) {
  const r = Router();
  const userById = async (id) => publicUser(await ctx.db.one('SELECT * FROM users WHERE id = ?', id));

  // ------------------------------------------------------------- users
  r.get('/users', requirePerm('users.manage', 'staff.view'), async (req, res) => {
    res.json({ rows: (await ctx.db.all('SELECT * FROM users ORDER BY role, full_name')).map(publicUser) });
  });

  r.post('/users', requirePerm('users.manage'), async (req, res) => {
    const b = req.body || {};
    const username = str(b.username, { field: 'username', required: true, min: 3, max: 40 });
    if (!/^[a-zA-Z0-9._-]+$/.test(username)) throw bad('VALIDATION', 'username invalid', { field: 'username' });
    const fullName = str(b.full_name, { field: 'full_name', required: true, max: 120 });
    const phone = str(b.phone, { field: 'phone', max: 30 });
    if (!ROLES.includes(b.role)) throw bad('VALIDATION', 'role invalid', { field: 'role' });
    let password = b.password;
    if (password) validatePasswordPolicy(password); else password = tempPassword();
    let id;
    try {
      id = await ctx.db.tx(async (t) => {
        const row = await t.one(`INSERT INTO users(username,full_name,phone,role,password_hash,active,must_change_password,created_at)
                                 VALUES (?,?,?,?,?,true,true,?) RETURNING id`, username, fullName, phone, b.role, hashPassword(password), ctx.clock().toISOString());
        await audit({ ...ctx, db: t }, req.user, 'user.create', 'user', row.id, { username, role: b.role }, req.ip);
        return row.id;
      });
    } catch (e) {
      if (e.code === '23505') throw conflict('USERNAME_EXISTS', 'Maqaan fayyadamaa kun duraan jira');
      throw e;
    }
    res.status(201).json({ user: await userById(id), temporary_password: password });
  });

  r.patch('/users/:id', requirePerm('users.manage'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw notFound('USER_NOT_FOUND', 'Fayyadamaan hin argamne');
    const u = await ctx.db.one('SELECT * FROM users WHERE id = ?', id);
    if (!u) throw notFound('USER_NOT_FOUND', 'Fayyadamaan hin argamne');
    const b = req.body || {};
    const next = {
      full_name: b.full_name !== undefined ? str(b.full_name, { field: 'full_name', required: true, max: 120 }) : u.full_name,
      phone: b.phone !== undefined ? str(b.phone, { field: 'phone', max: 30 }) : u.phone,
      role: b.role !== undefined ? b.role : u.role,
      active: b.active !== undefined ? !!b.active : u.active
    };
    if (!ROLES.includes(next.role)) throw bad('VALIDATION', 'role invalid', { field: 'role' });
    if (id === req.user.id && (next.role !== u.role || !next.active)) throw bad('SELF_LOCKOUT', 'Gahee ykn haala ofii kee jijjiiruu hin dandeessu');
    await ctx.db.tx(async (t) => {
      if (u.role === 'system_admin' && (next.role !== 'system_admin' || !next.active)) {
        await t.query('SELECT pg_advisory_xact_lock(4242002)');
        const others = (await t.one("SELECT COUNT(*) n FROM users WHERE role = 'system_admin' AND active AND id != ?", id)).n;
        if (!others) throw bad('LAST_ADMIN', 'System Administrator dhumaa haquu hin dandeessu');
      }
      await t.run('UPDATE users SET full_name=?, phone=?, role=?, active=? WHERE id=?', next.full_name, next.phone, next.role, next.active, id);
      if (next.role !== u.role || !next.active) await t.run('UPDATE sessions SET revoked = true WHERE user_id = ?', id);
      await audit({ ...ctx, db: t }, req.user, 'user.update', 'user', id, { before: { role: u.role, active: u.active, full_name: u.full_name }, after: next }, req.ip);
    });
    res.json({ user: await userById(id) });
  });

  r.post('/users/:id/reset-password', requirePerm('users.manage'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !(await ctx.db.one('SELECT 1 FROM users WHERE id = ?', id))) throw notFound('USER_NOT_FOUND', 'Fayyadamaan hin argamne');
    const pw = tempPassword();
    await ctx.db.tx(async (t) => {
      await t.run('UPDATE users SET password_hash = ?, must_change_password = true, failed_attempts = 0, locked_until = NULL WHERE id = ?', hashPassword(pw), id);
      await t.run('UPDATE sessions SET revoked = true WHERE user_id = ?', id);
      await audit({ ...ctx, db: t }, req.user, 'user.reset_password', 'user', id, null, req.ip);
    });
    res.json({ temporary_password: pw });
  });

  r.get('/sessions', requirePerm('users.manage'), async (req, res) => {
    res.json({ rows: await ctx.db.all(`SELECT s.id, s.created_at, s.last_seen_at, s.expires_at, s.ip, s.user_agent, u.username, u.full_name, u.role
        FROM sessions s JOIN users u ON u.id = s.user_id WHERE NOT s.revoked AND s.expires_at > ? ORDER BY s.last_seen_at DESC`, ctx.clock().toISOString()) });
  });

  // ---------------------------------------------------------- settings
  r.get('/settings', requirePerm('settings.manage'), async (req, res) => res.json({ settings: await getSettings(ctx.db) }));

  r.put('/settings', requirePerm('settings.manage'), async (req, res) => {
    const b = req.body || {};
    const changes = {};
    for (const [k, v] of Object.entries(b)) {
      if (!(k in DEFAULT_SETTINGS)) throw bad('VALIDATION', `unknown setting ${k}`, { field: k });
      if (NUMERIC_SETTINGS[k]) {
        const n = Number(v);
        const [min, max] = NUMERIC_SETTINGS[k];
        if (!Number.isFinite(n) || n < min || n > max) throw bad('VALIDATION', `${k} must be between ${min} and ${max}`, { field: k });
        changes[k] = String(n);
      } else if (k === 'survey_areas') {
        // comma / newline separated list of sub-cities / districts (may be empty)
        const list = String(v ?? '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
        if (list.some((x) => x.length > 80) || list.length > 100) throw bad('VALIDATION', 'survey_areas invalid', { field: k });
        changes[k] = [...new Set(list)].join(', ');
      } else {
        changes[k] = str(v, { field: k, required: true, max: 120 });
      }
    }
    await ctx.db.tx(async (t) => {
      for (const [k, v] of Object.entries(changes)) {
        await t.run('UPDATE settings SET value = ?, updated_by = ?, updated_at = ? WHERE key = ?', v, req.user.id, ctx.clock().toISOString(), k);
      }
      await audit({ ...ctx, db: t }, req.user, 'settings.update', 'settings', null, changes, req.ip);
    });
    res.json({ settings: await getSettings(ctx.db) });
  });

  // ------------------------------------------------- backups / export
  r.get('/backups', requirePerm('backups.manage'), async (req, res) => res.json({ rows: await listBackups(ctx) }));
  r.post('/backups/export', requirePerm('backups.manage'), async (req, res) => {
    const { file, data } = await exportDatabase(ctx, req.user, req.ip);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`);
    res.end(data);
  });

  // ------------------------------------------------------------- audit
  r.get('/audit', requirePerm('audit.view'), async (req, res) => {
    const q = req.query;
    const where = [];
    const args = [];
    if (q.username) { where.push('username = ?'); args.push(String(q.username)); }
    if (q.action) { where.push('action LIKE ?'); args.push(`${String(q.action).replace(/[%_\\]/g, '\\$&')}%`); }
    if (q.entity) { where.push('entity = ?'); args.push(String(q.entity)); }
    if (q.from && /^\d{4}-\d{2}-\d{2}/.test(q.from)) { where.push('at >= ?'); args.push(String(q.from)); }
    if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) { where.push('at <= ?'); args.push(`${String(q.to)}T23:59:59.999Z`); }
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows, total] = await Promise.all([
      ctx.db.all(`SELECT * FROM audit_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, limit, offset),
      ctx.db.one(`SELECT COUNT(*) n FROM audit_log ${w}`, ...args)
    ]);
    res.json({ rows, total: total.n });
  });
  r.get('/audit/verify', requirePerm('audit.view'), async (req, res) => res.json(await verifyAudit(ctx.db)));

  return r;
}
