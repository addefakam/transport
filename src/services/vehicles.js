// Vehicle registry, service routes and the approval-gated change workflow.
import { plain, plainAll, tx } from '../db.js';
import { audit } from '../audit.js';
import { bad, conflict, notFound, num, plateKey, str, validatePlate, round2 } from '../util.js';
import { raiseAlert } from './alerts.js';
import { FINDING_LABELS } from './inspections.js';

// ------------------------------------------------------------------ routes
export function listRoutes(ctx, { includeInactive = true } = {}) {
  return plainAll(ctx.db.prepare(`SELECT r.*,
      (SELECT COUNT(*) FROM vehicles v WHERE v.route_id = r.id AND v.status = 'active') active_vehicles,
      (SELECT COUNT(*) FROM vehicles v WHERE v.route_id = r.id) total_vehicles
    FROM routes r ${includeInactive ? '' : 'WHERE r.active = 1'} ORDER BY r.code`).all());
}

function routeInput(b, partial = false) {
  const req = !partial;
  return {
    code: str(b.code, { field: 'code', required: req, max: 20 }),
    name: str(b.name, { field: 'name', required: req, max: 120 }),
    origin: str(b.origin, { field: 'origin', required: req, max: 80 }),
    destination: str(b.destination, { field: 'destination', required: req, max: 80 }),
    distance_km: num(b.distance_km, { field: 'distance_km', min: 0, max: 5000 }),
    fee: num(b.fee, { field: 'fee', required: req, min: 0, max: 1_000_000 }),
    expected_trips_per_day: num(b.expected_trips_per_day, { field: 'expected_trips_per_day', min: 0, max: 100 })
  };
}

