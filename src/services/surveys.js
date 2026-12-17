// City-wide survey (census) of transport providers: data collection with
// duplicate detection, an edit history for every record, records search and
// statistics. Records are never deleted — an administrator archives them.
import { audit } from '../audit.js';
import { publish } from '../live.js';
import { bad, conflict, forbidden, isYmd, loadSettings, localParts, notFound, num, plateKey, round2, str, cleanPlate } from '../util.js';
import { can } from '../security.js';

export const PROVIDER_TYPES = ['minibus_taxi', 'midibus', 'city_bus', 'intercity_bus', 'bajaj', 'motorcycle_taxi', 'ride_hailing',
  'contract_taxi', 'staff_school_bus', 'light_cargo', 'horse_cart', 'other'];
// The survey covers individually (privately) owned providers only.
export const OWNERSHIP = ['individual'];
export const CHALLENGES = ['fuel_supply', 'fuel_price', 'road_condition', 'traffic_congestion', 'parking_terminal', 'fare_regulation',
  'licensing_process', 'spare_parts', 'financing', 'illegal_competition', 'low_demand', 'safety_security', 'traffic_enforcement'];
export const STATUSES = ['submitted', 'verified', 'archived'];

// Editable fields, in display order (used for validation, diffs and CSV).
const FIELDS = ['provider_name', 'provider_type', 'ownership', 'association_name', 'license_no', 'contact_person', 'phone', 'area', 'locality',
  'lat', 'lng', 'gps_accuracy', 'vehicles_total', 'vehicles_operational', 'seats_total', 'avg_vehicle_age', 'drivers', 'staff_total',
  'staff_female', 'routes_served', 'days_per_week', 'start_hour', 'end_hour', 'trips_per_vehicle_day', 'avg_fare', 'daily_passengers',
  'has_license', 'license_expiry', 'has_insurance', 'plates', 'challenges', 'satisfaction', 'needs', 'notes'];

const licenseKey = (v) => (v ? String(v).toUpperCase().replace(/[^A-Z0-9]/g, '') || null : null);
// Ethiopian numbers: +2519…, 2519…, 09… → last 9 digits.
const phoneKey = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 9 ? d.slice(-9) : null; };
const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const ref = (id) => `SV-${String(id).padStart(5, '0')}`;

