// Seeds a demonstration database with ~90 days of realistic station activity.
// Usage: npm run seed:demo [-- --force]
// Historical transactions are bulk-inserted; registrations, change requests,
// adjustments and inspections go through the real service layer (and so
// produce real audit entries and alerts).
import { createDb, migrate } from '../src/db.js';
import { audit } from '../src/audit.js';
import { hashPassword } from '../src/security.js';
import { addDays, localParts, sha256, TZ } from '../src/util.js';
import * as V from '../src/services/vehicles.js';
import * as X from '../src/services/exits.js';
import * as I from '../src/services/inspections.js';
import { runAnalysis } from '../src/services/alerts.js';
import * as SV from '../src/services/surveys.js';
import * as CV from '../src/services/city-vehicles.js';

// Usage: DATABASE_URL=postgres://… npm run seed:demo [-- --force]
// --force drops every table of this app in the target schema first (DESTROYS DATA).
const force = process.argv.includes('--force');
const DAYS = Number(process.env.SEED_DAYS || 90);
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set'); process.exit(1); }

const db = createDb({ schema: process.env.SEED_SCHEMA, max: 4 });
{
  const has = await db.one("SELECT to_regclass('users') IS NOT NULL ok");
  if (has.ok && (await db.one('SELECT COUNT(*) n FROM users')).n > 0) {
    if (!force) { console.error('The database already has data. Re-run with --force to wipe it and load demo data.'); process.exit(1); }
    const tables = await db.all('SELECT tablename FROM pg_tables WHERE schemaname = current_schema()');
    if (tables.length) await db.exec(`DROP TABLE IF EXISTS ${tables.map((t) => `"${t.tablename}"`).join(', ')} CASCADE`);
  }
  await migrate(db);
}

// deterministic PRNG
let seed = 20261212;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const poisson = (l) => { let L = Math.exp(-l); let k = 0; let p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };

let clockNow = new Date();
const REAL_NOW = new Date();
const ctx = { db, tz: TZ, clock: () => new Date(clockNow) };
const { date: TODAY, hour: NOW_HOUR, minute: NOW_MIN } = localParts(REAL_NOW, TZ);

// local date + hour + minute (station time zone, UTC+3) → Date
const OFFSET_H = 3;
const at = (ymd, h, m = 0) => { const [y, mo, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d, h - OFFSET_H, m, Math.floor(rnd() * 60))); };

// ---------------------------------------------------------------- users
const DEMO_PW = 'Buufata2026';
const users = [
  ['sysadmin', 'Abdii Tolasaa', 'system_admin'],
  ['bulchaa', 'Caaltuu Gammachuu', 'station_admin'],
  ['kaffaltii1', 'Lammii Bayyanaa', 'payment_officer'],
  ['kaffaltii2', 'Hawwii Dirribaa', 'payment_officer'],
  ['kaffaltii3', 'Tolosaa Kumaa', 'payment_officer'],
  ['kaffaltii4', 'Meseret Alamuu', 'payment_officer'],
  ['sakattaa1', 'Gaaddisaa Fayyisaa', 'field_inspector'],
  ['sakattaa2', 'Obsee Raggaasaa', 'field_inspector'],
  ['qorataa1', 'Bontuu Lammaa', 'surveyor'],
  ['qorataa2', 'Galaanee Ayyaanaa', 'surveyor']
];
const startDay = addDays(TODAY, -DAYS);
clockNow = at(addDays(startDay, -30), 8);
const U = {};
for (const [username, full, role] of users) {
  const r = await db.one(`INSERT INTO users(username,full_name,role,password_hash,active,must_change_password,created_at) VALUES (?,?,?,?,true,false,?) RETURNING id`,
    username, full, role, hashPassword(DEMO_PW), clockNow.toISOString());
  U[username] = { id: r.id, username, full_name: full, role };
}
await audit(ctx, null, 'system.seed_demo', 'system', null, { days: DAYS });
await db.run("UPDATE settings SET value = 'Buufata Konkolaataa Adaamaa' WHERE key = 'station_name'");

