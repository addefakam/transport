import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.js';

// Clock starts 2026-06-10 07:00 UTC = 10:00 in Addis Ababa.
describe('vehicle check (Mirkaneessi)', () => {
  let t; let sv;
  const check = (c, plate) => c.get(`/api/vehicles/check?plate=${encodeURIComponent(plate)}`);
  before(async () => {
    t = await fixture();
    t.ids.sv = await t.mkUser('sv1', 'surveyor', 'Qorataa');
    sv = await t.as('sv1');
    await t.ctx.db.run("UPDATE settings SET value = '2880' WHERE key = 'session_idle_minutes'");
    await t.ctx.db.run("UPDATE settings SET value = '48' WHERE key = 'session_hours'");
  });
  after(async () => t.close());

  test('a car with a receipt today has passed; plate spacing and case do not matter', async () => {
    const ex = await t.off1.post('/api/exits', { plate: '3-12345 OR' });
    assert.equal(ex.status, 201, JSON.stringify(ex.body));
    const r = await check(t.insp, '3 12345or');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.verdict, 'passed');
    assert.equal(r.body.registered, true);
    assert.equal(r.body.vehicle.plate, '3-12345 OR');
    assert.equal(r.body.vehicle.route_code, 'ADA-01');
    assert.equal(r.body.last_receipt.tx_no, ex.body.transaction.tx_no);
    assert.equal(r.body.last_receipt.officer_name, 'Caaltuu Kaffaltii');
    assert.equal(r.body.receipts.length, 1);
    assert.equal(r.body.rule.hours, 0);
  });

  test('a car with no receipt today has not passed', async () => {
    const r = await check(t.admin, '3-22222 OR');
    assert.equal(r.status, 200);
    assert.equal(r.body.verdict, 'no_receipt');
    assert.equal(r.body.last_receipt, null);
  });

  test('every check is written to the audit trail', async () => {
    const a = (await t.admin.get('/api/admin/audit?action=vehicle.check')).body.rows;
    assert.ok(a.length >= 2);
    assert.ok(a.some((x) => x.username === 'insp'));
  });

  test('a voided receipt does not count; a corrected one does', async () => {
    t.advance(30 * 60_000);
    const ex = await t.off1.post('/api/exits', { plate: '3-22222 OR' });
    const req = await t.off1.post(`/api/transactions/${ex.body.transaction.id}/adjustments`, { type: 'void', reason: 'Dogoggora galmee' });
    await t.admin.post(`/api/adjustments/${req.body.id}/decision`, { approve: true, note: 'Tole' });
    let r = await check(t.insp, '3-22222 OR');
    assert.equal(r.body.verdict, 'no_receipt');
    assert.equal(r.body.receipts[0].status, 'voided', 'voided receipt is still shown in history');
    const ex2 = await t.off1.post('/api/exits', { plate: '3-33333 OR' });
    const req2 = await t.off1.post(`/api/transactions/${ex2.body.transaction.id}/adjustments`, { type: 'correct', new_amount: 30, reason: 'Kaffaltii hir\'ifame' });
    await t.admin.post(`/api/adjustments/${req2.body.id}/decision`, { approve: true, note: 'Tole' });
    r = await check(t.insp, '3-33333 OR');
    assert.equal(r.body.verdict, 'passed');
    assert.equal(r.body.last_receipt.status, 'corrected');
  });

  test('suspended car shows SUSPENDED even with a receipt today; events listed', async () => {
    const v = t.vehicles[0];
    const req = await t.admin.post(`/api/vehicles/${v.id}/change-requests`, { type: 'suspend_service', reason: 'Suphaa barbaachisa' });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    const d = await t.admin.post(`/api/change-requests/${req.body.id}/decision`, { approve: true, note: 'Tole' });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const r = await check(t.insp, v.plate);
    assert.equal(r.body.verdict, 'suspended');
    assert.ok(r.body.last_receipt, 'receipt still shown');
    assert.ok(r.body.events.length >= 1);
  });

  test('unregistered plate: NOT REGISTERED with blocked attempts by plate', async () => {
    const b = await t.off1.post('/api/exits', { plate: '9-99999 AA' });
    assert.equal(b.status, 404);
    const r = await check(t.insp, '9 99999 aa');
    assert.equal(r.status, 200);
    assert.equal(r.body.verdict, 'not_registered');
    assert.equal(r.body.registered, false);
    assert.equal(r.body.blocked.length, 1);
    assert.equal(r.body.blocked[0].reason, 'unregistered');
  });

  test('receipt from yesterday is not valid today (local time)', async () => {
    t.setNow('2026-06-11T06:00:00Z'); // 09:00 next day in Addis Ababa
    t.insp = await t.as('insp'); t.sys = await t.as('sys'); t.off1 = await t.as('off1'); sv = await t.as('sv1'); // new day, new sessions
    const r = await check(t.insp, '3-33333 OR');
    assert.equal(r.body.verdict, 'no_receipt');
    assert.ok(r.body.last_receipt, 'last receipt still shown');
  });

  test('receipt_valid_hours switches to a rolling window', async () => {
    await t.sys.put('/api/admin/settings', { receipt_valid_hours: 24 });
    const r = await check(t.insp, '3-33333 OR');
    assert.equal(r.body.rule.hours, 24);
    assert.equal(r.body.verdict, 'passed');
    await t.sys.put('/api/admin/settings', { receipt_valid_hours: 0 });
  });

  test('bad plate and forbidden roles', async () => {
    assert.equal((await check(t.insp, '!')).status, 400);
    assert.equal((await check(t.off1, '3-12345 OR')).status, 403);
    assert.equal((await check(sv, '3-12345 OR')).status, 403);
    assert.equal((await check(t.sys, '3-12345 OR')).status, 403);
  });
});
