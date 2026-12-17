import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';

const JPEG = `data:image/jpeg;base64,${Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex').toString('base64')}`;

export const profile = (o = {}) => ({
  plate: '3-55555 OR', plate_region: 'OR', chassis_no: 'JTF-SX23P0-12345', engine_no: '2KD-778899',
  vehicle_type: 'minibus_taxi', make: 'Toyota', model: 'Hiace', year: 2015, colour: 'Adii', seats: 12, load_kg: null, fuel: 'diesel',
  owner_name: 'Tolaa Gammadaa', owner_phone: '0911 445566', owner_national_id: 'OR-1234567', owner_area: 'Boolee', owner_kebele: '05',
  drivers: [{ name: 'Abdii Kebede', phone: '0922 112233', license_no: 'DL-9988', license_grade: 'public_1', license_expiry: '2027-03-01' }],
  insurance_company: 'Oromia Insurance', insurance_expiry: '2027-01-15', inspection_expiry: '2027-02-01', permit_no: 'TP-551', permit_expiry: '2027-05-01',
  usual_area: 'Boolee', usual_route: 'Posta – Fiigaa', condition: 'good', notes: 'Galmee jalqabaa', ...o
});

describe('city vehicle profiles — register', () => {
  let t; let sv; let sv2;
  before(async () => {
    t = await fixture({ start: '2026-12-01T07:00:00Z' });
    t.ids.sv = await t.mkUser('sv1', 'surveyor', 'Qorataa Tokko');
    t.ids.sv2 = await t.mkUser('sv2', 'surveyor', 'Qorataa Lama');
    await t.ctx.db.run("UPDATE settings SET value = '1440' WHERE key = 'session_idle_minutes'");
    sv = await t.as('sv1'); sv2 = await t.as('sv2');
  });
  after(async () => t.close());

  let first;
  test('surveyor registers a full profile', async () => {
    const r = await sv.post('/api/city-vehicles', profile());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    first = r.body;
    assert.match(r.body.ref, /^CV-\d{5}$/);
    assert.equal(r.body.plate, '3-55555 OR');
    assert.equal(r.body.make, 'Toyota');
    assert.equal(r.body.drivers.length, 1);
    assert.equal(r.body.drivers[0].license_grade, 'public_1');
    assert.equal(r.body.registered_by_name, 'Qorataa Tokko');
    assert.equal(r.body.revisions.length, 1);
    assert.equal(r.body.status, 'submitted');
    assert.equal(r.body.can_edit, true);
    const a = (await t.admin.get('/api/admin/audit?action=city_vehicle.create')).body.rows;
    assert.equal(a.length, 1);
  });

  test('station link is automatic', async () => {
    assert.equal(first.station_vehicle, null);
    const r = await sv.post('/api/city-vehicles', profile({ plate: '3-12345 OR', chassis_no: null, engine_no: null }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.station_vehicle.plate, '3-12345 OR');
    assert.equal(r.body.station_vehicle.route_code, 'ADA-01');
  });

  test('duplicate plate, chassis or engine is blocked', async () => {
    let r = await sv2.post('/api/city-vehicles', profile({ plate: '3 55555or', chassis_no: null, engine_no: null }));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DUPLICATE_VEHICLE');
    assert.equal(r.body.error.duplicates[0].ref, first.ref);
    r = await sv2.post('/api/city-vehicles', profile({ plate: '3-60001 OR', chassis_no: 'jtf sx23p0 12345', engine_no: null }));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DUPLICATE_VEHICLE');
    r = await sv2.post('/api/city-vehicles', profile({ plate: '3-60002 OR', chassis_no: null, engine_no: '2kd 778899' }));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DUPLICATE_VEHICLE');
  });

  test('archived profile frees its plate', async () => {
    const c = await sv.post('/api/city-vehicles', profile({ plate: '3-70000 OR', chassis_no: null, engine_no: null }));
    assert.equal((await t.admin.post(`/api/city-vehicles/${c.body.id}/status`, { status: 'archived' })).status, 400, 'archive needs a note');
    const a = await t.admin.post(`/api/city-vehicles/${c.body.id}/status`, { status: 'archived', note: 'Dogoggora' });
    assert.equal(a.status, 200);
    assert.equal(a.body.status, 'archived');
    const r = await sv.post('/api/city-vehicles', profile({ plate: '3-70000 OR', chassis_no: null, engine_no: null }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
  });

  test('edit without identity change passes; edit keeps a diff revision', async () => {
    const r = await sv.put(`/api/city-vehicles/${first.id}`, profile({ colour: 'Cuquliisa', version: first.version }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.colour, 'Cuquliisa');
    assert.equal(r.body.revisions.length, 2);
    assert.deepEqual(r.body.revisions[0].changes.colour, { from: 'Adii', to: 'Cuquliisa' });
    first = r.body;
  });

  test('stale version rejected', async () => {
    const r = await sv.put(`/api/city-vehicles/${first.id}`, profile({ colour: 'Diimaa', version: first.version - 1 }));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'STALE_VERSION');
  });

  test('other surveyor cannot read', async () => {
    const r = await sv2.get(`/api/city-vehicles/${first.id}`);
    assert.equal(r.status, 404);
    assert.equal((await sv2.put(`/api/city-vehicles/${first.id}`, profile({ colour: 'X' }))).status, 404);
  });

  test('validation', async () => {
    const bad = async (o, field) => {
      const r = await sv.post('/api/city-vehicles', profile({ plate: '3-80000 OR', chassis_no: null, engine_no: null, ...o }));
      assert.equal(r.status, 400, JSON.stringify(o));
      assert.equal(r.body.error.field, field, JSON.stringify(r.body));
    };
    await bad({ year: 2030 }, 'year');
    await bad({ year: 1949 }, 'year');
    await bad({ drivers: Array.from({ length: 11 }, (_, i) => ({ name: `Kona ${i}` })) }, 'drivers');
    await bad({ drivers: [{ phone: '0911' }] }, 'drivers');
    await bad({ fuel: 'coal' }, 'fuel');
    await bad({ vehicle_type: 'rocket' }, 'vehicle_type');
    await bad({ owner_name: '' }, 'owner_name');
    await bad({ owner_area: '' }, 'owner_area');
    await bad({ insurance_expiry: '15/01/2027' }, 'insurance_expiry');
    await bad({ plate: '' }, 'plate');
  });

  test('photos stored and served', async () => {
    const r = await sv.post('/api/city-vehicles', profile({ plate: '3-90000 OR', chassis_no: null, engine_no: null, photo_front: JPEG }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.photos, { front: true, side: false });
    const p = await sv.get(`/api/city-vehicles/${r.body.id}/photo/front`, { raw: true });
    assert.equal(p.status, 200);
    assert.equal(p.headers.get('content-type'), 'image/jpeg');
    assert.equal((await sv.get(`/api/city-vehicles/${r.body.id}/photo/side`, { raw: true })).status, 404);
    // editing without photo fields keeps the photo; null removes it
    const e1 = await sv.put(`/api/city-vehicles/${r.body.id}`, profile({ plate: '3-90000 OR', chassis_no: null, engine_no: null, colour: 'Magaala' }));
    assert.deepEqual(e1.body.photos, { front: true, side: false });
    const e2 = await sv.put(`/api/city-vehicles/${r.body.id}`, profile({ plate: '3-90000 OR', chassis_no: null, engine_no: null, colour: 'Magaala', photo_front: null }));
    assert.deepEqual(e2.body.photos, { front: false, side: false });
    const b = await sv.post('/api/city-vehicles', profile({ plate: '3-90001 OR', chassis_no: null, engine_no: null, photo_side: 'data:image/jpeg;base64,AAAA' }));
    assert.equal(b.status, 400);
    assert.equal(b.body.error.code, 'INVALID_PHOTO');
  });

  test('author edit window', async () => {
    t.advance(49 * 3600_000);
    sv = await t.as('sv1'); t.admin = await t.as('admin'); t.off1 = await t.as('off1'); // sessions expire after 12 h
    const r = await sv.put(`/api/city-vehicles/${first.id}`, profile({ colour: 'Keelloo' }));
    assert.equal(r.status, 403);
    const a = await t.admin.put(`/api/city-vehicles/${first.id}`, profile({ colour: 'Keelloo' }));
    assert.equal(a.status, 200, JSON.stringify(a.body));
  });

  test('cannot delete', async () => {
    await assert.rejects(t.ctx.db.run('DELETE FROM city_vehicles'), /CITY_VEHICLE_HISTORY_PRESERVED/);
    await assert.rejects(t.ctx.db.run('DELETE FROM city_vehicle_revisions'), /CITY_VEHICLE_HISTORY_PRESERVED/);
  });

  test('payment_officer forbidden', async () => {
    assert.equal((await t.off1.post('/api/city-vehicles', profile({ plate: '3-91111 OR' }))).status, 403);
  });
});

describe('city vehicle profiles — records, alerts, stats, export', () => {
  let t; let sv; let sv2;
  const P = (plate, o = {}) => profile({ plate, chassis_no: null, engine_no: null, ...o });
  before(async () => {
    t = await fixture({ start: '2026-12-01T07:00:00Z' });
    t.ids.sv = await t.mkUser('sv1', 'surveyor', 'Qorataa Tokko');
    t.ids.sv2 = await t.mkUser('sv2', 'surveyor', 'Qorataa Lama');
    sv = await t.as('sv1'); sv2 = await t.as('sv2');
    const mk = async (c, plate, o) => { const r = await c.post('/api/city-vehicles', P(plate, o)); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };
    // today = 2026-12-01
    await mk(sv, '3-10001 OR', { insurance_expiry: '2026-11-20', inspection_expiry: '2027-06-01', permit_expiry: null, year: 2010, fuel: 'diesel', drivers: [] });
    await mk(sv, '3-10002 OR', { insurance_expiry: '2026-12-20', inspection_expiry: null, permit_expiry: null, year: 2022, fuel: 'petrol', vehicle_type: 'bajaj', make: 'Bajaj', model: 'RE', drivers: [] });
    await mk(sv, '3-10003 OR', { insurance_expiry: '2027-06-01', inspection_expiry: '2027-06-01', permit_expiry: '2027-06-01', year: null, fuel: null, owner_area: 'Lugo', drivers: [{ name: 'Kona Alaa', license_expiry: '2026-11-30' }] });
    await mk(sv2, '3-12345 OR', { insurance_expiry: null, inspection_expiry: null, permit_expiry: null, year: 2018, drivers: [] });
    const arch = await mk(sv2, '3-10009 OR', { insurance_expiry: '2020-01-01' });
    await t.admin.post(`/api/city-vehicles/${arch.id}/status`, { status: 'archived', note: 'Dogoggora' });
  });
  after(async () => t.close());

  test('list with search and type filter', async () => {
    let r = await t.admin.get('/api/city-vehicles');
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 4, 'archived excluded');
    assert.match(r.body.rows[0].ref, /^CV-\d{5}$/);
    r = await t.admin.get('/api/city-vehicles?q=10002');
    assert.deepEqual(r.body.rows.map((x) => x.plate), ['3-10002 OR']);
    r = await t.admin.get('/api/city-vehicles?type=bajaj');
    assert.equal(r.body.total, 1);
    r = await t.admin.get('/api/city-vehicles?q=bajaj');
    assert.equal(r.body.total, 1, 'search by make');
    r = await t.admin.get('/api/city-vehicles?status=archived');
    assert.equal(r.body.total, 1);
    r = await t.admin.get('/api/city-vehicles?doc=expired');
    assert.deepEqual(r.body.rows.map((x) => x.plate).sort(), ['3-10001 OR', '3-10003 OR']);
  });

  test('surveyor list shows only own profiles', async () => {
    const r = await sv2.get('/api/city-vehicles');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.rows.map((x) => x.plate), ['3-12345 OR']);
  });

  test('document alerts: expired, due within 30 days, unknown skipped', async () => {
    const r = await t.admin.get('/api/city-vehicles/alerts');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const key = (x) => `${x.plate}:${x.doc}`;
    const rows = Object.fromEntries(r.body.rows.map((x) => [key(x), x]));
    assert.equal(rows['3-10001 OR:insurance'].days_left, -11);
    assert.equal(rows['3-10002 OR:insurance'].days_left, 19);
    assert.equal(rows['3-10003 OR:driver_license'].days_left, -1);
    assert.equal(rows['3-10003 OR:insurance'], undefined, 'far expiry is not an alert');
    assert.ok(!r.body.rows.some((x) => x.plate === '3-12345 OR'), 'missing dates are not alerts');
    assert.ok(!r.body.rows.some((x) => x.plate === '3-10009 OR'), 'archived excluded');
    assert.equal(r.body.expired, 2);
    assert.equal(r.body.due, 1);
    assert.equal(r.body.rows[0].days_left, -11, 'most overdue first');
  });

  test('stats', async () => {
    const r = await t.admin.get('/api/city-vehicles/stats');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.totals.vehicles, 4);
    assert.equal(r.body.totals.at_station, 1);
    assert.equal(r.body.totals.with_expired_docs, 2);
    assert.equal(r.body.totals.expired_rate, 0.5);
    const age = Object.fromEntries(r.body.by_age.map((x) => [x.band, x.n]));
    assert.equal(age['16-20'], 1); // 2010
    assert.equal(age['0-5'], 1); // 2022
    assert.equal(age['6-10'], 1); // 2018
    assert.equal(age.unknown, 1);
    assert.deepEqual(r.body.docs.insurance, { ok: 1, due: 1, expired: 1, unknown: 1 });
    assert.deepEqual(r.body.docs.permit, { ok: 1, due: 0, expired: 0, unknown: 3 });
    assert.equal(r.body.by_type.find((x) => x.k === 'bajaj').n, 1);
    assert.equal(r.body.by_area.find((x) => x.k === 'Lugo').n, 1);
    assert.equal(r.body.by_fuel.find((x) => x.k === null)?.n, 1);
    assert.equal(r.body.progress.at(-1).cumulative, 4);
    assert.equal((await sv.get('/api/city-vehicles/stats')).status, 403);
  });

  test('CSV export', async () => {
    const res = await t.admin.get('/api/city-vehicles/export.csv', { raw: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /^\uFEFF?ref,plate,/);
    assert.equal(text.trim().split('\r\n').length, 5);
    assert.match(text, /Kona Alaa/);
    assert.equal((await sv.get('/api/city-vehicles/export.csv', { raw: true })).status, 403);
    const a = (await t.admin.get('/api/admin/audit?action=city_vehicle.export')).body.rows;
    assert.equal(a.length, 1);
  });

  test('meta lists choices', async () => {
    const r = await sv.get('/api/city-vehicles/meta');
    assert.equal(r.status, 200);
    assert.ok(r.body.VEHICLE_TYPES.includes('bajaj'));
    assert.deepEqual(r.body.FUELS, ['petrol', 'diesel', 'electric', 'hybrid', 'other']);
    assert.ok(Array.isArray(r.body.areas));
  });

  test('restore is refused while another live profile holds the plate', async () => {
    const r = (await t.admin.get('/api/city-vehicles?status=archived')).body.rows[0];
    await sv.post('/api/city-vehicles', P('3-10009 OR'));
    const x = await t.admin.post(`/api/city-vehicles/${r.id}/status`, { status: 'submitted' });
    assert.equal(x.status, 409);
    assert.equal(x.body.error.code, 'DUPLICATE_VEHICLE');
  });

  test('full backup includes vehicle profiles and surveys', async () => {
    const res = await t.sys.post('/api/admin/backups/export', {}, { raw: true });
    const zlib = await import('node:zlib');
    const data = JSON.parse(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString());
    for (const k of ['transport_surveys', 'survey_revisions', 'city_vehicles', 'city_vehicle_revisions', 'city_vehicle_photos']) assert.ok(Array.isArray(data.tables[k]), k);
    assert.equal(data.tables.city_vehicles.length, 6);
  });
});

describe('city vehicle profiles — survey link', () => {
  let t; let sv; let sv2; let survey;
  before(async () => {
    t = await fixture({ start: '2026-12-01T07:00:00Z' });
    t.ids.sv = await t.mkUser('sv1', 'surveyor', 'Qorataa Tokko');
    t.ids.sv2 = await t.mkUser('sv2', 'surveyor', 'Qorataa Lama');
    sv = await t.as('sv1'); sv2 = await t.as('sv2');
    const s = await sv.post('/api/surveys', { provider_name: 'Tolaa Gammadaa', provider_type: 'minibus_taxi', area: 'Boolee', vehicles_total: 2, plates: '3-40001 OR, 3-40002 OR' });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    survey = s.body;
  });
  after(async () => t.close());

  test('profile links to a survey record; survey detail lists linked profiles', async () => {
    const a = await sv2.post('/api/city-vehicles', profile({ plate: '3-40001 OR', chassis_no: null, engine_no: null }));
    assert.equal(a.status, 201);
    const b = await sv2.post('/api/city-vehicles', profile({ plate: '3-49999 OR', chassis_no: null, engine_no: null, survey_id: survey.id }));
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(b.body.survey.ref, survey.ref);
    assert.equal(b.body.survey.provider_name, 'Tolaa Gammadaa');
    const s = await t.admin.get(`/api/surveys/${survey.id}`);
    assert.deepEqual(s.body.city_vehicles.map((v) => v.plate).sort(), ['3-40001 OR', '3-49999 OR'], 'by plate and by survey_id');
    assert.match(s.body.city_vehicles[0].ref, /^CV-/);
  });

  test('bad survey_id rejected', async () => {
    const r = await sv.post('/api/city-vehicles', profile({ plate: '3-48888 OR', chassis_no: null, engine_no: null, survey_id: 99999 }));
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'INVALID_SURVEY');
    assert.equal(r.body.error.field, 'survey_id');
  });

  test('plate lookup returns only public fields, any author', async () => {
    const r = await sv.get('/api/city-vehicles/lookup?q=4000');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((x) => x.plate), ['3-40001 OR']);
    assert.deepEqual(Object.keys(r.body[0]).sort(), ['id', 'make', 'model', 'plate', 'vehicle_type']);
    assert.deepEqual((await sv.get('/api/city-vehicles/lookup?q=')).body, []);
    assert.equal((await t.off1.get('/api/city-vehicles/lookup?q=4000')).status, 403);
  });
});