// ---------------------------------------------------------------- routes
const routeDefs = [
  ['ADA-FIN', 'Adaamaa – Finfinnee', 'Adaamaa', 'Finfinnee', 99, 110, 3],
  ['ADA-BSH', 'Adaamaa – Bishooftuu', 'Adaamaa', 'Bishooftuu', 52, 65, 4],
  ['ADA-ASL', 'Adaamaa – Asallaa', 'Adaamaa', 'Asallaa', 75, 90, 3],
  ['ADA-MOJ', 'Adaamaa – Mojoo', 'Adaamaa', 'Mojoo', 27, 40, 6],
  ['ADA-WAL', 'Adaamaa – Walanciti', 'Adaamaa', 'Walanciti', 24, 35, 6],
  ['ADA-MAT', 'Adaamaa – Matahaaraa', 'Adaamaa', 'Matahaaraa', 98, 95, 3]
];
const admin = U.bulchaa;
const routes = [];
for (const [code, name, origin, destination, distance_km, fee, e] of routeDefs) {
  routes.push(await V.createRoute(ctx, admin, { code, name, origin, destination, distance_km, fee, expected_trips_per_day: e }, '127.0.0.1'));
}

// ---------------------------------------------------------------- vehicles
const first = ['Abdii', 'Boruu', 'Caalaa', 'Dhaabaa', 'Fayyisaa', 'Gemechu', 'Hirphaa', 'Jaarsoo', 'Kadir', 'Leencoo', 'Margaa', 'Nagaasaa', 'Obsaa', 'Rorisaa', 'Sanyii', 'Tasfaa', 'Waaqoo', 'Yaadataa', 'Bontuu', 'Ayyaantuu', 'Galaanee', 'Iftuu'];
const last = ['Dhugumaa', 'Gurmuu', 'Fiixee', 'Raggaasaa', 'Bulchaa', 'Tufaa', 'Hundee', 'Mokonnin', 'Jiraataa', 'Kabbadaa', 'Daadhii', 'Wayyeessaa', 'Abdiisaa'];
const nm = () => `${pick(first)} ${pick(last)}`;
const vehicles = [];
const perRoute = [14, 12, 10, 12, 10, 6];
let plateNo = 10234;
for (const [ri, r] of routes.entries()) {
  for (let i = 0; i < perRoute[ri]; i++) {
    plateNo += Math.floor(rnd() * 900) + 37;
    const regDay = rnd() < 0.9 ? addDays(startDay, -Math.floor(rnd() * 60) - 5) : addDays(TODAY, -Math.floor(rnd() * 40) - 3);
    clockNow = at(regDay, 9, Math.floor(rnd() * 50));
    const type = r.fee >= 90 ? pick(['midibus', 'bus', 'minibus']) : 'minibus';
    const v = await V.registerVehicle(ctx, admin, {
      plate: `${pick(['3', '3', '3', '2'])}-${String(plateNo).slice(-5)} OR`, owner_name: nm(), owner_phone: `09${Math.floor(10000000 + rnd() * 89999999)}`,
      driver_name: nm(), driver_phone: `09${Math.floor(10000000 + rnd() * 89999999)}`, driver_license: `OR-${Math.floor(100000 + rnd() * 899999)}`,
      vehicle_type: type, capacity: type === 'bus' ? 60 : type === 'midibus' ? 27 : 12, route_id: r.id
    }, '127.0.0.1');
    // reliability: most vehicles 0.75–1.05 of plan; a few chronic under-performers
    const rel = rnd() < 0.1 ? 0.2 + rnd() * 0.25 : 0.75 + rnd() * 0.3;
    vehicles.push({ ...v, rel, route: r, regDay });
  }
}

// Behavioural scenarios
const stoppedVehicles = vehicles.slice(3, 6).map((v, i) => ({ v, since: addDays(TODAY, -(5 + i * 4)) })); // silently stopped service
const suspended = [vehicles[20], vehicles[45]];
const suspendDay = addDays(TODAY, -21);
const dipDay = addDays(TODAY, -12); // holiday / disruption: ~45% of normal
const lowOfficerFrom = addDays(TODAY, -3); // Tolosaa records few transactions recently

