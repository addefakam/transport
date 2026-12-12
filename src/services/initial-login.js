// Starting sign-in details for the bootstrap "sysadmin" account.
// They are shown on the login page ONLY while that account still has its
// starting password (must_change_password = true and the stored password
// still matches). The first password change hides them for good.
import crypto from 'node:crypto';
import { audit } from '../audit.js';
import { hashPassword, verifyPassword } from '../security.js';

const KEY = 'initial_admin_password';
export const ADMIN_USERNAME = 'sysadmin';

export const newInitialPassword = () => `Admin-${crypto.randomBytes(5).toString('hex')}1`;

export async function rememberInitialPassword(db, password) {
  await db.run(`INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, KEY, password);
}

export async function forgetInitialPassword(db) {
  await db.run('DELETE FROM meta WHERE key = ?', KEY);
}

/** @returns {Promise<{username: string, password: string} | null>} */
export async function initialLogin(ctx) {
  const u = await ctx.db.one('SELECT * FROM users WHERE lower(username) = ?', ADMIN_USERNAME);
  if (!u || !u.active || !u.must_change_password) {
    await forgetInitialPassword(ctx.db);
    return null;
  }
  const stored = (await ctx.db.one('SELECT value FROM meta WHERE key = ?', KEY))?.value;
  if (stored && verifyPassword(stored, u.password_hash)) return { username: u.username, password: stored };

  const env = process.env.ADMIN_PASSWORD;
  if (env && verifyPassword(env, u.password_hash)) {
    await rememberInitialPassword(ctx.db, env);
    return { username: u.username, password: env };
  }

  // Account was bootstrapped with a random password that was only written to
  // the server log and has never been used: issue a fresh one we can show.
  if (u.last_login_at) return null;
  return ctx.db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(4242004)');
    const cur = await t.one('SELECT * FROM users WHERE id = ?', u.id);
    if (!cur.must_change_password || cur.last_login_at) return null;
    const again = (await t.one('SELECT value FROM meta WHERE key = ?', KEY))?.value;
    if (again && verifyPassword(again, cur.password_hash)) return { username: cur.username, password: again };
    const pw = newInitialPassword();
    await t.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(pw), u.id);
    await rememberInitialPassword(t, pw);
    await audit({ ...ctx, db: t }, null, 'auth.initial_password_issued', 'user', u.id, { username: cur.username });
    return { username: cur.username, password: pw };
  });
}
