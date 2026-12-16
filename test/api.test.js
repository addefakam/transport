import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, PW } from './helpers.js';
import zlib from 'node:zlib';
import { verifyAudit } from '../src/audit.js';

describe('authentication & security', () => {
  let t;
  before(async () => { t = await fixture(); });
  after(async () => t.close());

  test('rejects bad credentials and locks the account after repeated failures', async () => {
    await t.mkUser('victim', 'payment_officer');
    const c = t.client();
    for (let i = 0; i < 5; i++) assert.equal((await c.login('victim', 'wrong-pass1')).status, 401);
    const r = await c.login('victim', PW);
    assert.equal(r.status, 423);
    assert.equal(r.body.error.code, 'ACCOUNT_LOCKED');
    t.advance(16 * 60_000);
    assert.equal((await c.login('victim', PW)).status, 200);
  });

  test('unauthenticated API requests are refused', async () => {
    const r = await t.client().get('/api/vehicles');
    assert.equal(r.status, 401);
  });

  test('state-changing requests without the anti-CSRF header are refused', async () => {
    const res = await fetch(t.base + '/api/exits', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: t.off1.cookie }, body: '{"plate":"3-12345 OR"}' });
    assert.equal(res.status, 403);
  });

  test('session cookie is HttpOnly + SameSite=Strict and security headers are set', async () => {
    const res = await t.client().login('admin', PW);
    assert.equal(res.status, 200);
    const raw = await fetch(t.base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ username: 'admin', password: PW }) });
    const sc = raw.headers.get('set-cookie');
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Strict/);
    assert.match(raw.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(raw.headers.get('x-frame-options'), 'DENY');
  });

  test('users flagged must_change_password are restricted until they change it', async () => {
    await t.mkUser('newbie', 'payment_officer', 'Newbie', true);
    const c = await t.as('newbie');
    assert.equal((await c.get('/api/transactions')).body.error.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal((await c.post('/api/auth/change-password', { current_password: PW, new_password: 'short' })).status, 400);
    assert.equal((await c.post('/api/auth/change-password', { current_password: PW, new_password: 'NewPassw0rd' })).status, 200);
    assert.equal((await c.get('/api/transactions')).status, 200);
  });

  test('logout revokes the session', async () => {
    const c = await t.as('insp');
    assert.equal((await c.post('/api/auth/logout')).status, 200);
    assert.equal((await c.get('/api/auth/me')).status, 401);
  });
});

describe('role-based access control', () => {
  let t;
  before(async () => { t = await fixture(); });
  after(async () => t.close());

  const matrix = [
    ['off1', 'GET', '/api/dashboard', 403], ['insp', 'GET', '/api/dashboard', 403], ['sys', 'GET', '/api/dashboard', 403], ['admin', 'GET', '/api/dashboard', 200],
    ['off1', 'POST', '/api/vehicles', 403], ['insp', 'POST', '/api/vehicles', 403],
    ['admin', 'POST', '/api/exits', 403], ['insp', 'POST', '/api/exits', 403], ['sys', 'POST', '/api/exits', 403],
    ['off1', 'GET', '/api/admin/users', 403], ['admin', 'POST', '/api/admin/users', 403], ['admin', 'PUT', '/api/admin/settings', 403],
    ['off1', 'GET', '/api/analytics', 403], ['off1', 'GET', '/api/reports', 403], ['insp', 'GET', '/api/alerts', 403],
    ['off1', 'POST', '/api/inspections', 403], ['off1', 'POST', '/api/adjustments/1/decision', 403],
    ['off1', 'GET', '/api/admin/audit', 403], ['sys', 'GET', '/api/admin/audit', 200], ['admin', 'GET', '/api/admin/audit', 200],
    ['sys', 'GET', '/api/admin/backups', 200], ['admin', 'GET', '/api/admin/backups', 403]
  ];
  for (const [who, method, url, expected] of matrix) {
    test(`${who} ${method} ${url} → ${expected}`, async () => {
      const c = t[who === 'sys' ? 'sys' : who];
      const r = method === 'GET' ? await c.get(url) : method === 'PUT' ? await c.put(url, {}) : await c.post(url, {});
      assert.equal(r.status, expected, JSON.stringify(r.body).slice(0, 200));
    });
  }
});