// approved suspension (through the real workflow)
for (const v of suspended) {
  clockNow = at(suspendDay, 10);
  const req = await V.createChangeRequest(ctx, admin, v.id, { type: 'suspend_service', reason: 'Sakatta\'iinsa teknikaa — fiitiraa fi dhaabbii (brake) jijjiiruu' }, '127.0.0.1');
  clockNow = at(suspendDay, 11);
  await V.decideChangeRequest(ctx, admin, req.id, true, 'Hayyamameera — gabaasa teknikaa dhiyeessuu qaba', '127.0.0.1');
}
// approved route change 30 days ago
{
  const v = vehicles[30];
  const target = routes.find((r) => r.id !== v.route_id && r.code === 'ADA-MOJ');
  clockNow = at(addDays(TODAY, -30), 9);
  const req = await V.createChangeRequest(ctx, admin, v.id, { type: 'route_change', new_route_id: target.id, reason: 'Fedhii imaltootaa Mojoo dabalee' }, '127.0.0.1');
  await V.decideChangeRequest(ctx, admin, req.id, true, 'Mirkanaa\'e', '127.0.0.1');
  v.route = target;
}
// pending request (shows in approvals)
clockNow = at(addDays(TODAY, -1), 15);
await V.createChangeRequest(ctx, admin, vehicles[12].id, { type: 'route_change', new_route_id: routes[2].id, reason: 'Abbaan konkolaataa kallattii Asallaa gaafate' }, '127.0.0.1');

// ---------------------------------------------------------------- transactions
const officers = [U.kaffaltii1, U.kaffaltii2, U.kaffaltii3, U.kaffaltii4];
const hourWeights = [0, 0, 0, 0, 0, 3, 9, 12, 11, 8, 6, 5, 5, 6, 6, 7, 9, 10, 8, 5, 3, 1, 0, 0];
const hwSum = hourWeights.reduce((a, b) => a + b, 0);
const sampleHour = () => { let x = rnd() * hwSum; for (let h = 0; h < 24; h++) { x -= hourWeights[h]; if (x <= 0) return h; } return 12; };
const weekdayFactor = [0.72, 1.05, 1, 1, 1.02, 1.12, 0.95]; // Sun..Sat

// Buffered multi-row inserts (one round trip per ~500 rows — Neon is remote).
function bulk(t, table, cols) {
  let rows = [];
  const flush = async () => {
    if (!rows.length) return;
    const ph = rows.map((r, i) => `(${r.map((_, j) => `$${i * cols.length + j + 1}`).join(',')})`).join(',');
    await t.query(`INSERT INTO ${table}(${cols.join(',')}) VALUES ${ph}`, rows.flat());
    rows = [];
  };
  return { add: async (...r) => { rows.push(r); if (rows.length >= 500) await flush(); }, flush };
}
let total = 0;

await db.tx(async (t) => {
  const insTx = bulk(t, 'transactions', ['tx_no', 'vehicle_id', 'plate', 'route_id', 'amount', 'effective_amount', 'officer_id', 'officer_name', 'created_at', 'local_date', 'local_hour', 'status', 'receipt_hash']);
  const insEntry = bulk(t, 'entries', ['vehicle_id', 'plate', 'recorded_by', 'at', 'local_date']);
  const insAttempt = bulk(t, 'exit_attempts', ['plate', 'vehicle_id', 'officer_id', 'reason', 'at', 'local_date']);
  const counters = [];
  for (let d = startDay; d <= TODAY; d = addDays(d, 1)) {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    const dayFactor = weekdayFactor[wd] * (d === dipDay ? 0.45 : 1);
    const events = [];
    for (const v of vehicles) {
      if (v.regDay > d) continue;
      if (suspended.includes(v) && d >= suspendDay) continue;
      const st = stoppedVehicles.find((s) => s.v === v);
      if (st && d >= st.since) continue;
      const n = poisson(v.route.expected_trips_per_day * v.rel * dayFactor);
      const hours = Array.from({ length: n }, sampleHour).sort((a, b) => a - b);
      let lastH = -3;
      for (let h of hours) {
        if (h - lastH < 2) h = lastH + 2; // a round trip takes time
        if (h > 21) break;
        lastH = h;
        events.push({ v, h, m: Math.floor(rnd() * 60) });
      }
    }
    events.sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m));
    let seq = 0;
    for (const e of events) {
      if (d === TODAY && (e.h > NOW_HOUR || (e.h === NOW_HOUR && e.m > NOW_MIN))) continue;
      // shifts: officers 1&2 morning/afternoon on odd days, 3&4 on even days, with overlap
      const dayIdx = Math.round((Date.parse(`${d}T00:00:00Z`) / 86400000));
      let off = e.h < 13 ? (dayIdx % 2 ? officers[0] : officers[2]) : (dayIdx % 2 ? officers[1] : officers[3]);
      if (rnd() < 0.15) off = pick(officers);
      if (off === U.kaffaltii3 && d >= lowOfficerFrom && rnd() < 0.75) off = officers[0];
      seq++;
      const when = at(d, e.h, e.m);
      const txNo = `EX-${d.replaceAll('-', '')}-${String(seq).padStart(5, '0')}`;
      const amount = e.v.route.fee;
      await insTx.add(txNo, e.v.id, e.v.plate, e.v.route.id, amount, amount, off.id, off.full_name, when.toISOString(), d, e.h, 'completed',
        sha256([txNo, e.v.id, e.v.plate, e.v.route.id, amount, off.id, when.toISOString()].join('|')));
      total++;
      if (rnd() < 0.85) {
        const ein = new Date(when.getTime() - (20 + rnd() * 70) * 60000);
        await insEntry.add(e.v.id, e.v.plate, off.id, ein.toISOString(), localParts(ein, TZ).date);
      }
    }
    if (seq) counters.push([d, seq]);
    // blocked attempts
    if (rnd() < 0.35) { const w = at(d, 7 + Math.floor(rnd() * 10), Math.floor(rnd() * 59)); await insAttempt.add(`${pick(['3', '2'])}-${Math.floor(10000 + rnd() * 89999)} AA`, null, pick(officers).id, 'unregistered', w.toISOString(), d); }
    if (rnd() < 0.25) { const v = pick(vehicles); const w = at(d, 8 + Math.floor(rnd() * 9), Math.floor(rnd() * 59)); await insAttempt.add(v.plate, v.id, pick(officers).id, 'duplicate', w.toISOString(), d); }
  }
  await insTx.flush(); await insEntry.flush(); await insAttempt.flush();
  // keep the daily receipt counter in step so new exits continue the numbering
  for (const [d, n] of counters) await t.run('INSERT INTO daily_counters(local_date, n) VALUES (?, ?) ON CONFLICT (local_date) DO UPDATE SET n = EXCLUDED.n', d, n);
  await audit({ ...ctx, db: t }, null, 'system.seed_transactions', 'transaction', null, { count: total });
});