export function createRoute(ctx, user, body, ip) {
  const r = routeInput(body);
  const now = ctx.clock().toISOString();
  return tx(ctx.db, () => {
    if (ctx.db.prepare('SELECT 1 FROM routes WHERE code = ?').get(r.code)) throw conflict('ROUTE_EXISTS', 'Koodiin kallattii kun duraan jira');
    const res = ctx.db.prepare(`INSERT INTO routes(code,name,origin,destination,distance_km,fee,expected_trips_per_day,created_at,updated_at)
                                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(r.code, r.name, r.origin, r.destination, r.distance_km, round2(r.fee), r.expected_trips_per_day ?? 4, now, now);
    const id = Number(res.lastInsertRowid);
    ctx.db.prepare('INSERT INTO route_fee_history(route_id,old_fee,new_fee,changed_by,changed_at) VALUES (?,?,?,?,?)')
      .run(id, null, round2(r.fee), user.id, now);
    audit(ctx, user, 'route.create', 'route', id, r, ip);
    return plain(ctx.db.prepare('SELECT * FROM routes WHERE id = ?').get(id));
  });
}

export function updateRoute(ctx, user, id, body, ip) {
  const cur = ctx.db.prepare('SELECT * FROM routes WHERE id = ?').get(id);
  if (!cur) throw notFound('ROUTE_NOT_FOUND', 'Kallattiin hin argamne');
  const r = routeInput(body, true);
  const active = body.active === undefined ? cur.active : (body.active ? 1 : 0);
  const next = {
    name: r.name ?? cur.name, origin: r.origin ?? cur.origin, destination: r.destination ?? cur.destination,
    distance_km: r.distance_km ?? cur.distance_km, fee: r.fee == null ? cur.fee : round2(r.fee),
    expected_trips_per_day: r.expected_trips_per_day ?? cur.expected_trips_per_day, active
  };
  const now = ctx.clock().toISOString();
  return tx(ctx.db, () => {
    ctx.db.prepare(`UPDATE routes SET name=?,origin=?,destination=?,distance_km=?,fee=?,expected_trips_per_day=?,active=?,updated_at=? WHERE id=?`)
      .run(next.name, next.origin, next.destination, next.distance_km, next.fee, next.expected_trips_per_day, next.active, now, id);
    if (next.fee !== cur.fee) {
      ctx.db.prepare('INSERT INTO route_fee_history(route_id,old_fee,new_fee,changed_by,changed_at) VALUES (?,?,?,?,?)')
        .run(id, cur.fee, next.fee, user.id, now);
    }
    audit(ctx, user, 'route.update', 'route', id, { before: plain(cur), after: next }, ip);
    return plain(ctx.db.prepare('SELECT * FROM routes WHERE id = ?').get(id));
  });
}

// ------------------------------------------------------------------ vehicles
const VEHICLE_SELECT = `SELECT v.*, r.code route_code, r.name route_name, r.fee route_fee, r.origin, r.destination,
  (SELECT MAX(created_at) FROM transactions t WHERE t.vehicle_id = v.id AND t.status != 'voided') last_exit_at
  FROM vehicles v JOIN routes r ON r.id = v.route_id`;

export function findVehicleByPlate(ctx, plate) {
  const key = plateKey(plate);
  if (!key) return null;
  return plain(ctx.db.prepare(`${VEHICLE_SELECT} WHERE v.plate_key = ?`).get(key));
}
export function getVehicle(ctx, id) {
  const v = ctx.db.prepare(`${VEHICLE_SELECT} WHERE v.id = ?`).get(id);
  if (!v) throw notFound('VEHICLE_NOT_FOUND', 'Konkolaataan hin argamne');
  return plain(v);
}

export function listVehicles(ctx, { q, status, route_id, limit = 200, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (q) {
    where.push('(v.plate_key LIKE ? OR v.owner_name LIKE ? OR v.driver_name LIKE ?)');
    args.push(`%${plateKey(q)}%`, `%${q}%`, `%${q}%`);
  }
  if (status) { where.push('v.status = ?'); args.push(status); }
  if (route_id) { where.push('v.route_id = ?'); args.push(Number(route_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = plainAll(ctx.db.prepare(`${VEHICLE_SELECT} ${w} ORDER BY v.plate LIMIT ? OFFSET ?`)
    .all(...args, Math.min(Number(limit) || 200, 1000), Number(offset) || 0));
  const total = ctx.db.prepare(`SELECT COUNT(*) n FROM vehicles v ${w}`).get(...args).n;
  return { rows, total };
}

const VEHICLE_TYPES = ['minibus', 'midibus', 'bus', 'taxi', 'other'];

function vehicleInput(b, partial) {
  const req = !partial;
  const out = {
    owner_name: str(b.owner_name, { field: 'owner_name', required: req, max: 120 }),
    owner_phone: str(b.owner_phone, { field: 'owner_phone', max: 30 }),
    driver_name: str(b.driver_name, { field: 'driver_name', required: req, max: 120 }),
    driver_phone: str(b.driver_phone, { field: 'driver_phone', max: 30 }),
    driver_license: str(b.driver_license, { field: 'driver_license', max: 40 }),
    vehicle_type: str(b.vehicle_type, { field: 'vehicle_type', required: req, max: 30 }),
    capacity: num(b.capacity, { field: 'capacity', min: 1, max: 200, int: true }),
    notes: str(b.notes, { field: 'notes', max: 1000 })
  };
  if (out.vehicle_type && !VEHICLE_TYPES.includes(out.vehicle_type)) throw bad('VALIDATION', 'vehicle_type invalid', { field: 'vehicle_type' });
  return out;
}

function vehicleEvent(ctx, vehicleId, type, detail, actorId) {
  ctx.db.prepare('INSERT INTO vehicle_events(vehicle_id,event_type,detail,actor_id,at) VALUES (?,?,?,?,?)')
    .run(vehicleId, type, detail ? JSON.stringify(detail) : null, actorId ?? null, ctx.clock().toISOString());
}

export function registerVehicle(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const v = vehicleInput(body, false);
  const routeId = num(body.route_id, { field: 'route_id', required: true, int: true, min: 1 });
  const now = ctx.clock().toISOString();
  return tx(ctx.db, () => {
    const route = ctx.db.prepare('SELECT * FROM routes WHERE id = ?').get(routeId);
    if (!route || !route.active) throw bad('ROUTE_INVALID', 'Kallattiin tajaajilaa hin jiru ykn hojii irra hin jiru');
    if (ctx.db.prepare('SELECT 1 FROM vehicles WHERE plate_key = ?').get(key)) {
      throw conflict('PLATE_EXISTS', 'Konkolaataan lakkoofsa gabatee kanaan duraan galmaa\'eera');
    }
    const r = ctx.db.prepare(`INSERT INTO vehicles(plate,plate_key,owner_name,owner_phone,driver_name,driver_phone,driver_license,
        vehicle_type,capacity,route_id,status,service_obligation,registered_at,registered_by,updated_at,notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,'active',1,?,?,?,?)`)
      .run(plate, key, v.owner_name, v.owner_phone, v.driver_name, v.driver_phone, v.driver_license,
        v.vehicle_type, v.capacity, routeId, now, user.id, now, v.notes);
    const id = Number(r.lastInsertRowid);
    vehicleEvent(ctx, id, 'registered', { plate, route: route.code, ...v }, user.id);
    audit(ctx, user, 'vehicle.register', 'vehicle', id, { plate, route_id: routeId }, ip);
    return getVehicle(ctx, id);
  });
}

/** Non-critical details (owner, driver, contacts). Route/status need approval. */
export function updateVehicleDetails(ctx, user, id, body, ip) {
  const cur = ctx.db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  if (!cur) throw notFound('VEHICLE_NOT_FOUND', 'Konkolaataan hin argamne');
  if (body.route_id !== undefined && Number(body.route_id) !== cur.route_id) {
    throw bad('APPROVAL_REQUIRED', 'Kallattii jijjiiruuf gaaffii jijjiiramaa fi hayyama bulchaa barbaachisa');
  }
  if (body.status !== undefined && body.status !== cur.status) {
    throw bad('APPROVAL_REQUIRED', 'Haala tajaajilaa jijjiiruuf gaaffii jijjiiramaa fi hayyama bulchaa barbaachisa');
  }
  const v = vehicleInput(body, true);
  const changes = {};
  for (const [k, val] of Object.entries(v)) {
    if (body[k] !== undefined && val !== cur[k]) changes[k] = { from: cur[k], to: val };
  }
  if (!Object.keys(changes).length) return getVehicle(ctx, id);
  return tx(ctx.db, () => {
    const sets = Object.keys(changes).map((k) => `${k} = ?`).join(', ');
    ctx.db.prepare(`UPDATE vehicles SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...Object.values(changes).map((c) => c.to), ctx.clock().toISOString(), id);
    vehicleEvent(ctx, id, 'details_updated', changes, user.id);
    audit(ctx, user, 'vehicle.update', 'vehicle', id, changes, ip);
    return getVehicle(ctx, id);
  });
}

