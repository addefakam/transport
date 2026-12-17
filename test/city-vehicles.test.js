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