// ---------------------------------------------------------------- adjustments (real workflow)
const someTx = { get: (a, b) => db.one(`SELECT id, officer_id, effective_amount, created_at FROM transactions WHERE local_date BETWEEN ? AND ?
                                         ORDER BY md5(id::text || ?) LIMIT 1`, a, b, String(Math.floor(rnd() * 1e9))) };
const officerById = Object.fromEntries(officers.map((o) => [o.id, o]));
for (let i = 0; i < 16; i++) {
  const d = addDays(TODAY, -Math.floor(rnd() * 40) - 1);
  const t = await someTx.get(d, d);
  if (!t) continue;
  const off = officerById[t.officer_id];
  clockNow = new Date(Date.parse(t.created_at) + 15 * 60000);
  const isVoid = rnd() < 0.55;
  try {
    const a = await X.requestAdjustment(ctx, off, t.id, isVoid
      ? { type: 'void', reason: pick(['Konkolaataan osoo hin ba\'in galmaa\'e', 'Lakkoofsa gabatee dogoggoraan galchame', 'Konkolaataan deebi\'ee buufata seene']) }
      : { type: 'correct', new_amount: Math.round(t.effective_amount * 0.5), reason: 'Imala walakkaa — kaffaltii walakkaa' }, '127.0.0.1');
    clockNow = new Date(clockNow.getTime() + 90 * 60000);
    await X.decideAdjustment(ctx, admin, a.id, rnd() < 0.8, 'Ragaa ilaalameera', '127.0.0.1');
  } catch { /* skip collisions */ }
}
// two pending requests today
for (const off of [U.kaffaltii1, U.kaffaltii2]) {
  const t = await db.one('SELECT id, created_at FROM transactions WHERE officer_id = ? ORDER BY created_at DESC LIMIT 1', off.id);
  if (!t) continue;
  clockNow = new Date(Math.min(REAL_NOW.getTime(), Date.parse(t.created_at) + 10 * 60000));
  await X.requestAdjustment(ctx, off, t.id, { type: 'void', reason: 'Konkolaataan karra irraa deebi\'e — imala hin jalqabne' }, '127.0.0.1');
}