describe('vehicle registration & approval-gated changes', () => {
  let t;
  before(async () => { t = await fixture(); });
  after(async () => t.close());

  test('registers vehicles with normalised plates and rejects duplicates', async () => {
    const dup = await t.admin.post('/api/vehicles', { plate: '3 12345-or', owner_name: 'X', driver_name: 'Y', vehicle_type: 'minibus', route_id: t.routes[0].id });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'PLATE_EXISTS');
    const lookup = await t.off1.get('/api/vehicles/lookup?plate=312345or');
    assert.equal(lookup.body.found, true);
    assert.equal(lookup.body.vehicle.plate, '3-12345 OR');
  });

  test('route or status cannot be changed directly', async () => {
    const v = t.vehicles[0];
    const r = await t.admin.patch(`/api/vehicles/${v.id}`, { route_id: t.routes[1].id });
    assert.equal(r.body.error.code, 'APPROVAL_REQUIRED');
    const s = await t.admin.patch(`/api/vehicles/${v.id}`, { status: 'suspended' });
    assert.equal(s.body.error.code, 'APPROVAL_REQUIRED');
    // Even a direct DB write is blocked by the integrity trigger.
    await assert.rejects(t.ctx.db.run('UPDATE vehicles SET status = ? WHERE id = ?', 'suspended', v.id), /VEHICLE_CHANGE_REQUIRES_APPROVAL/);
    await assert.rejects(t.ctx.db.run('DELETE FROM vehicles WHERE id = ?', v.id), /VEHICLE_HISTORY_PRESERVED/);
  });

  test('details update is logged in the vehicle history', async () => {
    const v = t.vehicles[0];
    const r = await t.admin.patch(`/api/vehicles/${v.id}`, { driver_name: 'Haaraa Konkolaachisaa' });
    assert.equal(r.body.driver_name, 'Haaraa Konkolaachisaa');
    const h = await t.admin.get(`/api/vehicles/${v.id}`);
    assert.ok(h.body.events.some((e) => e.event_type === 'details_updated'));
  });

  test('route change applies only after administrator approval', async () => {
    const v = t.vehicles[1];
    const req = await t.admin.post(`/api/vehicles/${v.id}/change-requests`, { type: 'route_change', new_route_id: t.routes[1].id, reason: 'Gaaffii abbaa konkolaataa' });
    assert.equal(req.status, 201);
    const second = await t.admin.post(`/api/vehicles/${v.id}/change-requests`, { type: 'suspend_service', reason: 'test again' });
    assert.equal(second.body.error.code, 'PENDING_REQUEST');
    let cur = await t.admin.get(`/api/vehicles/${v.id}`);
    assert.equal(cur.body.vehicle.route_id, t.routes[0].id);
    const dec = await t.admin.post(`/api/change-requests/${req.body.id}/decision`, { approve: true, note: 'OK' });
    assert.equal(dec.body.state, 'approved');
    cur = await t.admin.get(`/api/vehicles/${v.id}`);
    assert.equal(cur.body.vehicle.route_id, t.routes[1].id);
    assert.ok(cur.body.events.some((e) => e.event_type === 'change_approved'));
    const again = await t.admin.post(`/api/change-requests/${req.body.id}/decision`, { approve: true });
    assert.equal(again.body.error.code, 'ALREADY_DECIDED');
  });

  test('rejected request leaves the vehicle unchanged', async () => {
    const v = t.vehicles[2];
    const req = await t.admin.post(`/api/vehicles/${v.id}/change-requests`, { type: 'suspend_service', reason: 'Suphaa' });
    await t.admin.post(`/api/change-requests/${req.body.id}/decision`, { approve: false, note: 'Hin hayyamamu' });
    const cur = await t.admin.get(`/api/vehicles/${v.id}`);
    assert.equal(cur.body.vehicle.status, 'active');
  });
});

