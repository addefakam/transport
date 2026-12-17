// Vehicle registry, service routes and the approval-gated change workflow.
import { audit } from '../audit.js';
import { publish } from '../live.js';
import { bad, conflict, localParts, notFound, num, plateKey, settingNum, str, validatePlate, round2 } from '../util.js';
import { raiseAlert } from './alerts.js';
import { FINDING_LABELS } from './inspections.js';

const withDb = (ctx, t) => ({ ...ctx, db: t });

// ------------------------------------------------------------------ routes
export async function listRoutes(ctx, { includeInactive = true } = {}) {
  return ctx.db.all(`SELECT r.*,
      (SELECT COUNT(*) FROM vehicles v WHERE v.route_id = r.id AND v.status = 'active') active_vehicles,
      (SELECT COUNT(*) FROM vehicles v WHERE v.route_id = r.id) total_vehicles
    FROM routes r ${includeInactive ? '' : 'WHERE r.active'} ORDER BY r.code`);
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

export async function createRoute(ctx, user, body, ip) {
  const r = routeInput(body);
  const now = ctx.clock().toISOString();
  return ctx.db.tx(async (t) => {
    if (await t.one('SELECT 1 FROM routes WHERE lower(code) = lower(?)', r.code)) throw conflict('ROUTE_EXISTS', 'Koodiin kallattii kun duraan jira');
    const row = await t.one(`INSERT INTO routes(code,name,origin,destination,distance_km,fee,expected_trips_per_day,created_at,updated_at)
                             VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`,
    r.code, r.name, r.origin, r.destination, r.distance_km, round2(r.fee), r.expected_trips_per_day ?? 4, now, now);
    await t.run('INSERT INTO route_fee_history(route_id,old_fee,new_fee,changed_by,changed_at) VALUES (?,?,?,?,?)', row.id, null, round2(r.fee), user.id, now);
    await audit(withDb(ctx, t), user, 'route.create', 'route', row.id, r, ip);
    return row;
  });
}

export async function updateRoute(ctx, user, id, body, ip) {
  const cur = await ctx.db.one('SELECT * FROM routes WHERE id = ?', id);
  if (!cur) throw notFound('ROUTE_NOT_FOUND', 'Kallattiin hin argamne');
  const r = routeInput(body, true);
  const next = {
    name: r.name ?? cur.name, origin: r.origin ?? cur.origin, destination: r.destination ?? cur.destination,
    distance_km: r.distance_km ?? cur.distance_km, fee: r.fee == null ? cur.fee : round2(r.fee),
    expected_trips_per_day: r.expected_trips_per_day ?? cur.expected_trips_per_day,
    active: body.active === undefined ? cur.active : !!body.active
  };
  const now = ctx.clock().toISOString();
  return ctx.db.tx(async (t) => {
    const row = await t.one(`UPDATE routes SET name=?,origin=?,destination=?,distance_km=?,fee=?,expected_trips_per_day=?,active=?,updated_at=? WHERE id=? RETURNING *`,
      next.name, next.origin, next.destination, next.distance_km, next.fee, next.expected_trips_per_day, next.active, now, id);
    if (next.fee !== cur.fee) {
      await t.run('INSERT INTO route_fee_history(route_id,old_fee,new_fee,changed_by,changed_at) VALUES (?,?,?,?,?)', id, cur.fee, next.fee, user.id, now);
    }
    await audit(withDb(ctx, t), user, 'route.update', 'route', id, { before: cur, after: next }, ip);
    return row;
  });
}

// ------------------------------------------------------------------ vehicles
const VEHICLE_SELECT = `SELECT v.*, r.code route_code, r.name route_name, r.fee route_fee, r.origin, r.destination,
  (SELECT MAX(created_at) FROM transactions t WHERE t.vehicle_id = v.id AND t.status != 'voided') last_exit_at
  FROM vehicles v JOIN routes r ON r.id = v.route_id`;

export async function findVehicleByPlate(ctx, plate) {
  const key = plateKey(plate);
  if (!key) return null;
  return (await ctx.db.one(`${VEHICLE_SELECT} WHERE v.plate_key = ?`, key)) || null;
}
export async function getVehicle(ctx, id) {
  const v = await ctx.db.one(`${VEHICLE_SELECT} WHERE v.id = ?`, id);
  if (!v) throw notFound('VEHICLE_NOT_FOUND', 'Konkolaataan hin argamne');
  return v;
}

export async function listVehicles(ctx, { q, status, route_id, limit = 200, offset = 0 } = {}) {
  const where = [];
  const args = [];
  if (q) {
    where.push('(v.plate_key LIKE ? OR v.owner_name ILIKE ? OR v.driver_name ILIKE ?)');
    args.push(`%${plateKey(q)}%`, `%${q}%`, `%${q}%`);
  }
  if (status) { where.push('v.status = ?'); args.push(String(status)); }
  if (route_id) { where.push('v.route_id = ?'); args.push(Number(route_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [rows, total] = await Promise.all([
    ctx.db.all(`${VEHICLE_SELECT} ${w} ORDER BY v.plate LIMIT ? OFFSET ?`, ...args, Math.min(Number(limit) || 200, 1000), Number(offset) || 0),
    ctx.db.one(`SELECT COUNT(*) n FROM vehicles v ${w}`, ...args)
  ]);
  return { rows, total: total.n };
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

async function vehicleEvent(ctx, t, vehicleId, type, detail, actorId) {
  await t.run('INSERT INTO vehicle_events(vehicle_id,event_type,detail,actor_id,at) VALUES (?,?,?,?,?)',
    vehicleId, type, detail ? JSON.stringify(detail) : null, actorId ?? null, ctx.clock().toISOString());
}

export async function registerVehicle(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const v = vehicleInput(body, false);
  const routeId = num(body.route_id, { field: 'route_id', required: true, int: true, min: 1 });
  const now = ctx.clock().toISOString();
  const id = await ctx.db.tx(async (t) => {
    const route = await t.one('SELECT * FROM routes WHERE id = ?', routeId);
    if (!route || !route.active) throw bad('ROUTE_INVALID', 'Kallattiin tajaajilaa hin jiru ykn hojii irra hin jiru');
    if (await t.one('SELECT 1 FROM vehicles WHERE plate_key = ?', key)) {
      throw conflict('PLATE_EXISTS', 'Konkolaataan lakkoofsa gabatee kanaan duraan galmaa\'eera');
    }
    const row = await t.one(`INSERT INTO vehicles(plate,plate_key,owner_name,owner_phone,driver_name,driver_phone,driver_license,
        vehicle_type,capacity,route_id,status,service_obligation,registered_at,registered_by,updated_at,notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,'active',true,?,?,?,?) RETURNING id`,
    plate, key, v.owner_name, v.owner_phone, v.driver_name, v.driver_phone, v.driver_license,
    v.vehicle_type, v.capacity, routeId, now, user.id, now, v.notes);
    await vehicleEvent(ctx, t, row.id, 'registered', { plate, route: route.code, ...v }, user.id);
    await audit(withDb(ctx, t), user, 'vehicle.register', 'vehicle', row.id, { plate, route_id: routeId }, ip);
    return row.id;
  });
  return getVehicle(ctx, id);
}

/** Non-critical details (owner, driver, contacts). Route/status need approval. */
export async function updateVehicleDetails(ctx, user, id, body, ip) {
  const cur = await ctx.db.one('SELECT * FROM vehicles WHERE id = ?', id);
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
  await ctx.db.tx(async (t) => {
    const sets = Object.keys(changes).map((k) => `${k} = ?`).join(', ');
    await t.run(`UPDATE vehicles SET ${sets}, updated_at = ? WHERE id = ?`, ...Object.values(changes).map((c) => c.to), ctx.clock().toISOString(), id);
    await vehicleEvent(ctx, t, id, 'details_updated', changes, user.id);
    await audit(withDb(ctx, t), user, 'vehicle.update', 'vehicle', id, changes, ip);
  });
  return getVehicle(ctx, id);
}

// ------------------------------------------------------- change requests
export async function createChangeRequest(ctx, user, vehicleId, body, ip) {
  const v = await ctx.db.one('SELECT * FROM vehicles WHERE id = ?', vehicleId);
  if (!v) throw notFound('VEHICLE_NOT_FOUND', 'Konkolaataan hin argamne');
  const type = body.type;
  const reason = str(body.reason, { field: 'reason', required: true, min: 3, max: 500 });
  let oldValue; let newValue;
  if (type === 'route_change') {
    const rid = num(body.new_route_id, { field: 'new_route_id', required: true, int: true, min: 1 });
    const route = await ctx.db.one('SELECT * FROM routes WHERE id = ? AND active', rid);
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
  let row;
  try {
    row = await ctx.db.tx(async (t) => {
      const r = await t.one(`INSERT INTO vehicle_change_requests(vehicle_id,type,old_value,new_value,reason,requested_by,requested_at)
                             VALUES (?,?,?,?,?,?,?) RETURNING *`, vehicleId, type, oldValue, newValue, reason, user.id, ctx.clock().toISOString());
      await vehicleEvent(ctx, t, vehicleId, 'change_requested', { request_id: r.id, type, from: oldValue, to: newValue, reason }, user.id);
      await audit(withDb(ctx, t), user, 'vehicle.change.request', 'vehicle_change_request', r.id, { vehicle_id: vehicleId, type, oldValue, newValue, reason }, ip);
      return r;
    });
  } catch (e) {
    if (e.code === '23505') throw conflict('PENDING_REQUEST', 'Gaaffiin jijjiiramaa murtoo eegu duraan jira');
    throw e;
  }
  await publish(ctx, { type: 'change_request', id: row.id });
  return row;
}

export async function listChangeRequests(ctx, { state, vehicle_id } = {}) {
  const where = [];
  const args = [];
  if (state) { where.push('c.state = ?'); args.push(String(state)); }
  if (vehicle_id) { where.push('c.vehicle_id = ?'); args.push(Number(vehicle_id)); }
  return ctx.db.all(`SELECT c.*, v.plate, ru.full_name requested_by_name, du.full_name decided_by_name
      FROM vehicle_change_requests c JOIN vehicles v ON v.id = c.vehicle_id
      JOIN users ru ON ru.id = c.requested_by LEFT JOIN users du ON du.id = c.decided_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY c.requested_at DESC LIMIT 300`, ...args);
}

export async function decideChangeRequest(ctx, user, id, approve, note, ip) {
  const now = ctx.clock().toISOString();
  const cleanNote = str(note, { field: 'note', max: 500 });
  const row = await ctx.db.tx(async (t) => {
    const c = await t.one('SELECT * FROM vehicle_change_requests WHERE id = ? FOR UPDATE', id);
    if (!c) throw notFound('REQUEST_NOT_FOUND', 'Gaaffiin hin argamne');
    if (c.state !== 'pending') throw conflict('ALREADY_DECIDED', 'Gaaffiin kun duraan murtaa\'eera');
    await t.run('UPDATE vehicle_change_requests SET state=?, decided_by=?, decided_at=?, decision_note=? WHERE id=?',
      approve ? 'approved' : 'rejected', user.id, now, cleanNote, id);
    if (approve) {
      if (c.type === 'route_change') await t.run('UPDATE vehicles SET route_id = ?, updated_at = ? WHERE id = ?', Number(c.new_value), now, c.vehicle_id);
      else await t.run('UPDATE vehicles SET status = ?, updated_at = ? WHERE id = ?', c.new_value, now, c.vehicle_id);
      await t.run('UPDATE vehicle_change_requests SET applied = true WHERE id = ?', id);
    }
    await vehicleEvent(ctx, t, c.vehicle_id, approve ? 'change_approved' : 'change_rejected',
      { request_id: id, type: c.type, from: c.old_value, to: c.new_value, note: cleanNote }, user.id);
    await audit(withDb(ctx, t), user, approve ? 'vehicle.change.approve' : 'vehicle.change.reject', 'vehicle_change_request', id,
      { vehicle_id: c.vehicle_id, type: c.type, from: c.old_value, to: c.new_value, note: cleanNote }, ip);
    return t.one('SELECT * FROM vehicle_change_requests WHERE id = ?', id);
  });
  await publish(ctx, { type: 'change_request', id });
  return row;
}

/** Full history of a vehicle: events, payments/exits, inspections, change requests. */
export async function vehicleHistory(ctx, id) {
  const vehicle = await getVehicle(ctx, id);
  const db = ctx.db;
  const [events, transactions, inspections, changeRequests, blocked, stats] = await Promise.all([
    db.all(`SELECT e.*, u.full_name actor_name FROM vehicle_events e LEFT JOIN users u ON u.id = e.actor_id
            WHERE vehicle_id = ? ORDER BY at DESC, e.id DESC LIMIT 200`, id),
    db.all(`SELECT t.*, r.code route_code FROM transactions t JOIN routes r ON r.id = t.route_id
            WHERE vehicle_id = ? ORDER BY created_at DESC LIMIT 200`, id),
    db.all(`SELECT i.*, u.full_name inspector_name, r.code observed_route_code FROM inspections i
            JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
            WHERE vehicle_id = ? ORDER BY at DESC LIMIT 100`, id),
    listChangeRequests(ctx, { vehicle_id: id }),
    db.all('SELECT * FROM exit_attempts WHERE vehicle_id = ? ORDER BY at DESC LIMIT 50', id),
    db.one(`SELECT COUNT(*) exits, COALESCE(SUM(effective_amount),0) revenue, COUNT(DISTINCT local_date) service_days
            FROM transactions WHERE vehicle_id = ? AND status != 'voided'`, id)
  ]);
  return {
    vehicle, events, transactions,
    inspections: inspections.map((i) => ({ ...i, findings: i.findings.map((f) => ({ ...f, label: FINDING_LABELS[f.code] })) })),
    change_requests: changeRequests, blocked_attempts: blocked, stats
  };
}

export async function flagUnregistered(ctx, plate, source, refId) {
  await raiseAlert(ctx, {
    type: 'unregistered_vehicle', severity: 'high',
    title: 'Konkolaataa hin galmoofne',
    message: `${plate}: konkolaataan sirna keessatti hin galmoofne ${source} irratti argame.`,
    ref_type: source, ref_id: refId, dedup_key: `unreg:${plateKey(plate)}:${source}:${refId ?? ''}:${ctx.clock().toISOString().slice(0, 13)}`
  });
}

// ------------------------------------------------------------ vehicle check
/**
 * Mirkaneessi: has this car passed the station properly (valid receipt), and
 * what happened to it recently? Every check is written to the audit trail.
 * Valid receipt = non-voided exit transaction today (local date), or within
 * `receipt_valid_hours` when that setting is above 0.
 */
export async function checkVehicle(ctx, user, rawPlate, ip) {
  const { plate, key } = validatePlate(rawPlate);
  const db = ctx.db;
  const now = ctx.clock();
  const today = localParts(now, ctx.tz).date;
  const hours = await settingNum(db, 'receipt_valid_hours', 0);
  const v = await db.one(`SELECT v.id, v.plate, v.status, v.owner_name, v.owner_phone, v.driver_name, v.driver_phone, v.driver_license,
      v.vehicle_type, v.capacity, v.service_obligation, v.registered_at, r.code route_code, r.name route_name, r.fee, r.active route_active
      FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?`, key);
  const plateMatch = "regexp_replace(upper(plate), '[^A-Z0-9ሀ-፿]', '', 'g') = ?"; // same rule as plateKey()
  const [receipts, blocked, inspections, events] = await Promise.all([
    v ? db.all(`SELECT t.id, t.tx_no, t.created_at, t.local_date, t.amount, t.effective_amount, t.status, t.officer_name, r.code route_code
                FROM transactions t JOIN routes r ON r.id = t.route_id WHERE t.vehicle_id = ? ORDER BY t.created_at DESC LIMIT 10`, v.id) : [],
    db.all(`SELECT a.at, a.reason, u.full_name officer_name FROM exit_attempts a LEFT JOIN users u ON u.id = a.officer_id
            WHERE ${v ? 'a.vehicle_id = ? OR ' : ''}${plateMatch.replaceAll('plate', 'a.plate')} ORDER BY a.at DESC LIMIT 10`, ...(v ? [v.id] : []), key),
    db.all(`SELECT i.id, i.kind, i.at, i.observed_status, i.location_text, i.findings, i.discrepancy_count, u.full_name inspector_name
            FROM inspections i JOIN users u ON u.id = i.inspector_id
            WHERE ${v ? 'i.vehicle_id = ? OR ' : ''}${plateMatch.replaceAll('plate', 'i.plate')} ORDER BY i.at DESC LIMIT 5`, ...(v ? [v.id] : []), key),
    v ? db.all(`SELECT e.event_type, e.detail, e.at, u.full_name actor_name FROM vehicle_events e LEFT JOIN users u ON u.id = e.actor_id
                WHERE e.vehicle_id = ? ORDER BY e.at DESC, e.id DESC LIMIT 10`, v.id) : []
  ]);
  const valid = (r) => r.status !== 'voided' && (hours > 0 ? now.getTime() - Date.parse(r.created_at) <= hours * 3600_000 : r.local_date === today);
  const lastReceipt = receipts.find((r) => r.status !== 'voided') || null;
  const verdict = !v ? 'not_registered' : v.status === 'retired' ? 'retired' : v.status === 'suspended' ? 'suspended'
    : receipts.some(valid) ? 'passed' : 'no_receipt';
  await audit(ctx, user, 'vehicle.check', 'vehicle', v?.id ?? null, { plate, verdict }, ip);
  return {
    plate: v?.plate || plate, registered: !!v, verdict, rule: { hours, today },
    vehicle: v || null, last_receipt: lastReceipt, receipts, blocked,
    inspections: inspections.map((i) => ({ ...i, findings: i.findings.map((f) => ({ ...f, label: FINDING_LABELS[f.code] })) })),
    events
  };
}
