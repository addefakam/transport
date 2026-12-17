// Shared helpers: errors, time zone handling, validation, plate normalisation.
import crypto from 'node:crypto';

export class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const bad = (code, msg, extra) => new AppError(400, code, msg, extra);
export const notFound = (code = 'NOT_FOUND', msg = 'Not found', extra) => new AppError(404, code, msg, extra);
export const conflict = (code, msg, extra) => new AppError(409, code, msg, extra);
export const forbidden = (code = 'FORBIDDEN', msg = 'Forbidden') => new AppError(403, code, msg);

export const TZ = process.env.STATION_TZ || 'Africa/Addis_Ababa';

const partsFmt = new Map();
function fmtFor(tz) {
  if (!partsFmt.has(tz)) {
    partsFmt.set(tz, new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
    }));
  }
  return partsFmt.get(tz);
}

/** Local calendar date / hour for an instant in the station's time zone. */
export function localParts(date, tz = TZ) {
  const p = Object.fromEntries(fmtFor(tz).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}

/** Add n days to a YYYY-MM-DD string. */
export function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function weekday(ymd) { return new Date(`${ymd}T00:00:00Z`).getUTCDay(); } // 0 = Sunday
export function daysBetween(a, b) { return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000); }

/** Period [from, to] (inclusive local dates) for daily / weekly / monthly / yearly. */
export function periodRange(period, ymd) {
  switch (period) {
    case 'daily': return { from: ymd, to: ymd };
    case 'weekly': { // Monday-based week
      const wd = (weekday(ymd) + 6) % 7;
      const from = addDays(ymd, -wd);
      return { from, to: addDays(from, 6) };
    }
    case 'monthly': {
      const [y, m] = ymd.split('-').map(Number);
      const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { from: `${ymd.slice(0, 7)}-01`, to: `${ymd.slice(0, 7)}-${String(last).padStart(2, '0')}` };
    }
    case 'yearly': return { from: `${ymd.slice(0, 4)}-01-01`, to: `${ymd.slice(0, 4)}-12-31` };
    default: throw bad('INVALID_PERIOD', 'period must be daily, weekly, monthly or yearly');
  }
}

export const isYmd = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** Display form of a plate: uppercase, single spaces. */
export function cleanPlate(p) {
  return String(p ?? '').toUpperCase().replace(/\s+/g, ' ').trim();
}
/** Matching key of a plate: letters and digits only (ignores spaces, dashes, dots). */
export function plateKey(p) {
  return String(p ?? '').toUpperCase().replace(/[^A-Z0-9ሀ-፿]/g, '');
}
export function validatePlate(p) {
  const c = cleanPlate(p);
  const k = plateKey(c);
  if (k.length < 3 || k.length > 15 || c.length > 20) throw bad('INVALID_PLATE', 'Lakkoofsi gabatee sirrii miti');
  return { plate: c, key: k };
}

export function str(v, { field, required = false, max = 200, min = 0 } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad('VALIDATION', `${field} is required`, { field });
    return null;
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw bad('VALIDATION', `${field} must be text`, { field });
  const s = String(v).trim();
  if (required && !s) throw bad('VALIDATION', `${field} is required`, { field });
  if (s.length > max || s.length < min) throw bad('VALIDATION', `${field} length invalid`, { field });
  return s || null;
}
export function num(v, { field, required = false, min = -Infinity, max = Infinity, int = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad('VALIDATION', `${field} is required`, { field });
    return null;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) throw bad('VALIDATION', `${field} is invalid`, { field });
  return n;
}

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export async function getSettings(db) {
  const rows = await db.all('SELECT key, value FROM settings');
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
export async function setting(db, key, fallback) {
  const r = await db.one('SELECT value FROM settings WHERE key = ?', key);
  return r ? r.value : fallback;
}
export async function settingNum(db, key, fallback) {
  const n = Number(await setting(db, key, fallback));
  return Number.isFinite(n) ? n : fallback;
}
/** Settings object with numeric accessor, loaded in one query. */
export async function loadSettings(db) {
  const s = await getSettings(db);
  return { ...s, num: (k, fb) => { const n = Number(s[k]); return Number.isFinite(n) ? n : fb; } };
}

/** Photo sent as a data URL → {mime, data}; checks type, magic bytes and size (≤ 3 MB). */
export function parsePhoto(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw bad('PHOTO_TOO_LARGE', 'Suuraan baay\'ee guddaa dha');
  const sig = buf.subarray(0, 4).toString('hex');
  const okSig = (m[1] === 'jpeg' && sig.startsWith('ffd8')) || (m[1] === 'png' && sig === '89504e47') || (m[1] === 'webp' && buf.subarray(8, 12).toString() === 'WEBP');
  if (!okSig) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  return { mime: `image/${m[1]}`, data: buf };
}

/** Matching key of a chassis (VIN) or engine number: uppercase letters and digits only. */
export const vinKey = (v) => (v ? String(v).toUpperCase().replace(/[^A-Z0-9]/g, '') || null : null);
