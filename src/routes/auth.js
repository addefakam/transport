import { Router } from 'express';
import { audit } from '../audit.js';
import { plain } from '../db.js';
import { AppError, settingNum, str } from '../util.js';
import {
  clearCookie, createSession, dummyVerify, hashPassword, parseCookies, publicUser, rateLimiter,
  requireAuth, sessionCookie, validatePasswordPolicy, verifyPassword, COOKIE
} from '../security.js';
import { sha256 } from '../util.js';

export function authRoutes(ctx) {
  const r = Router();
  const ipLimit = rateLimiter({ windowMs: 5 * 60_000, max: 30 });
  const secure = (req) => req.secure || process.env.COOKIE_SECURE === '1';

  r.post('/login', (req, res) => {
    if (!ipLimit(req.ip)) throw new AppError(429, 'RATE_LIMITED', 'Yaalii baay\'eetu raawwatame. Booda yaali.');
    const username = str(req.body?.username, { field: 'username', required: true, max: 60 });
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const now = ctx.clock();
    const u = ctx.db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!u) {
      dummyVerify(password);
      audit(ctx, null, 'auth.login_failed', 'user', null, { username, reason: 'unknown_user' }, req.ip);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Maqaan fayyadamaa ykn jechi icciitii dogoggora');
    }
    if (u.locked_until && Date.parse(u.locked_until) > now.getTime()) {
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Herregni yeroof cufameera. Booda yaali ykn System Administrator qunnami.');
    }
    if (!u.active || !verifyPassword(password, u.password_hash)) {
      const max = settingNum(ctx.db, 'max_failed_logins', 5);
      const fails = u.failed_attempts + 1;
      const lock = fails >= max ? new Date(now.getTime() + settingNum(ctx.db, 'lockout_minutes', 15) * 60_000).toISOString() : null;
      ctx.db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(lock ? 0 : fails, lock, u.id);
      audit(ctx, null, lock ? 'auth.account_locked' : 'auth.login_failed', 'user', u.id, { username, reason: u.active ? 'bad_password' : 'inactive' }, req.ip);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Maqaan fayyadamaa ykn jechi icciitii dogoggora');
    }
    ctx.db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?').run(now.toISOString(), u.id);
    const { token, expires } = createSession(ctx, u, req);
    audit(ctx, u, 'auth.login', 'user', u.id, null, req.ip);
    res.setHeader('Set-Cookie', sessionCookie(token, expires, secure(req)));
    res.json({ user: publicUser(plain(ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(u.id))) });
  });

  r.post('/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) ctx.db.prepare('UPDATE sessions SET revoked = 1 WHERE token_hash = ?').run(sha256(token));
    if (req.user) audit(ctx, req.user, 'auth.logout', 'user', req.user.id, null, req.ip);
    res.setHeader('Set-Cookie', clearCookie(secure(req)));
    res.json({ ok: true });
  });

  r.get('/me', requireAuth, (req, res) => {
    const station = ctx.db.prepare("SELECT value FROM settings WHERE key = 'station_name'").get()?.value;
    const currency = ctx.db.prepare("SELECT value FROM settings WHERE key = 'currency'").get()?.value;
    res.json({ user: publicUser(req.user), station, currency, tz: ctx.tz });
  });

  r.post('/change-password', requireAuth, (req, res) => {
    const { current_password: cur, new_password: next } = req.body || {};
    const u = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!verifyPassword(String(cur || ''), u.password_hash)) throw new AppError(400, 'INVALID_CURRENT_PASSWORD', 'Jechi icciitii ammaa dogoggora');
    validatePasswordPolicy(next);
    if (next === cur) throw new AppError(400, 'SAME_PASSWORD', 'Jechi icciitii haaraan kan duraa irraa adda ta\'uu qaba');
    ctx.db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(hashPassword(next), u.id);
    // Revoke other sessions of this user.
    const token = parseCookies(req.headers.cookie)[COOKIE];
    ctx.db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND token_hash != ?').run(u.id, sha256(token || ''));
    audit(ctx, req.user, 'auth.password_changed', 'user', u.id, null, req.ip);
    res.json({ ok: true });
  });

  return r;
}
