// Notification & alert engine. Alerts are de-duplicated by a key, persisted,
// and pushed live to connected dashboards through the event bus.
import { plain, plainAll } from '../db.js';
import { addDays, localParts, round2, settingNum } from '../util.js';

export function raiseAlert(ctx, a) {
  const now = ctx.clock().toISOString();
  const r = ctx.db.prepare(`INSERT OR IGNORE INTO alerts(type,severity,title,message,ref_type,ref_id,dedup_key,data,created_at)
                            VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(a.type, a.severity || 'medium', a.title, a.message, a.ref_type || null, a.ref_id ?? null,
      a.dedup_key || null, a.data ? JSON.stringify(a.data) : null, now);
  if (!r.changes) return null;
  const alert = plain(ctx.db.prepare('SELECT * FROM alerts WHERE id = ?').get(Number(r.lastInsertRowid)));
  ctx.bus.emit('event', { type: 'alert', alert });
  return alert;
}

export function listAlerts(ctx, { status = 'open', limit = 100, type } = {}) {
  const where = [];
  const args = [];
  if (status === 'open') where.push('ack_at IS NULL');
  if (status === 'acked') where.push('ack_at IS NOT NULL');
  if (type) { where.push('type = ?'); args.push(type); }
  const sql = `SELECT a.*, u.full_name ack_by_name FROM alerts a LEFT JOIN users u ON u.id = a.ack_by
               ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY a.created_at DESC, a.id DESC LIMIT ?`;
  return plainAll(ctx.db.prepare(sql).all(...args, Math.min(Number(limit) || 100, 500)));
}

export function alertCounts(ctx) {
  return plainAll(ctx.db.prepare(`SELECT severity, COUNT(*) n FROM alerts WHERE ack_at IS NULL GROUP BY severity`).all());
}

export function ackAlert(ctx, id, user) {
  const r = ctx.db.prepare('UPDATE alerts SET ack_by = ?, ack_at = ? WHERE id = ? AND ack_at IS NULL')
    .run(user.id, ctx.clock().toISOString(), id);
  return r.changes > 0;
}

// ---------------------------------------------------------------- analysis
const money = (n) => round2(n).toLocaleString('en-US', { minimumFractionDigits: 2 });

/**
 * Periodic automatic analysis. Compares live figures with history, taking the
 * time of day into account (today until the current hour is compared with the
 * same span of earlier days) so that a quiet morning is not mistaken for a drop.
 */
export function runAnalysis(ctx) {
  const { db } = ctx;
  const now = ctx.clock();
  const { date: today, hour } = localParts(now, ctx.tz);
  const raised = [];
  const push = (a) => { const r = raiseAlert(ctx, a); if (r) raised.push(r); };

  const startHour = settingNum(db, 'operating_start_hour', 5);
  const endHour = settingNum(db, 'operating_end_hour', 21);
  const inOperatingHours = hour >= startHour && hour <= endHour;

  // 1. Unexpected revenue drop (same-hour comparison against last 7 days).
  const dropPct = settingNum(db, 'revenue_drop_pct', 30);
  if (hour >= startHour + 2) {
    const cutoff = Math.min(hour, endHour + 1);
    const todayRev = db.prepare(`SELECT COALESCE(SUM(effective_amount),0) s FROM transactions
                                 WHERE local_date = ? AND local_hour < ? AND status != 'voided'`).get(today, cutoff).s;
    const base = db.prepare(`SELECT COALESCE(SUM(effective_amount),0) s, COUNT(DISTINCT local_date) d FROM transactions
                             WHERE local_date BETWEEN ? AND ? AND local_hour < ? AND status != 'voided'`)
      .get(addDays(today, -7), addDays(today, -1), cutoff);
    const avg = base.d ? base.s / 7 : 0;
    if (avg > 0 && todayRev < avg * (1 - dropPct / 100)) {
      const pct = Math.round((1 - todayRev / avg) * 100);
      push({
        type: 'revenue_drop', severity: pct >= 50 ? 'high' : 'medium',
        title: 'Galiin guyyaa haala hin eegamneen gadi bu\'e',
        message: `Galiin har'aa hanga sa'aatii ${cutoff}:00tti ${money(todayRev)} — giddugaleessa guyyoota 7 darbanii (${money(avg)}) irraa %${pct} gadi.`,
        dedup_key: `revenue_drop:${today}`, data: { today: todayRev, baseline: avg, pct, cutoff }
      });
    }
  }
  // Yesterday's full-day comparison (catches drops after closing time).
  {
    const y = addDays(today, -1);
    const yRev = db.prepare(`SELECT COALESCE(SUM(effective_amount),0) s FROM transactions WHERE local_date = ? AND status != 'voided'`).get(y).s;
    const base = db.prepare(`SELECT COALESCE(SUM(effective_amount),0) s FROM transactions WHERE local_date BETWEEN ? AND ? AND status != 'voided'`)
      .get(addDays(y, -7), addDays(y, -1)).s / 7;
    if (base > 0 && yRev < base * (1 - dropPct / 100)) {
      const pct = Math.round((1 - yRev / base) * 100);
      push({
        type: 'revenue_drop', severity: pct >= 50 ? 'high' : 'medium',
        title: 'Galiin kaleessaa gadi bu\'e',
        message: `Galiin guyyaa ${y} ${money(yRev)} — giddugaleessa torbee (${money(base)}) irraa %${pct} gadi.`,
        dedup_key: `revenue_drop_day:${y}`, data: { date: y, revenue: yRev, baseline: base, pct }
      });
    }
  }

  // 2. Payment officers recording very few transactions (vs peers today and vs own history).
  const lowPct = settingNum(db, 'officer_low_pct', 40);
  if (inOperatingHours && hour >= startHour + 3) {
    const officers = plainAll(db.prepare(`SELECT u.id, u.full_name,
        (SELECT COUNT(*) FROM transactions t WHERE t.officer_id = u.id AND t.local_date = ?) today,
        (SELECT COUNT(*) FROM transactions t WHERE t.officer_id = u.id AND t.local_date BETWEEN ? AND ? AND t.local_hour < ?) hist
      FROM users u WHERE u.role = 'payment_officer' AND u.active = 1`).all(today, addDays(today, -14), addDays(today, -1), hour + 1));
    const counts = officers.filter((o) => o.today > 0).map((o) => o.today).sort((a, b) => a - b);
    const median = counts.length ? counts[Math.floor(counts.length / 2)] : 0;
    for (const o of officers) {
      const ownAvg = o.hist / 14;
      const lowVsPeers = counts.length >= 2 && median >= 10 && o.today > 0 && o.today < median * (lowPct / 100);
      const lowVsSelf = ownAvg >= 10 && o.today < ownAvg * (lowPct / 100) && o.today > 0;
      if (lowVsPeers || lowVsSelf) {
        push({
          type: 'officer_low_activity', severity: 'medium',
          title: 'Hojjetaan kaffaltii transaction baay\'ee xiqqaa galmeesse',
          message: `${o.full_name}: har'a transaction ${o.today} qofa (hojjettoota biroo giddugaleessa ${median}, seenaa isaa ${Math.round(ownAvg)}).`,
          ref_type: 'user', ref_id: o.id, dedup_key: `officer_low:${o.id}:${today}`,
          data: { today: o.today, median, ownAvg }
        });
      }
    }
  }

  // 3. Vehicles that have not served for a long time.
  const idleDays = settingNum(db, 'idle_days_threshold', 3);
  const idle = plainAll(db.prepare(`SELECT v.id, v.plate, v.registered_at,
        (SELECT MAX(local_date) FROM transactions t WHERE t.vehicle_id = v.id AND t.status != 'voided') last_date
      FROM vehicles v WHERE v.status = 'active'`).all());
  for (const v of idle) {
    const ref = v.last_date || localParts(new Date(v.registered_at), ctx.tz).date;
    const gap = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ref}T00:00:00Z`)) / 86400000);
    if (gap >= idleDays) {
      push({
        type: 'vehicle_idle', severity: gap >= idleDays * 2 ? 'high' : 'medium',
        title: 'Konkolaataan yeroo dheeraaf tajaajila hin kennine',
        message: `${v.plate}: guyyoota ${gap}f ba'umsi galmaa'e hin jiru (dirqama tajaajilaa). Ba'umsa dhumaa: ${v.last_date || '—'}.`,
        ref_type: 'vehicle', ref_id: v.id, dedup_key: `vehicle_idle:${v.id}:${today}`, data: { gap, last: v.last_date }
      });
    }
  }
  if (raised.length) ctx.bus.emit('event', { type: 'analysis', count: raised.length });
  return raised;
}
