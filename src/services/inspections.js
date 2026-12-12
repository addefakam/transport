// Field inspection & surprise audit: record field evidence (GPS, photo, notes),
// compare it with system records and flag every discrepancy.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { plain, plainAll, tx } from '../db.js';
import { audit } from '../audit.js';
import { bad, localParts, notFound, num, plateKey, str, validatePlate } from '../util.js';
import { raiseAlert } from './alerts.js';

export const FINDING_LABELS = {
  unregistered: 'Konkolaataa hin galmoofne',
  route_violation: 'Kallattii hayyamameen ala socho\'aa jira',
  operating_while_suspended: 'Osoo dhaabbatee/haqamee jiruu hojii irra jira',
  service_stopped: 'Tajaajila dhaabe (dirqama tajaajilaa cabse)',
  exit_without_payment: 'Kaffaltii galmeeffame malee buufata irraa ba\'e',
  driver_mismatch: 'Konkolaachisaan galmee sirnaa wajjin wal hin simu'
};

function savePhoto(ctx, dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 4 * 1024 * 1024) throw bad('PHOTO_TOO_LARGE', 'Suuraan baay\'ee guddaa dha');
  const sig = buf.subarray(0, 4).toString('hex');
  const okSig = (m[1] === 'jpeg' && sig.startsWith('ffd8')) || (m[1] === 'png' && sig === '89504e47') || (m[1] === 'webp' && buf.subarray(8, 12).toString() === 'WEBP');
  if (!okSig) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  const name = `${crypto.randomUUID()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.mkdirSync(ctx.uploadDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.uploadDir, name), buf);
  return name;
}

export function createInspection(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const observedStatus = body.observed_status;
  if (!['operating', 'not_operating', 'parked'].includes(observedStatus)) throw bad('VALIDATION', 'observed_status invalid', { field: 'observed_status' });
  const lat = num(body.lat, { field: 'lat', min: -90, max: 90 });
  const lng = num(body.lng, { field: 'lng', min: -180, max: 180 });
  const acc = num(body.gps_accuracy, { field: 'gps_accuracy', min: 0, max: 100000 });
  const observedRouteId = num(body.observed_route_id, { field: 'observed_route_id', int: true, min: 1 });
  if (observedRouteId && !ctx.db.prepare('SELECT 1 FROM routes WHERE id = ?').get(observedRouteId)) throw bad('ROUTE_INVALID', 'Kallattiin hin argamne');
  const passengers = num(body.passengers_onboard, { field: 'passengers_onboard', int: true, min: 0, max: 500 });
  const locationText = str(body.location_text, { field: 'location_text', max: 200 });
  const observedDriver = str(body.observed_driver, { field: 'observed_driver', max: 120 });
  const notes = str(body.notes, { field: 'notes', max: 2000 });
  const kind = user.role === 'station_admin' ? 'surprise' : 'field';

  const now = ctx.clock();
  const { date } = localParts(now, ctx.tz);
  const v = ctx.db.prepare(`SELECT v.*, r.code route_code FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?`).get(key);

  // ----- compare field evidence with system records
  const findings = [];
  const todayExits = v ? ctx.db.prepare(`SELECT COUNT(*) n, MAX(created_at) last FROM transactions
                                         WHERE vehicle_id = ? AND local_date = ? AND status != 'voided'`).get(v.id, date) : null;
  if (!v) {
    findings.push({ code: 'unregistered', severity: 'high' });
  } else {
    if (observedRouteId && observedRouteId !== v.route_id) {
      const obs = ctx.db.prepare('SELECT code FROM routes WHERE id = ?').get(observedRouteId);
      findings.push({ code: 'route_violation', severity: 'high', system: v.route_code, observed: obs.code });
    }
    if (v.status !== 'active' && observedStatus === 'operating') {
      findings.push({ code: 'operating_while_suspended', severity: 'high', system: v.status, observed: observedStatus });
    }
    if (v.status === 'active' && observedStatus === 'not_operating') {
      findings.push({ code: 'service_stopped', severity: 'medium', system: 'active', observed: observedStatus });
    }
    if (observedStatus === 'operating' && v.status === 'active' && todayExits.n === 0) {
      findings.push({ code: 'exit_without_payment', severity: 'high', system: 'no_exit_today', observed: 'operating' });
    }
    if (observedDriver && observedDriver.toLowerCase().replace(/\s+/g, ' ') !== String(v.driver_name).toLowerCase().replace(/\s+/g, ' ')) {
      findings.push({ code: 'driver_mismatch', severity: 'low', system: v.driver_name, observed: observedDriver });
    }
  }

  const photo = savePhoto(ctx, body.photo);
  const id = tx(ctx.db, () => {
    const r = ctx.db.prepare(`INSERT INTO inspections(kind,vehicle_id,plate,inspector_id,at,local_date,lat,lng,gps_accuracy,location_text,
        observed_route_id,observed_status,passengers_onboard,observed_driver,photo_file,notes,findings,discrepancy_count)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(kind, v?.id ?? null, v?.plate ?? plate, user.id, now.toISOString(), date, lat, lng, acc, locationText,
        observedRouteId, observedStatus, passengers, observedDriver, photo, notes, JSON.stringify(findings), findings.length);
    const iid = Number(r.lastInsertRowid);
    if (v) {
      ctx.db.prepare('INSERT INTO vehicle_events(vehicle_id,event_type,detail,actor_id,at) VALUES (?,?,?,?,?)')
        .run(v.id, 'inspected', JSON.stringify({ inspection_id: iid, kind, findings: findings.map((f) => f.code) }), user.id, now.toISOString());
    }
    audit(ctx, user, 'inspection.create', 'inspection', iid, { plate, kind, observed_status: observedStatus, findings: findings.map((f) => f.code), lat, lng }, ip);
    return iid;
  });

  for (const f of findings) {
    const type = f.code === 'route_violation' ? 'route_violation' : f.code === 'unregistered' ? 'unregistered_vehicle' : 'inspection_mismatch';
    raiseAlert(ctx, {
      type, severity: f.severity,
      title: FINDING_LABELS[f.code],
      message: `${v?.plate ?? plate}: ${FINDING_LABELS[f.code]}${f.system ? ` (sirna: ${f.system}, dirree: ${f.observed})` : ''} — ${user.full_name}${locationText ? `, ${locationText}` : ''}.`,
      ref_type: 'inspection', ref_id: id, dedup_key: `insp:${id}:${f.code}`, data: { finding: f, lat, lng }
    });
  }
  const result = getInspection(ctx, id);
  ctx.bus.emit('event', { type: 'inspection', inspection: result });
  return result;
}

