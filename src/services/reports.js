// Daily / weekly / monthly / yearly reports (JSON + CSV export).
import { isYmd, localParts, periodRange, bad } from '../util.js';
import { analytics } from './analytics.js';

export async function buildReport(ctx, period, date) {
  const today = localParts(ctx.clock(), ctx.tz).date;
  const d = date || today;
  if (!isYmd(d)) throw bad('VALIDATION', 'date must be YYYY-MM-DD', { field: 'date' });
  const { from, to } = periodRange(period, d);
  const [a, station, inspections, alerts] = await Promise.all([
    analytics(ctx, { from, to: to > today ? today : to }),
    ctx.db.one("SELECT value FROM settings WHERE key = 'station_name'"),
    ctx.db.all(`SELECT i.id, i.at, i.plate, i.kind, i.observed_status, i.discrepancy_count, i.findings, u.full_name inspector_name
        FROM inspections i JOIN users u ON u.id = i.inspector_id WHERE i.local_date BETWEEN ? AND ? ORDER BY i.at DESC`, from, to),
    ctx.db.all(`SELECT type, severity, COUNT(*) n FROM alerts
        WHERE (created_at AT TIME ZONE ?)::date BETWEEN ? AND ? GROUP BY type, severity`, ctx.tz, from, to)
  ]);
  return {
    station: station?.value, period, from, to, generated_at: ctx.clock().toISOString(),
    totals: a.totals,
    series: a.series,
    by_route: a.by_route,
    by_vehicle: a.by_vehicle,
    officers: a.officers,
    low_service: a.low_service,
    stopped: a.stopped,
    drops: a.drops,
    suspicious: a.suspicious,
    inspections: inspections.map((i) => ({ ...i, findings: (i.findings || []).map((f) => f.code) })),
    alerts
  };
}
const esc = (v) => {
  if (v == null) return '';
  const s = String(v);
  // Neutralise spreadsheet formula injection.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return /[",\n;]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};
const row = (arr) => arr.map(esc).join(',');

export function reportCsv(r) {
  const out = [];
  out.push(row(['Gabaasa', r.station]), row(['Yeroo', r.period, r.from, r.to]), row(['Qophaa\'e', r.generated_at]), '');
  out.push(row(['Waliigala']), row(['Ba\'umsa', 'Galii dhugaa', 'Galii eegamu', 'Garaagarummaa', 'Sadarkaa walitti qabuu', 'Jijjiirama %']));
  out.push(row([r.totals.exits, r.totals.revenue, r.totals.expected, r.totals.gap, r.totals.collection_rate, r.totals.change_pct]), '');
  out.push(row(['Galii guyyaa']), row(['Guyyaa', 'Ba\'umsa', 'Galii', 'Eegamu']));
  for (const d of r.series) out.push(row([d.date, d.exits, d.revenue, d.expected]));
  out.push('', row(['Galii kallattii tajaajilaa']), row(['Koodii', 'Maqaa', 'Kaffaltii', 'Konkolaataa', 'Ba\'umsa', 'Galii', 'Eegamu', 'Indeksii fedhii']));
  for (const x of r.by_route) out.push(row([x.code, x.name, x.fee, x.active_vehicles, x.exits, x.revenue, x.expected, x.demand_index]));
  out.push('', row(['Galii konkolaataa']), row(['Gabatee', 'Kallattii', 'Haala', 'Ba\'umsa', 'Galii', 'Guyyoota tajaajilaa', 'Sadarkaa tajaajilaa']));
  for (const v of r.by_vehicle) out.push(row([v.plate, v.route_code, v.status, v.exits, v.revenue, v.service_days, v.service_ratio]));
  out.push('', row(['Raawwii hojjettoota kaffaltii']), row(['Maqaa', 'Ba\'umsa', 'Galii', 'Guyyoota', 'Guyyaatti', 'Sirreeffama', 'Dhorkame']));
  for (const o of r.officers) out.push(row([o.full_name, o.exits, o.revenue, o.days_worked, o.per_day, o.adjustments, o.blocked]));
  out.push('', row(['Sirreeffama / haqama']), row(['Transaction', 'Gabatee', 'Gosa', 'Hanga duraa', 'Hanga haaraa', 'Haala', 'Sababa']));
  for (const a of r.suspicious.adjustments) out.push(row([a.tx_no, a.plate, a.type, a.amount, a.new_amount, a.state, a.reason]));
  out.push('', row(['Sakatta\'iinsa']), row(['Yeroo', 'Gabatee', 'Gosa', 'Sakatta\'aa', 'Argannoo']));
  for (const i of r.inspections) out.push(row([i.at, i.plate, i.kind, i.inspector_name, i.findings.join(' | ')]));
  return '﻿' + out.join('\r\n');
}
