// City-wide vehicle register API: one full profile per vehicle in the city.
import { Router } from 'express';
import { audit } from '../audit.js';
import { can, requirePerm } from '../security.js';
import { bad } from '../util.js';
import * as V from '../services/city-vehicles.js';

const id = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw bad('VALIDATION', 'invalid id');
  return n;
};
const VIEW = ['fleet.view.all', 'fleet.view.own'];

export function cityVehicleRoutes(ctx) {
  const r = Router();

  r.post('/city-vehicles', requirePerm('fleet.create'), async (req, res) =>
    res.status(201).json(await V.createVehicle(ctx, req.user, req.body || {}, req.ip)));

  // field staff see only the profiles they registered
  const scoped = (req) => (can(req.user.role, 'fleet.view.all') ? { ...req.query } : { ...req.query, registered_by: req.user.id });
  r.get('/city-vehicles', requirePerm(...VIEW), async (req, res) => res.json(await V.listVehicles(ctx, scoped(req))));
  r.get('/city-vehicles/lookup', requirePerm('fleet.create', ...VIEW), async (req, res) => res.json(await V.lookupVehicles(ctx, req.query.q)));
  r.get('/city-vehicles/meta', requirePerm('fleet.create', ...VIEW), async (req, res) => res.json(await V.vehicleMeta(ctx)));
  r.get('/city-vehicles/alerts', requirePerm(...VIEW), async (req, res) => res.json(await V.documentAlerts(ctx, scoped(req))));
  r.get('/city-vehicles/stats', requirePerm('fleet.stats'), async (req, res) => res.json(await V.vehicleStats(ctx, req.query)));
  r.get('/city-vehicles/export.csv', requirePerm('fleet.view.all'), async (req, res) => {
    const csv = await V.vehiclesCsv(ctx, req.query);
    await audit(ctx, req.user, 'city_vehicle.export', 'city_vehicle', null, { filters: req.query }, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="konkolaattota-magaalaa.csv"');
    res.send(csv);
  });

  r.get('/city-vehicles/:id', requirePerm(...VIEW), async (req, res) => res.json(await V.getVehicle(ctx, id(req), req.user)));
  r.put('/city-vehicles/:id', requirePerm('fleet.create', 'fleet.manage'), async (req, res) =>
    res.json(await V.updateVehicle(ctx, req.user, id(req), req.body || {}, req.ip)));
  r.post('/city-vehicles/:id/status', requirePerm('fleet.manage'), async (req, res) =>
    res.json(await V.setVehicleStatus(ctx, req.user, id(req), req.body?.status, req.body?.note, req.ip)));
  r.get('/city-vehicles/:id/photo/:slot', requirePerm(...VIEW), async (req, res) => {
    const p = await V.getVehiclePhoto(ctx, id(req), req.params.slot, req.user);
    res.setHeader('Content-Type', p.mime);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(Buffer.from(p.data));
  });

  return r;
}
