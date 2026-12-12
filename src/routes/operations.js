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
  r.get('/routes', requirePerm('routes.view'), (req, res) => res.json({ rows: V.listRoutes(ctx) }));
  r.post('/routes', requirePerm('routes.manage'), (req, res) => res.status(201).json(V.createRoute(ctx, req.user, req.body || {}, req.ip)));
  r.patch('/routes/:id', requirePerm('routes.manage'), (req, res) => res.json(V.updateRoute(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/routes/:id/fee-history', requirePerm('routes.view'), (req, res) => {
    res.json({ rows: ctx.db.prepare(`SELECT h.*, u.full_name changed_by_name FROM route_fee_history h LEFT JOIN users u ON u.id = h.changed_by
                                     WHERE route_id = ? ORDER BY changed_at DESC`).all(id(req)).map((x) => ({ ...x })) });
  });

  // ----------------------------------------------------------- vehicles
  r.get('/vehicles', requirePerm('vehicles.view'), (req, res) => res.json(V.listVehicles(ctx, req.query)));
  r.get('/vehicles/lookup', requirePerm('vehicles.view'), (req, res) => {
    const v = V.findVehicleByPlate(ctx, String(req.query.plate || ''));
    res.json({ found: !!v, vehicle: v || null });
  });
  r.post('/vehicles', requirePerm('vehicles.manage'), (req, res) => res.status(201).json(V.registerVehicle(ctx, req.user, req.body || {}, req.ip)));
  r.get('/vehicles/:id', requirePerm('vehicles.view'), (req, res) => {
    const h = V.vehicleHistory(ctx, id(req));
    // Payment officers only need identification and recent exits, not the full dossier.
    if (req.user.role === 'payment_officer') {
      res.json({ vehicle: h.vehicle, transactions: h.transactions.slice(0, 10) });
    } else res.json(h);
  });
  r.patch('/vehicles/:id', requirePerm('vehicles.manage'), (req, res) => res.json(V.updateVehicleDetails(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.post('/vehicles/:id/change-requests', requirePerm('vehicles.manage'), (req, res) =>
    res.status(201).json(V.createChangeRequest(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/change-requests', requirePerm('vehicles.manage'), (req, res) => res.json({ rows: V.listChangeRequests(ctx, req.query) }));
  r.post('/change-requests/:id/decision', requirePerm('vehicles.change.approve'), (req, res) =>
    res.json(V.decideChangeRequest(ctx, req.user, id(req), req.body?.approve === true, req.body?.note, req.ip)));

  // -------------------------------------------------------- payment/exit
  r.get('/exits/preview', requirePerm('exit.approve'), (req, res) => res.json(X.exitPreview(ctx, String(req.query.plate || ''))));
  r.post('/exits', requirePerm('exit.approve'), (req, res) => {
    const out = X.approveExit(ctx, req.user, req.body || {}, req.ip);
    res.status(out.replayed ? 200 : 201).json(out);
  });
  r.post('/entries', requirePerm('entry.record'), (req, res) => res.status(201).json(X.recordEntry(ctx, req.user, req.body || {}, req.ip)));

  // -------------------------------------------------------- transactions
  r.get('/transactions', requirePerm('transactions.view.all', 'transactions.view.own'), (req, res) => {
    const f = { ...req.query, from: dateQ(req.query.from), to: dateQ(req.query.to) };
    if (!can(req.user.role, 'transactions.view.all')) f.officer_id = req.user.id;
    res.json(X.listTransactions(ctx, f));
  });
  r.get('/transactions/:id', requirePerm('transactions.view.all', 'transactions.view.own'), (req, res) => {
    const t = X.getTransaction(ctx, id(req));
    if (!can(req.user.role, 'transactions.view.all') && t.officer_id !== req.user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
    res.json(t);
  });
  r.post('/transactions/:id/adjustments', requirePerm('adjustments.request'), (req, res) =>
    res.status(201).json(X.requestAdjustment(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.get('/adjustments', requirePerm('adjustments.decide', 'adjustments.request'), (req, res) => {
    const f = { state: req.query.state };
    if (!can(req.user.role, 'adjustments.decide')) f.requested_by = req.user.id;
    res.json({ rows: X.listAdjustments(ctx, f) });
  });
  r.post('/adjustments/:id/decision', requirePerm('adjustments.decide'), (req, res) =>
    res.json(X.decideAdjustment(ctx, req.user, id(req), req.body?.approve === true, req.body?.note, req.ip)));

  // --------------------------------------------------------- inspections
  r.post('/inspections', requirePerm('inspections.create'), (req, res) => res.status(201).json(I.createInspection(ctx, req.user, req.body || {}, req.ip)));
  r.get('/inspections', requirePerm('inspections.view'), (req, res) => {
    const f = { ...req.query, from: dateQ(req.query.from), to: dateQ(req.query.to) };
    if (req.user.role === 'field_inspector') f.inspector_id = req.user.id;
    res.json({ rows: I.listInspections(ctx, f) });
  });
  r.get('/inspections/:id', requirePerm('inspections.view'), (req, res) => {
    const i = I.getInspection(ctx, id(req));
    if (req.user.role === 'field_inspector' && i.inspector_id !== req.user.id) throw forbidden('FORBIDDEN', 'Hayyama hin qabdu');
    res.json(i);
  });
  r.get('/inspections/:id/photo', requirePerm('inspections.view'), (req, res) => {
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(I.photoPath(ctx, id(req)));
  });

  return r;
}
