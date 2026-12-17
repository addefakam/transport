// City-wide vehicle register: one full profile per transport vehicle in the city,
// whether or not it ever uses the station. Profiles are deduplicated by plate,
// chassis (VIN) and engine number, keep every edit as a revision and are never
// deleted — an administrator archives them.
import { audit } from '../audit.js';
import { publish } from '../live.js';
import { addDays, bad, conflict, forbidden, isYmd, loadSettings, localParts, notFound, num, parsePhoto, plateKey, str, validatePlate, vinKey } from '../util.js';
import { can } from '../security.js';
import { PROVIDER_TYPES, csvEscape, surveyAreas } from './surveys.js';

export const VEHICLE_TYPES = PROVIDER_TYPES;
export const FUELS = ['petrol', 'diesel', 'electric', 'hybrid', 'other'];
export const CONDITIONS = ['good', 'fair', 'poor'];
export const LICENSE_GRADES = ['1', '2', '3', '4', '5', 'public_1', 'public_2', 'other'];
export const STATUSES = ['submitted', 'verified', 'archived'];
export const PHOTO_SLOTS = ['front', 'side'];
const MAX_DRIVERS = 10;

// Editable fields, in display order (validation, diffs and CSV).
export const FIELDS = ['plate', 'plate_region', 'chassis_no', 'engine_no', 'vehicle_type', 'make', 'model', 'year', 'colour', 'seats', 'load_kg', 'fuel',
  'owner_name', 'owner_phone', 'owner_national_id', 'owner_area', 'owner_kebele', 'survey_id', 'drivers',
  'insurance_company', 'insurance_expiry', 'inspection_expiry', 'permit_no', 'permit_expiry',
  'usual_area', 'usual_route', 'condition', 'notes'];
const IDENTITY = ['plate', 'chassis_no', 'engine_no'];
const DATES = ['insurance_expiry', 'inspection_expiry', 'permit_expiry'];

export const ref = (id) => `CV-${String(id).padStart(5, '0')}`;
const phoneKey = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-9) : null; };
const NOT_FOUND = () => notFound('VEHICLE_NOT_FOUND', 'Galmeen konkolaataa hin argamne');

function ymd(v, field) {
  if (v === undefined || v === null || v === '') return null;
  if (!isYmd(String(v))) throw bad('VALIDATION', `${field} must be YYYY-MM-DD`, { field });
  return String(v);
}
function oneOf(v, list, field) {
  if (v === undefined || v === null || v === '') return null;
  if (!list.includes(v)) throw bad('VALIDATION', `${field} invalid`, { field });
  return v;
}

function validateDrivers(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw bad('VALIDATION', 'drivers must be a list', { field: 'drivers' });
  if (raw.length > MAX_DRIVERS) throw bad('VALIDATION', `Konkolaachistoota ${MAX_DRIVERS} ol galmeessuun hin danda'amu`, { field: 'drivers' });
  return raw.map((d) => {
    try {
      if (!d || typeof d !== 'object') throw bad('VALIDATION', 'driver invalid');
      return {
        name: str(d.name, { field: 'name', required: true, min: 2, max: 120 }),
        phone: str(d.phone, { field: 'phone', max: 30 }),
        license_no: str(d.license_no, { field: 'license_no', max: 40 }),
        license_grade: oneOf(d.license_grade, LICENSE_GRADES, 'license_grade'),
        license_expiry: ymd(d.license_expiry, 'license_expiry')
      };
    } catch (e) {
      throw bad('VALIDATION', `Konkolaachisaa: ${e.message}`, { field: 'drivers' });
    }
  });
}