/** Validate a full survey payload → normalised record. */
function validate(b) {
  const r = {
    provider_name: str(b.provider_name, { field: 'provider_name', required: true, min: 2, max: 160 }),
    provider_type: b.provider_type,
    ownership: b.ownership ?? 'individual',
    association_name: str(b.association_name, { field: 'association_name', max: 160 }),
    license_no: str(b.license_no, { field: 'license_no', max: 60 }),
    contact_person: str(b.contact_person, { field: 'contact_person', max: 120 }),
    phone: str(b.phone, { field: 'phone', max: 30 }),
    area: str(b.area, { field: 'area', required: true, max: 120 }),
    locality: str(b.locality, { field: 'locality', max: 160 }),
    lat: num(b.lat, { field: 'lat', min: -90, max: 90 }),
    lng: num(b.lng, { field: 'lng', min: -180, max: 180 }),
    gps_accuracy: num(b.gps_accuracy, { field: 'gps_accuracy', min: 0, max: 100000 }),
    vehicles_total: num(b.vehicles_total, { field: 'vehicles_total', required: true, int: true, min: 0, max: 100000 }),
    vehicles_operational: num(b.vehicles_operational, { field: 'vehicles_operational', int: true, min: 0, max: 100000 }),
    seats_total: num(b.seats_total, { field: 'seats_total', int: true, min: 0, max: 10000000 }),
    avg_vehicle_age: num(b.avg_vehicle_age, { field: 'avg_vehicle_age', min: 0, max: 80 }),
    drivers: num(b.drivers, { field: 'drivers', int: true, min: 0, max: 100000 }),
    staff_total: num(b.staff_total, { field: 'staff_total', int: true, min: 0, max: 100000 }),
    staff_female: num(b.staff_female, { field: 'staff_female', int: true, min: 0, max: 100000 }),
    routes_served: str(b.routes_served, { field: 'routes_served', max: 1000 }),
    days_per_week: num(b.days_per_week, { field: 'days_per_week', int: true, min: 0, max: 7 }),
    start_hour: num(b.start_hour, { field: 'start_hour', int: true, min: 0, max: 23 }),
    end_hour: num(b.end_hour, { field: 'end_hour', int: true, min: 0, max: 23 }),
    trips_per_vehicle_day: num(b.trips_per_vehicle_day, { field: 'trips_per_vehicle_day', min: 0, max: 200 }),
    avg_fare: num(b.avg_fare, { field: 'avg_fare', min: 0, max: 1000000 }),
    daily_passengers: num(b.daily_passengers, { field: 'daily_passengers', int: true, min: 0, max: 100000000 }),
    has_license: bool(b.has_license),
    license_expiry: b.license_expiry ? String(b.license_expiry) : null,
    has_insurance: bool(b.has_insurance),
    plates: [],
    challenges: [],
    satisfaction: num(b.satisfaction, { field: 'satisfaction', int: true, min: 1, max: 5 }),
    needs: str(b.needs, { field: 'needs', max: 2000 }),
    notes: str(b.notes, { field: 'notes', max: 2000 })
  };
  if (!PROVIDER_TYPES.includes(r.provider_type)) throw bad('VALIDATION', 'provider_type invalid', { field: 'provider_type' });
  if (!OWNERSHIP.includes(r.ownership)) throw bad('ONLY_INDIVIDUAL', 'Qorannoon kun dhiyeessitoota dhuunfaa qofaaf', { field: 'ownership' });
  if (r.vehicles_operational == null) r.vehicles_operational = r.vehicles_total;
  if (r.vehicles_operational > r.vehicles_total) throw bad('VALIDATION', 'Konkolaataan hojii irra jiru kan waliigalaa caaluu hin danda\'u', { field: 'vehicles_operational' });
  if (r.staff_female != null && r.staff_total != null && r.staff_female > r.staff_total) throw bad('VALIDATION', 'staff_female > staff_total', { field: 'staff_female' });
  if (r.license_expiry && !isYmd(r.license_expiry)) throw bad('VALIDATION', 'license_expiry must be YYYY-MM-DD', { field: 'license_expiry' });
  if (!r.has_license) r.license_expiry = null;
  if (r.phone && !phoneKey(r.phone)) throw bad('VALIDATION', 'phone invalid', { field: 'phone' });
  // plates: array or free text (comma / newline separated)
  const rawPlates = Array.isArray(b.plates) ? b.plates : String(b.plates || '').split(/[\n,;]+/);
  const seen = new Set();
  for (const p of rawPlates) {
    const plate = cleanPlate(p);
    const key = plateKey(plate);
    if (!plate) continue;
    if (key.length < 3 || key.length > 15) throw bad('INVALID_PLATE', `Lakkoofsi gabatee sirrii miti: ${plate}`, { field: 'plates' });
    if (!seen.has(key)) { seen.add(key); r.plates.push(plate); }
  }
  if (r.plates.length > 2000) throw bad('VALIDATION', 'too many plates', { field: 'plates' });
  const ch = Array.isArray(b.challenges) ? b.challenges : String(b.challenges || '').split(',').filter(Boolean);
  for (const c of ch) if (!CHALLENGES.includes(c)) throw bad('VALIDATION', `challenge invalid: ${c}`, { field: 'challenges' });
  r.challenges = [...new Set(ch)];
  return r;
}

