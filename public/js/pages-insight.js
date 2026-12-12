// Administrator insight pages: real-time dashboard, analytics, reports, alerts.
import { t } from './i18n.js';
import {
  get, post, html, raw, $, esc, fmtMoney, fmtMoneyShort, fmtNum, fmtPct, fmtDateTime, fmtTime, today, addDays, toast, errMsg,
  tableHtml, vstatus, txstatus, badge, sevBadge, debounce
} from './core.js';
import { lineChart, barChart, hBars } from './charts.js';
import { onLive, session } from './app.js';

const delta = (cur, prev) => {
  if (!prev) return '';
  const p = ((cur - prev) / prev) * 100;
  const cls = p >= 0 ? 'up' : 'down';
  return html`<span class="delta ${cls}">${p >= 0 ? '▲' : '▼'} ${fmtNum(Math.abs(p), 0)}%</span>`;
};
const dayLabel = (d) => d.slice(5).replace('-', '/');

// ============================================================ DASHBOARD
export async function dashboardPage(main, { onCleanup }) {
  main.innerHTML = html`<div class="page dash">
    <div class="page-head"><div><h1>${t('nav_dashboard')}</h1><p class="muted" id="dash-stamp"></p></div>
      <div class="btn-row"><a class="btn btn-ghost" href="#inspect">⌖ ${t('surprise_title')}</a><button class="btn btn-ghost" id="dash-refresh">↻ ${t('refresh')}</button></div></div>
    <div id="dash-body"><div class="loading">${t('loading')}</div></div></div>`.html;

  const render = (d) => {
    if (!$('#dash-body')) return; // page was left while a refresh was in flight
    const r = d.revenue;
    const collection = r.expected_now ? r.today / r.expected_now : null;
    const blocked = d.movement.blocked_today.reduce((a, b) => a + b.n, 0);
    $('#dash-stamp').textContent = `${t('live')} · ${fmtDateTime(d.generated_at)}`;
    $('#dash-body').innerHTML = html`
      <div class="kpis">
        <a class="kpi kpi-hero" href="#analytics"><span>${t('kpi_rev_today')}</span><b>${fmtMoney(r.today)}</b>
          <small>${delta(r.today, r.yesterday_same_time)} ${t('vs_yesterday')} (${fmtMoney(r.yesterday_same_time)})</small>
          <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round((collection || 0) * 100)}" aria-label="${t('kpi_collection')}"><i style="width:${Math.min(100, (collection || 0) * 100).toFixed(1)}%"></i></div>
          <small>${t('kpi_expected_now')}: ${fmtMoney(r.expected_now)} · ${t('kpi_collection')}: <b>${fmtPct(collection)}</b></small>
          <small>${t('kpi_expected_full')}: ${fmtMoney(r.expected_today)}</small></a>
        <div class="kpi"><span>${t('kpi_exits')}</span><b>${fmtNum(d.movement.exits_today)}</b><small>${t('kpi_entries')}: ${fmtNum(d.movement.entries_today)}</small></div>
        <a class="kpi" href="#vehicles"><span>${t('kpi_registered')}</span><b>${fmtNum(d.vehicles.total)}</b>
          <small>${fmtNum(d.vehicles.active)} ${t('kpi_active')} · ${fmtNum(d.vehicles.suspended)} ${t('kpi_suspended')}</small></a>
        <div class="kpi"><span>${t('kpi_served')}</span><b>${fmtNum(d.vehicles.served_today)}</b>
          <small class="${d.vehicles.not_serving ? 'warn-text' : ''}">${t('kpi_not_serving')} (${d.vehicles.idle_days_threshold}+): ${fmtNum(d.vehicles.not_serving)}</small></div>
      </div>
      <div class="kpis kpis-sm">
        <div class="kpi"><span>${t('kpi_rev_week')}</span><b>${fmtMoney(r.week)}</b><small>${t('kpi_expected')}: ${fmtMoneyShort(r.expected_week)} · ${fmtPct(r.expected_week ? r.week / r.expected_week : null)}</small></div>
        <div class="kpi"><span>${t('kpi_rev_month')}</span><b>${fmtMoney(r.month)}</b><small>${t('kpi_expected')}: ${fmtMoneyShort(r.expected_month)} · ${fmtPct(r.expected_month ? r.month / r.expected_month : null)}</small></div>
        <div class="kpi"><span>${t('kpi_rev_year')}</span><b>${fmtMoney(r.year)}</b><small>${t('exits')}: ${fmtNum(r.exits_year)}</small></div>
        <a class="kpi" href="#alerts"><span>${t('open_alerts')}</span><b>${fmtNum(d.open_alerts.high + d.open_alerts.medium + d.open_alerts.low)}</b>
          <small>${sevBadge('high')} ${d.open_alerts.high} · ${sevBadge('medium')} ${d.open_alerts.medium}</small></a>
        <a class="kpi" href="#approvals"><span>${t('pending_approvals')}</span><b>${fmtNum(d.adjustments.pending + d.pending_change_requests)}</b>
          <small>${t('adjustments_30d')}: ${fmtNum(d.adjustments.voided || 0)} / ${fmtNum(d.adjustments.corrected || 0)}</small></a>
        <div class="kpi"><span>${t('blocked_today')}</span><b class="${blocked ? 'warn-text' : ''}">${fmtNum(blocked)}</b>
          <small>${d.movement.blocked_today.map((b) => `${b.reason}: ${b.n}`).join(' · ') || '—'}</small></div>
      </div>
      <div class="grid-2-1">
        <section class="card"><h2>${t('chart_trend')}</h2><div id="ch-trend"></div></section>
        <section class="card"><h2>${t('chart_routes')}</h2><div id="ch-routes"></div></section>
      </div>
      <div class="grid-2">
        <section class="card"><h2>${t('chart_hourly')}</h2><div id="ch-hourly"></div></section>
        <section class="card"><h2>${t('officer_perf')}</h2>${tableHtml([
          { label: t('officer'), key: 'full_name' }, { label: t('exits'), num: true, render: (o) => fmtNum(o.exits) },
          { label: t('revenue'), num: true, render: (o) => fmtMoney(o.revenue) },
          { label: t('time'), render: (o) => (o.first_at ? `${fmtTime(o.first_at)}–${fmtTime(o.last_at)}` : '—') },
          { label: t('blocked'), num: true, key: 'blocked' }
        ], d.officers_today.filter((o) => o.active || o.exits))}</section>
      </div>
      <section class="card"><h2>${t('recent_tx')} <span class="live-pill"><i class="pulse"></i>${t('live')}</span></h2><div id="recent-tx" class="scroll-y">${tableHtml([
        { label: t('time'), render: (x) => fmtTime(x.created_at) }, { label: t('tx_no'), key: 'tx_no' }, { label: t('plate'), render: (x) => html`<b>${x.plate}</b>` },
        { label: t('route'), key: 'route_code' }, { label: t('officer'), key: 'officer_name' }, { label: t('amount'), num: true, render: (x) => fmtMoney(x.effective_amount) },
        { label: t('status'), render: (x) => txstatus(x.status) }
      ], d.recent)}</div></section>`.html;

    const drawCharts = () => {
      lineChart($('#ch-trend'), {
        data: d.trend, x: (p) => dayLabel(p.date), yFormat: fmtMoneyShort,
        series: [{ key: 'revenue', label: t('actual'), cls: 'series-1' }, { key: 'expected', label: t('expected'), cls: 'series-ref', dashed: true }],
        tipFormat: (p) => `${esc(t('actual'))}: <b>${esc(fmtMoney(p.revenue))}</b><br>${esc(t('expected'))}: ${esc(fmtMoney(p.expected))}${p.partial ? ` (${esc(t('so_far'))})` : ''}<br>${esc(t('exits'))}: ${esc(fmtNum(p.exits))}`
      });
      hBars($('#ch-routes'), { data: d.by_route_today.filter((x) => x.active_vehicles || x.revenue), value: (x) => x.revenue, ref: (x) => x.expected, refLabel: t('expected'), valueLabel: t('actual'),
        label: (x) => x.code, sub: (x) => `${x.exits} ${t('exits')}`, valueFormat: fmtMoneyShort });
      const hours = d.hourly_today.filter((h) => h.hour >= 4 && h.hour <= 22);
      barChart($('#ch-hourly'), { data: hours, value: (h) => h.exits, label: (h) => `${h.hour}`, yFormat: (v) => fmtNum(v), highlight: (h) => h.hour === d.hour,
        tipFormat: (h) => `${esc(t('exits'))}: <b>${h.exits}</b><br>${esc(t('revenue'))}: ${esc(fmtMoney(h.revenue))}` });
    };
    drawCharts();
    window.__redraw = drawCharts;
  };

  const load = async () => render(await get('/api/dashboard'));
  const throttled = debounce(load, 800);
  await load();
  $('#dash-refresh').addEventListener('click', load);
  onLive((ev) => { if (['exit', 'exit_blocked', 'entry', 'alert', 'inspection', 'adjustment', 'change_request'].includes(ev.type)) throttled(); });
  const timer = setInterval(load, 60_000);
  const onResize = () => window.__redraw?.();
  window.addEventListener('chart-resize', onResize);
  onCleanup(() => { clearInterval(timer); window.removeEventListener('chart-resize', onResize); window.__redraw = null; });
}