// ------------------------------------------------------- change requests
export function createChangeRequest(ctx, user, vehicleId, body, ip) {
  const v = ctx.db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!v) throw notFound('VEHICLE_NOT_FOUND', 'Konkolaataan hin argamne');
  const type = body.type;
  const reason = str(body.reason, { field: 'reason', required: true, min: 3, max: 500 });
  let oldValue; let newValue;
  if (type === 'route_change') {
    const rid = num(body.new_route_id, { field: 'new_route_id', required: true, int: true, min: 1 });
    const route = ctx.db.prepare('SELECT * FROM routes WHERE id = ? AND active = 1').get(rid);
    if (!route) throw bad('ROUTE_INVALID', 'Kallattiin haaraan hin argamne');
    if (rid === v.route_id) throw bad('NO_CHANGE', 'Kallattiin haaraan kan amma jiru wajjin tokko');
    oldValue = String(v.route_id); newValue = String(rid);
  } else if (type === 'suspend_service') {
    if (v.status !== 'active') throw bad('NO_CHANGE', 'Konkolaataan hojii irra hin jiru');
    oldValue = v.status; newValue = 'suspended';
  } else if (type === 'resume_service') {
    if (v.status !== 'suspended') throw bad('NO_CHANGE', 'Konkolaataan dhaabbataa miti');
    oldValue = v.status; newValue = 'active';
  } else if (type === 'retire') {
    if (v.status === 'retired') throw bad('NO_CHANGE', 'Duraan tajaajila irraa ba\'eera');
    oldValue = v.status; newValue = 'retired';
  } else {
    throw bad('VALIDATION', 'type invalid', { field: 'type' });
  }
  return tx(ctx.db, () => {
    if (ctx.db.prepare("SELECT 1 FROM vehicle_change_requests WHERE vehicle_id = ? AND state = 'pending'").get(vehicleId)) {
      throw conflict('PENDING_REQUEST', 'Gaaffiin jijjiiramaa murtoo eegu duraan jira');
    }
    const r = ctx.db.prepare(`INSERT INTO vehicle_change_requests(vehicle_id,type,old_value,new_value,reason,requested_by,requested_at)
                              VALUES (?,?,?,?,?,?,?)`).run(vehicleId, type, oldValue, newValue, reason, user.id, ctx.clock().toISOString());
    const id = Number(r.lastInsertRowid);
    vehicleEvent(ctx, vehicleId, 'change_requested', { request_id: id, type, from: oldValue, to: newValue, reason }, user.id);
    audit(ctx, user, 'vehicle.change.request', 'vehicle_change_request', id, { vehicle_id: vehicleId, type, oldValue, newValue, reason }, ip);
    ctx.bus.emit('event', { type: 'change_request', id });
    return plain(ctx.db.prepare('SELECT * FROM vehicle_change_requests WHERE id = ?').get(id));
  });
}