/** Possible duplicates: same licence, same phone, or same name in the same area. */
async function findDuplicates(db, r, excludeId = 0) {
  return db.all(`SELECT s.id, s.provider_name, s.provider_type, s.area, s.phone, s.license_no, s.local_date, u.full_name surveyor_name
      FROM transport_surveys s JOIN users u ON u.id = s.surveyor_id
      WHERE s.status != 'archived' AND s.id != ? AND (
        (?::text IS NOT NULL AND s.license_key = ?) OR
        (?::text IS NOT NULL AND s.phone_key = ? AND s.provider_type = ?) OR
        (lower(s.provider_name) = lower(?) AND lower(s.area) = lower(?)))
      ORDER BY s.id LIMIT 5`,
  excludeId, licenseKey(r.license_no), licenseKey(r.license_no), phoneKey(r.phone), phoneKey(r.phone), r.provider_type, r.provider_name, r.area);
}

const COLS = FIELDS.filter((f) => !['plates', 'challenges'].includes(f));

export async function createSurvey(ctx, user, body, ip) {
  const r = validate(body || {});
  if (!body.confirm_duplicate) {
    const dups = await findDuplicates(ctx.db, r);
    if (dups.length) throw conflict('POSSIBLE_DUPLICATE', 'Dhiyeessaan kun duraan galmaa\'ee jiraachuu danda\'a', { duplicates: dups.map((d) => ({ ...d, ref: ref(d.id) })) });
  }
  const now = ctx.clock();
  const { date } = localParts(now, ctx.tz);
  const id = await ctx.db.tx(async (t) => {
    const row = await t.one(`INSERT INTO transport_surveys(${COLS.join(',')}, plates, challenges, license_key, phone_key, surveyor_id, surveyed_at, local_date)
        VALUES (${COLS.map(() => '?').join(',')}, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?) RETURNING id`,
    ...COLS.map((c) => r[c]), JSON.stringify(r.plates), JSON.stringify(r.challenges), licenseKey(r.license_no), phoneKey(r.phone), user.id, now.toISOString(), date);
    await t.run(`INSERT INTO survey_revisions(survey_id, version, action, changes, changed_by, changed_at) VALUES (?, 1, 'create', NULL, ?, ?)`, row.id, user.id, now.toISOString());
    await audit({ ...ctx, db: t }, user, 'survey.create', 'survey', row.id, { provider: r.provider_name, type: r.provider_type, area: r.area, vehicles: r.vehicles_total, duplicate_confirmed: !!body.confirm_duplicate }, ip);
    return row.id;
  });
  const s = await getSurvey(ctx, id);
  await publish(ctx, { type: 'survey', survey: { id, ref: s.ref, provider_name: s.provider_name, area: s.area, surveyor_name: s.surveyor_name } });
  return s;
}

/** May this user edit this record? Admins always; the surveyor while the record is new. */
async function canEdit(ctx, user, s) {
  if (can(user.role, 'survey.manage')) return true;
  if (s.surveyor_id !== user.id || s.status !== 'submitted') return false;
  const hours = (await loadSettings(ctx.db)).num('survey_edit_hours', 48);
  return ctx.clock().getTime() - Date.parse(s.surveyed_at) <= hours * 3600_000;
}

const norm = (v) => (v === undefined ? null : v);
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