// ---------------------------------------------------------------- inspections (real workflow)
const inspectors = [U.sakattaa1, U.sakattaa2];
const places = ['Karaa Finfinnee — Mojoo', 'Dabarsaa Bishooftuu', 'Buufata Walanciti', 'Karaa Asallaa km 12', 'Magaalaa Adaamaa — Posta', 'Karaa Matahaaraa'];
for (let i = 0; i < 45; i++) {
  const d = addDays(TODAY, -Math.floor(rnd() * 30));
  const h = 9 + Math.floor(rnd() * 8);
  if (d === TODAY && h >= NOW_HOUR) continue;
  clockNow = at(d, h, Math.floor(rnd() * 59));
  const scenario = rnd();
  let v = pick(vehicles);
  let body;
  if (scenario < 0.55) {
    body = { plate: v.plate, observed_status: 'operating', observed_route_id: v.route.id, passengers_onboard: Math.floor(rnd() * 14) };
  } else if (scenario < 0.7) {
    body = { plate: v.plate, observed_status: 'operating', observed_route_id: pick(routes.filter((r) => r.id !== v.route.id)).id, passengers_onboard: 10, notes: 'Konkolaachisaan kallattii biraatti imaltoota fe\'aa ture' };
  } else if (scenario < 0.8) {
    v = pick(stoppedVehicles).v;
    body = { plate: v.plate, observed_status: rnd() < 0.5 ? 'not_operating' : 'operating', observed_route_id: v.route.id, notes: 'Konkolaataan tajaajila buufataa hin kennu' };
  } else if (scenario < 0.88) {
    v = pick(suspended);
    body = { plate: v.plate, observed_status: 'operating', observed_route_id: v.route.id, notes: 'Osoo dhaabbatee jiruu imaltoota fe\'aa jira' };
  } else if (scenario < 0.94) {
    body = { plate: `3-${Math.floor(10000 + rnd() * 89999)} AA`, observed_status: 'operating', notes: 'Konkolaataa hin galmoofne imaltoota fe\'aa jira' };
  } else {
    body = { plate: v.plate, observed_status: 'operating', observed_route_id: v.route.id, observed_driver: nm(), notes: 'Konkolaachisaa biraa' };
  }
  body.lat = +(8.54 + (rnd() - 0.5) * 0.3).toFixed(6);
  body.lng = +(39.27 + (rnd() - 0.5) * 0.3).toFixed(6);
  body.gps_accuracy = Math.round(5 + rnd() * 25);
  body.location_text = pick(places);
  const who = rnd() < 0.15 ? admin : pick(inspectors);
  try { await I.createInspection(ctx, who, body, '127.0.0.1'); } catch (e) { console.warn('inspection skipped:', e.message); }
}

