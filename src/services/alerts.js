// Notification & alert engine. Alerts are de-duplicated by a key, persisted,
// and pushed to dashboards through the live event feed.
import { addDays, localParts, round2, loadSettings } from '../util.js';
import { publish } from '../live.js';

export async function raiseAlert(ctx, a) {
  const now = ctx.clock().toISOString();
  const alert = await ctx.db.one(`INSERT INTO alerts(type,severity,title,message,ref_type,ref_id,dedup_key,data,created_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (dedup_key) DO NOTHING RETURNING *`,
  a.type, a.severity || 'medium', a.title, a.message, a.ref_type || null, a.ref_id ?? null,
  a.dedup_key || null, a.data ? JSON.stringify(a.data) : null, now);
  if (!alert) return null;
  await publish(ctx, { type: 'alert', alert });
  return alert;
}

export async function listAlerts(ctx, { status = 'open', limit = 100, type } = {}) {
  const where = [];
  const args = [];
  if (status === 'open') where.push('a.ack_at IS NULL');
  if (status === 'acked') where.push('a.ack_at IS NOT NULL');
  if (type) { where.push('a.type = ?'); args.push(String(type)); }
  return ctx.db.all(`SELECT a.*, u.full_name ack_by_name FROM alerts a LEFT JOIN users u ON u.id = a.ack_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, ...args, Math.min(Number(limit) || 100, 500));
}

export async function alertCounts(ctx) {
  return ctx.db.all('SELECT severity, COUNT(*) n FROM alerts WHERE ack_at IS NULL GROUP BY severity');
}

export async function ackAlert(ctx, id, user) {
  const r = await ctx.db.run('UPDATE alerts SET ack_by = ?, ack_at = ? WHERE id = ? AND ack_at IS NULL', user.id, ctx.clock().toISOString(), id);
  return r.changes > 0;
}

// ---------------------------------------------------------------- analysis
const money = (n) => round2(n).toLocaleString('en-US', { minimumFractionDigits: 2 });

/**
 * Runs the analysis at most once per configured interval across all
 * instances (atomic claim in the meta table). Used on Vercel, where there is
 * no always-on scheduler: dashboard/live requests and the daily cron call it.
 */
export async function maybeRunAnalysis(ctx) {
  const s = await loadSettings(ctx.db);
  const every = s.num('analysis_interval_minutes', 10) * 60_000;
  const now = ctx.clock();
  const claim = await ctx.db.one(`INSERT INTO meta(key, value) VALUES ('last_analysis_at', ?)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      WHERE meta.value::timestamptz < ?::timestamptz RETURNING key`, now.toISOString(), new Date(now.getTime() - every).toISOString());
  if (!claim) return null;
  return runAnalysis(ctx);
}

/**
 * Automatic analysis. Compares live figures with history, taking the time of
 * day into account (today until the current hour is compared with the same
 * span of earlier days) so a quiet morning is not mistaken for a drop.
 */
export async function runAnalysis(ctx) {
  const { db } = ctx;
  const now = ctx.clock();
  const { date: today, hour } = localParts(now, ctx.tz);
  const s = await loadSettings(db);
  const raised = [];
  const push = async (a) => { const r = await raiseAlert(ctx, a); if (r) raised.push(r); };

  const startHour = s.num('operating_start_hour', 5);
  const endHour = s.num('operating_end_hour', 21);
  const inOperatingHours = hour >= startHour && hour <= endHour;
  const dropPct = s.num('revenue_drop_pct', 30);

  // 1. Unexpected revenue drop (same-hour comparison against the last 7 days).
  if (hour >= startHour + 2) {
    const cutoff = Math.min(hour, endHour + 1);
    const todayRev = (await db.one(`SELECT COALESCE(SUM(effective_amount),0) s FROM transactions
                                    WHERE local_date = ? AND local_hour < ? AND status != 'voided'`, today, cutoff)).s;
    const base = await db.one(`SELECT COALESCE(SUM(effective_amount),0) s, COUNT(DISTINCT local_date) d FROM transactions
                               WHERE local_date BETWEEN ? AND ? AND local_hour < ? AND status != 'voided'`, addDays(today, -7), addDays(today, -1), cutoff);
    const avg = base.d ? base.s / 7 : 0;
    if (avg > 0 && todayRev < avg * (1 - dropPct / 100)) {
      const pct = Math.round((1 - todayRev / avg) * 100);
      await push({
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
    const yRev = (await db.one("SELECT COALESCE(SUM(effective_amount),0) s FROM transactions WHERE local_date = ? AND status != 'voided'", y)).s;
    const base = (await db.one("SELECT COALESCE(SUM(effective_amount),0) s FROM transactions WHERE local_date BETWEEN ? AND ? AND status != 'voided'",
      addDays(y, -7), addDays(y, -1))).s / 7;
    if (base > 0 && yRev < base * (1 - dropPct / 100)) {
      const pct = Math.round((1 - yRev / base) * 100);
      await push({
        type: 'revenue_drop', severity: pct >= 50 ? 'high' : 'medium',
        title: 'Galiin kaleessaa gadi bu\'e',
        message: `Galiin guyyaa ${y} ${money(yRev)} — giddugaleessa torbee (${money(base)}) irraa %${pct} gadi.`,
        dedup_key: `revenue_drop_day:${y}`, data: { date: y, revenue: yRev, baseline: base, pct }
      });
    }
  }

  // 2. Payment officers recording very few transactions (vs peers today and vs own history).
  const lowPct = s.num('officer_low_pct', 40);
  if (inOperatingHours && hour >= startHour + 3) {
    const officers = await db.all(`SELECT u.id, u.full_name,
        (SELECT COUNT(*) FROM transactions t WHERE t.officer_id = u.id AND t.local_date = ?) today,
        (SELECT COUNT(*) FROM transactions t WHERE t.officer_id = u.id AND t.local_date BETWEEN ? AND ? AND t.local_hour < ?) hist
      FROM users u WHERE u.role = 'payment_officer' AND u.active`, today, addDays(today, -14), addDays(today, -1), hour + 1);
    const counts = officers.filter((o) => o.today > 0).map((o) => o.today).sort((a, b) => a - b);
    const median = counts.length ? counts[Math.floor(counts.length / 2)] : 0;
    for (const o of officers) {
      const ownAvg = o.hist / 14;
      const lowVsPeers = counts.length >= 2 && median >= 10 && o.today > 0 && o.today < median * (lowPct / 100);
      const lowVsSelf = ownAvg >= 10 && o.today < ownAvg * (lowPct / 100) && o.today > 0;
      if (lowVsPeers || lowVsSelf) {
        await push({
          type: 'officer_low_activity', severity: 'medium',
          title: 'Hojjetaan kaffaltii transaction baay\'ee xiqqaa galmeesse',
          message: `${o.full_name}: har'a transaction ${o.today} qofa (hojjettoota biroo giddugaleessa ${median}, seenaa isaa ${Math.round(ownAvg)}).`,
          ref_type: 'user', ref_id: o.id, dedup_key: `officer_low:${o.id}:${today}`, data: { today: o.today, median, ownAvg }
        });
      }
    }
  }

  // 3. Vehicles that have not served for a long time.
  const idleDays = s.num('idle_days_threshold', 3);
  const idle = await db.all(`SELECT v.id, v.plate, v.registered_at,
        (SELECT MAX(local_date) FROM transactions t WHERE t.vehicle_id = v.id AND t.status != 'voided') last_date
      FROM vehicles v WHERE v.status = 'active'`);
  for (const v of idle) {
    const ref = v.last_date || localParts(new Date(v.registered_at), ctx.tz).date;
    const gap = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ref}T00:00:00Z`)) / 86400000);
    if (gap >= idleDays) {
      await push({
        type: 'vehicle_idle', severity: gap >= idleDays * 2 ? 'high' : 'medium',
        title: 'Konkolaataan yeroo dheeraaf tajaajila hin kennine',
        message: `${v.plate}: guyyoota ${gap}f ba'umsi galmaa'e hin jiru (dirqama tajaajilaa). Ba'umsa dhumaa: ${v.last_date || '—'}.`,
        ref_type: 'vehicle', ref_id: v.id, dedup_key: `vehicle_idle:${v.id}:${today}`, data: { gap, last: v.last_date }
      });
    }
  }
  if (raised.length) await publish(ctx, { type: 'analysis', count: raised.length });
  return raised;
}