export function getInspection(ctx, id) {
  const i = ctx.db.prepare(`SELECT i.*, u.full_name inspector_name, u.role inspector_role, r.code observed_route_code,
      v.route_id system_route_id, vr.code system_route_code, v.status system_status, v.driver_name system_driver
      FROM inspections i JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
      LEFT JOIN vehicles v ON v.id = i.vehicle_id LEFT JOIN routes vr ON vr.id = v.route_id WHERE i.id = ?`).get(id);
  if (!i) throw notFound('INSPECTION_NOT_FOUND', 'Sakatta\'iinsi hin argamne');
  const out = plain(i);
  out.findings = JSON.parse(out.findings).map((f) => ({ ...f, label: FINDING_LABELS[f.code] }));
  return out;
}

export function listInspections(ctx, { from, to, plate, only_discrepancies, inspector_id, limit = 200 } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('i.local_date >= ?'); args.push(from); }
  if (to) { where.push('i.local_date <= ?'); args.push(to); }
  if (plate) { where.push("REPLACE(REPLACE(UPPER(i.plate),' ',''),'-','') LIKE ?"); args.push(`%${plateKey(plate)}%`); }
  if (only_discrepancies === '1' || only_discrepancies === true) where.push('i.discrepancy_count > 0');
  if (inspector_id) { where.push('i.inspector_id = ?'); args.push(Number(inspector_id)); }
  return plainAll(ctx.db.prepare(`SELECT i.*, u.full_name inspector_name, r.code observed_route_code FROM inspections i
      JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.at DESC LIMIT ?`).all(...args, Math.min(Number(limit) || 200, 1000)))
    .map((i) => ({ ...i, findings: JSON.parse(i.findings).map((f) => ({ ...f, label: FINDING_LABELS[f.code] })) }));
}

export function photoPath(ctx, id) {
  const i = ctx.db.prepare('SELECT photo_file FROM inspections WHERE id = ?').get(id);
  if (!i || !i.photo_file || !/^[0-9a-f-]+\.(jpg|png|webp)$/.test(i.photo_file)) throw notFound('PHOTO_NOT_FOUND', 'Suuraan hin jiru');
  return path.join(ctx.uploadDir, i.photo_file);
}