// ---------------------------------------------------------------- transport provider survey
{
  const areas = ['Abbaa Gadaa', 'Boolee', 'Bokkuu Shanan', 'Dabee Solloqqee', 'Lugoo', 'Daaddachaa Araaraa'];
  await db.run("UPDATE settings SET value = ? WHERE key = 'survey_areas'", [...areas, 'Gooroo'].join(', '));
  const surveyors = [U.qorataa1, U.qorataa2, U.sakattaa1];
  // type → [share of providers, fleet range, seats/vehicle, fare, trips/vehicle/day, ownership options]
  const mix = {
    bajaj: [0.34, [1, 3], 3, 10, 22, ['individual', 'individual', 'association']],
    minibus_taxi: [0.2, [1, 4], 12, 15, 9, ['individual', 'association', 'association']],
    motorcycle_taxi: [0.1, [1, 2], 1, 20, 18, ['individual']],
    midibus: [0.07, [2, 15], 27, 20, 6, ['association', 'cooperative', 'company']],
    horse_cart: [0.08, [1, 2], 6, 8, 14, ['individual']],
    contract_taxi: [0.05, [1, 6], 4, 120, 5, ['individual', 'company']],
    ride_hailing: [0.04, [1, 3], 4, 150, 6, ['individual', 'company']],
    light_cargo: [0.06, [1, 5], 2, 300, 4, ['individual', 'company']],
    staff_school_bus: [0.03, [2, 12], 30, 0, 2, ['company', 'government']],
    city_bus: [0.015, [8, 30], 60, 6, 7, ['government']],
    intercity_bus: [0.015, [5, 25], 55, 120, 2, ['company', 'association']]
  };
  const types = Object.keys(mix);
  const pickType = () => { let x = rnd(); for (const k of types) { x -= mix[k][0]; if (x <= 0) return k; } return 'bajaj'; };
  const stationPlates = vehicles.map((v) => v.plate);
  const assoc = ['Waldaa Geejjiba Adaamaa', 'Waldaa Baajaajii Lugoo', 'Waldaa Taaksii Boolee', 'Gamtaa Konkolaachiftootaa', null];
  let made = 0;
  for (let i = 0; i < 140; i++) {
    const d = addDays(TODAY, -Math.floor(rnd() * 25));
    clockNow = at(d, 9 + Math.floor(rnd() * 8), Math.floor(rnd() * 59));
    if (clockNow > REAL_NOW) clockNow = new Date(REAL_NOW.getTime() - 3600_000);
    const type = pickType();
    const [, [lo, hi], seats, fare, trips, owns] = mix[type];
    const total = lo + Math.floor(rnd() * (hi - lo + 1));
    const op = Math.max(0, total - (rnd() < 0.3 ? Math.ceil(rnd() * Math.max(1, total * 0.3)) : 0));
    const ownership = 'individual';
    const licensed = rnd() < (ownership === 'individual' ? 0.62 : 0.9);
    const plates = [];
    if (['minibus_taxi', 'midibus'].includes(type) && rnd() < 0.6) {
      for (let k = 0; k < Math.min(total, 3); k++) plates.push(rnd() < 0.55 ? pick(stationPlates) : `3-${Math.floor(10000 + rnd() * 89999)} OR`);
    }
    const start = type === 'bajaj' && rnd() < 0.25 ? 17 : 5 + Math.floor(rnd() * 3);
    const end = start === 17 ? 1 : 18 + Math.floor(rnd() * 4);
    const challenges = SV.CHALLENGES.filter((c) => rnd() < ({ fuel_supply: 0.55, fuel_price: 0.5, road_condition: 0.4, parking_terminal: 0.35, fare_regulation: 0.25, spare_parts: 0.3, traffic_congestion: 0.2, licensing_process: licensed ? 0.1 : 0.45, illegal_competition: 0.15, financing: 0.2 }[c] ?? 0.06));
    const name = ownership === 'individual' ? nm() : `${pick(['Waldaa', 'Dhaabbata', 'Gamtaa'])} ${pick(['Geejjiba', 'Tajaajila', 'Imala'])} ${pick(last)}`;
    const body = {
      provider_name: name, provider_type: type, ownership,
      association_name: ['bajaj', 'minibus_taxi', 'midibus'].includes(type) ? pick(assoc) : null,
      license_no: licensed ? `TR-${Math.floor(10000 + rnd() * 89999)}` : null, contact_person: nm(), phone: `09${Math.floor(10000000 + rnd() * 89999999)}`,
      area: rnd() < 0.97 ? pick(areas) : 'Wanjii', locality: `Ganda ${String(1 + Math.floor(rnd() * 14)).padStart(2, '0')}`,
      lat: +(8.54 + (rnd() - 0.5) * 0.08).toFixed(6), lng: +(39.27 + (rnd() - 0.5) * 0.08).toFixed(6), gps_accuracy: Math.round(4 + rnd() * 20),
      vehicles_total: total, vehicles_operational: op, seats_total: total * seats, avg_vehicle_age: Math.round((3 + rnd() * 15) * 2) / 2,
      drivers: Math.round(op * (1 + rnd() * 0.4)), staff_total: Math.round(op * (1.1 + rnd() * 0.6)) + (total > 5 ? 2 : 0), staff_female: total > 3 ? 1 + Math.floor(rnd() * 3) : 0,
      routes_served: pick(['Posta – Fiigaa', 'Magaalaa keessa', 'Buufata – Wanjii', 'Adaamaa – Mojoo', 'Ganda 01 – Ganda 09']),
      days_per_week: rnd() < 0.8 ? 7 : 6, start_hour: start, end_hour: end, trips_per_vehicle_day: Math.max(1, Math.round(trips * (0.7 + rnd() * 0.6))),
      avg_fare: fare ? Math.round(fare * (0.8 + rnd() * 0.4)) : null, daily_passengers: Math.round(op * trips * seats * (0.5 + rnd() * 0.4)),
      has_license: licensed, license_expiry: licensed ? addDays(TODAY, Math.floor(rnd() * 700) - 120) : null, has_insurance: rnd() < (licensed ? 0.8 : 0.3),
      plates, challenges, satisfaction: 1 + Math.min(4, Math.floor(rnd() * 5 * (licensed ? 0.9 : 0.7))), confirm_duplicate: true,
      notes: rnd() < 0.2 ? 'Abbaan qabeenyaa tajaajila bulchiinsaa irratti yaada kenne' : null
    };
    try {
      const sv = await SV.createSurvey(ctx, pick(surveyors), body, '127.0.0.1');
      made++;
      if (rnd() < 0.45 && d < addDays(TODAY, -2)) { clockNow = new Date(clockNow.getTime() + 86400_000); await SV.setSurveyStatus(ctx, admin, sv.id, 'verified', null, '127.0.0.1'); }
    } catch (e) { console.warn('survey skipped:', e.message); }
  }
  console.log(`  survey records: ${made}`);
}

