// Revenue & performance analytics, computed live from stored transactions.
// Expected revenue = Σ over days of Σ over vehicles that were active and
// registered that day of (route fee × expected trips per vehicle per day).
import { addDays, daysBetween, localParts, periodRange, round2, loadSettings, weekday } from '../util.js';

const NOT_VOID = "status != 'voided'";

function dateSeries(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Expected revenue per day for [from, to]. */
export async function expectedByDay(ctx, from, to) {
  const [vehicles, changes] = await Promise.all([
    ctx.db.all(`SELECT v.id, v.registered_at, v.status, r.fee, r.expected_trips_per_day e
                FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE r.active`),
    // Days a vehicle was suspended/retired are excluded using the approved change-request timeline.
    ctx.db.all(`SELECT vehicle_id, new_value, decided_at FROM vehicle_change_requests
                WHERE state = 'approved' AND type IN ('suspend_service','resume_service','retire') ORDER BY decided_at`)
  ]);
  const timeline = new Map();
  for (const c of changes) {
    if (!timeline.has(c.vehicle_id)) timeline.set(c.vehicle_id, []);
    timeline.get(c.vehicle_id).push({ date: localParts(new Date(c.decided_at), ctx.tz).date, status: c.new_value });
  }
  // Status on a given day: replay approved status changes; without history, the current status applies.
  const statusOn = (v, d) => {
    const tl = timeline.get(v.id);
    if (!tl) return v.status;
    let s = 'active';
    for (const ev of tl) if (ev.date <= d) s = ev.status;
    return s;
  };
  const regDate = new Map(vehicles.map((v) => [v.id, localParts(new Date(v.registered_at), ctx.tz).date]));
  const res = {};
  for (const d of dateSeries(from, to)) {
    let s = 0;
    for (const v of vehicles) {
      if (regDate.get(v.id) > d) continue;
      if (statusOn(v, d) !== 'active') continue;
      s += v.fee * v.e;
    }
    res[d] = round2(s);
  }
  return res;
}

/**
 * Share of a normal day's exits that happen before the given local hour,
 * learned from the last 28 days (accounts for working hours / demand peaks).
 */
export async function dayShareUntil(ctx, today, hourExclusive, settings) {
  const r = await ctx.db.one(`SELECT COUNT(*) n, COALESCE(SUM(CASE WHEN local_hour < ? THEN 1 ELSE 0 END),0) b FROM transactions
                              WHERE local_date BETWEEN ? AND ? AND ${NOT_VOID}`, hourExclusive, addDays(today, -28), addDays(today, -1));
  if (!r.n) {
    const s = settings || await loadSettings(ctx.db);
    const start = s.num('operating_start_hour', 5);
    const end = s.num('operating_end_hour', 21) + 1;
    return Math.max(0, Math.min(1, (hourExclusive - start) / Math.max(1, end - start)));
  }
  return r.b / r.n;
}

export async function revenueSeries(ctx, from, to) {
  const now = localParts(ctx.clock(), ctx.tz);
  const [rows, exp, share] = await Promise.all([
    ctx.db.all(`SELECT local_date d, COUNT(*) n, COALESCE(SUM(effective_amount),0) s
                FROM transactions WHERE local_date BETWEEN ? AND ? AND ${NOT_VOID} GROUP BY local_date`, from, to),
    expectedByDay(ctx, from, to),
    from <= now.date && now.date <= to ? dayShareUntil(ctx, now.date, now.hour + 1) : 1
  ]);
  const map = new Map(rows.map((r) => [r.d, r]));
  return dateSeries(from, to).filter((d) => d <= now.date).map((d) => ({
    date: d, exits: map.get(d)?.n || 0, revenue: round2(map.get(d)?.s || 0),
    // today: expected so far (time-of-day aware); full-day value kept separately
    expected: d === now.date ? round2((exp[d] || 0) * share) : exp[d] || 0,
    expected_full: exp[d] || 0, partial: d === now.date
  }));
}

async function sumRange(ctx, from, to, hourCutoff) {
  const r = hourCutoff != null
    ? await ctx.db.one(`SELECT COUNT(*) n, COALESCE(SUM(effective_amount),0) s FROM transactions
                        WHERE local_date BETWEEN ? AND ? AND ${NOT_VOID} AND local_hour < ?`, from, to, hourCutoff)
    : await ctx.db.one(`SELECT COUNT(*) n, COALESCE(SUM(effective_amount),0) s FROM transactions
                        WHERE local_date BETWEEN ? AND ? AND ${NOT_VOID}`, from, to);
  return { exits: r.n, revenue: round2(r.s) };
}

/** Real-time dashboard payload. */
export async function dashboard(ctx) {
  const db = ctx.db;
  const now = ctx.clock();
  const { date: today, hour } = localParts(now, ctx.tz);
  const yesterday = addDays(today, -1);
  const week = periodRange('weekly', today);
  const month = periodRange('monthly', today);
  const year = periodRange('yearly', today);
  const s = await loadSettings(db);
  const idleDays = s.num('idle_days_threshold', 3);

  const [vc, served, entries, todayS, ySameTime, yFull, weekS, monthS, yearS, monthSeries, share, blockedToday, adj30,
    pendingAdjustments, pendingChanges, alertRows, notServing, trend, byRoute, officers, hourlyToday, recent] = await Promise.all([
    db.all('SELECT status, COUNT(*) n FROM vehicles GROUP BY status'),
    db.one(`SELECT COUNT(DISTINCT vehicle_id) n FROM transactions WHERE local_date = ? AND ${NOT_VOID}`, today),
    db.one('SELECT COUNT(*) n FROM entries WHERE local_date = ?', today),
    sumRange(ctx, today, today),
    sumRange(ctx, yesterday, yesterday, hour + 1),
    sumRange(ctx, yesterday, yesterday),
    sumRange(ctx, week.from, today),
    sumRange(ctx, month.from, today),
    sumRange(ctx, year.from, today),
    revenueSeries(ctx, week.from < month.from ? week.from : month.from, today),
    dayShareUntil(ctx, today, hour + 1, s),
    db.all('SELECT reason, COUNT(*) n FROM exit_attempts WHERE local_date = ? GROUP BY reason', today),
    db.one(`SELECT
        COALESCE(SUM(CASE WHEN type='void' AND state='approved' THEN 1 ELSE 0 END),0) voided,
        COALESCE(SUM(CASE WHEN type='correct' AND state='approved' THEN 1 ELSE 0 END),0) corrected
        FROM tx_adjustments WHERE (requested_at AT TIME ZONE ?)::date >= ?`, ctx.tz, addDays(today, -30)),
    db.one("SELECT COUNT(*) n FROM tx_adjustments WHERE state = 'pending'"),
    db.one("SELECT COUNT(*) n FROM vehicle_change_requests WHERE state = 'pending'"),
    db.all('SELECT severity, COUNT(*) n FROM alerts WHERE ack_at IS NULL GROUP BY severity'),
    db.one(`SELECT COUNT(*) n FROM vehicles v WHERE v.status = 'active' AND NOT EXISTS
        (SELECT 1 FROM transactions t WHERE t.vehicle_id = v.id AND t.local_date >= ? AND t.${NOT_VOID})`, addDays(today, -idleDays + 1)),
    revenueSeries(ctx, addDays(today, -29), today),
    revenueByRoute(ctx, today, today),
    officerPerformance(ctx, today, today),
    hourly(ctx, today, today),
    db.all(`SELECT t.id, t.tx_no, t.plate, t.amount, t.effective_amount, t.status, t.officer_name, t.created_at, r.code route_code
            FROM transactions t JOIN routes r ON r.id = t.route_id ORDER BY t.created_at DESC, t.id DESC LIMIT 12`)
  ]);
  const vehicleCounts = Object.fromEntries(vc.map((r) => [r.status, r.n]));
  const openAlerts = Object.fromEntries(alertRows.map((r) => [r.severity, r.n]));
  const totalVehicles = Object.values(vehicleCounts).reduce((a, b) => a + b, 0);
  const sumExp = (from) => monthSeries.filter((d) => d.date >= from).reduce((a, b) => a + b.expected, 0);
  const expToday = monthSeries.find((d) => d.date === today)?.expected_full || 0;

  return {
    generated_at: now.toISOString(),
    today, hour,
    currency: s.currency || 'ETB',
    vehicles: { total: totalVehicles, active: vehicleCounts.active || 0, suspended: vehicleCounts.suspended || 0, retired: vehicleCounts.retired || 0,
      served_today: served.n, not_serving: notServing.n, idle_days_threshold: idleDays },
    movement: { entries_today: entries.n, exits_today: todayS.exits, blocked_today: blockedToday },
    revenue: {
      today: todayS.revenue, yesterday_same_time: ySameTime.revenue, yesterday: yFull.revenue,
      week: weekS.revenue, month: monthS.revenue, year: yearS.revenue,
      expected_today: round2(expToday), expected_now: round2(expToday * share), day_share: round2(share),
      expected_week: round2(sumExp(week.from)), expected_month: round2(sumExp(month.from)),
      exits_week: weekS.exits, exits_month: monthS.exits, exits_year: yearS.exits
    },
    adjustments: { ...adj30, pending: pendingAdjustments.n },
    pending_change_requests: pendingChanges.n,
    open_alerts: { high: openAlerts.high || 0, medium: openAlerts.medium || 0, low: openAlerts.low || 0 },
    trend, by_route_today: byRoute, officers_today: officers, hourly_today: hourlyToday, recent
  };
}

export async function revenueByRoute(ctx, from, to) {
  const days = daysBetween(from, to) + 1;
  const rows = await ctx.db.all(`SELECT r.id, r.code, r.name, r.fee, r.expected_trips_per_day,
      (SELECT COUNT(*) FROM vehicles v WHERE v.route_id = r.id AND v.status = 'active') active_vehicles,
      COUNT(t.id) exits, COALESCE(SUM(t.effective_amount),0) revenue
      FROM routes r LEFT JOIN transactions t ON t.route_id = r.id AND t.local_date BETWEEN ? AND ? AND t.${NOT_VOID}
      GROUP BY r.id ORDER BY revenue DESC, r.code`, from, to);
  return rows.map((r) => {
    const expectedTrips = r.active_vehicles * r.expected_trips_per_day * days;
    return {
      ...r, revenue: round2(r.revenue), expected: round2(expectedTrips * r.fee),
      // Demand index: realised trips vs planned trips (passenger demand / supply proxy).
      demand_index: expectedTrips ? round2(r.exits / expectedTrips) : null
    };
  });
}

export async function revenueByVehicle(ctx, from, to, limit = 500) {
  const days = daysBetween(from, to) + 1;
  const rows = await ctx.db.all(`SELECT v.id, v.plate, v.status, v.owner_name, v.driver_name, r.code route_code, r.fee, r.expected_trips_per_day,
      COUNT(t.id) exits, COALESCE(SUM(t.effective_amount),0) revenue, COUNT(DISTINCT t.local_date) service_days, MAX(t.local_date) last_date
      FROM vehicles v JOIN routes r ON r.id = v.route_id
      LEFT JOIN transactions t ON t.vehicle_id = v.id AND t.local_date BETWEEN ? AND ? AND t.${NOT_VOID}
      GROUP BY v.id, r.id ORDER BY revenue DESC, v.plate LIMIT ?`, from, to, limit);
  return rows.map((v) => ({
    ...v, revenue: round2(v.revenue), expected_exits: round2(v.expected_trips_per_day * days),
    service_ratio: v.expected_trips_per_day ? round2(v.exits / (v.expected_trips_per_day * days)) : null
  }));
}

export async function officerPerformance(ctx, from, to) {
  const rows = await ctx.db.all(`SELECT u.id, u.full_name, u.username, u.active,
      COUNT(t.id) exits, COALESCE(SUM(CASE WHEN t.${NOT_VOID} THEN t.effective_amount END),0) revenue,
      COUNT(DISTINCT t.local_date) days_worked, MIN(t.created_at) first_at, MAX(t.created_at) last_at,
      (SELECT COUNT(*) FROM tx_adjustments a JOIN transactions t2 ON t2.id = a.tx_id
         WHERE t2.officer_id = u.id AND t2.local_date BETWEEN ? AND ? AND a.state = 'approved') adjustments,
      (SELECT COUNT(*) FROM exit_attempts e WHERE e.officer_id = u.id AND e.local_date BETWEEN ? AND ?) blocked
      FROM users u LEFT JOIN transactions t ON t.officer_id = u.id AND t.local_date BETWEEN ? AND ?
      WHERE u.role = 'payment_officer' GROUP BY u.id ORDER BY exits DESC, u.full_name`, from, to, from, to, from, to);
  return rows.map((o) => ({ ...o, revenue: round2(o.revenue), per_day: o.days_worked ? round2(o.exits / o.days_worked) : 0,
    adjustment_rate: o.exits ? round2(o.adjustments / o.exits) : 0 }));
}

export async function hourly(ctx, from, to) {
  const days = daysBetween(from, to) + 1;
  const rows = await ctx.db.all(`SELECT local_hour h, COUNT(*) n, COALESCE(SUM(effective_amount),0) s FROM transactions
                                 WHERE local_date BETWEEN ? AND ? AND ${NOT_VOID} GROUP BY local_hour`, from, to);
  const m = new Map(rows.map((r) => [r.h, r]));
  return Array.from({ length: 24 }, (_, h) => ({ hour: h, exits: m.get(h)?.n || 0, revenue: round2(m.get(h)?.s || 0), avg_exits: round2((m.get(h)?.n || 0) / days) }));
}

export function weekdayProfile(series) {
  const acc = Array.from({ length: 7 }, (_, i) => ({ weekday: i, days: 0, revenue: 0, exits: 0 }));
  for (const d of series) { const w = acc[weekday(d.date)]; w.days++; w.revenue += d.revenue; w.exits += d.exits; }
  return acc.map((w) => ({ ...w, avg_revenue: w.days ? round2(w.revenue / w.days) : 0, avg_exits: w.days ? round2(w.exits / w.days) : 0 }));
}

/** Full analytics bundle for a date range (defaults to the last 30 days). */
export async function analytics(ctx, { from, to } = {}) {
  const today = localParts(ctx.clock(), ctx.tz).date;
  to = to || today;
  from = from || addDays(to, -29);
  if (from > to) [from, to] = [to, from];
  const span = daysBetween(from, to) + 1;
  const s = await loadSettings(ctx.db);
  const dropPct = s.num('revenue_drop_pct', 30);
  const lowPct = s.num('low_service_pct', 50) / 100;
  const idleDays = s.num('idle_days_threshold', 3);

  const [longSeries, prev, vehicles, stoppedRows, adjustments, blocked, inspWithFindings, byRoute, officers, hourlyRows] = await Promise.all([
    revenueSeries(ctx, addDays(from, -7), to),
    sumRange(ctx, addDays(from, -span), addDays(from, -1)),
    revenueByVehicle(ctx, from, to),
    ctx.db.all(`SELECT v.id, v.plate, v.status, v.driver_name, v.owner_name, r.code route_code,
        (SELECT MAX(local_date) FROM transactions t WHERE t.vehicle_id = v.id AND t.${NOT_VOID}) last_date
        FROM vehicles v JOIN routes r ON r.id = v.route_id WHERE v.status != 'retired'`),
    ctx.db.all(`SELECT a.*, t.tx_no, t.plate, t.amount, t.officer_name, u.full_name decided_by_name
        FROM tx_adjustments a JOIN transactions t ON t.id = a.tx_id LEFT JOIN users u ON u.id = a.decided_by
        WHERE t.local_date BETWEEN ? AND ? ORDER BY a.requested_at DESC`, from, to),
    ctx.db.all('SELECT e.reason, COUNT(*) n FROM exit_attempts e WHERE e.local_date BETWEEN ? AND ? GROUP BY e.reason', from, to),
    ctx.db.one('SELECT COUNT(*) n FROM inspections WHERE local_date BETWEEN ? AND ? AND discrepancy_count > 0', from, to),
    revenueByRoute(ctx, from, to),
    officerPerformance(ctx, from, to),
    hourly(ctx, from, to)
  ]);
  const series = longSeries.filter((d) => d.date >= from);
  const cur = { exits: series.reduce((a, b) => a + b.exits, 0), revenue: round2(series.reduce((a, b) => a + b.revenue, 0)) };
  const expected = round2(series.reduce((a, b) => a + b.expected, 0));

  // Day-over-day comparison.
  const dod = series.map((d, i) => ({ ...d, prev: i ? series[i - 1].revenue : null,
    change_pct: i && series[i - 1].revenue ? round2(((d.revenue - series[i - 1].revenue) / series[i - 1].revenue) * 100) : null }));

  // Unexpected drops: completed day below the trailing 7-day mean by more than the threshold.
  const offset = longSeries.length - series.length;
  const drops = [];
  for (let i = Math.max(7, offset); i < longSeries.length; i++) {
    const d = longSeries[i];
    if (d.date >= today) continue;
    const base = longSeries.slice(i - 7, i).reduce((a, b) => a + b.revenue, 0) / 7;
    if (base > 0 && d.revenue < base * (1 - dropPct / 100)) {
      drops.push({ date: d.date, revenue: d.revenue, baseline: round2(base), drop_pct: round2((1 - d.revenue / base) * 100) });
    }
  }

  const lowService = vehicles.filter((v) => v.status === 'active' && v.service_ratio != null && v.service_ratio < lowPct)
    .sort((a, b) => a.service_ratio - b.service_ratio);
  const stopped = stoppedRows
    .map((v) => ({ ...v, idle_days: v.last_date ? daysBetween(v.last_date, today) : null }))
    .filter((v) => v.status === 'suspended' || v.idle_days == null || v.idle_days >= idleDays)
    .sort((a, b) => (b.idle_days ?? 9999) - (a.idle_days ?? 9999));

  return {
    from, to, days: span,
    totals: { ...cur, expected, gap: round2(expected - cur.revenue), collection_rate: expected ? round2(cur.revenue / expected) : null,
      prev_revenue: prev.revenue, prev_exits: prev.exits,
      change_pct: prev.revenue ? round2(((cur.revenue - prev.revenue) / prev.revenue) * 100) : null },
    series: dod, drops,
    by_route: byRoute,
    by_vehicle: vehicles,
    officers,
    hourly: hourlyRows,
    weekday: weekdayProfile(series),
    low_service: lowService,
    stopped,
    suspicious: { adjustments, blocked, inspections_with_findings: inspWithFindings.n }
  };
}