// ============================================================ ANALYTICS
export async function analyticsPage(main, { onCleanup }) {
  const d = today();
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1>${t('an_title')}</h1></div><button class="btn btn-ghost" id="run-an">⟳ ${t('run_analysis')}</button></div>
    <form class="filters card" id="an-f">
      <div class="seg-btns" role="group">
        <button type="button" data-range="7">7</button><button type="button" data-range="30" class="on">30</button><button type="button" data-range="90">90</button><button type="button" data-range="365">365</button>
      </div>
      <label>${t('from')}<input type="date" name="from" value="${addDays(d, -29)}"></label><label>${t('to')}<input type="date" name="to" value="${d}"></label>
      <button class="btn btn-primary">${t('generate')}</button></form>
    <div id="an-body"><div class="loading">${t('loading')}</div></div></div>`.html;
  const f = $('#an-f');
  let last = null;
  const load = async () => {
    const a = await get(`/api/analytics?from=${f.from.value}&to=${f.to.value}`);
    last = a;
    const T = a.totals;
    $('#an-body').innerHTML = html`
      <div class="kpis">
        <div class="kpi kpi-hero"><span>${t('revenue')} (${a.days})</span><b>${fmtMoney(T.revenue)}</b><small>${delta(T.revenue, T.prev_revenue)} ${t('an_compare_prev')} (${fmtMoney(T.prev_revenue)})</small></div>
        <div class="kpi"><span>${t('expected')}</span><b>${fmtMoney(T.expected)}</b><small>${t('kpi_collection')}: <b>${fmtPct(T.collection_rate)}</b></small></div>
        <div class="kpi"><span>${t('gap')}</span><b class="${T.gap > 0 ? 'warn-text' : ''}">${fmtMoney(T.gap)}</b><small>${t('expected')} − ${t('actual')}</small></div>
        <div class="kpi"><span>${t('exits')}</span><b>${fmtNum(T.exits)}</b><small>${delta(T.exits, T.prev_exits)} · ${fmtNum(T.exits / a.days, 1)} / ${t('daily').toLowerCase()}</small></div>
      </div>
      <section class="card"><h2>${t('an_daily')}</h2><div id="a-trend"></div>
        <details><summary>${t('view')} — ${t('date')}</summary>${tableHtml([
          { label: t('date'), key: 'date' }, { label: t('exits'), num: true, key: 'exits' }, { label: t('actual'), num: true, render: (x) => fmtMoney(x.revenue) },
          { label: t('expected'), num: true, render: (x) => fmtMoney(x.expected) },
          { label: '%', num: true, render: (x) => (x.change_pct == null ? '—' : html`<span class="${x.change_pct < 0 ? 'down' : 'up'}">${x.change_pct > 0 ? '+' : ''}${fmtNum(x.change_pct, 1)}%</span>`) }
        ], [...a.series].reverse())}</details></section>
      <div class="grid-2">
        <section class="card"><h2>${t('an_drops')} <span class="count">${a.drops.length}</span></h2>${tableHtml([
          { label: t('date'), key: 'date' }, { label: t('actual'), num: true, render: (x) => fmtMoney(x.revenue) },
          { label: t('baseline'), num: true, render: (x) => fmtMoney(x.baseline) }, { label: t('drop'), num: true, render: (x) => html`<b class="down">−${fmtNum(x.drop_pct, 0)}%</b>` }
        ], a.drops)}</section>
        <section class="card"><h2>${t('suspicious')}</h2>
          <p class="small">${t('blocked')}: ${a.suspicious.blocked.map((b) => `${b.reason} ${b.n}`).join(' · ') || '0'} · ${t('nav_inspections')}: ${a.suspicious.inspections_with_findings}</p>
          ${tableHtml([{ label: t('tx_no'), key: 'tx_no' }, { label: t('plate'), key: 'plate' }, { label: t('kind'), render: (x) => (x.type === 'void' ? t('adj_void') : t('adj_correct')) },
            { label: t('officer'), key: 'officer_name' }, { label: t('status'), render: (x) => badge(t(x.state), x.state === 'approved' ? 'warn' : 'neutral') }], a.suspicious.adjustments.slice(0, 20))}</section>
      </div>
      <section class="card"><h2>${t('an_routes')}</h2><div class="grid-2"><div id="a-routes"></div><div>${tableHtml([
        { label: t('code'), key: 'code' }, { label: t('vehicles'), num: true, key: 'active_vehicles' }, { label: t('exits'), num: true, key: 'exits' },
        { label: t('actual'), num: true, render: (x) => fmtMoney(x.revenue) }, { label: t('expected'), num: true, render: (x) => fmtMoney(x.expected) },
        { label: t('demand_index'), num: true, render: (x) => (x.demand_index == null ? '—' : html`<span class="${x.demand_index < 0.7 ? 'down' : x.demand_index > 1.1 ? 'up' : ''}">${fmtNum(x.demand_index, 2)}</span>`) }
      ], a.by_route)}</div></div></section>
      <div class="grid-2">
        <section class="card"><h2>${t('an_hourly')}</h2><div id="a-hourly"></div></section>
        <section class="card"><h2>${t('an_weekday')}</h2><div id="a-weekday"></div></section>
      </div>
      <section class="card"><h2>${t('an_officers')}</h2>${tableHtml([
        { label: t('officer'), key: 'full_name' }, { label: t('exits'), num: true, render: (o) => fmtNum(o.exits) }, { label: t('revenue'), num: true, render: (o) => fmtMoney(o.revenue) },
        { label: t('service_days'), num: true, key: 'days_worked' }, { label: t('per_day'), num: true, render: (o) => fmtNum(o.per_day, 1) },
        { label: t('adjustments'), num: true, render: (o) => html`${o.adjustments} <small class="muted">(${fmtPct(o.adjustment_rate, 1)})</small>` },
        { label: t('blocked'), num: true, key: 'blocked' }
      ], a.officers)}</section>
      <div class="grid-2">
        <section class="card"><h2>${t('an_low')} <span class="count">${a.low_service.length}</span></h2>${tableHtml([
          { label: t('plate'), render: (v) => html`<a href="#vehicles/${v.id}">${v.plate}</a>` }, { label: t('route'), key: 'route_code' },
          { label: t('exits'), num: true, render: (v) => `${v.exits} / ${fmtNum(v.expected_exits)}` },
          { label: t('service_ratio'), num: true, render: (v) => html`<b class="down">${fmtPct(v.service_ratio)}</b>` }
        ], a.low_service.slice(0, 30))}</section>
        <section class="card"><h2>${t('an_stopped')} <span class="count">${a.stopped.length}</span></h2>${tableHtml([
          { label: t('plate'), render: (v) => html`<a href="#vehicles/${v.id}">${v.plate}</a>` }, { label: t('route'), key: 'route_code' },
          { label: t('status'), render: (v) => vstatus(v.status) }, { label: t('last_exit'), render: (v) => v.last_date || '—' },
          { label: t('idle_days'), num: true, render: (v) => (v.idle_days == null ? '—' : html`<b class="down">${v.idle_days}</b>`) }
        ], a.stopped.slice(0, 30))}</section>
      </div>
      <section class="card"><h2>${t('an_vehicles')} <span class="count">${a.by_vehicle.length}</span></h2><div class="scroll-y">${tableHtml([
        { label: t('plate'), render: (v) => html`<a href="#vehicles/${v.id}">${v.plate}</a>` }, { label: t('route'), key: 'route_code' }, { label: t('status'), render: (v) => vstatus(v.status) },
        { label: t('exits'), num: true, key: 'exits' }, { label: t('revenue'), num: true, render: (v) => fmtMoney(v.revenue) },
        { label: t('service_days'), num: true, key: 'service_days' }, { label: t('service_ratio'), num: true, render: (v) => fmtPct(v.service_ratio) }
      ], a.by_vehicle)}</div></section>`.html;
    draw();
  };
  const WD = ['Dil', 'Wix', 'Kib', 'Rob', 'Kam', 'Jim', 'San']; // Dilbata … Sanbata
  const WD_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const draw = () => {
    const a = last;
    if (!a) return;
    lineChart($('#a-trend'), { data: a.series, x: (p) => dayLabel(p.date), yFormat: fmtMoneyShort,
      series: [{ key: 'revenue', label: t('actual'), cls: 'series-1' }, { key: 'expected', label: t('expected'), cls: 'series-ref', dashed: true }],
      tipFormat: (p) => `${esc(t('actual'))}: <b>${esc(fmtMoney(p.revenue))}</b><br>${esc(t('expected'))}: ${esc(fmtMoney(p.expected))}${p.change_pct != null ? `<br>Δ ${p.change_pct > 0 ? '+' : ''}${esc(fmtNum(p.change_pct, 1))}%` : ''}` });
    hBars($('#a-routes'), { data: a.by_route, value: (x) => x.revenue, ref: (x) => x.expected, refLabel: t('expected'), valueLabel: t('actual'), label: (x) => x.code, sub: (x) => x.name, valueFormat: fmtMoneyShort });
    barChart($('#a-hourly'), { data: a.hourly.filter((h) => h.hour >= 4 && h.hour <= 22), value: (h) => h.avg_exits, label: (h) => `${h.hour}`, yFormat: (v) => fmtNum(v, 1),
      tipFormat: (h) => `${esc(t('exits'))}: <b>${fmtNum(h.avg_exits, 1)}</b> / ${esc(t('daily').toLowerCase())}` });
    const names = (document.documentElement.lang === 'en' ? WD_EN : WD);
    barChart($('#a-weekday'), { data: [1, 2, 3, 4, 5, 6, 0].map((i) => a.weekday[i]), value: (w) => w.avg_revenue, label: (w) => names[w.weekday], yFormat: fmtMoneyShort,
      tipFormat: (w) => `${esc(t('revenue'))}: <b>${esc(fmtMoney(w.avg_revenue))}</b><br>${esc(t('exits'))}: ${fmtNum(w.avg_exits, 1)}` });
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); load(); });
  f.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => {
    f.querySelectorAll('[data-range]').forEach((x) => x.classList.toggle('on', x === b));
    f.to.value = today(); f.from.value = addDays(today(), -(+b.dataset.range - 1)); load();
  }));
  $('#run-an').addEventListener('click', async () => {
    try { const r = await post('/api/analytics/run'); toast(`${t('nav_alerts')}: ${r.raised.length}`, r.raised.length ? 'warn' : 'good'); } catch (err) { toast(errMsg(err), 'bad'); }
  });
  window.addEventListener('chart-resize', draw);
  onCleanup(() => window.removeEventListener('chart-resize', draw));
  await load();
}

// ============================================================== REPORTS
export async function reportsPage(main) {
  main.innerHTML = html`<div class="page">
    <div class="page-head no-print"><h1>${t('nav_reports')}</h1></div>
    <form class="filters card no-print" id="rep-f">
      <label>${t('period')}<select name="period">${['daily', 'weekly', 'monthly', 'yearly'].map((p) => html`<option value="${p}">${t(p)}</option>`)}</select></label>
      <label>${t('date')}<input type="date" name="date" value="${today()}"></label>
      <button class="btn btn-primary">${t('generate')}</button>
      <button type="button" class="btn btn-ghost" id="rep-print">🖶 ${t('print')}</button>
      <a class="btn btn-ghost" id="rep-csv" href="#">⇩ ${t('export_csv')}</a>
    </form>
    <div id="rep-body" class="report"></div></div>`.html;
  const f = $('#rep-f');
  const load = async () => {
    const q = `period=${f.period.value}&date=${f.date.value}`;
    $('#rep-csv').href = `/api/reports/export.csv?${q}`;
    const r = await get(`/api/reports?${q}`);
    const T = r.totals;
    $('#rep-body').innerHTML = html`
      <header class="report-head"><h2>${r.station}</h2><h3>${t('nav_reports')} — ${t(r.period)}: ${r.from} → ${r.to}</h3><p class="muted small">${fmtDateTime(r.generated_at)} · ${session.user.full_name}</p></header>
      <div class="kpis">
        <div class="kpi"><span>${t('actual')}</span><b>${fmtMoney(T.revenue)}</b><small>${delta(T.revenue, T.prev_revenue)} ${t('an_compare_prev')}</small></div>
        <div class="kpi"><span>${t('expected')}</span><b>${fmtMoney(T.expected)}</b><small>${t('kpi_collection')}: ${fmtPct(T.collection_rate)}</small></div>
        <div class="kpi"><span>${t('gap')}</span><b>${fmtMoney(T.gap)}</b></div>
        <div class="kpi"><span>${t('exits')}</span><b>${fmtNum(T.exits)}</b></div>
      </div>
      ${r.period !== 'daily' ? html`<section class="card"><h3>${t('an_daily')}</h3>${tableHtml([{ label: t('date'), key: 'date' }, { label: t('exits'), num: true, key: 'exits' },
        { label: t('actual'), num: true, render: (x) => fmtMoney(x.revenue) }, { label: t('expected'), num: true, render: (x) => fmtMoney(x.expected) }], r.series.filter((x) => x.exits || x.expected))}</section>` : ''}
      <section class="card"><h3>${t('an_routes')}</h3>${tableHtml([{ label: t('code'), key: 'code' }, { label: t('name'), key: 'name' }, { label: t('exits'), num: true, key: 'exits' },
        { label: t('actual'), num: true, render: (x) => fmtMoney(x.revenue) }, { label: t('expected'), num: true, render: (x) => fmtMoney(x.expected) }, { label: t('demand_index'), num: true, render: (x) => fmtNum(x.demand_index, 2) }], r.by_route)}</section>
      <section class="card"><h3>${t('an_officers')}</h3>${tableHtml([{ label: t('officer'), key: 'full_name' }, { label: t('exits'), num: true, key: 'exits' },
        { label: t('revenue'), num: true, render: (o) => fmtMoney(o.revenue) }, { label: t('per_day'), num: true, render: (o) => fmtNum(o.per_day, 1) },
        { label: t('adjustments'), num: true, key: 'adjustments' }, { label: t('blocked'), num: true, key: 'blocked' }], r.officers.filter((o) => o.exits || o.blocked))}</section>
      <div class="grid-2">
        <section class="card"><h3>${t('an_low')}</h3>${tableHtml([{ label: t('plate'), key: 'plate' }, { label: t('route'), key: 'route_code' }, { label: t('service_ratio'), num: true, render: (v) => fmtPct(v.service_ratio) }], r.low_service.slice(0, 25))}</section>
        <section class="card"><h3>${t('an_stopped')}</h3>${tableHtml([{ label: t('plate'), key: 'plate' }, { label: t('status'), render: (v) => vstatus(v.status) }, { label: t('idle_days'), num: true, render: (v) => v.idle_days ?? '—' }], r.stopped.slice(0, 25))}</section>
      </div>
      <section class="card"><h3>${t('suspicious')}</h3>${tableHtml([{ label: t('tx_no'), key: 'tx_no' }, { label: t('plate'), key: 'plate' }, { label: t('kind'), key: 'type' },
        { label: t('amount'), num: true, render: (a) => `${fmtNum(a.amount, 2)} → ${a.type === 'void' ? '0' : fmtNum(a.new_amount, 2)}` }, { label: t('status'), key: 'state' }, { label: t('reason'), key: 'reason', wrap: true }], r.suspicious.adjustments)}</section>
      <section class="card"><h3>${t('nav_inspections')}</h3>${tableHtml([{ label: t('time'), render: (i) => fmtDateTime(i.at) }, { label: t('plate'), key: 'plate' },
        { label: t('inspector'), key: 'inspector_name' }, { label: t('findings'), render: (i) => i.findings.join(', ') || '✓' }], r.inspections.slice(0, 50))}</section>
      <section class="card"><h3>${t('nav_alerts')}</h3>${tableHtml([{ label: t('kind'), key: 'type' }, { label: t('severity'), render: (a) => sevBadge(a.severity) }, { label: t('total'), num: true, key: 'n' }], r.alerts)}</section>`.html;
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('#rep-print').addEventListener('click', () => window.print());
  await load();
}

// =============================================================== ALERTS
export async function alertsPage(main) {
  main.innerHTML = html`<div class="page">
    <div class="page-head"><h1>${t('nav_alerts')}</h1></div>
    <div class="filters card"><div class="seg-btns" role="group" id="al-seg">
      <button type="button" data-s="open" class="on">${t('status_open')}</button><button type="button" data-s="acked">${t('status_acked')}</button><button type="button" data-s="all">${t('all')}</button></div></div>
    <div id="al-list"></div></div>`.html;
  let status = 'open';
  const load = async () => {
    const r = await get(`/api/alerts?status=${status}&limit=300`);
    if (!$('#al-list')) return;
    $('#al-list').innerHTML = r.rows.length ? html`<ul class="alert-list">${r.rows.map((a) => html`<li class="alert-item sev-${a.severity} ${a.ack_at ? 'acked' : ''}">
        <div class="ai-main"><div class="ai-head">${sevBadge(a.severity)} <b>${a.title}</b> <span class="muted small">${fmtDateTime(a.created_at)}</span></div>
          <p>${a.message}</p>
          ${a.ref_type === 'vehicle' ? html`<a class="small" href="#vehicles/${a.ref_id}">${t('view')} →</a>` : a.ref_type === 'inspection' ? html`<a class="small" href="#inspections">${t('view')} →</a>` : a.ref_type === 'transaction' ? html`<a class="small" href="#transactions">${t('view')} →</a>` : ''}
          ${a.ack_at ? html`<div class="muted small">✓ ${t('acked')}: ${a.ack_by_name} · ${fmtDateTime(a.ack_at)}</div>` : ''}</div>
        ${a.ack_at ? '' : html`<button class="btn btn-sm btn-ghost" data-ack="${a.id}">${t('acknowledge')}</button>`}</li>`)}</ul>`.html : html`<div class="card empty">${t('none')}</div>`.html;
  };
  $('#al-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-s]'); if (!b) return;
    status = b.dataset.s; $('#al-seg').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); load();
  });
  $('#al-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ack]'); if (!b) return;
    await post(`/api/alerts/${b.dataset.ack}/ack`);
    const c = $('#alert-count'); if (c) { c.textContent = String(Math.max(0, +c.textContent - 1)); c.hidden = +c.textContent === 0; }
    load();
  });
  onLive((ev) => { if (ev.type === 'alert') load(); });
  await load();
}

export { raw };