describe('APPROVE EXIT — payment & exit transaction', () => {
  let t;
  before(async () => { t = await fixture(); });
  after(async () => t.close());

  test('one call by the payment officer completes payment + exit and returns a receipt', async () => {
    const r = await t.off1.post('/api/exits', { plate: '3-12345 or' });
    assert.equal(r.status, 201);
    const tx = r.body.transaction;
    assert.match(tx.tx_no, /^EX-20260610-00001$/);
    assert.equal(tx.amount, 50);
    assert.equal(tx.status, 'completed');
    assert.equal(tx.officer_name, 'Caaltuu Kaffaltii');
    assert.equal(tx.plate, '3-12345 OR');
    assert.ok(tx.receipt_hash && tx.created_at);
  });

  test('unregistered vehicle is blocked, logged and alerted', async () => {
    const r = await t.off1.post('/api/exits', { plate: '9-99999 AA' });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'VEHICLE_NOT_REGISTERED');
    const a = await t.admin.get('/api/alerts');
    assert.ok(a.body.rows.some((x) => x.type === 'unregistered_vehicle'));
    assert.equal((await t.ctx.db.one("SELECT COUNT(*) n FROM exit_attempts WHERE reason='unregistered'")).n, 1);
  });

  test('invalid plate is rejected', async () => {
    const r = await t.off1.post('/api/exits', { plate: '!' });
    assert.equal(r.body.error.code, 'INVALID_PLATE');
  });

  test('duplicate exit within the cool-down window is blocked and alerted', async () => {
    const r = await t.off2.post('/api/exits', { plate: '312345OR' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'DUPLICATE_EXIT');
    const a = await t.admin.get('/api/alerts');
    assert.ok(a.body.rows.some((x) => x.type === 'duplicate_transaction'));
    t.advance(25 * 60_000);
    const ok = await t.off2.post('/api/exits', { plate: '312345OR' });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.transaction.tx_no, 'EX-20260610-00002');
  });

  test('same idempotency key (double-click / retry) returns the original transaction', async () => {
    const a = await t.off1.post('/api/exits', { plate: '3-22222 OR', idempotency_key: 'k-1' });
    const b = await t.off1.post('/api/exits', { plate: '3-22222 OR', idempotency_key: 'k-1' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.body.replayed, true);
    assert.equal(a.body.transaction.id, b.body.transaction.id);
    assert.equal((await t.ctx.db.one('SELECT COUNT(*) n FROM transactions WHERE plate = ?', '3-22222 OR')).n, 1);
  });

  test('concurrent double submission produces exactly one transaction', async () => {
    t.advance(60 * 60_000);
    const rs = await Promise.all([t.off1.post('/api/exits', { plate: '3-33333 OR' }), t.off2.post('/api/exits', { plate: '3-33333 OR' })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
  });

  test('suspended vehicle cannot exit', async () => {
    const v = t.vehicles[1];
    const req = await t.admin.post(`/api/vehicles/${v.id}/change-requests`, { type: 'suspend_service', reason: 'Sakatta\'iinsa teknikaa' });
    await t.admin.post(`/api/change-requests/${req.body.id}/decision`, { approve: true });
    t.advance(60 * 60_000);
    const r = await t.off1.post('/api/exits', { plate: '3-22222 OR' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'VEHICLE_NOT_ACTIVE');
  });

  test('officers see only their own transactions; admin sees all', async () => {
    const mine = await t.off1.get('/api/transactions');
    assert.ok(mine.body.rows.every((x) => x.officer_name === 'Caaltuu Kaffaltii'));
    const all = await t.admin.get('/api/transactions');
    assert.ok(all.body.rows.length > mine.body.rows.length);
    const other = all.body.rows.find((x) => x.officer_name !== 'Caaltuu Kaffaltii');
    assert.equal((await t.off1.get(`/api/transactions/${other.id}`)).status, 403);
  });

  test('completed transactions cannot be deleted or altered directly', async () => {
    const { id } = await t.ctx.db.one('SELECT id FROM transactions LIMIT 1');
    await assert.rejects(t.ctx.db.run('DELETE FROM transactions WHERE id = ?', id), /TX_IMMUTABLE/);
    await assert.rejects(t.ctx.db.run('UPDATE transactions SET amount = 1 WHERE id = ?', id), /TX_IMMUTABLE/);
    await assert.rejects(t.ctx.db.run("UPDATE transactions SET status = 'voided' WHERE id = ?", id), /TX_IMMUTABLE/);
    await assert.rejects(t.ctx.db.exec('TRUNCATE transactions CASCADE'), /TX_IMMUTABLE/);
  });

  test('gate entry is recorded; unregistered entry is flagged', async () => {
    assert.equal((await t.off1.post('/api/entries', { plate: '3-12345 OR' })).body.registered, true);
    assert.equal((await t.off1.post('/api/entries', { plate: 'AB-00001' })).body.registered, false);
  });
});

describe('void / correction workflow', () => {
  let t; let txId;
  before(async () => {
    t = await fixture();
    txId = (await t.off1.post('/api/exits', { plate: '3-12345 OR' })).body.transaction.id;
  });
  after(async () => t.close());

  test('officer cannot request adjustments for another officer\'s transaction', async () => {
    const r = await t.off2.post(`/api/transactions/${txId}/adjustments`, { type: 'void', reason: 'Dogoggora galmee' });
    assert.equal(r.status, 403);
  });

  test('officer requests a correction → admin approves → effective amount changes, original kept', async () => {
    const r = await t.off1.post(`/api/transactions/${txId}/adjustments`, { type: 'correct', new_amount: 40, reason: 'Kaffaltii hir\'ifame' });
    assert.equal(r.status, 201);
    let tx = (await t.admin.get(`/api/transactions/${txId}`)).body;
    assert.equal(tx.effective_amount, 50);
    const d = await t.admin.post(`/api/adjustments/${r.body.id}/decision`, { approve: true, note: 'Mirkanaa\'e' });
    assert.equal(d.body.state, 'approved');
    tx = (await t.admin.get(`/api/transactions/${txId}`)).body;
    assert.equal(tx.amount, 50);
    assert.equal(tx.effective_amount, 40);
    assert.equal(tx.status, 'corrected');
    assert.equal(tx.adjustments.length, 1);
  });

  test('void request → admin approves → excluded from revenue; alerts raised', async () => {
    const r = await t.off1.post(`/api/transactions/${txId}/adjustments`, { type: 'void', reason: 'Konkolaataan hin baane' });
    await t.admin.post(`/api/adjustments/${r.body.id}/decision`, { approve: true });
    const tx = (await t.admin.get(`/api/transactions/${txId}`)).body;
    assert.equal(tx.status, 'voided');
    assert.equal(tx.effective_amount, 0);
    const alerts = (await t.admin.get('/api/alerts')).body.rows.map((a) => a.type);
    assert.ok(alerts.includes('adjustment_requested'));
    assert.ok(alerts.includes('adjustment_applied'));
    const again = await t.off1.post(`/api/transactions/${txId}/adjustments`, { type: 'void', reason: 'again again' });
    assert.equal(again.body.error.code, 'TX_VOIDED');
  });

  test('every step is in the tamper-evident audit trail', async () => {
    const a = (await t.admin.get('/api/admin/audit?action=tx.adjustment')).body.rows.map((x) => x.action);
    assert.ok(a.includes('tx.adjustment.request') && a.includes('tx.adjustment.approve'));
    assert.equal((await verifyAudit(t.ctx.db)).valid, true);
    await assert.rejects(t.ctx.db.run('DELETE FROM audit_log'), /AUDIT_APPEND_ONLY/);
    await assert.rejects(t.ctx.db.run("UPDATE audit_log SET action='x'"), /AUDIT_APPEND_ONLY/);
    await assert.rejects(t.ctx.db.exec('TRUNCATE audit_log'), /AUDIT_APPEND_ONLY/);
  });
});

describe('field inspection & surprise audit', () => {
  let t;
  before(async () => { t = await fixture({ start: '2026-06-10T09:00:00Z' }); });
  after(async () => t.close());

  test('operating vehicle without a recorded exit + wrong route are flagged', async () => {
    const r = await t.insp.post('/api/inspections', {
      plate: '3-12345 OR', observed_status: 'operating', observed_route_id: t.routes[1].id,
      lat: 8.54, lng: 39.27, gps_accuracy: 12, location_text: 'Karaa Asallaa', notes: 'Imaltoota 12',
      photo: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    });
    assert.equal(r.status, 201);
    const codes = r.body.findings.map((f) => f.code).sort();
    assert.deepEqual(codes, ['exit_without_payment', 'route_violation']);
    assert.equal(r.body.kind, 'field');
    assert.ok(r.body.photo_file);
    const photo = await t.admin.get(`/api/inspections/${r.body.id}/photo`, { raw: true });
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await photo.arrayBuffer());
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    const alerts = (await t.admin.get('/api/alerts')).body.rows.map((a) => a.type);
    assert.ok(alerts.includes('route_violation') && alerts.includes('inspection_mismatch'));
  });

  test('vehicle that paid and is on its route → no discrepancy', async () => {
    await t.off1.post('/api/exits', { plate: '3-22222 OR' });
    const r = await t.insp.post('/api/inspections', { plate: '3-22222 OR', observed_status: 'operating', observed_route_id: t.routes[0].id });
    assert.equal(r.body.discrepancy_count, 0);
  });

  test('unregistered vehicle found in the field', async () => {
    const r = await t.insp.post('/api/inspections', { plate: 'XX-4444', observed_status: 'operating' });
    assert.deepEqual(r.body.findings.map((f) => f.code), ['unregistered']);
  });

  test('admin surprise inspection is recorded as "surprise"; stopped service flagged', async () => {
    const r = await t.admin.post('/api/inspections', { plate: '3-33333 OR', observed_status: 'not_operating', observed_driver: 'Nama Biraa' });
    assert.equal(r.body.kind, 'surprise');
    assert.deepEqual(r.body.findings.map((f) => f.code).sort(), ['driver_mismatch', 'service_stopped']);
  });

  test('rejects fake image payloads', async () => {
    const r = await t.insp.post('/api/inspections', { plate: '3-22222 OR', observed_status: 'parked', photo: 'data:image/png;base64,SGVsbG8gd29ybGQ=' });
    assert.equal(r.body.error.code, 'INVALID_PHOTO');
  });

  test('inspector sees only own inspections', async () => {
    const mine = (await t.insp.get('/api/inspections')).body.rows;
    assert.ok(mine.length >= 3 && mine.every((i) => i.inspector_name === 'Lammii Sakatta\'aa'));
  });
});

describe('dashboard, analytics, reports & alerts', () => {
  let t;
  before(async () => {
    t = await fixture({ start: '2026-06-01T06:00:00Z' });
    await t.ctx.db.run("UPDATE settings SET value = '1440' WHERE key = 'session_idle_minutes'");
    // 7 normal days: each vehicle exits 3 times/day.
    for (let d = 0; d < 7; d++) {
      t.setNow(`2026-06-0${d + 1}T05:00:00Z`);
      t.off1 = await t.as('off1'); t.off2 = await t.as('off2'); // sessions expire across simulated days
      for (let k = 0; k < 3; k++) {
        for (const p of ['3-12345 OR', '3-22222 OR', '3-33333 OR']) {
          const r = await (k % 2 ? t.off2 : t.off1).post('/api/exits', { plate: p });
          assert.equal(r.status, 201, JSON.stringify(r.body));
        }
        t.advance(2 * 3600_000);
      }
    }
    // Day 8: only one exit by 14:00 local → drop.
    t.setNow('2026-06-08T05:00:00Z');
    t.off1 = await t.as('off1');
    await t.off1.post('/api/exits', { plate: '3-12345 OR' });
    t.setNow('2026-06-08T11:00:00Z');
    t.admin = await t.as('admin');
  });
  after(async () => t.close());

  test('dashboard shows live figures computed from stored data', async () => {
    const d = (await t.admin.get('/api/dashboard')).body;
    assert.equal(d.today, '2026-06-08');
    assert.equal(d.vehicles.total, 3);
    assert.equal(d.vehicles.active, 3);
    assert.equal(d.movement.exits_today, 1);
    assert.equal(d.revenue.today, 50);
    assert.equal(d.revenue.expected_today, 50 * 4 * 2 + 35 * 3);
    assert.equal(d.trend.length, 30);
    assert.equal(d.officers_today.find((o) => o.full_name === 'Caaltuu Kaffaltii').exits, 1);
    assert.ok(d.by_route_today.length === 2);
  });

  test('analytics: totals, expected vs actual, routes, officers, comparisons', async () => {
    const a = (await t.admin.get('/api/analytics?from=2026-06-01&to=2026-06-07')).body;
    assert.equal(a.totals.exits, 63);
    assert.equal(a.totals.revenue, 7 * 3 * (50 + 50 + 35));
    assert.equal(a.totals.expected, 7 * (50 * 4 * 2 + 35 * 3));
    assert.equal(a.by_route.find((r) => r.code === 'ADA-01').exits, 42);
    assert.equal(a.officers.reduce((s, o) => s + o.exits, 0), 63);
    assert.equal(a.series.length, 7);
    assert.equal(a.series[1].change_pct, 0);
    assert.equal(a.hourly.length, 24);
  });

  test('analysis engine raises revenue-drop alert (time-of-day aware)', async () => {
    const r = (await t.admin.post('/api/analytics/run')).body.raised.map((x) => x.type);
    assert.ok(r.includes('revenue_drop'), JSON.stringify(r));
    // Running again does not duplicate.
    const again = (await t.admin.post('/api/analytics/run')).body.raised.filter((x) => x.dedup_key?.startsWith('revenue_drop:'));
    assert.equal(again.length, 0);
  });

  test('idle vehicle alert after threshold days without service', async () => {
    t.setNow('2026-06-11T09:00:00Z');
    t.admin = await t.as('admin');
    const r = (await t.admin.post('/api/analytics/run')).body.raised.map((x) => x.type);
    assert.ok(r.includes('vehicle_idle'));
  });

  test('reports: daily/weekly/monthly/yearly + CSV export', async () => {
    for (const p of ['daily', 'weekly', 'monthly', 'yearly']) {
      const r = await t.admin.get(`/api/reports?period=${p}&date=2026-06-03`);
      assert.equal(r.status, 200, p);
      assert.ok(r.body.totals.revenue > 0);
    }
    const daily = (await t.admin.get('/api/reports?period=daily&date=2026-06-03')).body;
    assert.equal(daily.totals.exits, 9);
    const csv = await t.admin.get('/api/reports/export.csv?period=weekly&date=2026-06-03', { raw: true });
    assert.equal(csv.status, 200);
    const text = await csv.text();
    assert.match(text, /ADA-01/);
    assert.equal((await t.admin.get('/api/reports?period=hourly')).status, 400);
  });

  test('alerts can be acknowledged', async () => {
    const list = (await t.admin.get('/api/alerts')).body.rows;
    const id = list[0].id;
    assert.equal((await t.admin.post(`/api/alerts/${id}/ack`)).body.ok, true);
    const open = (await t.admin.get('/api/alerts?status=open')).body.rows;
    assert.ok(!open.some((a) => a.id === id));
  });
});

describe('system administration', () => {
  let t;
  before(async () => { t = await fixture(); });
  after(async () => t.close());

  test('creates users with temporary passwords that must be changed', async () => {
    const r = await t.sys.post('/api/admin/users', { username: 'officer9', full_name: 'Officer Nine', role: 'payment_officer' });
    assert.equal(r.status, 201);
    assert.ok(r.body.temporary_password);
    assert.equal(r.body.user.must_change_password, true);
    const c = t.client();
    assert.equal((await c.login('officer9', r.body.temporary_password)).status, 200);
  });

  test('deactivating a user revokes their sessions', async () => {
    const off = await t.as('off2');
    await t.sys.patch(`/api/admin/users/${t.ids.off2}`, { active: false });
    assert.equal((await off.get('/api/auth/me')).status, 401);
  });

  test('cannot remove the last system administrator or lock yourself out', async () => {
    const r = await t.sys.patch(`/api/admin/users/${t.ids.sys}`, { active: false });
    assert.equal(r.status, 400);
  });

  test('settings are validated and applied', async () => {
    assert.equal((await t.sys.put('/api/admin/settings', { exit_cooldown_minutes: 99999 })).status, 400);
    assert.equal((await t.sys.put('/api/admin/settings', { unknown: 1 })).status, 400);
    const r = await t.sys.put('/api/admin/settings', { exit_cooldown_minutes: 5, station_name: 'Buufata Adaamaa' });
    assert.equal(r.body.settings.exit_cooldown_minutes, '5');
  });

  test('full data export downloads as gzip JSON and is logged', async () => {
    const res = await t.sys.post('/api/admin/backups/export', {}, { raw: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /export-.*\.json\.gz/);
    const data = JSON.parse(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString());
    assert.equal(data.format, 'station-export');
    assert.ok(Array.isArray(data.tables.transactions) && data.tables.vehicles.length > 0 && data.tables.audit_log.length > 0);
    assert.equal(data.tables.sessions, undefined);
    assert.ok(!data.tables.meta.some((m) => m.key === 'initial_admin_password'), 'starting admin password is never exported');
    assert.ok(await t.ctx.db.one("SELECT 1 FROM meta WHERE key = 'initial_admin_password'"), 'precondition: it exists in the database');
    const list = (await t.sys.get('/api/admin/backups')).body.rows;
    assert.equal(list.length, 1);
    assert.equal((await t.admin.post('/api/admin/backups/export', {}, { raw: true })).status, 403);
  });

  test('audit chain verifies', async () => {
    const v = (await t.sys.get('/api/admin/audit/verify')).body;
    assert.equal(v.valid, true);
    assert.ok(v.checked > 10);
  });
});

describe('officer activity alert & time-of-day expected revenue', () => {
  let t;
  before(async () => {
    t = await fixture({ start: '2026-07-01T05:00:00Z' });
    await t.ctx.db.run("UPDATE settings SET value = '1' WHERE key = 'exit_cooldown_minutes'");
    // Insert history directly: off1 averages 20 exits before noon for 14 days.
    const ins = { run: (...a) => t.ctx.db.run(`INSERT INTO transactions(tx_no,vehicle_id,plate,route_id,amount,effective_amount,officer_id,officer_name,created_at,local_date,local_hour,status,receipt_hash)
      VALUES (?,?,?,?,50,50,?,?,?,?,?,'completed','x')`, ...a) };
    let n = 0;
    for (let d = 1; d <= 14; d++) {
      const day = `2026-06-${String(16 + d - 1).padStart(2, '0')}`;
      for (let k = 0; k < 20; k++) await ins.run(`H-${n++}`, t.vehicles[0].id, t.vehicles[0].plate, t.routes[0].id, t.ids.off1, 'Caaltuu Kaffaltii', `${day}T0${5 + (k % 4)}:00:00Z`, day, 8 + (k % 4));
    }
    // Today 11:00 local (08:00Z): off1 has recorded only 2 exits.
    t.setNow('2026-07-01T04:30:00Z');
    t.off1 = await t.as('off1');
    await t.off1.post('/api/exits', { plate: '3-12345 OR' });
    await t.off1.post('/api/exits', { plate: '3-22222 OR' });
    t.setNow('2026-07-01T08:30:00Z');
    t.admin = await t.as('admin');
  });
  after(async () => t.close());

  test('officer recording far fewer transactions than usual raises an alert', async () => {
    const r = (await t.admin.post('/api/analytics/run')).body.raised.map((x) => x.type);
    assert.ok(r.includes('officer_low_activity'), JSON.stringify(r));
  });

  test('dashboard expected-so-far follows the historical hourly profile', async () => {
    const d = (await t.admin.get('/api/dashboard')).body;
    // all history happens before 12:00 local → by 11:59 nearly all of the day is expected
    assert.equal(d.hour, 11);
    assert.ok(d.revenue.expected_now > 0 && d.revenue.expected_now <= d.revenue.expected_today);
    assert.equal(d.revenue.day_share, 1);
  });
});

describe('serverless: live feed & cron', () => {
  let t;
  before(async () => { t = await fixture({ start: '2026-06-10T07:00:00Z' }); });
  after(async () => t.close());

  test('live feed delivers exits to admins and only own exits to officers', async () => {
    const a0 = (await t.admin.get('/api/live')).body.last_id;
    const o0 = (await t.off2.get('/api/live')).body.last_id;
    await t.off1.post('/api/exits', { plate: '3-12345 OR' });
    const a = (await t.admin.get(`/api/live?after=${a0}`)).body;
    assert.ok(a.events.some((e) => e.type === 'exit' && e.transaction.plate === '3-12345 OR'));
    assert.ok(a.last_id > a0);
    const o = (await t.off2.get(`/api/live?after=${o0}`)).body;
    assert.equal(o.events.length, 0);
    assert.ok(o.last_id > o0, 'cursor advances past invisible events');
    assert.equal((await t.client().get('/api/live')).status, 401);
  });

  test('cron endpoint requires the secret', async () => {
    const prev = process.env.CRON_SECRET;
    process.env.CRON_SECRET = 'test-secret-123';
    try {
      assert.equal((await t.client().get('/api/cron/daily')).status, 401);
      assert.equal((await t.client().get('/api/cron/daily', { headers: { authorization: 'Bearer nope' } })).status, 401);
      const r = await t.client().get('/api/cron/daily', { headers: { authorization: 'Bearer test-secret-123' } });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
    } finally {
      if (prev === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prev;
    }
  });
});

describe('transport provider survey', () => {
  let t;
  let sv; let sv2;
  const base = (o = {}) => ({
    provider_name: 'Waldaa Taaksii Abdii', provider_type: 'minibus_taxi', ownership: 'individual', association_name: 'Waldaa Geejjiba Adaamaa',
    license_no: 'LIC-001/26', contact_person: 'Abdii Tolaa', phone: '0911 223344', area: 'Boolee', locality: 'Ganda 05',
    lat: 8.54, lng: 39.27, gps_accuracy: 10, vehicles_total: 20, vehicles_operational: 16, seats_total: 240, avg_vehicle_age: 9,
    drivers: 22, staff_total: 30, staff_female: 6, routes_served: 'Posta – Fiigaa', days_per_week: 7, start_hour: 6, end_hour: 20,
    trips_per_vehicle_day: 8, avg_fare: 15, daily_passengers: 1800, has_license: true, license_expiry: '2027-06-30', has_insurance: true,
    plates: '3-12345 OR, 3-99999 OR', challenges: ['fuel_supply', 'road_condition'], satisfaction: 3, notes: 'Qorannoo jalqabaa', ...o
  });
  before(async () => {
    t = await fixture({ start: '2026-12-01T07:00:00Z' });
    t.ids.sv = await t.mkUser('sv1', 'surveyor', 'Qorataa Tokko');
    t.ids.sv2 = await t.mkUser('sv2', 'surveyor', 'Qorataa Lama');
    sv = await t.as('sv1'); sv2 = await t.as('sv2');
    await t.ctx.db.run("UPDATE settings SET value = '1440' WHERE key = 'session_idle_minutes'");
  });
  after(async () => t.close());

  test('surveyor records a provider; reference number, revision and audit are created', async () => {
    const r = await sv.post('/api/surveys', base());
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.ref, /^SV-\d{5}$/);
    assert.equal(r.body.surveyor_name, 'Qorataa Tokko');
    assert.deepEqual(r.body.plates, ['3-12345 OR', '3-99999 OR']);
    assert.deepEqual(r.body.station_vehicles.map((v) => v.plate), ['3-12345 OR'], 'matched against station register');
    assert.equal(r.body.revisions.length, 1);
    const a = (await t.admin.get('/api/admin/audit?action=survey.create')).body.rows;
    assert.equal(a.length, 1);
  });

  test('validation: required fields, enums, operational ≤ total', async () => {
    assert.equal((await sv.post('/api/surveys', base({ provider_name: '' }))).body.error.field, 'provider_name');
    assert.equal((await sv.post('/api/surveys', base({ provider_type: 'rocket' }))).body.error.field, 'provider_type');
    assert.equal((await sv.post('/api/surveys', base({ vehicles_operational: 30 }))).body.error.field, 'vehicles_operational');
    assert.equal((await sv.post('/api/surveys', base({ challenges: ['nope'] }))).body.error.field, 'challenges');
    assert.equal((await sv.post('/api/surveys', base({ satisfaction: 9 }))).body.error.field, 'satisfaction');
    // individually owned providers only
    for (const ownership of ['association', 'company', 'government']) {
      assert.equal((await sv.post('/api/surveys', base({ ownership }))).body.error.code, 'ONLY_INDIVIDUAL');
    }
  });

  test('possible duplicates (same licence / phone / name+area) need confirmation', async () => {
    const d = await sv2.post('/api/surveys', base({ provider_name: 'Kan biraa', license_no: 'lic 001-26', phone: '0900000000' }));
    assert.equal(d.status, 409);
    assert.equal(d.body.error.code, 'POSSIBLE_DUPLICATE');
    assert.equal(d.body.error.duplicates.length, 1);
    const p = await sv2.post('/api/surveys', base({ provider_name: 'Kan biraa', license_no: null, phone: '+251 911 223344' }));
    assert.equal(p.body.error.code, 'POSSIBLE_DUPLICATE', 'phone match');
    const ok = await sv2.post('/api/surveys', base({ provider_name: 'Kan biraa', license_no: 'lic 001-26', phone: '0900000000', confirm_duplicate: true }));
    assert.equal(ok.status, 201);
  });

  test('more providers of other types and areas', async () => {
    const r1 = await sv2.post('/api/surveys', base({ provider_name: 'Baajaajii Lammii', provider_type: 'bajaj', ownership: 'individual', association_name: null,
      license_no: null, phone: '0922 000111', area: 'Lugoo', vehicles_total: 1, vehicles_operational: 1, seats_total: 3, drivers: 1, staff_total: 1, staff_female: 0,
      has_license: false, has_insurance: false, plates: '', challenges: ['fuel_price'], satisfaction: 2, start_hour: 18, end_hour: 2, trips_per_vehicle_day: 20, avg_fare: 10, daily_passengers: 60 }));
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    const r2 = await t.admin.post('/api/surveys', base({ provider_name: 'Awtoobisii Magaalaa', provider_type: 'city_bus', ownership: 'individual', license_no: 'GOV-7',
      phone: null, area: 'Boolee', vehicles_total: 10, vehicles_operational: 9, seats_total: 600, challenges: [], satisfaction: 4, has_license: true, license_expiry: '2026-01-31' }));
    assert.equal(r2.status, 201, JSON.stringify(r2.body));
  });

  test('surveyors see only their own records; other roles are refused', async () => {
    const mine = (await sv.get('/api/surveys')).body;
    assert.equal(mine.total, 1);
    const all = (await t.admin.get('/api/surveys')).body;
    assert.equal(all.total, 4);
    const other = all.rows.find((r) => r.surveyor_name === 'Qorataa Lama');
    assert.equal((await sv.get(`/api/surveys/${other.id}`)).status, 403);
    assert.equal((await t.off1.get('/api/surveys')).status, 403);
    assert.equal((await t.off1.post('/api/surveys', base())).status, 403);
    assert.equal((await sv.get('/api/surveys/stats')).status, 403);
    assert.equal((await sv.get('/api/surveys/export.csv', { raw: true })).status, 403);
    assert.equal((await t.insp.get('/api/surveys')).status, 200, 'field inspectors can also survey');
    const q = (await t.admin.get('/api/surveys?q=baajaajii')).body;
    assert.equal(q.total, 1);
    assert.equal((await t.admin.get('/api/surveys?area=boolee&provider_type=city_bus')).body.total, 1);
  });

  test('surveyor edits own record within the edit window; history keeps the change', async () => {
    const id = (await sv.get('/api/surveys')).body.rows[0].id;
    const cur = (await sv.get(`/api/surveys/${id}`)).body;
    const r = await sv.put(`/api/surveys/${id}`, { ...base(), vehicles_operational: 18, version: cur.version });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.vehicles_operational, 18);
    assert.equal(r.body.version, 2);
    assert.deepEqual(r.body.revisions[0].changes.vehicles_operational, { from: 16, to: 18 });
    const stale = await sv.put(`/api/surveys/${id}`, { ...base(), vehicles_operational: 17, version: 1 });
    assert.equal(stale.body.error.code, 'STALE_VERSION');
    assert.equal((await sv.put(`/api/surveys/${id}`, { ...base(), vehicles_operational: 18 })).body.unchanged, true);
    t.advance(49 * 3600_000);
    sv = await t.as('sv1');
    const late = await sv.put(`/api/surveys/${id}`, { ...base(), vehicles_operational: 15 });
    assert.equal(late.status, 403);
    assert.equal(late.body.error.code, 'SURVEY_LOCKED');
    t.admin = await t.as('admin');
    assert.equal((await t.admin.put(`/api/surveys/${id}`, { ...base(), vehicles_operational: 15 })).status, 200, 'admin may still correct');
  });

  test('admin verifies and archives (reason required); records cannot be deleted', async () => {
    const rows = (await t.admin.get('/api/surveys')).body.rows;
    const dup = rows.find((r) => r.provider_name === 'Kan biraa');
    const ver = rows.find((r) => r.provider_name === 'Awtoobisii Magaalaa');
    assert.equal((await t.admin.post(`/api/surveys/${ver.id}/status`, { status: 'verified' })).body.status, 'verified');
    assert.equal((await t.admin.post(`/api/surveys/${dup.id}/status`, { status: 'archived' })).status, 400);
    const a = await t.admin.post(`/api/surveys/${dup.id}/status`, { status: 'archived', note: 'Galmee irra deddeebi\'ame' });
    assert.equal(a.body.status, 'archived');
    assert.equal((await t.admin.get('/api/surveys')).body.total, 3, 'archived hidden by default');
    assert.equal((await t.admin.get('/api/surveys?status=archived')).body.total, 1);
    sv2 = await t.as('sv2');
    assert.equal((await sv2.post(`/api/surveys/${dup.id}/status`, { status: 'verified' })).status, 403);
    await assert.rejects(t.ctx.db.run('DELETE FROM transport_surveys WHERE id = ?', dup.id), /SURVEY_HISTORY_PRESERVED/);
    await assert.rejects(t.ctx.db.run('DELETE FROM survey_revisions'), /SURVEY_HISTORY_PRESERVED/);
  });

  test('statistics aggregate fleet, compliance, challenges and coverage', async () => {
    t.sys = await t.as('sys');
    const set = await t.sys.put('/api/admin/settings', { survey_areas: 'Boolee, Lugoo\nAbbaa Gadaa' });
    assert.equal(set.body.settings.survey_areas, 'Boolee, Lugoo, Abbaa Gadaa');
    const s = (await t.admin.get('/api/surveys/stats')).body;
    const T = s.totals;
    assert.equal(T.providers, 3);
    assert.equal(T.vehicles, 31);
    assert.equal(T.operational, 25);
    assert.equal(T.licensed, 2);
    assert.equal(T.license_expired, 1);
    assert.equal(T.verified, 1);
    assert.equal(T.plates_reported, 2);
    assert.equal(T.plates_registered, 1);
    assert.equal(s.by_type[0].k, 'minibus_taxi');
    assert.equal(s.by_area.find((a) => a.k === 'Boolee').providers, 2);
    assert.equal(s.challenges.find((c) => c.k === 'fuel_supply').n, 1, 'archived records excluded');
    assert.equal(s.satisfaction.find((x) => x.k === 2).n, 1);
    assert.deepEqual(s.coverage, { configured: 3, covered: 2, missing: ['Abbaa Gadaa'] });
    assert.equal(s.hourly[1].providers, 1, 'overnight bajaj counted after midnight');
    assert.equal(s.hourly[12].vehicles, 24);
    assert.equal(s.progress.at(-1).cumulative, 3);
    const f = (await t.admin.get('/api/surveys/stats?area=Lugoo')).body;
    assert.equal(f.totals.providers, 1);
    const meta = (await sv.get('/api/surveys/meta')).body;
    assert.deepEqual(meta.areas.slice(0, 3), ['Boolee', 'Lugoo', 'Abbaa Gadaa']);
  });

  test('records export as CSV', async () => {
    const res = await t.admin.get('/api/surveys/export.csv', { raw: true });
    assert.equal(res.status, 200);
    const txt = await res.text();
    assert.match(txt, /^\uFEFF?ref,provider_name/);
    assert.equal(txt.trim().split('\r\n').length, 4);
  });
});