export async function updateSurvey(ctx, user, id, body, ip) {
  const r = validate(body || {});
  const out = await ctx.db.tx(async (t) => {
    const s = await t.one('SELECT * FROM transport_surveys WHERE id = ? FOR UPDATE', id);
    if (!s) throw notFound('SURVEY_NOT_FOUND', 'Galmeen qorannoo hin argamne');
    if (!(await canEdit({ ...ctx, db: t }, user, s))) throw forbidden('SURVEY_LOCKED', 'Galmee kana jijjiiruu hin dandeessu (yeroon darbe ykn mirkanaa\'eera)');
    if (body.version != null && Number(body.version) !== s.version) throw conflict('STALE_VERSION', 'Galmeen kun nama biraan jijjiirameera. Haaromsii irra deebi\'i.');
    // Re-check duplicates only when identifying details change.
    const identityChanged = ['provider_name', 'provider_type', 'license_no', 'phone', 'area'].some((k) => !same(s[k], r[k]));
    if (identityChanged && !body.confirm_duplicate) {
      const dups = await findDuplicates(t, r, id);
      if (dups.length) throw conflict('POSSIBLE_DUPLICATE', 'Dhiyeessaan kun duraan galmaa\'ee jiraachuu danda\'a', { duplicates: dups.map((d) => ({ ...d, ref: ref(d.id) })) });
    }
    const changes = {};
    for (const f of FIELDS) if (!same(s[f], r[f])) changes[f] = { from: norm(s[f]), to: r[f] };
    if (!Object.keys(changes).length) return { unchanged: true };
    const now = ctx.clock().toISOString();
    await t.run(`UPDATE transport_surveys SET ${COLS.map((c) => `${c} = ?`).join(', ')}, plates = ?::jsonb, challenges = ?::jsonb,
        license_key = ?, phone_key = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?`,
    ...COLS.map((c) => r[c]), JSON.stringify(r.plates), JSON.stringify(r.challenges), licenseKey(r.license_no), phoneKey(r.phone), now, user.id, id);
    await t.run(`INSERT INTO survey_revisions(survey_id, version, action, changes, changed_by, changed_at) VALUES (?, ?, 'edit', ?::jsonb, ?, ?)`,
      id, s.version + 1, JSON.stringify(changes), user.id, now);
    await audit({ ...ctx, db: t }, user, 'survey.update', 'survey', id, { fields: Object.keys(changes) }, ip);
    return { unchanged: false };
  });
  return { ...(await getSurvey(ctx, id, user)), unchanged: out.unchanged };
}

/** Verify, archive (with a reason) or restore a record. */
export async function setSurveyStatus(ctx, user, id, status, note, ip) {
  if (!STATUSES.includes(status)) throw bad('VALIDATION', 'status invalid', { field: 'status' });
  const n = str(note, { field: 'note', max: 500, required: status === 'archived' });
  await ctx.db.tx(async (t) => {
    const s = await t.one('SELECT id, status, version FROM transport_surveys WHERE id = ? FOR UPDATE', id);
    if (!s) throw notFound('SURVEY_NOT_FOUND', 'Galmeen qorannoo hin argamne');
    if (s.status === status) return;
    const now = ctx.clock().toISOString();
    await t.run('UPDATE transport_surveys SET status = ?, status_note = ?, updated_at = ?, updated_by = ?, version = version + 1 WHERE id = ?', status, n, now, user.id, id);
    await t.run(`INSERT INTO survey_revisions(survey_id, version, action, changes, changed_by, changed_at) VALUES (?, ?, ?, ?::jsonb, ?, ?)`,
      id, s.version + 1, status, JSON.stringify({ status: { from: s.status, to: status }, ...(n ? { note: n } : {}) }), user.id, now);
    await audit({ ...ctx, db: t }, user, `survey.${status === 'submitted' ? 'restore' : status === 'verified' ? 'verify' : 'archive'}`, 'survey', id, { from: s.status, note: n }, ip);
  });
  return getSurvey(ctx, id, user);
}