/** Validate a full profile payload → normalised record. */
function validate(b, today) {
  if (b.plate === undefined || b.plate === null || String(b.plate).trim() === '') throw bad('VALIDATION', 'plate is required', { field: 'plate' });
  let plate;
  try { ({ plate } = validatePlate(b.plate)); } catch (e) { e.extra = { ...(e.extra || {}), field: 'plate' }; throw e; }
  const maxYear = Number(today.slice(0, 4)) + 1;
  const r = {
    plate,
    plate_region: str(b.plate_region, { field: 'plate_region', max: 20 }),
    chassis_no: str(b.chassis_no, { field: 'chassis_no', max: 40 }),
    engine_no: str(b.engine_no, { field: 'engine_no', max: 40 }),
    vehicle_type: b.vehicle_type,
    make: str(b.make, { field: 'make', max: 60 }),
    model: str(b.model, { field: 'model', max: 60 }),
    year: num(b.year, { field: 'year', int: true, min: 1950, max: maxYear }),
    colour: str(b.colour, { field: 'colour', max: 40 }),
    seats: num(b.seats, { field: 'seats', int: true, min: 0, max: 200 }),
    load_kg: num(b.load_kg, { field: 'load_kg', int: true, min: 0, max: 100000 }),
    fuel: oneOf(b.fuel, FUELS, 'fuel'),
    owner_name: str(b.owner_name, { field: 'owner_name', required: true, min: 2, max: 160 }),
    owner_phone: str(b.owner_phone, { field: 'owner_phone', max: 30 }),
    owner_national_id: str(b.owner_national_id, { field: 'owner_national_id', max: 40 }),
    owner_area: str(b.owner_area, { field: 'owner_area', required: true, max: 120 }),
    owner_kebele: str(b.owner_kebele, { field: 'owner_kebele', max: 60 }),
    survey_id: num(b.survey_id, { field: 'survey_id', int: true, min: 1, max: 2147483647 }),
    drivers: validateDrivers(b.drivers),
    insurance_company: str(b.insurance_company, { field: 'insurance_company', max: 120 }),
    insurance_expiry: ymd(b.insurance_expiry, 'insurance_expiry'),
    inspection_expiry: ymd(b.inspection_expiry, 'inspection_expiry'),
    permit_no: str(b.permit_no, { field: 'permit_no', max: 60 }),
    permit_expiry: ymd(b.permit_expiry, 'permit_expiry'),
    usual_area: str(b.usual_area, { field: 'usual_area', max: 120 }),
    usual_route: str(b.usual_route, { field: 'usual_route', max: 300 }),
    condition: oneOf(b.condition, CONDITIONS, 'condition'),
    notes: str(b.notes, { field: 'notes', max: 2000 })
  };
  if (!VEHICLE_TYPES.includes(r.vehicle_type)) throw bad('VALIDATION', 'vehicle_type invalid', { field: 'vehicle_type' });
  if (r.owner_phone && !phoneKey(r.owner_phone)) throw bad('VALIDATION', 'owner_phone invalid', { field: 'owner_phone' });
  return r;
}

/** Photos in the payload: undefined = keep, null = remove, data URL = replace. */
function photoChanges(b) {
  const out = {};
  for (const slot of PHOTO_SLOTS) {
    const k = `photo_${slot}`;
    if (!(k in b)) continue;
    out[slot] = b[k] === null || b[k] === '' ? null : parsePhoto(b[k]);
  }
  return out;
}

async function applyPhotos(t, id, photos) {
  for (const [slot, p] of Object.entries(photos)) {
    if (p === null) await t.run('DELETE FROM city_vehicle_photos WHERE vehicle_id = ? AND slot = ?', id, slot);
    else await t.run(`INSERT INTO city_vehicle_photos(vehicle_id, slot, mime, data) VALUES (?, ?, ?, ?)
                      ON CONFLICT (vehicle_id, slot) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data`, id, slot, p.mime, p.data);
  }
}

/** The provider survey record a profile points to must exist and not be archived. */
async function checkSurvey(t, surveyId) {
  if (surveyId == null) return;
  const s = await t.one("SELECT id FROM transport_surveys WHERE id = ? AND status <> 'archived'", surveyId);
  if (!s) throw bad('INVALID_SURVEY', 'Galmeen qorannoo dhiyeessaa hin argamne', { field: 'survey_id' });
}

/** Profiles (not archived) that are the same car: same plate, chassis or engine number. */
async function findDuplicates(db, r, excludeId = 0) {
  const pk = plateKey(r.plate); const ck = vinKey(r.chassis_no); const ek = vinKey(r.engine_no);
  return db.all(`SELECT v.id, v.plate, v.make, v.model, v.owner_name, v.chassis_no, v.engine_no FROM city_vehicles v
      WHERE v.status <> 'archived' AND v.id <> ? AND (v.plate_key = ? OR (?::text IS NOT NULL AND v.chassis_key = ?) OR (?::text IS NOT NULL AND v.engine_key = ?))
      ORDER BY v.id LIMIT 5`, excludeId, pk, ck, ck, ek, ek);
}
const dupError = (dups) => conflict('DUPLICATE_VEHICLE', 'Konkolaataan kun duraan galmaa\'eera (gabatee, lakkoofsa shaasii ykn motora)',
  { duplicates: dups.map((d) => ({ ...d, ref: ref(d.id) })) });

