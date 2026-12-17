// Authentication (scrypt password hashing, opaque session tokens stored as
// hashes), Role-Based Access Control and request hardening.
import crypto from 'node:crypto';
import { AppError, forbidden, sha256, settingNum } from './util.js';

export const ROLES = ['station_admin', 'payment_officer', 'field_inspector', 'system_admin', 'surveyor'];

/** Permission matrix. Every API route declares the permission it needs. */
export const PERMISSIONS = {
  'dashboard.view': ['station_admin'],
  'analytics.view': ['station_admin'],
  'reports.view': ['station_admin'],
  'vehicles.view': ['station_admin', 'payment_officer', 'field_inspector'],
  'vehicles.manage': ['station_admin'],
  'vehicles.change.approve': ['station_admin'],
  'routes.view': ['station_admin', 'payment_officer', 'field_inspector', 'system_admin'],
  'routes.manage': ['station_admin'],
  'exit.approve': ['payment_officer'],
  'entry.record': ['payment_officer', 'field_inspector'],
  'transactions.view.own': ['payment_officer'],
  'transactions.view.all': ['station_admin'],
  'adjustments.request': ['payment_officer', 'station_admin'],
  'adjustments.decide': ['station_admin'],
  'inspections.create': ['field_inspector', 'station_admin'],
  'vehicles.check': ['field_inspector', 'station_admin'], // Mirkaneessi: receipt + recent history by plate
  'inspections.view': ['field_inspector', 'station_admin'],
  'alerts.view': ['station_admin'],
  'alerts.ack': ['station_admin'],
  'audit.view': ['station_admin', 'system_admin'],
  'users.manage': ['system_admin'],
  'settings.manage': ['system_admin'],
  'backups.manage': ['system_admin'],
  'staff.view': ['station_admin', 'system_admin'],
  // City-wide transport provider survey
  'survey.create': ['station_admin', 'field_inspector', 'surveyor'],
  'survey.view.own': ['field_inspector', 'surveyor'],
  'survey.view.all': ['station_admin'],
  'survey.manage': ['station_admin'],
  'survey.stats': ['station_admin'],
  // City-wide vehicle register (one profile per vehicle)
  'fleet.create': ['station_admin', 'field_inspector', 'surveyor'],
  'fleet.view.own': ['field_inspector', 'surveyor'],
  'fleet.view.all': ['station_admin'],
  'fleet.manage': ['station_admin'],
  'fleet.stats': ['station_admin']
};

export function can(role, perm) {
  return (PERMISSIONS[perm] || []).includes(role);
}
export function permissionsFor(role) {
  return Object.keys(PERMISSIONS).filter((p) => can(role, p));
}

// ------------------------------------------------------------------ passwords
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  try {
    const [alg, N, r, p, saltB64, keyB64] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const key = Buffer.from(keyB64, 'base64');
    const test = crypto.scryptSync(pw, Buffer.from(saltB64, 'base64'), key.length, { N: +N, r: +r, p: +p });
    return crypto.timingSafeEqual(key, test);
  } catch { return false; }
}
// Used to keep login timing uniform when the user does not exist.
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));
export function dummyVerify(pw) { verifyPassword(pw, DUMMY_HASH); }

export function validatePasswordPolicy(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 128 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    throw new AppError(400, 'WEAK_PASSWORD', 'Jechi icciitii yoo xiqqaate qubee 8, qubee fi lakkoofsa qabaachuu qaba');
  }
}

// ------------------------------------------------------------------ sessions
export const COOKIE = 'sid';

export async function createSession(ctx, user, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = ctx.clock();
  const hours = await settingNum(ctx.db, 'session_hours', 12);
  const expires = new Date(now.getTime() + hours * 3600_000);
  await ctx.db.run(`INSERT INTO sessions(token_hash,user_id,created_at,expires_at,last_seen_at,ip,user_agent)
                    VALUES (?,?,?,?,?,?,?)`,
  sha256(token), user.id, now.toISOString(), expires.toISOString(), now.toISOString(),
  req.ip || null, String(req.headers['user-agent'] || '').slice(0, 200));
  return { token, expires };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(token, expires, secure) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Expires=${expires.toUTCString()}${secure ? '; Secure' : ''}`;
}
export function clearCookie(secure) {
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Resolve the logged-in user for a request (or null). */
export async function loadSession(ctx, req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const s = await ctx.db.one(`SELECT s.id sid, s.expires_at, s.last_seen_at, s.revoked,
      (SELECT value FROM settings WHERE key = 'session_idle_minutes') idle_minutes, u.*
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`, sha256(token));
  if (!s || s.revoked || !s.active) return null;
  const now = ctx.clock();
  const idleMin = Number(s.idle_minutes) || 120;
  if (Date.parse(s.expires_at) <= now.getTime() || now.getTime() - Date.parse(s.last_seen_at) > idleMin * 60_000) {
    await ctx.db.run('UPDATE sessions SET revoked = true WHERE id = ?', s.sid);
    return null;
  }
  // Throttle last-seen writes to once a minute.
  if (now.getTime() - Date.parse(s.last_seen_at) > 60_000) {
    await ctx.db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', now.toISOString(), s.sid);
  }
  const user = { ...s };
  delete user.password_hash;
  delete user.idle_minutes;
  return user;
}

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username, full_name: u.full_name, phone: u.phone, role: u.role,
    active: !!u.active, must_change_password: !!u.must_change_password,
    created_at: u.created_at, last_login_at: u.last_login_at, locked_until: u.locked_until,
    permissions: permissionsFor(u.role)
  };
}

// ------------------------------------------------------------------ middleware
const PW_CHANGE_ALLOWED = new Set(['/api/auth/me', '/api/auth/change-password', '/api/auth/logout']);

export function authMiddleware(ctx) {
  return async (req, res, next) => {
    try { req.user = await loadSession(ctx, req); } catch (e) { return next(e); }
    const p = (req.baseUrl || '') + req.path;
    if (req.user && req.user.must_change_password && !PW_CHANGE_ALLOWED.has(p) && p.startsWith('/api/')
        && p !== '/api/auth/login') {
      return next(new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Jecha icciitii jijjiiruu qabda'));
    }
    next();
  };
}

export function requireAuth(req, _res, next) {
  if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Seenuu qabda'));
  next();
}

/** requirePerm('a', 'b') → user must hold at least one of the permissions. */
export function requirePerm(...perms) {
  return (req, _res, next) => {
    if (!req.user) return next(new AppError(401, 'UNAUTHENTICATED', 'Seenuu qabda'));
    if (!perms.some((p) => can(req.user.role, p))) {
      return next(forbidden('FORBIDDEN', 'Gaheen kee hojii kana raawwachuuf hin hayyamu'));
    }
    next();
  };
}

/**
 * CSRF defence: session cookie is SameSite=Strict, and every state-changing
 * request must carry a custom header that cross-site forms cannot set.
 */
export function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    return next(new AppError(403, 'CSRF', 'Missing anti-forgery header'));
  }
  next();
}

export function securityHeaders(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  next();
}

/** Small in-memory fixed-window rate limiter (per key). */
export function rateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; hits.set(key, h); }
    h.n++;
    if (hits.size > 10000) for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k);
    return h.n <= max;
  };
}