// ---------------------------------------------------------------- city vehicle register
{
  const areas = ['Abbaa Gadaa', 'Boolee', 'Bokkuu Shanan', 'Dabee Solloqqee', 'Lugoo', 'Daaddachaa Araaraa'];
  const staff = [U.qorataa1, U.qorataa2, U.sakattaa1];
  // type → [share, makes/models, seats, load kg, fuel]
  const kinds = {
    bajaj: [0.34, [['Bajaj', 'RE'], ['TVS', 'King']], 3, null, 'petrol'],
    minibus_taxi: [0.22, [['Toyota', 'Hiace'], ['Toyota', 'HiAce Commuter'], ['Nissan', 'Urvan']], 12, null, 'diesel'],
    motorcycle_taxi: [0.1, [['Bajaj', 'Boxer'], ['TVS', 'HLX'], ['Lifan', 'LF150']], 1, null, 'petrol'],
    midibus: [0.08, [['Isuzu', 'NQR'], ['Toyota', 'Coaster']], 27, null, 'diesel'],
    contract_taxi: [0.06, [['Toyota', 'Corolla'], ['Hyundai', 'Accent'], ['Suzuki', 'Dzire']], 4, null, 'petrol'],
    ride_hailing: [0.05, [['Toyota', 'Vitz'], ['Toyota', 'Yaris'], ['BYD', 'E2']], 4, null, 'petrol'],
    light_cargo: [0.1, [['Isuzu', 'NPR'], ['Toyota', 'Hilux'], ['Sino', 'Howo Light']], 2, 3500, 'diesel'],
    city_bus: [0.05, [['Isuzu', 'Anbessa'], ['Yutong', 'ZK6']], 60, null, 'diesel']
  };
  const types = Object.keys(kinds);
  const pickType = () => { let x = rnd(); for (const k of types) { x -= kinds[k][0]; if (x <= 0) return k; } return 'bajaj'; };
  const surveys = await db.all("SELECT id, provider_name, provider_type, contact_person, phone, area, locality, plates FROM transport_surveys WHERE status <> 'archived'");
  const pool = [...vehicles.map((v) => ({ plate: v.plate, type: 'minibus_taxi' })),
    ...surveys.flatMap((sv) => sv.plates.map((p) => ({ plate: p, survey: sv })))];
  const year = Number(TODAY.slice(0, 4));
  // expiry (per document): ~6% expired, ~5% due within 30 days, ~15% unknown, rest valid
  const expiry = () => { const x = rnd(); return x < 0.06 ? addDays(TODAY, -1 - Math.floor(rnd() * 300)) : x < 0.11 ? addDays(TODAY, Math.floor(rnd() * 30)) : x < 0.26 ? null : addDays(TODAY, 31 + Math.floor(rnd() * 330)); };
  const seen = new Set();
  let made = 0;
  for (let i = 0; i < 300; i++) {
    const src = i < pool.length ? pool[i] : null;
    const type = src?.survey && types.includes(src.survey.provider_type) ? src.survey.provider_type : src?.type || pickType();
    const [, makes, seats, load, fuel] = kinds[type] || kinds.bajaj;
    const plate = src?.plate || `${pick(['3', '3', '2', '1'])}-${Math.floor(10000 + rnd() * 89999)} ${pick(['OR', 'OR', 'OR', 'AA'])}`;
    const key = plate.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (seen.has(key)) continue;
    seen.add(key);
    const [make, model] = pick(makes);
    const d = addDays(TODAY, -Math.floor(rnd() * 20));
    clockNow = at(d, 9 + Math.floor(rnd() * 8), Math.floor(rnd() * 59));
    if (clockNow > REAL_NOW) clockNow = new Date(REAL_NOW.getTime() - 3600_000);
    const nDrivers = type === 'bajaj' || type === 'minibus_taxi' ? 1 + Math.floor(rnd() * 2) : 1;
    const body = {
      plate, plate_region: plate.split(' ').at(-1), vehicle_type: type, make, model,
      chassis_no: rnd() < 0.7 ? `${make.slice(0, 3).toUpperCase()}${Math.floor(1e9 + rnd() * 8.9e9)}` : null,
      engine_no: rnd() < 0.6 ? `E${Math.floor(1e7 + rnd() * 8.9e7)}` : null,
      year: rnd() < 0.9 ? year - Math.floor(rnd() * rnd() * 30) : null, colour: pick(['Adii', 'Cuquliisa', 'Keelloo', 'Magaala', 'Diimaa', 'Gurraacha']),
      seats, load_kg: load, fuel: type === 'ride_hailing' && make === 'BYD' ? 'electric' : fuel, condition: pick(['good', 'good', 'fair', 'fair', 'poor']),
      owner_name: src?.survey ? (src.survey.contact_person || src.survey.provider_name) : nm(),
      owner_phone: src?.survey?.phone || `09${Math.floor(10000000 + rnd() * 89999999)}`,
      owner_national_id: rnd() < 0.6 ? `OR-${Math.floor(1000000 + rnd() * 8999999)}` : null,
      owner_area: src?.survey?.area && areas.includes(src.survey.area) ? src.survey.area : pick(areas),
      owner_kebele: String(1 + Math.floor(rnd() * 14)).padStart(2, '0'), survey_id: src?.survey?.id ?? null,
      drivers: Array.from({ length: nDrivers }, () => ({ name: nm(), phone: `09${Math.floor(10000000 + rnd() * 89999999)}`, license_no: `DL-${Math.floor(100000 + rnd() * 899999)}`,
        license_grade: type === 'motorcycle_taxi' ? '1' : type === 'bajaj' ? '2' : pick(['public_1', 'public_2', '3']), license_expiry: expiry() })),
      insurance_company: rnd() < 0.8 ? pick(['Oromia Insurance', 'Nyala Insurance', 'Awash Insurance', 'Ethiopian Insurance Corp.']) : null,
      insurance_expiry: expiry(), inspection_expiry: expiry(), permit_no: rnd() < 0.7 ? `TP-${Math.floor(1000 + rnd() * 8999)}` : null, permit_expiry: expiry(),
      usual_area: pick(areas), usual_route: pick(['Posta – Fiigaa', 'Magaalaa keessa', 'Buufata – Wanjii', 'Adaamaa – Mojoo', null])
    };
    try {
      const v = await CV.createVehicle(ctx, pick(staff), body, '127.0.0.1');
      made++;
      if (rnd() < 0.4 && d < addDays(TODAY, -2)) { clockNow = new Date(clockNow.getTime() + 86400_000); await CV.setVehicleStatus(ctx, admin, v.id, 'verified', null, '127.0.0.1'); }
    } catch (e) { console.warn('vehicle profile skipped:', e.message); }
  }
  console.log(`  vehicle profiles: ${made}`);
}