export function listChangeRequests(ctx, { state, vehicle_id } = {}) {
  const where = [];
  const args = [];
  if (state) { where.push('c.state = ?'); args.push(state); }
  if (vehicle_id) { where.push('c.vehicle_id = ?'); args.push(Number(vehicle_id)); }
  return plainAll(ctx.db.prepare(`SELECT c.*, v.plate, ru.full_name requested_by_name, du.full_name decided_by_name
      FROM vehicle_change_requests c JOIN vehicles v ON v.id = c.vehicle_id
      JOIN users ru ON ru.id = c.requested_by LEFT JOIN users du ON du.id = c.decided_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.requested_at DESC LIMIT 300`).all(...args));
}

export function decideChangeRequest(ctx, user, id, approve, note, ip) {
  const now = ctx.clock().toISOString();
  return tx(ctx.db, () => {
    const c = ctx.db.prepare('SELECT * FROM vehicle_change_requests WHERE id = ?').get(id);
    if (!c) throw notFound('REQUEST_NOT_FOUND', 'Gaaffiin hin argamne');
    if (c.state !== 'pending') throw conflict('ALREADY_DECIDED', 'Gaaffiin kun duraan murtaa\'eera');
    ctx.db.prepare('UPDATE vehicle_change_requests SET state=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?')
      .run(approve ? 'approved' : 'rejected', user.id, now, str(note, { field: 'note', max: 500 }), id);
    if (approve) {
      if (c.type === 'route_change') {
        ctx.db.prepare('UPDATE vehicles SET route_id = ?, updated_at = ? WHERE id = ?').run(Number(c.new_value), now, c.vehicle_id);
      } else {
        ctx.db.prepare('UPDATE vehicles SET status = ?, updated_at = ? WHERE id = ?').run(c.new_value, now, c.vehicle_id);
      }
      ctx.db.prepare('UPDATE vehicle_change_requests SET applied = 1 WHERE id = ?').run(id);
    }
    vehicleEvent(ctx, c.vehicle_id, approve ? 'change_approved' : 'change_rejected',
      { request_id: id, type: c.type, from: c.old_value, to: c.new_value, note }, user.id);
    audit(ctx, user, approve ? 'vehicle.change.approve' : 'vehicle.change.reject', 'vehicle_change_request', id,
      { vehicle_id: c.vehicle_id, type: c.type, from: c.old_value, to: c.new_value, note }, ip);
    ctx.bus.emit('event', { type: 'change_request', id });
    return plain(ctx.db.prepare('SELECT * FROM vehicle_change_requests WHERE id = ?').get(id));
  });
}

/** Full history of a vehicle: events, payments/exits, inspections, change requests. */
export function vehicleHistory(ctx, id) {
  const vehicle = getVehicle(ctx, id);
  const db = ctx.db;
  return {
    vehicle,
    events: plainAll(db.prepare(`SELECT e.*, u.full_name actor_name FROM vehicle_events e LEFT JOIN users u ON u.id = e.actor_id
                                 WHERE vehicle_id = ? ORDER BY at DESC, e.id DESC LIMIT 200`).all(id)),
    transactions: plainAll(db.prepare(`SELECT t.*, r.code route_code FROM transactions t JOIN routes r ON r.id = t.route_id
                                       WHERE vehicle_id = ? ORDER BY created_at DESC LIMIT 200`).all(id)),
    inspections: plainAll(db.prepare(`SELECT i.*, u.full_name inspector_name, r.code observed_route_code FROM inspections i
                                      JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
                                      WHERE vehicle_id = ? ORDER BY at DESC LIMIT 100`).all(id))
      .map((i) => ({ ...i, findings: JSON.parse(i.findings).map((f) => ({ ...f, label: FINDING_LABELS[f.code] })) })),
    change_requests: listChangeRequests(ctx, { vehicle_id: id }),
    blocked_attempts: plainAll(db.prepare('SELECT * FROM exit_attempts WHERE vehicle_id = ? ORDER BY at DESC LIMIT 50').all(id)),
    stats: plain(db.prepare(`SELECT COUNT(*) exits, COALESCE(SUM(effective_amount),0) revenue,
                               COUNT(DISTINCT local_date) service_days FROM transactions WHERE vehicle_id = ? AND status != 'voided'`).get(id))
  };
}

export function flagUnregistered(ctx, plate, source, refId) {
  raiseAlert(ctx, {
    type: 'unregistered_vehicle', severity: 'high',
    title: 'Konkolaataa hin galmoofne',
    message: `${plate}: konkolaataan sirna keessatti hin galmoofne ${source} irratti argame.`,
    ref_type: source, ref_id: refId, dedup_key: `unreg:${plateKey(plate)}:${source}:${refId ?? ''}:${ctx.clock().toISOString().slice(0, 13)}`
  });
}