const COLS = FIELDS.filter((f) => f !== 'drivers');
const keysOf = (r) => [plateKey(r.plate), vinKey(r.chassis_no), vinKey(r.engine_no), phoneKey(r.owner_phone)];

/** Concurrent insert of the same plate hits the partial unique index. */
async function guardUnique(fn, db, r, excludeId) {
  try { return await fn(); } catch (e) {
    if (e.code === '23505' && /ux_cv_plate/.test(e.constraint || e.message)) throw dupError(await findDuplicates(db, r, excludeId));
    throw e;
  }
}

export async function createVehicle(ctx, user, body, ip) {
  const now = ctx.clock();
  const { date } = localParts(now, ctx.tz);
  const r = validate(body || {}, date);
  const photos = photoChanges(body || {});
  const id = await guardUnique(() => ctx.db.tx(async (t) => {
    const dups = await findDuplicates(t, r);
    if (dups.length) throw dupError(dups);
    await checkSurvey(t, r.survey_id);
    const row = await t.one(`INSERT INTO city_vehicles(${COLS.join(',')}, drivers, plate_key, chassis_key, engine_key, owner_phone_key, registered_by, registered_at, local_date)
        VALUES (${COLS.map(() => '?').join(',')}, ?::jsonb, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ...COLS.map((c) => r[c]), JSON.stringify(r.drivers), ...keysOf(r), user.id, now.toISOString(), date);
    await applyPhotos(t, row.id, photos);
    await t.run(`INSERT INTO city_vehicle_revisions(vehicle_id, version, action, changes, changed_by, changed_at) VALUES (?, 1, 'create', NULL, ?, ?)`, row.id, user.id, now.toISOString());
    await audit({ ...ctx, db: t }, user, 'city_vehicle.create', 'city_vehicle', row.id, { plate: r.plate, type: r.vehicle_type, owner: r.owner_name }, ip);
    return row.id;
  }), ctx.db, r, 0);
  const v = await getVehicle(ctx, id, user);
  await publish(ctx, { type: 'city_vehicle', vehicle: { id, ref: v.ref, plate: v.plate, registered_by_name: v.registered_by_name } });
  return v;
}

/** May this user edit this profile? Managers always; the author while it is new. */
async function canEdit(ctx, user, v) {
  if (can(user.role, 'fleet.manage')) return true;
  if (v.registered_by !== user.id || v.status !== 'submitted') return false;
  const hours = (await loadSettings(ctx.db)).num('survey_edit_hours', 48);
  return ctx.clock().getTime() - Date.parse(v.registered_at) <= hours * 3600_000;
}
const canSee = (user, v) => !user || can(user.role, 'fleet.view.all') || v.registered_by === user.id;

const norm = (v) => (v === undefined ? null : v);
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

export async function updateVehicle(ctx, user, id, body, ip) {
  const r = validate(body || {}, localParts(ctx.clock(), ctx.tz).date);
  const photos = photoChanges(body || {});
  await guardUnique(() => ctx.db.tx(async (t) => {
    const v = await t.one('SELECT * FROM city_vehicles WHERE id = ? FOR UPDATE', id);
    if (!v || !canSee(user, v)) throw NOT_FOUND();
    if (!(await canEdit({ ...ctx, db: t }, user, v))) throw forbidden('VEHICLE_LOCKED', 'Galmee kana jijjiiruu hin dandeessu (yeroon darbe ykn mirkanaa\'eera)');
    if (body.version != null && Number(body.version) !== v.version) throw conflict('STALE_VERSION', 'Galmeen kun nama biraan jijjiirameera. Haaromsii irra deebi\'i.');
    if (IDENTITY.some((k) => !same(v[k], r[k]))) {
      const dups = await findDuplicates(t, r, id);
      if (dups.length) throw dupError(dups);
    }
    if (!same(v.survey_id, r.survey_id)) await checkSurvey(t, r.survey_id);
    const changes = {};
    for (const f of FIELDS) if (!same(v[f], r[f])) changes[f] = { from: norm(v[f]), to: r[f] };
    for (const slot of Object.keys(photos)) changes[`photo_${slot}`] = { from: null, to: photos[slot] ? 'new' : null };
    if (!Object.keys(changes).length) return;
    const now = ctx.clock().toISOString();
    await t.run(`UPDATE city_vehicles SET ${COLS.map((c) => `${c} = ?`).join(', ')}, drivers = ?::jsonb,
        plate_key = ?, chassis_key = ?, engine_key = ?, owner_phone_key = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?`,
    ...COLS.map((c) => r[c]), JSON.stringify(r.drivers), ...keysOf(r), now, user.id, id);
    await applyPhotos(t, id, photos);
    await t.run(`INSERT INTO city_vehicle_revisions(vehicle_id, version, action, changes, changed_by, changed_at) VALUES (?, ?, 'edit', ?::jsonb, ?, ?)`,
      id, v.version + 1, JSON.stringify(changes), user.id, now);
    await audit({ ...ctx, db: t }, user, 'city_vehicle.update', 'city_vehicle', id, { fields: Object.keys(changes) }, ip);
  }), ctx.db, r, id);
  return getVehicle(ctx, id, user);
}

/** Verify, archive (with a reason) or restore a profile. */
export async function setVehicleStatus(ctx, user, id, status, note, ip) {
  if (!STATUSES.includes(status)) throw bad('VALIDATION', 'status invalid', { field: 'status' });
  const n = str(note, { field: 'note', max: 500, required: status === 'archived' });
  await ctx.db.tx(async (t) => {
    const v = await t.one('SELECT id, status, version, plate_key FROM city_vehicles WHERE id = ? FOR UPDATE', id);
    if (!v) throw NOT_FOUND();
    if (v.status === status) return;
    if (v.status === 'archived') { // restoring must not create a second live profile of the same plate
      const other = await t.one("SELECT id FROM city_vehicles WHERE plate_key = ? AND status <> 'archived' AND id <> ?", v.plate_key, id);
      if (other) throw conflict('DUPLICATE_VEHICLE', 'Gabateen kun profaayilii biraa irra jira', { duplicates: [{ id: other.id, ref: ref(other.id) }] });
    }
    const now = ctx.clock().toISOString();
    await t.run('UPDATE city_vehicles SET status = ?, status_note = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?', status, n, now, user.id, id);
    await t.run(`INSERT INTO city_vehicle_revisions(vehicle_id, version, action, changes, changed_by, changed_at) VALUES (?, ?, ?, ?::jsonb, ?, ?)`,
      id, v.version + 1, status, JSON.stringify({ status: { from: v.status, to: status }, ...(n ? { note: n } : {}) }), user.id, now);
    await audit({ ...ctx, db: t }, user, `city_vehicle.${status === 'submitted' ? 'restore' : status === 'verified' ? 'verify' : 'archive'}`, 'city_vehicle', id, { from: v.status, note: n }, ip);
  });
  return getVehicle(ctx, id, user);
}

export async function getVehicle(ctx, id, user = null) {
  const v = await ctx.db.one(`SELECT v.*, u.full_name registered_by_name, ub.full_name updated_by_name FROM city_vehicles v
      JOIN users u ON u.id = v.registered_by LEFT JOIN users ub ON ub.id = v.updated_by WHERE v.id = ?`, id);
  if (!v || !canSee(user, v)) throw NOT_FOUND();
  const [revisions, station, photos, survey] = await Promise.all([
    ctx.db.all(`SELECT r.version, r.action, r.changes, r.changed_at, u.full_name changed_by_name FROM city_vehicle_revisions r
                JOIN users u ON u.id = r.changed_by WHERE r.vehicle_id = ? ORDER BY r.version DESC`, id),
    ctx.db.one(`SELECT s.id, s.plate, s.status, r.code route_code FROM vehicles s JOIN routes r ON r.id = s.route_id WHERE s.plate_key = ?`, v.plate_key),
    ctx.db.all('SELECT slot FROM city_vehicle_photos WHERE vehicle_id = ?', id),
    v.survey_id ? ctx.db.one('SELECT id, provider_name, provider_type, area FROM transport_surveys WHERE id = ?', v.survey_id) : null
  ]);
  const has = new Set(photos.map((p) => p.slot));
  return {
    ...v, ref: ref(v.id), revisions,
    station_vehicle: station || null,
    survey: survey ? { ...survey, ref: `SV-${String(survey.id).padStart(5, '0')}` } : null,
    photos: Object.fromEntries(PHOTO_SLOTS.map((s) => [s, has.has(s)])),
    can_edit: user ? await canEdit(ctx, user, v) : undefined
  };
}

export async function getVehiclePhoto(ctx, id, slot, user = null) {
  if (!PHOTO_SLOTS.includes(slot)) throw notFound();
  await getVehicle(ctx, id, user); // visibility check
  const p = await ctx.db.one('SELECT mime, data FROM city_vehicle_photos WHERE vehicle_id = ? AND slot = ?', id, slot);
  if (!p) throw notFound('PHOTO_NOT_FOUND', 'Suuraan hin jiru');
  return p;
}

// ------------------------------------------------------------ documents
export const ALERT_DAYS = 30;
export const DOCS = ['insurance', 'inspection', 'permit', 'driver_license'];
/** Every known expiry date of a profile (alias a), one row per document. */
const DOC_ROWS = (a) => `(SELECT d.doc, d.expiry, NULL::text who FROM (VALUES ('insurance', ${a}.insurance_expiry), ('inspection', ${a}.inspection_expiry),
    ('permit', ${a}.permit_expiry)) d(doc, expiry) WHERE d.expiry IS NOT NULL
  UNION ALL SELECT 'driver_license', (e->>'license_expiry')::date, e->>'name' FROM jsonb_array_elements(${a}.drivers) e WHERE COALESCE(e->>'license_expiry', '') <> '')`;
const today = (ctx) => localParts(ctx.clock(), ctx.tz).date;

function filterSql(ctx, f, a = 'v') {
  const where = [];
  const args = [];
  if (f.status && STATUSES.includes(f.status)) { where.push(`${a}.status = ?`); args.push(f.status); } else where.push(`${a}.status <> 'archived'`);
  if (f.type && VEHICLE_TYPES.includes(f.type)) { where.push(`${a}.vehicle_type = ?`); args.push(f.type); }
  if (f.fuel && FUELS.includes(f.fuel)) { where.push(`${a}.fuel = ?`); args.push(f.fuel); }
  if (f.area) { where.push(`lower(${a}.owner_area) = lower(?)`); args.push(String(f.area)); }
  if (f.registered_by) { where.push(`${a}.registered_by = ?`); args.push(Number(f.registered_by)); }
  if (f.survey_id) { where.push(`${a}.survey_id = ?`); args.push(Number(f.survey_id)); }
  if (f.from && isYmd(String(f.from))) { where.push(`${a}.local_date >= ?`); args.push(String(f.from)); }
  if (f.to && isYmd(String(f.to))) { where.push(`${a}.local_date <= ?`); args.push(String(f.to)); }
  if (['expired', 'due', 'ok'].includes(f.doc)) {
    const d = today(ctx); const until = addDays(d, ALERT_DAYS);
    const expired = `EXISTS (SELECT 1 FROM ${DOC_ROWS(a)} x WHERE x.expiry < ?::date)`;
    const due = `EXISTS (SELECT 1 FROM ${DOC_ROWS(a)} x WHERE x.expiry >= ?::date AND x.expiry <= ?::date)`;
    if (f.doc === 'expired') { where.push(expired); args.push(d); }
    if (f.doc === 'due') { where.push(`${due} AND NOT ${expired}`); args.push(d, until, d); }
    if (f.doc === 'ok') { where.push(`NOT ${due} AND NOT ${expired}`); args.push(d, until, d); }
  }
  if (f.q) {
    const q = `%${String(f.q).trim().replace(/[%_\\]/g, '\\$&')}%`;
    const qk = plateKey(f.q);
    where.push(`(${a}.plate ILIKE ? OR (? <> '' AND ${a}.plate_key LIKE ?) OR ${a}.owner_name ILIKE ? OR ${a}.make ILIKE ? OR ${a}.model ILIKE ?
      OR ${a}.chassis_no ILIKE ? OR ${a}.engine_no ILIKE ? OR ${a}.owner_phone ILIKE ?)`);
    args.push(q, qk, `%${qk}%`, q, q, q, q, q, q);
  }
  return { w: `WHERE ${where.join(' AND ')}`, args };
}

export async function listVehicles(ctx, f = {}) {
  const { w, args } = filterSql(ctx, f);
  const limit = Math.min(Math.max(Number(f.limit) || 50, 1), 100);
  const page = Math.max(Number(f.page) || 1, 1);
  const d = today(ctx);
  const [rows, tot] = await Promise.all([
    ctx.db.all(`SELECT v.id, v.plate, v.vehicle_type, v.make, v.model, v.year, v.colour, v.fuel, v.owner_name, v.owner_phone, v.owner_area,
        v.condition, v.status, v.local_date, v.registered_at, u.full_name registered_by_name,
        (SELECT MIN(x.expiry) FROM ${DOC_ROWS('v')} x) next_expiry,
        EXISTS (SELECT 1 FROM vehicles s WHERE s.plate_key = v.plate_key) at_station
        FROM city_vehicles v JOIN users u ON u.id = v.registered_by ${w}
        ORDER BY v.registered_at DESC, v.id DESC LIMIT ? OFFSET ?`, ...args, limit, (page - 1) * limit),
    ctx.db.one(`SELECT COUNT(*) n FROM city_vehicles v ${w}`, ...args)
  ]);
  return {
    rows: rows.map((r) => ({ ...r, ref: ref(r.id), doc_state: docState(r.next_expiry, d) })),
    total: tot.n, page, pages: Math.max(1, Math.ceil(tot.n / limit))
  };
}

function docState(expiry, d) {
  if (!expiry) return 'unknown';
  if (expiry < d) return 'expired';
  return expiry <= addDays(d, ALERT_DAYS) ? 'due' : 'ok';
}

/** Documents expired or due within ALERT_DAYS, most overdue first. Unknown dates are skipped. */
export async function documentAlerts(ctx, f = {}) {
  const { w, args } = filterSql(ctx, { ...f, doc: undefined });
  const d = today(ctx);
  const rows = await ctx.db.all(`SELECT v.id, v.plate, v.owner_name, v.owner_phone, v.owner_area, x.doc, x.expiry, x.who, (x.expiry - ?::date) days_left
      FROM city_vehicles v CROSS JOIN LATERAL ${DOC_ROWS('v')} x ${w} AND x.expiry <= ?::date
      ORDER BY x.expiry, v.id LIMIT 1000`, d, ...args, addDays(d, ALERT_DAYS));
  return {
    expired: rows.filter((r) => r.days_left < 0).length,
    due: rows.filter((r) => r.days_left >= 0).length,
    rows: rows.map((r) => ({ ...r, ref: ref(r.id) }))
  };
}

// ------------------------------------------------------------ statistics
const AGE_BANDS = ['0-5', '6-10', '11-15', '16-20', '21+', 'unknown'];

export async function vehicleStats(ctx, f = {}) {
  const { w, args } = filterSql(ctx, { ...f, status: f.status === 'verified' ? 'verified' : undefined, doc: undefined });
  const d = today(ctx); const until = addDays(d, ALERT_DAYS);
  const year = Number(d.slice(0, 4));
  const q = (sql, ...pre) => ctx.db.all(sql.replace('$W', w), ...pre, ...args);
  const group = (col) => q(`SELECT ${col} k, COUNT(*) n, COALESCE(SUM(seats),0) seats FROM city_vehicles v $W GROUP BY ${col} ORDER BY n DESC, k`);
  const docCase = (col) => `json_build_object('ok', COUNT(*) FILTER (WHERE ${col} > ?::date), 'due', COUNT(*) FILTER (WHERE ${col} >= ?::date AND ${col} <= ?::date),
      'expired', COUNT(*) FILTER (WHERE ${col} < ?::date), 'unknown', COUNT(*) FILTER (WHERE ${col} IS NULL))`;
  const [[totals], byType, byFuel, byArea, byCondition, ages, [docs], progress] = await Promise.all([
    q(`SELECT COUNT(*) vehicles, COUNT(*) FILTER (WHERE status = 'verified') verified, COALESCE(SUM(seats),0) seats,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM vehicles s WHERE s.plate_key = v.plate_key)) at_station,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${DOC_ROWS('v')} x WHERE x.expiry < ?::date)) with_expired_docs,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${DOC_ROWS('v')} x WHERE x.expiry >= ?::date AND x.expiry <= ?::date)) with_due_docs,
        AVG(? - year) FILTER (WHERE year IS NOT NULL) avg_age
        FROM city_vehicles v $W`, d, d, until, year),
    group('vehicle_type'), group('fuel'), group('owner_area'), group('condition'),
    q(`SELECT CASE WHEN year IS NULL THEN 'unknown' WHEN ? - year <= 5 THEN '0-5' WHEN ? - year <= 10 THEN '6-10' WHEN ? - year <= 15 THEN '11-15'
        WHEN ? - year <= 20 THEN '16-20' ELSE '21+' END band, COUNT(*) n FROM city_vehicles v $W GROUP BY 1`, year, year, year, year),
    q(`SELECT ${docCase('insurance_expiry')} insurance, ${docCase('inspection_expiry')} inspection, ${docCase('permit_expiry')} permit FROM city_vehicles v $W`,
      until, d, until, d, until, d, until, d, until, d, until, d),
    q('SELECT local_date d, COUNT(*) n FROM city_vehicles v $W GROUP BY local_date ORDER BY local_date')
  ]);
  const share = (a, b) => (b ? Math.round((a / b) * 100) / 100 : null);
  const ageMap = Object.fromEntries(ages.map((r) => [r.band, r.n]));
  const fix = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)]));
  return {
    totals: { ...totals, avg_age: totals.avg_age == null ? null : Math.round(totals.avg_age * 10) / 10,
      expired_rate: share(totals.with_expired_docs, totals.vehicles), verified_rate: share(totals.verified, totals.vehicles),
      at_station_rate: share(totals.at_station, totals.vehicles) },
    by_type: byType, by_fuel: byFuel, by_area: byArea, by_condition: byCondition,
    by_age: AGE_BANDS.map((band) => ({ band, n: ageMap[band] || 0 })),
    docs: { insurance: fix(docs.insurance), inspection: fix(docs.inspection), permit: fix(docs.permit) },
    progress: progress.reduce((acc, r) => { acc.push({ ...r, cumulative: (acc.at(-1)?.cumulative || 0) + r.n }); return acc; }, [])
  };
}

// ------------------------------------------------------------ CSV + meta
const driversText = (ds) => (ds || []).map((x) => [x.name, x.phone, x.license_no, x.license_grade, x.license_expiry].filter(Boolean).join(' / ')).join('; ');

export async function vehiclesCsv(ctx, f = {}) {
  const { w, args } = filterSql(ctx, f);
  const rows = await ctx.db.all(`SELECT v.*, u.full_name registered_by_name FROM city_vehicles v JOIN users u ON u.id = v.registered_by ${w}
                                 ORDER BY v.id LIMIT 100000`, ...args);
  const cols = ['ref', ...FIELDS, 'status', 'registered_by_name', 'registered_at', 'version'];
  const out = [cols.join(',')];
  for (const r of rows) out.push(cols.map((c) => csvEscape(c === 'ref' ? ref(r.id) : c === 'drivers' ? driversText(r.drivers) : r[c])).join(','));
  return '\uFEFF' + out.join('\r\n');
}

export async function vehicleMeta(ctx) {
  const { areas } = await surveyAreas(ctx);
  const used = (await ctx.db.all("SELECT DISTINCT owner_area a FROM city_vehicles WHERE status <> 'archived' ORDER BY 1")).map((r) => r.a);
  const seen = new Map();
  for (const a of [...areas, ...used]) if (!seen.has(a.toLowerCase())) seen.set(a.toLowerCase(), a);
  return { VEHICLE_TYPES, FUELS, CONDITIONS, LICENSE_GRADES, STATUSES, DOCS, ALERT_DAYS, areas: [...seen.values()] };
}

/** Plate search for pickers (e.g. the provider survey form): public fields only, every author. */
export async function lookupVehicles(ctx, q) {
  const k = plateKey(q);
  if (k.length < 2) return [];
  return ctx.db.all(`SELECT id, plate, make, model, vehicle_type FROM city_vehicles WHERE status <> 'archived' AND plate_key LIKE ?
                     ORDER BY plate_key LIMIT 20`, `%${k}%`);
}