// ---------------------------------------------------------------- analysis
clockNow = REAL_NOW;
for (let k = 6; k >= 1; k--) { clockNow = new Date(REAL_NOW.getTime() - k * 86400000); await runAnalysis(ctx); }
clockNow = REAL_NOW;
const raised = await runAnalysis(ctx);
// acknowledge older alerts so the open list reflects current issues
await db.run('UPDATE alerts SET ack_by = ?, ack_at = ? WHERE created_at < ?', admin.id, REAL_NOW.toISOString(), addDays(TODAY, -7));
await db.run("INSERT INTO meta(key, value) VALUES ('last_analysis_at', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", REAL_NOW.toISOString());

const counts = await db.one(`SELECT (SELECT COUNT(*) FROM vehicles) v, (SELECT COUNT(*) FROM transactions) t, (SELECT COUNT(*) FROM inspections) i,
  (SELECT COUNT(*) FROM alerts) a, (SELECT COUNT(*) FROM audit_log) l`);
console.log('\nDemo data loaded.');
console.log(`  vehicles ${counts.v} · transactions ${counts.t} · inspections ${counts.i} · alerts ${counts.a} (${raised.length} new now) · audit entries ${counts.l}`);
console.log(`\nDemo accounts (password for all: ${DEMO_PW}):`);
for (const [u, n, r] of users) console.log(`  ${u.padEnd(12)} ${r.padEnd(16)} ${n}`);
await db.close();
