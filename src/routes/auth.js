import { Router } from 'express';
import { audit } from '../audit.js';
import { AppError, loadSettings, str, sha256 } from '../util.js';
import {
  clearCookie, createSession, dummyVerify, hashPassword, parseCookies, publicUser, rateLimiter,
  requireAuth, sessionCookie, validatePasswordPolicy, verifyPassword, COOKIE
} from '../security.js';
import { ADMIN_USERNAME, forgetInitialPassword, initialLogin } from '../services/initial-login.js';

export function authRoutes(ctx) {
  const r = Router();
  const ipLimit = rateLimiter({ windowMs: 5 * 60_000, max: 30 });
  const secure = (req) => req.secure || process.env.COOKIE_SECURE === '1' || !!process.env.VERCEL;

  r.post('/login', async (req, res) => {
    if (!ipLimit(req.ip)) throw new AppError(429, 'RATE_LIMITED', 'Yaalii baay\'eetu raawwatame. Booda yaali.');
    const username = str(req.body?.username, { field: 'username', required: true, max: 60 });
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const now = ctx.clock();
    const u = await ctx.db.one('SELECT * FROM users WHERE lower(username) = lower(?)', username);
    if (!u) {
      dummyVerify(password);
      await audit(ctx, null, 'auth.login_failed', 'user', null, { username, reason: 'unknown_user' }, req.ip);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Maqaan fayyadamaa ykn jechi icciitii dogoggora');
    }
    if (u.locked_until && Date.parse(u.locked_until) > now.getTime()) {
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Herregni yeroof cufameera. Booda yaali ykn System Administrator qunnami.');
    }
    if (!u.active || !verifyPassword(password, u.password_hash)) {
      const s = await loadSettings(ctx.db);
      const max = s.num('max_failed_logins', 5);
      const fails = u.failed_attempts + 1;
      const lock = fails >= max ? new Date(now.getTime() + s.num('lockout_minutes', 15) * 60_000).toISOString() : null;
      await ctx.db.run('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE id = ?', lock ? 0 : fails, lock, u.id);
      await audit(ctx, null, lock ? 'auth.account_locked' : 'auth.login_failed', 'user', u.id, { username, reason: u.active ? 'bad_password' : 'inactive' }, req.ip);
      throw new AppError(401, 'INVALID_CREDENTIALS', 'Maqaan fayyadamaa ykn jechi icciitii dogoggora');
    }
    await ctx.db.run('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?', now.toISOString(), u.id);
    const { token, expires } = await createSession(ctx, u, req);
    await audit(ctx, u, 'auth.login', 'user', u.id, null, req.ip);
    res.setHeader('Set-Cookie', sessionCookie(token, expires, secure(req)));
    res.json({ user: publicUser(await ctx.db.one('SELECT * FROM users WHERE id = ?', u.id)) });
  });

  // Public: starting sign-in details, only until the first password change.
  const hintLimit = rateLimiter({ windowMs: 60_000, max: 20 });
  r.get('/initial-login', async (req, res) => {
    if (!hintLimit(req.ip)) throw new AppError(429, 'RATE_LIMITED', 'Yaalii baay\'eetu raawwatame. Booda yaali.');
    res.json({ credentials: await initialLogin(ctx) });
  });

  r.post('/logout', async (req, res) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) await ctx.db.run('UPDATE sessions SET revoked = true WHERE token_hash = ?', sha256(token));
    if (req.user) await audit(ctx, req.user, 'auth.logout', 'user', req.user.id, null, req.ip);
    res.setHeader('Set-Cookie', clearCookie(secure(req)));
    res.json({ ok: true });
  });

  r.get('/me', requireAuth, async (req, res) => {
    const s = await loadSettings(ctx.db);
    res.json({ user: publicUser(req.user), station: s.station_name, currency: s.currency, tz: ctx.tz });
  });

  r.post('/change-password', requireAuth, async (req, res) => {
    const { current_password: cur, new_password: next } = req.body || {};
    const u = await ctx.db.one('SELECT * FROM users WHERE id = ?', req.user.id);
    if (!verifyPassword(String(cur || ''), u.password_hash)) throw new AppError(400, 'INVALID_CURRENT_PASSWORD', 'Jechi icciitii ammaa dogoggora');
    validatePasswordPolicy(next);
    if (next === cur) throw new AppError(400, 'SAME_PASSWORD', 'Jechi icciitii haaraan kan duraa irraa adda ta\'uu qaba');
    const token = parseCookies(req.headers.cookie)[COOKIE];
    await ctx.db.tx(async (t) => {
      await t.run('UPDATE users SET password_hash = ?, must_change_password = false WHERE id = ?', hashPassword(next), u.id);
      if (u.username.toLowerCase() === ADMIN_USERNAME) await forgetInitialPassword(t);
      // Revoke other sessions of this user.
      await t.run('UPDATE sessions SET revoked = true WHERE user_id = ? AND token_hash != ?', u.id, sha256(token || ''));
      await audit({ ...ctx, db: t }, req.user, 'auth.password_changed', 'user', u.id, null, req.ip);
    });
    res.json({ ok: true });
  });

  return r;
}
