// City-wide vehicle register: one full profile per transport vehicle in the city,
// whether or not it ever uses the station. Profiles are deduplicated by plate,
// chassis (VIN) and engine number, keep every edit as a revision and are never
// deleted — an administrator archives them.
import { audit } from '../audit.js';
import { publish } from '../live.js';
import { bad, conflict, forbidden, isYmd, loadSettings, localParts, notFound, num, parsePhoto, plateKey, str, validatePlate, vinKey } from '../util.js';
import { can } from '../security.js';
import { PROVIDER_TYPES } from './surveys.js';

export const VEHICLE_TYPES = PROVIDER_TYPES;
export const FUELS = ['petrol', 'diesel', 'electric', 'hybrid', 'other'];
export const CONDITIONS = ['good', 'fair', 'poor'];
export const LICENSE_GRADES = ['1', '2', '3', '4', '5', 'public_1', 'public_2', 'other'];
export const STATUSES = ['submitted', 'verified', 'archived'];
export const PHOTO_SLOTS = ['front', 'side'];
const MAX_DRIVERS = 10;

// Editable fields, in display order (validation, diffs and CSV).
export const FIELDS = ['plate', 'plate_region', 'chassis_no', 'engine_no', 'vehicle_type', 'make', 'model', 'year', 'colour', 'seats', 'load_kg', 'fuel',
  'owner_name', 'owner_phone', 'owner_national_id', 'owner_area', 'owner_kebele', 'drivers',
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
  const [revisions, station, photos] = await Promise.all([
    ctx.db.all(`SELECT r.version, r.action, r.changes, r.changed_at, u.full_name changed_by_name FROM city_vehicle_revisions r
                JOIN users u ON u.id = r.changed_by WHERE r.vehicle_id = ? ORDER BY r.version DESC`, id),
    ctx.db.one(`SELECT s.id, s.plate, s.status, r.code route_code FROM vehicles s JOIN routes r ON r.id = s.route_id WHERE s.plate_key = ?`, v.plate_key),
    ctx.db.all('SELECT slot FROM city_vehicle_photos WHERE vehicle_id = ?', id)
  ]);
  const has = new Set(photos.map((p) => p.slot));
  return {
    ...v, ref: ref(v.id), revisions,
    station_vehicle: station || null,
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
