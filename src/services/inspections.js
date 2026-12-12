// Field inspection & surprise audit: record field evidence (GPS, photo, notes),
// compare it with system records and flag every discrepancy.
// Photos are stored in Postgres (serverless functions have no persistent disk).
import { audit } from '../audit.js';
import { publish } from '../live.js';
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
const label = (findings) => findings.map((f) => ({ ...f, label: FINDING_LABELS[f.code] }));

function parsePhoto(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw bad('PHOTO_TOO_LARGE', 'Suuraan baay\'ee guddaa dha');
  const sig = buf.subarray(0, 4).toString('hex');
  const okSig = (m[1] === 'jpeg' && sig.startsWith('ffd8')) || (m[1] === 'png' && sig === '89504e47') || (m[1] === 'webp' && buf.subarray(8, 12).toString() === 'WEBP');
  if (!okSig) throw bad('INVALID_PHOTO', 'Suuraan sirrii miti');
  return { mime: `image/${m[1]}`, data: buf };
}

export async function createInspection(ctx, user, body, ip) {
  const { plate, key } = validatePlate(body.plate);
  const observedStatus = body.observed_status;
  if (!['operating', 'not_operating', 'parked'].includes(observedStatus)) throw bad('VALIDATION', 'observed_status invalid', { field: 'observed_status' });
  const lat = num(body.lat, { field: 'lat', min: -90, max: 90 });
  const lng = num(body.lng, { field: 'lng', min: -180, max: 180 });
  const acc = num(body.gps_accuracy, { field: 'gps_accuracy', min: 0, max: 100000 });
  const observedRouteId = num(body.observed_route_id, { field: 'observed_route_id', int: true, min: 1 });
  if (observedRouteId && !(await ctx.db.one('SELECT 1 FROM routes WHERE id = ?', observedRouteId))) throw bad('ROUTE_INVALID', 'Kallattiin hin argamne');
  const passengers = num(body.passengers_onboard, { field: 'passengers_onboard', int: true, min: 0, max: 500 });
  const locationText = str(body.location_text, { field: 'location_text', max: 200 });
  const observedDriver = str(body.observed_driver, { field: 'observed_driver', max: 120 });
  const notes = str(body.notes, { field: 'notes', max: 2000 });
  const photo = parsePhoto(body.photo);
  const kind = user.role === 'station_admin' ? 'surprise' : 'field';

  const now = ctx.clock();
  const { date } = localParts(now, ctx.tz);
  const v = await ctx.db.one('SELECT v.*, r.code route_code FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.plate_key = ?', key);

  // ----- compare field evidence with system records
  const findings = [];
  if (!v) {
    findings.push({ code: 'unregistered', severity: 'high' });
  } else {
    const todayExits = await ctx.db.one(`SELECT COUNT(*) n FROM transactions WHERE vehicle_id = ? AND local_date = ? AND status != 'voided'`, v.id, date);
    if (observedRouteId && observedRouteId !== v.route_id) {
      const obs = await ctx.db.one('SELECT code FROM routes WHERE id = ?', observedRouteId);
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
    const norm = (x) => String(x).toLowerCase().replace(/\s+/g, ' ');
    if (observedDriver && norm(observedDriver) !== norm(v.driver_name)) {
      findings.push({ code: 'driver_mismatch', severity: 'low', system: v.driver_name, observed: observedDriver });
    }
  }

  const id = await ctx.db.tx(async (t) => {
    const r = await t.one(`INSERT INTO inspections(kind,vehicle_id,plate,inspector_id,at,local_date,lat,lng,gps_accuracy,location_text,
        observed_route_id,observed_status,passengers_onboard,observed_driver,has_photo,notes,findings,discrepancy_count)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
    kind, v?.id ?? null, v?.plate ?? plate, user.id, now.toISOString(), date, lat, lng, acc, locationText,
    observedRouteId, observedStatus, passengers, observedDriver, !!photo, notes, JSON.stringify(findings), findings.length);
    if (photo) await t.run('INSERT INTO inspection_photos(inspection_id, mime, data) VALUES (?,?,?)', r.id, photo.mime, photo.data);
    if (v) {
      await t.run('INSERT INTO vehicle_events(vehicle_id,event_type,detail,actor_id,at) VALUES (?,?,?,?,?)',
        v.id, 'inspected', JSON.stringify({ inspection_id: r.id, kind, findings: findings.map((f) => f.code) }), user.id, now.toISOString());
    }
    await audit({ ...ctx, db: t }, user, 'inspection.create', 'inspection', r.id,
      { plate, kind, observed_status: observedStatus, findings: findings.map((f) => f.code), lat, lng }, ip);
    return r.id;
  });

  for (const f of findings) {
    const type = f.code === 'route_violation' ? 'route_violation' : f.code === 'unregistered' ? 'unregistered_vehicle' : 'inspection_mismatch';
    await raiseAlert(ctx, {
      type, severity: f.severity,
      title: FINDING_LABELS[f.code],
      message: `${v?.plate ?? plate}: ${FINDING_LABELS[f.code]}${f.system ? ` (sirna: ${f.system}, dirree: ${f.observed})` : ''} — ${user.full_name}${locationText ? `, ${locationText}` : ''}.`,
      ref_type: 'inspection', ref_id: id, dedup_key: `insp:${id}:${f.code}`, data: { finding: f, lat, lng }
    });
  }
  const result = await getInspection(ctx, id);
  await publish(ctx, { type: 'inspection', inspection: result });
  return result;
}

export async function getInspection(ctx, id) {
  const i = await ctx.db.one(`SELECT i.*, u.full_name inspector_name, u.role inspector_role, r.code observed_route_code,
      v.route_id system_route_id, vr.code system_route_code, v.status system_status, v.driver_name system_driver
      FROM inspections i JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
      LEFT JOIN vehicles v ON v.id = i.vehicle_id LEFT JOIN routes vr ON vr.id = v.route_id WHERE i.id = ?`, id);
  if (!i) throw notFound('INSPECTION_NOT_FOUND', 'Sakatta\'iinsi hin argamne');
  return { ...i, photo_file: i.has_photo ? `inspection-${i.id}` : null, findings: label(i.findings) };
}

export async function listInspections(ctx, { from, to, plate, only_discrepancies, inspector_id, limit = 200 } = {}) {
  const where = [];
  const args = [];
  if (from) { where.push('i.local_date >= ?'); args.push(from); }
  if (to) { where.push('i.local_date <= ?'); args.push(to); }
  if (plate) { where.push("REPLACE(REPLACE(UPPER(i.plate),' ',''),'-','') LIKE ?"); args.push(`%${plateKey(plate)}%`); }
  if (only_discrepancies === '1' || only_discrepancies === true) where.push('i.discrepancy_count > 0');
  if (inspector_id) { where.push('i.inspector_id = ?'); args.push(Number(inspector_id)); }
  const rows = await ctx.db.all(`SELECT i.*, u.full_name inspector_name, r.code observed_route_code FROM inspections i
      JOIN users u ON u.id = i.inspector_id LEFT JOIN routes r ON r.id = i.observed_route_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.at DESC LIMIT ?`, ...args, Math.min(Number(limit) || 200, 1000));
  return rows.map((i) => ({ ...i, findings: label(i.findings) }));
}

export async function getPhoto(ctx, id) {
  const p = await ctx.db.one('SELECT mime, data FROM inspection_photos WHERE inspection_id = ?', id);
  if (!p) throw notFound('PHOTO_NOT_FOUND', 'Suuraan hin jiru');
  return p;
}