export async function getSurvey(ctx, id, user = null) {
  const s = await ctx.db.one(`SELECT s.*, u.full_name surveyor_name, ub.full_name updated_by_name FROM transport_surveys s
      JOIN users u ON u.id = s.surveyor_id LEFT JOIN users ub ON ub.id = s.updated_by WHERE s.id = ?`, id);
  if (!s) throw notFound('SURVEY_NOT_FOUND', 'Galmeen qorannoo hin argamne');
  if (user && !can(user.role, 'survey.view.all') && s.surveyor_id !== user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
  const keys = s.plates.map(plateKey);
  const [revisions, registered, profiles] = await Promise.all([
    ctx.db.all(`SELECT r.version, r.action, r.changes, r.changed_at, u.full_name changed_by_name FROM survey_revisions r
                JOIN users u ON u.id = r.changed_by WHERE r.survey_id = ? ORDER BY r.version DESC`, id),
    keys.length ? ctx.db.all(`SELECT v.id, v.plate, v.status, r.code route_code FROM vehicles v JOIN routes r ON r.id = v.route_id
                              WHERE v.plate_key = ANY(?::text[])`, keys) : [],
    ctx.db.all(`SELECT id, plate, make, model, vehicle_type FROM city_vehicles
                WHERE status <> 'archived' AND (survey_id = ? OR plate_key = ANY(?::text[])) ORDER BY plate`, id, keys)
  ]);
  return {
    ...s, ref: ref(s.id), revisions,
    station_vehicles: registered,
    city_vehicles: profiles.map((p) => ({ ...p, ref: `CV-${String(p.id).padStart(5, '0')}` })),
    can_edit: user ? await canEdit(ctx, user, s) : undefined
  };
}

function filterSql(f, { alias = 's', includeArchived = false } = {}) {
  const where = [];
  const args = [];
  const a = alias;
  if (f.status && STATUSES.includes(f.status)) { where.push(`${a}.status = ?`); args.push(f.status); } else if (!includeArchived) where.push(`${a}.status != 'archived'`);
  if (f.provider_type && PROVIDER_TYPES.includes(f.provider_type)) { where.push(`${a}.provider_type = ?`); args.push(f.provider_type); }
  if (f.ownership && OWNERSHIP.includes(f.ownership)) { where.push(`${a}.ownership = ?`); args.push(f.ownership); }
  if (f.area) { where.push(`lower(${a}.area) = lower(?)`); args.push(String(f.area)); }
  if (f.from && isYmd(String(f.from))) { where.push(`${a}.local_date >= ?`); args.push(String(f.from)); }
  if (f.to && isYmd(String(f.to))) { where.push(`${a}.local_date <= ?`); args.push(String(f.to)); }
  if (f.surveyor_id) { where.push(`${a}.surveyor_id = ?`); args.push(Number(f.surveyor_id)); }
  if (f.q) {
    const q = `%${String(f.q).trim().replace(/[%_\\]/g, '\\$&')}%`;
    where.push(`(${a}.provider_name ILIKE ? OR ${a}.association_name ILIKE ? OR ${a}.license_no ILIKE ? OR ${a}.phone ILIKE ? OR ${a}.locality ILIKE ? OR ${a}.contact_person ILIKE ?)`);
    args.push(q, q, q, q, q, q);
  }
  return { w: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export async function listSurveys(ctx, f = {}) {
  const { w, args } = filterSql(f, { includeArchived: f.status === 'archived' });
  const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 500);
  const offset = Math.max(Number(f.offset) || 0, 0);
  const [rows, tot] = await Promise.all([
    ctx.db.all(`SELECT s.id, s.provider_name, s.provider_type, s.ownership, s.association_name, s.area, s.locality, s.phone, s.license_no,
        s.vehicles_total, s.vehicles_operational, s.seats_total, s.has_license, s.has_insurance, s.status, s.local_date, s.surveyed_at,
        jsonb_array_length(s.plates) plates_count, u.full_name surveyor_name
        FROM transport_surveys s JOIN users u ON u.id = s.surveyor_id ${w}
        ORDER BY s.surveyed_at DESC, s.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset),
    ctx.db.one(`SELECT COUNT(*) n, COALESCE(SUM(vehicles_total),0) vehicles FROM transport_surveys s ${w}`, ...args)
  ]);
  return { rows: rows.map((r) => ({ ...r, ref: ref(r.id) })), total: tot.n, vehicles: tot.vehicles };
}

/** Areas: configured list + every area already used in records. */
export async function surveyAreas(ctx) {
  const s = await loadSettings(ctx.db);
  const configured = String(s.survey_areas || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const used = (await ctx.db.all("SELECT DISTINCT area FROM transport_surveys WHERE status != 'archived' ORDER BY area")).map((r) => r.area);
  const seen = new Map();
  for (const a of [...configured, ...used]) if (!seen.has(a.toLowerCase())) seen.set(a.toLowerCase(), a);
  return { configured, areas: [...seen.values()] };
}

export async function surveyStats(ctx, f = {}) {
  const { w, args } = filterSql({ ...f, status: f.status === 'verified' ? 'verified' : undefined });
  const db = ctx.db;
  const today = localParts(ctx.clock(), ctx.tz).date;
  const q = (sql) => db.all(sql.replace('$W', w), ...args);
  const q1 = async (sql) => (await q(sql))[0];
  const [totals, byType, byArea, challenges, satisfaction, progress, bySurveyor, plates, hours, configuredAreas] = await Promise.all([
    q1(`SELECT COUNT(*) providers, COALESCE(SUM(vehicles_total),0) vehicles, COALESCE(SUM(vehicles_operational),0) operational,
        COALESCE(SUM(seats_total),0) seats, COALESCE(SUM(drivers),0) drivers, COALESCE(SUM(staff_total),0) staff, COALESCE(SUM(staff_female),0) staff_female,
        COALESCE(SUM(daily_passengers),0) daily_passengers,
        COALESCE(SUM(vehicles_operational * trips_per_vehicle_day),0) daily_trips,
        COALESCE(SUM(CASE WHEN has_license THEN 1 ELSE 0 END),0) licensed,
        COALESCE(SUM(CASE WHEN has_license AND license_expiry IS NOT NULL AND license_expiry < '${today}' THEN 1 ELSE 0 END),0) license_expired,
        COALESCE(SUM(CASE WHEN has_insurance THEN 1 ELSE 0 END),0) insured,
        COALESCE(SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END),0) verified,
        COALESCE(SUM(CASE WHEN lat IS NOT NULL THEN 1 ELSE 0 END),0) with_gps,
        AVG(avg_vehicle_age) avg_age, AVG(satisfaction) avg_satisfaction,
        COUNT(DISTINCT area) areas, MIN(local_date) first_date, MAX(local_date) last_date
        FROM transport_surveys s $W`),
    q(`SELECT provider_type k, COUNT(*) providers, COALESCE(SUM(vehicles_total),0) vehicles, COALESCE(SUM(vehicles_operational),0) operational,
        COALESCE(SUM(seats_total),0) seats, COALESCE(SUM(daily_passengers),0) daily_passengers, AVG(avg_fare) avg_fare,
        AVG(trips_per_vehicle_day) avg_trips, SUM(CASE WHEN has_license THEN 1 ELSE 0 END) licensed
        FROM transport_surveys s $W GROUP BY provider_type ORDER BY vehicles DESC, providers DESC`),
    q(`SELECT area k, COUNT(*) providers, COALESCE(SUM(vehicles_total),0) vehicles, COALESCE(SUM(seats_total),0) seats,
        COALESCE(SUM(daily_passengers),0) daily_passengers, SUM(CASE WHEN has_license THEN 1 ELSE 0 END) licensed
        FROM transport_surveys s $W GROUP BY area ORDER BY vehicles DESC, providers DESC`),
    q(`SELECT c k, COUNT(*) n FROM transport_surveys s CROSS JOIN LATERAL jsonb_array_elements_text(s.challenges) c $W GROUP BY c ORDER BY n DESC`),
    q(`SELECT satisfaction k, COUNT(*) n FROM transport_surveys s $W ${w ? 'AND' : 'WHERE'} satisfaction IS NOT NULL GROUP BY satisfaction ORDER BY satisfaction`),
    q(`SELECT local_date d, COUNT(*) n, COALESCE(SUM(vehicles_total),0) vehicles FROM transport_surveys s $W GROUP BY local_date ORDER BY local_date`),
    q(`SELECT u.full_name k, COUNT(*) n, COALESCE(SUM(s.vehicles_total),0) vehicles, MAX(s.local_date) last_date FROM transport_surveys s
        JOIN users u ON u.id = s.surveyor_id $W GROUP BY u.id ORDER BY n DESC`),
    q(`SELECT p.value plate FROM transport_surveys s CROSS JOIN LATERAL jsonb_array_elements_text(s.plates) p $W`),
    q(`SELECT start_hour, end_hour, vehicles_operational FROM transport_surveys s $W ${w ? 'AND' : 'WHERE'} start_hour IS NOT NULL AND end_hour IS NOT NULL`),
    surveyAreas(ctx)
  ]);

  // Plates reported by providers vs vehicles registered at the station.
  const keys = [...new Set(plates.map((p) => plateKey(p.plate)))];
  const matched = keys.length ? (await db.one('SELECT COUNT(*) n FROM vehicles WHERE plate_key = ANY(?::text[])', keys)).n : 0;

  // Vehicles in service by hour of day (supply profile across the city).
  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, vehicles: 0, providers: 0 }));
  for (const r of hours) {
    for (let h = 0; h < 24; h++) {
      const on = r.start_hour <= r.end_hour ? h >= r.start_hour && h <= r.end_hour : h >= r.start_hour || h <= r.end_hour;
      if (on) { hourly[h].vehicles += r.vehicles_operational; hourly[h].providers++; }
    }
  }

  const T = totals;
  const share = (a, b) => (b ? round2(a / b) : null);
  const configuredLower = configuredAreas.configured.map((a) => a.toLowerCase());
  const coveredLower = new Set(byArea.map((a) => a.k.toLowerCase()));
  return {
    filters: { from: f.from || null, to: f.to || null, area: f.area || null, provider_type: f.provider_type || null },
    totals: {
      ...T, avg_age: T.avg_age == null ? null : round2(T.avg_age), avg_satisfaction: T.avg_satisfaction == null ? null : round2(T.avg_satisfaction),
      daily_trips: Math.round(T.daily_trips),
      operational_rate: share(T.operational, T.vehicles), licensed_rate: share(T.licensed, T.providers), insured_rate: share(T.insured, T.providers),
      female_share: share(T.staff_female, T.staff), verified_rate: share(T.verified, T.providers),
      plates_reported: keys.length, plates_registered: matched, plates_registered_rate: share(matched, keys.length)
    },
    by_type: byType.map((r) => ({ ...r, avg_fare: r.avg_fare == null ? null : round2(r.avg_fare), avg_trips: r.avg_trips == null ? null : round2(r.avg_trips), licensed_rate: share(r.licensed, r.providers) })),
    by_area: byArea.map((r) => ({ ...r, licensed_rate: share(r.licensed, r.providers) })),
    challenges: challenges.map((c) => ({ ...c, share: share(c.n, T.providers) })),
    satisfaction: [1, 2, 3, 4, 5].map((k) => ({ k, n: satisfaction.find((x) => x.k === k)?.n || 0 })),
    progress: progress.reduce((acc, r) => { const prev = acc.at(-1)?.cumulative || 0; acc.push({ ...r, cumulative: prev + r.n }); return acc; }, []),
    by_surveyor: bySurveyor,
    hourly,
    coverage: {
      configured: configuredAreas.configured.length,
      covered: configuredLower.filter((a) => coveredLower.has(a)).length,
      missing: configuredAreas.configured.filter((a) => !coveredLower.has(a.toLowerCase()))
    }
  };
}

// ------------------------------------------------------------------ CSV
export const csvEscape = (v) => {
  if (v == null) return '';
  const s = Array.isArray(v) ? v.join(' | ') : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n;]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export async function surveysCsv(ctx, f = {}) {
  const { w, args } = filterSql(f, { includeArchived: f.status === 'archived' });
  const rows = await ctx.db.all(`SELECT s.*, u.full_name surveyor_name FROM transport_surveys s JOIN users u ON u.id = s.surveyor_id ${w}
                                 ORDER BY s.id LIMIT 50000`, ...args);
  const cols = ['ref', ...FIELDS, 'status', 'surveyor_name', 'surveyed_at', 'version'];
  const out = [cols.join(',')];
  for (const r of rows) out.push(cols.map((c) => csvEscape(c === 'ref' ? ref(r.id) : r[c])).join(','));
  return '﻿' + out.join('\r\n');
}

export const SURVEY_META = { PROVIDER_TYPES, OWNERSHIP, CHALLENGES, STATUSES };
