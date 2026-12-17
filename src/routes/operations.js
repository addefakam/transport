// Operational API: routes, vehicles, payment/exit, transactions, adjustments, inspections.
import { Router } from 'express';
import { can, requirePerm } from '../security.js';
import { bad, forbidden, isYmd } from '../util.js';
import * as V from '../services/vehicles.js';
import * as X from '../services/exits.js';
import * as I from '../services/inspections.js';

const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw bad('VALIDATION', 'invalid id');
  return n;
};
const dateQ = (v) => (v && isYmd(String(v)) ? String(v) : undefined);

export function operationRoutes(ctx) {
  const r = Router();

  // ------------------------------------------------------------- routes
  r.get('/routes', requirePerm('routes.view'), async (req, res) => res.json({ rows: await V.listRoutes(ctx) }));
  r.post('/routes', requirePerm('routes.manage'), async (req, res) => res.status(201).json(await V.createRoute(ctx, req.user, req.body || {}, req.ip)));
  r.patch('/routes/:id', requirePerm('routes.manage'), async (req, res) => res.json(await V.updateRoute(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/routes/:id/fee-history', requirePerm('routes.view'), async (req, res) => {
    res.json({ rows: await ctx.db.all(`SELECT h.*, u.full_name changed_by_name FROM route_fee_history h LEFT JOIN users u ON u.id = h.changed_by
                                       WHERE route_id = ? ORDER BY changed_at DESC`, id(req)) });
  });

  // ----------------------------------------------------------- vehicles
  r.get('/vehicles', requirePerm('vehicles.view'), async (req, res) => res.json(await V.listVehicles(ctx, req.query)));
  r.get('/vehicles/check', requirePerm('vehicles.check'), async (req, res) => res.json(await V.checkVehicle(ctx, req.user, String(req.query.plate || ''), req.ip)));
  r.get('/vehicles/lookup', requirePerm('vehicles.view'), async (req, res) => {
    const v = await V.findVehicleByPlate(ctx, String(req.query.plate || ''));
    res.json({ found: !!v, vehicle: v || null });
  });
  r.post('/vehicles', requirePerm('vehicles.manage'), async (req, res) => res.status(201).json(await V.registerVehicle(ctx, req.user, req.body || {}, req.ip)));
  r.get('/vehicles/:id', requirePerm('vehicles.view'), async (req, res) => {
    const h = await V.vehicleHistory(ctx, id(req));
    // Payment officers only need identification and recent exits, not the full dossier.
    if (req.user.role === 'payment_officer') {
      res.json({ vehicle: h.vehicle, transactions: h.transactions.slice(0, 10) });
    } else res.json(h);
  });
  r.patch('/vehicles/:id', requirePerm('vehicles.manage'), async (req, res) => res.json(await V.updateVehicleDetails(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.post('/vehicles/:id/change-requests', requirePerm('vehicles.manage'), async (req, res) =>
    res.status(201).json(await V.createChangeRequest(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/change-requests', requirePerm('vehicles.manage'), async (req, res) => res.json({ rows: await V.listChangeRequests(ctx, req.query) }));
  r.post('/change-requests/:id/decision', requirePerm('vehicles.change.approve'), async (req, res) =>
    res.json(await V.decideChangeRequest(ctx, req.user, id(req), req.body?.approve === true, req.body?.note, req.ip)));

  // -------------------------------------------------------- payment/exit
  r.get('/exits/preview', requirePerm('exit.approve'), async (req, res) => res.json(await X.exitPreview(ctx, String(req.query.plate || ''))));
  r.post('/exits', requirePerm('exit.approve'), async (req, res) => {
    const out = await X.approveExit(ctx, req.user, req.body || {}, req.ip);
    res.status(out.replayed ? 200 : 201).json(out);
  });
  r.post('/entries', requirePerm('entry.record'), async (req, res) => res.status(201).json(await X.recordEntry(ctx, req.user, req.body || {}, req.ip)));

  // -------------------------------------------------------- transactions
  r.get('/transactions', requirePerm('transactions.view.all', 'transactions.view.own'), async (req, res) => {
    const f = { ...req.query, from: dateQ(req.query.from), to: dateQ(req.query.to) };
    if (!can(req.user.role, 'transactions.view.all')) f.officer_id = req.user.id;
    res.json(await X.listTransactions(ctx, f));
  });
  r.get('/transactions/:id', requirePerm('transactions.view.all', 'transactions.view.own'), async (req, res) => {
    const t = await X.getTransaction(ctx, id(req));
    if (!can(req.user.role, 'transactions.view.all') && t.officer_id !== req.user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
    res.json(t);
  });
  r.post('/transactions/:id/adjustments', requirePerm('adjustments.request'), async (req, res) =>
    res.status(201).json(await X.requestAdjustment(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/adjustments', requirePerm('adjustments.decide', 'adjustments.request'), async (req, res) => {
    const f = { state: req.query.state };
    if (!can(req.user.role, 'adjustments.decide')) f.requested_by = req.user.id;
    res.json({ rows: await X.listAdjustments(ctx, f) });
  });
  r.post('/adjustments/:id/decision', requirePerm('adjustments.decide'), async (req, res) =>
    res.json(await X.decideAdjustment(ctx, req.user, id(req), req.body?.approve === true, req.body?.note, req.ip)));

  // --------------------------------------------------------- inspections
  r.post('/inspections', requirePerm('inspections.create'), async (req, res) => res.status(201).json(await I.createInspection(ctx, req.user, req.body || {}, req.ip)));
  r.get('/inspections', requirePerm('inspections.view'), async (req, res) => {
    const f = { ...req.query, from: dateQ(req.query.from), to: dateQ(req.query.to) };
    if (req.user.role === 'field_inspector') f.inspector_id = req.user.id;
    res.json({ rows: await I.listInspections(ctx, f) });
  });
  r.get('/inspections/:id', requirePerm('inspections.view'), async (req, res) => {
    const i = await I.getInspection(ctx, id(req));
    if (req.user.role === 'field_inspector' && i.inspector_id !== req.user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
    res.json(i);
  });
  r.get('/inspections/:id/photo', requirePerm('inspections.view'), async (req, res) => {
    const p = await I.getPhoto(ctx, id(req));
    if (req.user.role === 'field_inspector') {
      const i = await I.getInspection(ctx, id(req));
      if (i.inspector_id !== req.user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
    }
    res.setHeader('Content-Type', p.mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(Buffer.from(p.data));
  });

  return r;
}
