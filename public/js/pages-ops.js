// Operational pages: payment/exit, vehicles, routes, transactions, approvals, inspections.
import { t } from './i18n.js';
import {
  get, post, patch, html, raw, $, $$, esc, fmtMoney, fmtNum, fmtDateTime, fmtTime, today, addDays, toast, errMsg,
  modal, formData, tableHtml, debounce, vstatus, txstatus, reqstate, badge, compressImage, fmtPct
} from './core.js';
import { onLive, can, session } from './app.js';

const VTYPES = ['minibus', 'midibus', 'bus', 'taxi', 'other'];
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

// ======================================================= PAYMENT & EXIT
export async function exitPage(main) {
  main.innerHTML = html`<div class="page exit-page">
    <div class="page-head"><div><h1>${t('exit_title')}</h1><p class="muted">${t('exit_help')}</p></div></div>
    <div class="exit-grid">
      <section class="card exit-card">
        <form id="exit-form" autocomplete="off">
          <label for="plate" class="plate-label">${t('plate')}</label>
          <input id="plate" name="plate" class="plate-input" inputmode="text" autocapitalize="characters" spellcheck="false"
                 placeholder="3-12345 OR" maxlength="20" required aria-describedby="preview">
          <div id="preview" class="preview" aria-live="polite"></div>
          <button id="approve-btn" class="btn btn-approve" type="submit">✔ ${t('approve_exit')}</button>
          <button id="entry-btn" class="btn btn-ghost btn-block" type="button">⇤ ${t('record_entry')}</button>
        </form>
        <p class="muted small center">${t('offline_note')}</p>
      </section>
      <section class="exit-side">
        <div class="kpis kpis-2">
          <div class="kpi"><span>${t('today_my_count')}</span><b id="my-count">—</b></div>
          <div class="kpi"><span>${t('today_my_revenue')}</span><b id="my-rev">—</b></div>
        </div>
        <div id="result" aria-live="assertive"></div>
        <div class="card"><h2>${t('recent_exits')}</h2><div id="recent"></div></div>
      </section>
    </div>
    <div id="print-area" class="print-only"></div>
  </div>`.html;

  const input = $('#plate');
  const preview = $('#preview');
  const btn = $('#approve-btn');
  let idemKey = uuid();
  let lastPlate = '';
  input.focus();

  const loadMine = async () => {
    const d = today();
    const r = await get(`/api/transactions?from=${d}&to=${d}&limit=8`);
    if (!$('#my-count')) return;
    $('#my-count').textContent = fmtNum(r.total);
    $('#my-rev').textContent = fmtMoney(r.amount);
    $('#recent').innerHTML = tableHtml([
      { label: t('time'), render: (x) => fmtTime(x.created_at) },
      { label: t('plate'), render: (x) => html`<b>${x.plate}</b>` },
      { label: t('tx_no'), key: 'tx_no' },
      { label: t('amount'), num: true, render: (x) => fmtMoney(x.effective_amount) },
      { label: t('status'), render: (x) => txstatus(x.status) },
      { label: '', render: (x) => html`<button class="btn btn-sm btn-ghost" data-adj="${x.id}">${t('request_adjustment')}</button>` }
    ], r.rows).html;
  };
  $('#recent').addEventListener('click', (e) => {
    const b = e.target.closest('[data-adj]');
    if (b) adjustmentModal(+b.dataset.adj, loadMine);
  });

  const doPreview = debounce(async () => {
    const p = input.value.trim();
    if (p.replace(/[^A-Za-z0-9]/g, '').length < 3) { preview.innerHTML = ''; return; }
    try {
      const r = await get(`/api/exits/preview?plate=${encodeURIComponent(p)}`);
      if (input.value.trim() !== p) return;
      if (!r.registered) {
        preview.innerHTML = html`<div class="pv pv-bad">⚠ <b>${t('not_registered')}</b></div>`.html;
      } else {
        const v = r.vehicle;
        preview.innerHTML = html`<div class="pv ${v.status === 'active' ? 'pv-good' : 'pv-bad'}">
          <div class="pv-row"><b class="pv-plate">${v.plate}</b>${vstatus(v.status)}</div>
          <div class="pv-row"><span>${v.route_code} · ${v.route_name}</span><b>${fmtMoney(v.fee)}</b></div>
          <div class="pv-row muted small"><span>${t('driver')}: ${v.driver_name}</span><span>${t('last_exit')}: ${r.last_exit ? fmtDateTime(r.last_exit.created_at) : '—'}</span></div></div>`.html;
      }
    } catch { /* preview is advisory only */ }
  }, 300);
  input.addEventListener('input', () => {
    const pos = input.selectionStart;
    input.value = input.value.toUpperCase();
    input.setSelectionRange(pos, pos);
    if (input.value !== lastPlate) idemKey = uuid();
    doPreview();
  });

  $('#exit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const plate = input.value.trim();
    if (!plate || btn.disabled) return;
    btn.disabled = true; btn.classList.add('busy');
    lastPlate = input.value;
    try {
      const r = await post('/api/exits', { plate, idempotency_key: idemKey });
      const x = r.transaction;
      $('#result').innerHTML = html`<div class="receipt card good" id="receipt">
        <div class="receipt-head"><span class="big-check" aria-hidden="true">✔</span><div><h2>${t('exit_success')}</h2><small>${t('receipt')}</small></div></div>
        <dl class="receipt-dl">
          <dt>${t('tx_no')}</dt><dd><b>${x.tx_no}</b></dd>
          <dt>${t('plate')}</dt><dd><b>${x.plate}</b></dd>
          <dt>${t('route')}</dt><dd>${x.route_code} · ${x.origin} → ${x.destination}</dd>
          <dt>${t('amount')}</dt><dd><b>${fmtMoney(x.amount)}</b></dd>
          <dt>${t('officer')}</dt><dd>${x.officer_name}</dd>
          <dt>${t('time')}</dt><dd>${fmtDateTime(x.created_at)}</dd>
        </dl>
        <button class="btn btn-ghost btn-sm" id="print-btn">🖶 ${t('print')}</button></div>`.html;
      $('#print-area').innerHTML = html`<div class="print-receipt"><h2>${session.station}</h2><h3>${t('receipt')}</h3>
        <p>${t('tx_no')}: <b>${x.tx_no}</b></p><p>${t('plate')}: <b>${x.plate}</b></p><p>${t('route')}: ${x.route_code} ${x.origin} → ${x.destination}</p>
        <p>${t('amount')}: <b>${fmtMoney(x.amount)}</b></p><p>${t('officer')}: ${x.officer_name}</p><p>${t('time')}: ${fmtDateTime(x.created_at)}</p>
        <p class="small">#${x.receipt_hash.slice(0, 16)}</p></div>`.html;
      $('#print-btn').addEventListener('click', () => window.print());
      input.value = ''; preview.innerHTML = ''; idemKey = uuid();
      loadMine();
    } catch (err) {
      if (err.status) idemKey = uuid(); // server answered: next attempt is a new request
      $('#result').innerHTML = html`<div class="card bad-card" role="alert"><h2>⚠ ${err.code || t('error')}</h2><p>${errMsg(err)}</p></div>`.html;
    } finally {
      btn.disabled = false; btn.classList.remove('busy'); input.focus(); input.select();
    }
  });

  $('#entry-btn').addEventListener('click', async () => {
    const plate = input.value.trim();
    if (!plate) { input.focus(); return; }
    try {
      const r = await post('/api/entries', { plate });
      toast(r.registered ? `${t('entry_recorded')}: ${plate}` : `⚠ ${t('not_registered')}: ${plate}`, r.registered ? 'good' : 'bad');
      input.value = ''; preview.innerHTML = '';
    } catch (err) { toast(errMsg(err), 'bad'); }
  });

  await loadMine();
  onLive((ev) => { if (ev.type === 'exit') loadMine(); });
}

function adjustmentModal(txId, done) {
  const m = modal(t('request_adjustment'), html`<form id="adj-form" class="form">
    <p class="muted small">${t('adj_note')}</p>
    <fieldset class="seg"><label><input type="radio" name="type" value="correct" checked> ${t('adj_correct')}</label>
      <label><input type="radio" name="type" value="void"> ${t('adj_void')}</label></fieldset>
    <label id="amt-wrap">${t('new_amount')}<input name="new_amount" type="number" min="0" step="0.01"></label>
    <label>${t('reason')}<textarea name="reason" required minlength="5" maxlength="500"></textarea></label>
    <div class="form-actions"><button type="button" class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary">${t('submit')}</button></div>
  </form>`.html);
  const f = $('#adj-form', m.el);
  f.addEventListener('change', () => { $('#amt-wrap', m.el).hidden = f.type.value === 'void'; });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await post(`/api/transactions/${txId}/adjustments`, formData(f));
      toast(t('saved'), 'good'); m.close(); done?.();
    } catch (err) { toast(errMsg(err), 'bad'); }
  });
}

// ========================================================= TRANSACTIONS
export async function transactionsPage(main) {
  const all = can('transactions.view.all');
  const routes = all ? (await get('/api/routes')).rows : [];
  const d = today();
  main.innerHTML = html`<div class="page">
    <div class="page-head"><h1>${all ? t('nav_transactions') : t('nav_my_tx')}</h1></div>
    <form class="filters card" id="tx-filters">
      <label>${t('from')}<input type="date" name="from" value="${addDays(d, -6)}"></label>
      <label>${t('to')}<input type="date" name="to" value="${d}"></label>
      <label>${t('plate')}<input name="plate" placeholder="3-…"></label>
      ${all ? html`<label>${t('route')}<select name="route_id"><option value="">${t('all')}</option>${routes.map((r) => html`<option value="${r.id}">${r.code}</option>`)}</select></label>` : ''}
      <label>${t('status')}<select name="status"><option value="">${t('all')}</option>${['completed', 'corrected', 'voided'].map((s) => html`<option value="${s}">${t(`txs_${s}`)}</option>`)}</select></label>
      <button class="btn btn-primary">${t('search')}</button>
    </form>
    <div class="summary-row" id="tx-sum"></div>
    <div class="card" id="tx-list"></div></div>`.html;
  const load = async () => {
    const q = new URLSearchParams(formData($('#tx-filters'))); q.set('limit', '500');
    const r = await get(`/api/transactions?${q}`);
    $('#tx-sum').innerHTML = html`<span>${t('exits')}: <b>${fmtNum(r.total)}</b></span><span>${t('revenue')}: <b>${fmtMoney(r.amount)}</b></span>`.html;
    $('#tx-list').innerHTML = tableHtml([
      { label: t('time'), render: (x) => fmtDateTime(x.created_at) },
      { label: t('tx_no'), render: (x) => html`<a href="#" data-tx="${x.id}">${x.tx_no}</a>` },
      { label: t('plate'), render: (x) => html`<b>${x.plate}</b>` },
      { label: t('route'), key: 'route_code' },
      ...(all ? [{ label: t('officer'), key: 'officer_name' }] : []),
      { label: t('amount'), num: true, render: (x) => (x.effective_amount !== x.amount ? html`<s class="muted">${fmtNum(x.amount, 2)}</s> ${fmtMoney(x.effective_amount)}` : fmtMoney(x.amount)) },
      { label: t('status'), render: (x) => html`${txstatus(x.status)} ${x.pending_adjustments ? badge(t('pending'), 'warn') : ''}` }
    ], r.rows).html;
  };
  $('#tx-filters').addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('#tx-list').addEventListener('click', (e) => {
    const a = e.target.closest('[data-tx]');
    if (a) { e.preventDefault(); txDetail(+a.dataset.tx, load); }
  });
  await load();
}

async function txDetail(id, reload) {
  const x = await get(`/api/transactions/${id}`);
  const m = modal(`${t('tx_no')} ${x.tx_no}`, html`
    <dl class="dl">
      <dt>${t('plate')}</dt><dd><b>${x.plate}</b></dd><dt>${t('route')}</dt><dd>${x.route_code} · ${x.route_name}</dd>
      <dt>${t('amount')}</dt><dd>${fmtMoney(x.amount)}</dd><dt>${t('total')}</dt><dd><b>${fmtMoney(x.effective_amount)}</b></dd>
      <dt>${t('status')}</dt><dd>${txstatus(x.status)}</dd><dt>${t('officer')}</dt><dd>${x.officer_name}</dd>
      <dt>${t('time')}</dt><dd>${fmtDateTime(x.created_at)}</dd><dt>Hash</dt><dd class="mono small">${x.receipt_hash}</dd>
    </dl>
    <h3>${t('adjustments')}</h3>
    ${tableHtml([
      { label: t('date'), render: (a) => fmtDateTime(a.requested_at) },
      { label: t('kind'), render: (a) => (a.type === 'void' ? t('adj_void') : `${t('adj_correct')} → ${fmtMoney(a.new_amount)}`) },
      { label: t('reason'), key: 'reason', wrap: true },
      { label: t('requested_by'), key: 'requested_by_name' },
      { label: t('status'), render: (a) => reqstate(a.state) },
      { label: t('decided_by'), render: (a) => a.decided_by_name || '—' }
    ], x.adjustments)}
    ${x.status !== 'voided' && can('adjustments.request') ? html`<div class="form-actions"><button class="btn btn-primary" id="adj-open">${t('request_adjustment')}</button></div>` : ''}`.html, { wide: true });
  $('#adj-open', m.el)?.addEventListener('click', () => { m.close(); adjustmentModal(id, reload); });
}

// ============================================================ APPROVALS
export async function approvalsPage(outer) {
  outer.innerHTML = '<div id="approvals-root"></div>';
  const main = outer.firstElementChild;
  const load = async () => {
    const [adj, chg] = await Promise.all([get('/api/adjustments?state=pending'), get('/api/change-requests?state=pending')]);
    const routes = (await get('/api/routes')).rows;
    const rname = (id) => routes.find((r) => String(r.id) === String(id))?.code || id;
    const val = (c, v) => (c.type === 'route_change' ? rname(v) : t(`vstatus_${v}`));
    main.innerHTML = html`<div class="page">
      <div class="page-head"><h1>${t('nav_approvals')}</h1></div>
      <section class="card"><h2>${t('adjustments')} <span class="count">${adj.rows.length}</span></h2>
        <p class="muted small">${t('adj_note')}</p>
        ${tableHtml([
          { label: t('tx_no'), key: 'tx_no' }, { label: t('plate'), key: 'plate' },
          { label: t('kind'), render: (a) => (a.type === 'void' ? badge(t('adj_void'), 'bad') : badge(t('adj_correct'), 'warn')) },
          { label: t('amount'), num: true, render: (a) => html`${fmtMoney(a.effective_amount)} → <b>${fmtMoney(a.type === 'void' ? 0 : a.new_amount)}</b>` },
          { label: t('reason'), key: 'reason', wrap: true }, { label: t('requested_by'), key: 'requested_by_name' },
          { label: t('date'), render: (a) => fmtDateTime(a.requested_at) },
          { label: t('actions'), render: (a) => html`<div class="btn-row"><button class="btn btn-sm btn-good" data-adj="${a.id}" data-ok="1">${t('approve')}</button><button class="btn btn-sm btn-bad" data-adj="${a.id}" data-ok="0">${t('reject')}</button></div>` }
        ], adj.rows)}
      </section>
      <section class="card"><h2>${t('change_request')} <span class="count">${chg.rows.length}</span></h2>
        <p class="muted small">${t('service_obligation')}</p>
        ${tableHtml([
          { label: t('plate'), render: (c) => html`<a href="#vehicles/${c.vehicle_id}">${c.plate}</a>` },
          { label: t('kind'), render: (c) => t(`ct_${c.type}`) },
          { label: t('change_request'), render: (c) => `${val(c, c.old_value)} → ${val(c, c.new_value)}` },
          { label: t('reason'), key: 'reason', wrap: true }, { label: t('requested_by'), key: 'requested_by_name' },
          { label: t('date'), render: (c) => fmtDateTime(c.requested_at) },
          { label: t('actions'), render: (c) => html`<div class="btn-row"><button class="btn btn-sm btn-good" data-chg="${c.id}" data-ok="1">${t('approve')}</button><button class="btn btn-sm btn-bad" data-chg="${c.id}" data-ok="0">${t('reject')}</button></div>` }
        ], chg.rows)}
      </section></div>`.html;
  };
  main.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-adj],[data-chg]');
    if (!b) return;
    const approve = b.dataset.ok === '1';
    const note = prompt(`${approve ? t('approve') : t('reject')} — ${t('note')} ${t('optional')}`, '');
    if (note === null) return;
    try {
      if (b.dataset.adj) await post(`/api/adjustments/${b.dataset.adj}/decision`, { approve, note });
      else await post(`/api/change-requests/${b.dataset.chg}/decision`, { approve, note });
      toast(t('saved'), 'good');
      load();
    } catch (err) { toast(errMsg(err), 'bad'); }
  });
  await load();
  onLive((ev) => { if (ev.type === 'adjustment' || ev.type === 'change_request') load(); });
}

// ============================================================= VEHICLES
export async function vehiclesPage(main, { params }) {
  if (params[0]) return vehicleDetail(main, +params[0]);
  const routes = (await get('/api/routes')).rows;
  main.innerHTML = html`<div class="page">
    <div class="page-head"><h1>${t('nav_vehicles')}</h1>${can('vehicles.manage') ? html`<button class="btn btn-primary" id="add-v">+ ${t('register_vehicle')}</button>` : ''}</div>
    <p class="muted small">${t('service_obligation')}</p>
    <form class="filters card" id="v-filters">
      <label class="grow">${t('search')}<input name="q" placeholder="${t('plate')} / ${t('owner')} / ${t('driver')}"></label>
      <label>${t('route')}<select name="route_id"><option value="">${t('all')}</option>${routes.map((r) => html`<option value="${r.id}">${r.code} · ${r.name}</option>`)}</select></label>
      <label>${t('status')}<select name="status"><option value="">${t('all')}</option>${['active', 'suspended', 'retired'].map((s) => html`<option value="${s}">${t(`vstatus_${s}`)}</option>`)}</select></label>
    </form>
    <div class="card" id="v-list"></div></div>`.html;
  const load = async () => {
    const q = new URLSearchParams(formData($('#v-filters')));
    const r = await get(`/api/vehicles?${q}`);
    $('#v-list').innerHTML = html`<div class="muted small">${t('total')}: ${fmtNum(r.total)}</div>${tableHtml([
      { label: t('plate'), render: (v) => html`<a href="#vehicles/${v.id}"><b>${v.plate}</b></a>` },
      { label: t('route'), render: (v) => `${v.route_code} · ${v.origin} → ${v.destination}` },
      { label: t('owner'), key: 'owner_name' }, { label: t('driver'), key: 'driver_name' },
      { label: t('vehicle_type'), render: (v) => t(`vt_${v.vehicle_type}`) },
      { label: t('status'), render: (v) => vstatus(v.status) },
      { label: t('last_exit'), render: (v) => fmtDateTime(v.last_exit_at) }
    ], r.rows)}`.html;
  };
  $('#v-filters').addEventListener('input', debounce(load, 300));
  $('#v-filters').addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('#add-v')?.addEventListener('click', () => vehicleForm(routes, null, load));
  await load();
}

function vehicleForm(routes, v, done) {
  const isNew = !v;
  const m = modal(isNew ? t('register_vehicle') : t('edit'), html`<form class="form grid-2" id="vf">
    ${isNew ? html`<label>${t('plate')}<input name="plate" required maxlength="20" class="upper"></label>
      <label>${t('route')}<select name="route_id" required>${routes.filter((r) => r.active).map((r) => html`<option value="${r.id}">${r.code} · ${r.name} (${fmtMoney(r.fee)})</option>`)}</select></label>` : ''}
    <label>${t('owner')}<input name="owner_name" required value="${v?.owner_name || ''}"></label>
    <label>${t('owner_phone')}<input name="owner_phone" type="tel" value="${v?.owner_phone || ''}"></label>
    <label>${t('driver')}<input name="driver_name" required value="${v?.driver_name || ''}"></label>
    <label>${t('driver_phone')}<input name="driver_phone" type="tel" value="${v?.driver_phone || ''}"></label>
    <label>${t('driver_license')}<input name="driver_license" value="${v?.driver_license || ''}"></label>
    <label>${t('vehicle_type')}<select name="vehicle_type">${VTYPES.map((x) => html`<option value="${x}" ${raw(v?.vehicle_type === x ? 'selected' : '')}>${t(`vt_${x}`)}</option>`)}</select></label>
    <label>${t('capacity')}<input name="capacity" type="number" min="1" max="200" value="${v?.capacity || ''}"></label>
    <label class="span-2">${t('notes')}<textarea name="notes">${v?.notes || ''}</textarea></label>
    ${isNew ? html`<p class="muted small span-2">${t('service_obligation')}</p>` : ''}
    <div class="form-actions span-2"><button type="button" class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary">${t('save')}</button></div>
  </form>`.html, { wide: true });
  $('#vf', m.el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = formData(e.target);
    if (!isNew) for (const k of ['owner_phone', 'driver_phone', 'driver_license', 'capacity', 'notes']) if (!(k in body)) body[k] = '';
    try {
      const r = isNew ? await post('/api/vehicles', body) : await patch(`/api/vehicles/${v.id}`, body);
      toast(t('saved'), 'good'); m.close(); done?.(r);
    } catch (err) { toast(errMsg(err), 'bad'); }
  });
}

async function vehicleDetail(main, id) {
  const [h, routes] = await Promise.all([get(`/api/vehicles/${id}`), get('/api/routes').then((r) => r.rows)]);
  const v = h.vehicle;
  const pending = (h.change_requests || []).find((c) => c.state === 'pending');
  const rname = (rid) => routes.find((r) => String(r.id) === String(rid))?.code || rid;
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><a href="#vehicles" class="back">← ${t('nav_vehicles')}</a><h1>${v.plate} ${vstatus(v.status)}</h1></div>
      <div class="btn-row">${can('vehicles.manage') ? html`<button class="btn btn-ghost" id="edit-v">${t('edit')}</button><button class="btn btn-primary" id="chg-v" ${raw(pending || v.status === 'retired' ? 'disabled' : '')}>${t('new_change_request')}</button>` : ''}</div></div>
    ${pending ? html`<div class="alert-box warn">${t('change_request')}: ${t(`ct_${pending.type}`)} — ${t('pending')} (${pending.reason})</div>` : ''}
    <div class="grid-3">
      <section class="card"><h2>${t('details')}</h2><dl class="dl">
        <dt>${t('route')}</dt><dd><b>${v.route_code}</b> · ${v.origin} → ${v.destination}</dd><dt>${t('fee')}</dt><dd>${fmtMoney(v.route_fee)}</dd>
        <dt>${t('owner')}</dt><dd>${v.owner_name} ${v.owner_phone ? `· ${v.owner_phone}` : ''}</dd>
        <dt>${t('driver')}</dt><dd>${v.driver_name} ${v.driver_phone ? `· ${v.driver_phone}` : ''}</dd>
        <dt>${t('driver_license')}</dt><dd>${v.driver_license || '—'}</dd>
        <dt>${t('vehicle_type')}</dt><dd>${t(`vt_${v.vehicle_type}`)} ${v.capacity ? `· ${v.capacity}` : ''}</dd>
        <dt>${t('registered_at')}</dt><dd>${fmtDateTime(v.registered_at)}</dd><dt>${t('notes')}</dt><dd>${v.notes || '—'}</dd></dl></section>
      <section class="card stat-card"><h2>${t('revenue')}</h2><div class="kpis kpis-1">
        <div class="kpi"><span>${t('exits')}</span><b>${fmtNum(h.stats.exits)}</b></div>
        <div class="kpi"><span>${t('revenue')}</span><b>${fmtMoney(h.stats.revenue)}</b></div>
        <div class="kpi"><span>${t('service_days')}</span><b>${fmtNum(h.stats.service_days)}</b></div></div></section>
      <section class="card"><h2>${t('events')}</h2><ul class="timeline">${h.events.slice(0, 15).map((e) => html`<li><b>${t(`ev_${e.event_type}`)}</b> <span class="muted small">${fmtDateTime(e.at)} · ${e.actor_name || ''}</span>${e.detail ? html`<div class="small mono">${summarizeDetail(e.detail)}</div>` : ''}</li>`)}</ul></section>
    </div>
    <section class="card"><h2>${t('pay_exit_history')}</h2><div class="scroll-y">${tableHtml([
      { label: t('time'), render: (x) => fmtDateTime(x.created_at) }, { label: t('tx_no'), key: 'tx_no' }, { label: t('route'), key: 'route_code' },
      { label: t('officer'), key: 'officer_name' }, { label: t('amount'), num: true, render: (x) => fmtMoney(x.effective_amount) }, { label: t('status'), render: (x) => txstatus(x.status) }
    ], h.transactions.slice(0, 100))}</div></section>
    <div class="grid-2">
      <section class="card"><h2>${t('nav_inspections')}</h2>${tableHtml([
        { label: t('time'), render: (i) => fmtDateTime(i.at) }, { label: t('inspector'), key: 'inspector_name' },
        { label: t('observed_status'), render: (i) => t(`os_${i.observed_status}`) },
        { label: t('findings'), render: (i) => findingsBadges(i.findings) }
      ], h.inspections || [])}</section>
      <section class="card"><h2>${t('change_request')}</h2>${tableHtml([
        { label: t('date'), render: (c) => fmtDateTime(c.requested_at) }, { label: t('kind'), render: (c) => t(`ct_${c.type}`) },
        { label: '', render: (c) => (c.type === 'route_change' ? `${rname(c.old_value)} → ${rname(c.new_value)}` : '') },
        { label: t('status'), render: (c) => reqstate(c.state) }, { label: t('decided_by'), render: (c) => c.decided_by_name || '—' }
      ], h.change_requests || [])}</section></div></div>`.html;
  const reload = () => vehicleDetail(main, id);
  $('#edit-v')?.addEventListener('click', () => vehicleForm(routes, v, reload));
  $('#chg-v')?.addEventListener('click', () => {
    const m = modal(t('new_change_request'), html`<form class="form" id="cf">
      <p class="muted small">${t('service_obligation')}</p>
      <label>${t('kind')}<select name="type">
        <option value="route_change">${t('ct_route_change')}</option>
        ${v.status === 'active' ? html`<option value="suspend_service">${t('ct_suspend_service')}</option>` : ''}
        ${v.status === 'suspended' ? html`<option value="resume_service">${t('ct_resume_service')}</option>` : ''}
        <option value="retire">${t('ct_retire')}</option></select></label>
      <label id="nr">${t('new_route')}<select name="new_route_id">${routes.filter((r) => r.active && r.id !== v.route_id).map((r) => html`<option value="${r.id}">${r.code} · ${r.name}</option>`)}</select></label>
      <label>${t('reason')}<textarea name="reason" required minlength="3"></textarea></label>
      <div class="form-actions"><button type="button" class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary">${t('submit')}</button></div></form>`.html);
    const f = $('#cf', m.el);
    f.addEventListener('change', () => { $('#nr', m.el).hidden = f.type.value !== 'route_change'; });
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = formData(f);
      if (body.type !== 'route_change') delete body.new_route_id;
      try { await post(`/api/vehicles/${id}/change-requests`, body); toast(t('saved'), 'good'); m.close(); reload(); } catch (err) { toast(errMsg(err), 'bad'); }
    });
  });
}

function summarizeDetail(json) {
  try {
    const d = JSON.parse(json);
    return Object.entries(d).slice(0, 4).map(([k, v]) => `${k}: ${typeof v === 'object' && v ? (v.from !== undefined ? `${v.from ?? '—'} → ${v.to ?? '—'}` : JSON.stringify(v)) : v}`).join(' · ');
  } catch { return json; }
}
export function findingsBadges(findings) {
  if (!findings.length) return badge('✓', 'good');
  return raw(findings.map((f) => badge(f.label || f.code, f.severity === 'high' ? 'bad' : f.severity === 'medium' ? 'warn' : 'neutral').html).join(' '));
}

// =============================================================== ROUTES
export async function routesPage(main) {
  const load = async () => {
    const rows = (await get('/api/routes')).rows;
    main.innerHTML = html`<div class="page">
      <div class="page-head"><h1>${t('nav_routes')}</h1><button class="btn btn-primary" id="add-r">+ ${t('add_route')}</button></div>
      <div class="card">${tableHtml([
        { label: t('code'), render: (r) => html`<b>${r.code}</b>` }, { label: t('name'), key: 'name' },
        { label: t('origin'), render: (r) => `${r.origin} → ${r.destination}` }, { label: t('distance'), num: true, render: (r) => fmtNum(r.distance_km) },
        { label: t('fee'), num: true, render: (r) => fmtMoney(r.fee) }, { label: t('expected_trips'), num: true, key: 'expected_trips_per_day' },
        { label: t('vehicles'), num: true, render: (r) => `${r.active_vehicles} / ${r.total_vehicles}` },
        { label: t('status'), render: (r) => badge(r.active ? t('active') : t('inactive'), r.active ? 'good' : 'neutral') },
        { label: '', render: (r) => html`<div class="btn-row"><button class="btn btn-sm btn-ghost" data-edit="${r.id}">${t('edit')}</button><button class="btn btn-sm btn-ghost" data-hist="${r.id}">${t('fee_history')}</button></div>` }
      ], rows)}</div></div>`.html;
    $('#add-r').addEventListener('click', () => routeForm(null));
    main.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => routeForm(rows.find((r) => r.id === +b.dataset.edit))));
    main.querySelectorAll('[data-hist]').forEach((b) => b.addEventListener('click', async () => {
      const h = await get(`/api/routes/${b.dataset.hist}/fee-history`);
      modal(t('fee_history'), tableHtml([{ label: t('date'), render: (x) => fmtDateTime(x.changed_at) }, { label: t('fee'), render: (x) => `${x.old_fee == null ? '—' : fmtMoney(x.old_fee)} → ${fmtMoney(x.new_fee)}` }, { label: t('user'), key: 'changed_by_name' }], h.rows).html);
    }));
  };
  const routeForm = (r) => {
    const m = modal(r ? `${t('edit')} ${r.code}` : t('add_route'), html`<form class="form grid-2" id="rf">
      <label>${t('code')}<input name="code" required ${raw(r ? 'disabled' : '')} value="${r?.code || ''}"></label>
      <label>${t('name')}<input name="name" required value="${r?.name || ''}"></label>
      <label>${t('origin')}<input name="origin" required value="${r?.origin || ''}"></label>
      <label>${t('destination')}<input name="destination" required value="${r?.destination || ''}"></label>
      <label>${t('distance')}<input name="distance_km" type="number" min="0" step="0.1" value="${r?.distance_km ?? ''}"></label>
      <label>${t('fee')}<input name="fee" type="number" min="0" step="0.01" required value="${r?.fee ?? ''}"></label>
      <label>${t('expected_trips')}<input name="expected_trips_per_day" type="number" min="0" step="0.5" value="${r?.expected_trips_per_day ?? 4}"></label>
      ${r ? html`<label class="check"><input type="checkbox" name="active" ${raw(r.active ? 'checked' : '')}> ${t('active')}</label>` : ''}
      <div class="form-actions span-2"><button type="button" class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary">${t('save')}</button></div></form>`.html, { wide: true });
    $('#rf', m.el).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const body = formData(e.target);
        if (r) await patch(`/api/routes/${r.id}`, body); else await post('/api/routes', body);
        toast(t('saved'), 'good'); m.close(); load();
      } catch (err) { toast(errMsg(err), 'bad'); }
    });
  };
  await load();
}

// ======================================================= FIELD INSPECTION
export async function inspectPage(main, { params = [] } = {}) {
  const routes = (await get('/api/routes')).rows;
  const surprise = session.user.role === 'station_admin';
  main.innerHTML = html`<div class="page inspect-page">
    <div class="page-head"><div><h1>${surprise ? t('surprise_title') : t('insp_title')}</h1><p class="muted">${t('insp_help')}</p></div></div>
    <form id="lookup" class="card lookup"><label for="ip" class="plate-label">${t('plate')}</label>
      <div class="input-btn"><input id="ip" class="plate-input sm" required maxlength="20" autocapitalize="characters" spellcheck="false" placeholder="3-12345 OR"><button class="btn btn-primary">${t('search')}</button></div></form>
    <div id="sys"></div>
    <form id="insp-form" class="card form" hidden>
      <h2>${t('field_record')}</h2>
      <fieldset class="seg big">
        <legend>${t('observed_status')}</legend>
        ${['operating', 'not_operating', 'parked'].map((s, i) => html`<label><input type="radio" name="observed_status" value="${s}" ${raw(i === 0 ? 'checked' : '')}> ${t(`os_${s}`)}</label>`)}
      </fieldset>
      <div class="grid-2">
        <label>${t('observed_route')}<select name="observed_route_id"><option value="">—</option>${routes.map((r) => html`<option value="${r.id}">${r.code} · ${r.origin} → ${r.destination}</option>`)}</select></label>
        <label>${t('observed_driver')} ${t('optional')}<input name="observed_driver"></label>
        <label>${t('passengers')} ${t('optional')}<input name="passengers_onboard" type="number" min="0" max="500" inputmode="numeric"></label>
        <label>${t('location')}<input name="location_text" placeholder="…"></label>
      </div>
      <div class="gps-row"><button type="button" class="btn btn-ghost" id="gps-btn">⌖ ${t('get_gps')}</button><span id="gps-out" class="muted small">—</span></div>
      <label class="photo-label">📷 ${t('take_photo')}<input type="file" accept="image/*" capture="environment" id="photo"></label>
      <img id="photo-prev" class="photo-prev" alt="" hidden>
      <label>${t('inspector_notes')}<textarea name="notes" maxlength="2000"></textarea></label>
      <button class="btn btn-primary btn-block btn-lg">${t('save_inspection')}</button>
    </form>
    <div id="insp-result" aria-live="polite"></div></div>`.html;

  let gps = null; let photo = null; let currentPlate = '';
  const captureGps = () => {
    if (!navigator.geolocation) { $('#gps-out').textContent = t('gps_unavailable'); return; }
    $('#gps-out').textContent = t('loading');
    navigator.geolocation.getCurrentPosition((p) => {
      gps = { lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6), gps_accuracy: Math.round(p.coords.accuracy) };
      $('#gps-out').textContent = `${gps.lat}, ${gps.lng} (±${gps.gps_accuracy} m)`;
    }, () => { $('#gps-out').textContent = t('gps_unavailable'); }, { enableHighAccuracy: true, timeout: 15000 });
  };
  $('#gps-btn').addEventListener('click', captureGps);
  $('#photo').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    photo = await compressImage(f);
    const img = $('#photo-prev'); img.src = photo; img.hidden = false;
  });
  const ip = $('#ip');
  ip.addEventListener('input', () => { ip.value = ip.value.toUpperCase(); });

  $('#lookup').addEventListener('submit', async (e) => {
    e.preventDefault();
    currentPlate = ip.value.trim();
    $('#insp-result').innerHTML = '';
    const r = await get(`/api/vehicles/lookup?plate=${encodeURIComponent(currentPlate)}`);
    if (!r.found) {
      $('#sys').innerHTML = html`<div class="card bad-card"><h2>⚠ ${t('not_registered')}: ${currentPlate}</h2></div>`.html;
    } else {
      const v = r.vehicle;
      const h = await get(`/api/vehicles/${v.id}`);
      const d = today();
      const todayTx = h.transactions.filter((x) => x.local_date === d && x.status !== 'voided');
      $('#sys').innerHTML = html`<section class="card"><h2>${t('system_record')}</h2>
        <div class="sys-head"><b class="pv-plate">${v.plate}</b>${vstatus(v.status)}</div>
        <dl class="dl"><dt>${t('route')}</dt><dd><b>${v.route_code}</b> · ${v.origin} → ${v.destination}</dd>
          <dt>${t('driver')}</dt><dd>${v.driver_name}</dd><dt>${t('owner')}</dt><dd>${v.owner_name}</dd>
          <dt>${t('kpi_exits')}</dt><dd>${todayTx.length ? badge(`${todayTx.length} · ${fmtTime(todayTx[0].created_at)}`, 'good') : badge('0', 'bad')}</dd></dl>
        <details><summary>${t('pay_exit_history')}</summary>${tableHtml([
          { label: t('time'), render: (x) => fmtDateTime(x.created_at) }, { label: t('tx_no'), key: 'tx_no' },
          { label: t('amount'), num: true, render: (x) => fmtMoney(x.effective_amount) }, { label: t('status'), render: (x) => txstatus(x.status) }
        ], h.transactions.slice(0, 15))}</details></section>`.html;
      const sel = $('#insp-form').observed_route_id;
      sel.value = '';
    }
    $('#insp-form').hidden = false;
    if (!gps) captureGps();
  });

  // opened from the check page (#inspect/<plate>): plate filled in and looked up
  if (params[0]) { ip.value = decodeURIComponent(params[0]).toUpperCase(); $('#lookup').requestSubmit(); }

  $('#insp-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button.btn-lg');
    btn.disabled = true;
    try {
      const body = { ...formData(e.target), plate: currentPlate, ...(gps || {}), ...(photo ? { photo } : {}) };
      const r = await post('/api/inspections', body);
      $('#insp-result').innerHTML = html`<section class="card ${r.findings.length ? 'bad-card' : 'good'}">
        <h2>${t('findings')}</h2>
        ${r.findings.length ? html`<ul class="findings">${r.findings.map((f) => html`<li class="sev-${f.severity}"><b>${f.label}</b>${f.system ? html`<div class="small">${t('system_record')}: ${f.system} · ${t('field_record')}: ${f.observed}</div>` : ''}</li>`)}</ul>` : html`<p>✔ ${t('no_findings')}</p>`}
        <p class="muted small">${t('insp_saved')}</p></section>`.html;
      toast(t('insp_saved'), 'good');
      e.target.reset(); e.target.hidden = true; photo = null; $('#photo-prev').hidden = true; $('#sys').innerHTML = ''; ip.value = ''; ip.focus();
      $('#insp-result').scrollIntoView({ behavior: 'smooth' });
    } catch (err) { toast(errMsg(err), 'bad'); } finally { btn.disabled = false; }
  });
  ip.focus();
}

// ===================================================== INSPECTION RECORDS
export async function inspectionsPage(main) {
  const d = today();
  main.innerHTML = html`<div class="page">
    <div class="page-head"><h1>${t('nav_inspections')}</h1>${can('inspections.create') ? html`<a class="btn btn-primary" href="#inspect">+ ${session.user.role === 'station_admin' ? t('surprise_title') : t('insp_title')}</a>` : ''}</div>
    <form class="filters card" id="i-filters">
      <label>${t('from')}<input type="date" name="from" value="${addDays(d, -30)}"></label><label>${t('to')}<input type="date" name="to" value="${d}"></label>
      <label>${t('plate')}<input name="plate"></label>
      <label class="check"><input type="checkbox" name="only_discrepancies"> ${t('only_discrepancies')}</label>
      <button class="btn btn-primary">${t('search')}</button></form>
    <div class="card" id="i-list"></div></div>`.html;
  let rows = [];
  const load = async () => {
    const f = formData($('#i-filters'));
    if (f.only_discrepancies) f.only_discrepancies = '1'; else delete f.only_discrepancies;
    rows = (await get(`/api/inspections?${new URLSearchParams(f)}`)).rows;
    $('#i-list').innerHTML = tableHtml([
      { label: t('time'), render: (i) => html`<a href="#" data-i="${i.id}">${fmtDateTime(i.at)}</a>` },
      { label: t('plate'), render: (i) => html`<b>${i.plate}</b>` }, { label: t('kind'), render: (i) => badge(t(`kind_${i.kind}`), i.kind === 'surprise' ? 'info' : 'neutral') },
      { label: t('inspector'), key: 'inspector_name' }, { label: t('observed_status'), render: (i) => t(`os_${i.observed_status}`) },
      { label: t('location'), render: (i) => i.location_text || (i.lat ? `${i.lat}, ${i.lng}` : '—') },
      { label: t('findings'), render: (i) => findingsBadges(i.findings) }
    ], rows).html;
  };
  $('#i-filters').addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('#i-list').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-i]');
    if (!a) return;
    e.preventDefault();
    const i = await get(`/api/inspections/${a.dataset.i}`);
    modal(`${t('nav_inspection')} — ${i.plate}`, html`<div class="grid-2">
      <div><h3>${t('system_record')}</h3><dl class="dl"><dt>${t('route')}</dt><dd>${i.system_route_code || '—'}</dd><dt>${t('status')}</dt><dd>${i.system_status ? vstatus(i.system_status) : badge(t('not_registered'), 'bad')}</dd><dt>${t('driver')}</dt><dd>${i.system_driver || '—'}</dd></dl></div>
      <div><h3>${t('field_record')}</h3><dl class="dl"><dt>${t('observed_route')}</dt><dd>${i.observed_route_code || '—'}</dd><dt>${t('observed_status')}</dt><dd>${t(`os_${i.observed_status}`)}</dd>
        <dt>${t('observed_driver')}</dt><dd>${i.observed_driver || '—'}</dd><dt>${t('passengers')}</dt><dd>${i.passengers_onboard ?? '—'}</dd>
        <dt>${t('gps')}</dt><dd>${i.lat ? html`<a href="https://www.openstreetmap.org/?mlat=${i.lat}&mlon=${i.lng}#map=17/${i.lat}/${i.lng}" target="_blank" rel="noopener noreferrer">${i.lat}, ${i.lng}</a> ±${i.gps_accuracy ?? '?'}m` : '—'}</dd>
        <dt>${t('location')}</dt><dd>${i.location_text || '—'}</dd><dt>${t('inspector')}</dt><dd>${i.inspector_name} · ${fmtDateTime(i.at)}</dd></dl></div></div>
      <h3>${t('findings')}</h3>${i.findings.length ? html`<ul class="findings">${i.findings.map((f) => html`<li class="sev-${f.severity}"><b>${f.label}</b>${f.system ? html` <span class="small">(${f.system} ≠ ${f.observed})</span>` : ''}</li>`)}</ul>` : html`<p>✔ ${t('no_findings')}</p>`}
      ${i.notes ? html`<h3>${t('inspector_notes')}</h3><p>${i.notes}</p>` : ''}
      ${i.photo_file ? html`<img class="photo-full" src="/api/inspections/${i.id}/photo" alt="${t('photo')}">` : ''}`.html, { wide: true });
  });
  await load();
}

export { fmtPct };

// ============================================================ VEHICLE CHECK
const VERDICT = { passed: 'good', no_receipt: 'bad', not_registered: 'bad', suspended: 'bad', retired: 'bad' };

/** Mirkaneessi: type a plate → did the car pass properly (receipt) + its recent history. */
export async function checkPage(main) {
  main.innerHTML = html`<div class="page check-page">
    <div class="page-head"><div><h1>${t('ck_title')}</h1><p class="muted">${t('ck_help')}</p></div></div>
    <form id="ck-form" class="card lookup"><label for="ck-plate" class="plate-label">${t('plate')}</label>
      <div class="input-btn"><input id="ck-plate" class="plate-input sm" required maxlength="20" autocapitalize="characters" spellcheck="false" placeholder="3-12345 OR" autocomplete="off">
      <button class="btn btn-primary">${t('ck_check')}</button></div></form>
    <div id="ck-out" aria-live="polite"></div></div>`.html;
  const input = $('#ck-plate');
  input.addEventListener('input', () => { input.value = input.value.toUpperCase(); });
  input.focus();
  $('#ck-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const plate = input.value.trim();
    if (!plate) return;
    $('#ck-out').innerHTML = html`<div class="loading">${t('loading')}</div>`.html;
    let r;
    try { r = await get(`/api/vehicles/check?plate=${encodeURIComponent(plate)}`); } catch (err) { $('#ck-out').innerHTML = html`<div class="alert-box bad">${errMsg(err)}</div>`.html; return; }
    const v = r.vehicle;
    const lr = r.last_receipt;
    const rule = r.rule.hours ? t('ck_rule_hours').replace('{h}', r.rule.hours) : t('ck_rule_today');
    const detail = {
      passed: html`${t('ck_receipt')} <b class="mono">${lr?.tx_no}</b> · ${fmtDateTime(lr?.created_at)} · ${fmtMoney(lr?.effective_amount)} · ${lr?.officer_name}`,
      no_receipt: lr ? html`${t('ck_last_receipt')}: <b class="mono">${lr.tx_no}</b> · ${fmtDateTime(lr.created_at)}` : t('ck_never_paid'),
      not_registered: t('ck_not_registered_help'),
      suspended: t('ck_suspended_help'),
      retired: t('ck_retired_help')
    }[r.verdict];
    $('#ck-out').innerHTML = html`
      <div class="verdict verdict-${r.verdict} verdict-${VERDICT[r.verdict]}" role="status">
        <div class="verdict-icon" aria-hidden="true">${r.verdict === 'passed' ? '✓' : '✕'}</div>
        <div><div class="verdict-title">${t(`ck_v_${r.verdict}`)}</div><div class="verdict-plate mono">${r.plate}</div>
          <div class="small">${detail}</div><div class="small muted">${rule}</div></div></div>
      <div class="btn-row"><a class="btn btn-ghost" id="ck-inspect" href="#inspect/${encodeURIComponent(r.plate)}">⌖ ${t('ck_record_inspection')}</a></div>
      <div class="grid-2">
        ${v ? html`<section class="card"><h2>${t('ck_vehicle')}</h2>
          <div class="sys-head"><b class="pv-plate">${v.plate}</b>${vstatus(v.status)}</div>
          <dl class="dl"><dt>${t('route')}</dt><dd><b>${v.route_code}</b> · ${v.route_name} · ${fmtMoney(v.fee)}</dd>
            <dt>${t('vehicle_type')}</dt><dd>${t(`vt_${v.vehicle_type}`)}${v.capacity ? ` · ${v.capacity}` : ''}</dd>
            <dt>${t('owner')}</dt><dd>${v.owner_name}${v.owner_phone ? html` · <a href="tel:${v.owner_phone}">${v.owner_phone}</a>` : ''}</dd>
            <dt>${t('driver')}</dt><dd>${v.driver_name}${v.driver_phone ? html` · <a href="tel:${v.driver_phone}">${v.driver_phone}</a>` : ''}${v.driver_license ? html`<br><small class="muted">${v.driver_license}</small>` : ''}</dd>
            <dt>${t('registered_at')}</dt><dd>${fmtDateTime(v.registered_at)}</dd></dl></section>` : ''}
        <section class="card"><h2>${t('ck_receipts')} <span class="count">${r.receipts.length}</span></h2>
          <div id="ck-receipts">${tableHtml([
            { label: t('time'), render: (x) => fmtDateTime(x.created_at) }, { label: t('tx_no'), render: (x) => html`<span class="mono">${x.tx_no}</span>` },
            { label: t('amount'), num: true, render: (x) => fmtMoney(x.effective_amount) }, { label: t('status'), render: (x) => txstatus(x.status) },
            { label: t('officer'), key: 'officer_name' }
          ], r.receipts, { empty: t('ck_never_paid') })}</div></section>
        <section class="card"><h2>${t('ck_blocked')} <span class="count">${r.blocked.length}</span></h2>${tableHtml([
          { label: t('time'), render: (x) => fmtDateTime(x.at) }, { label: t('ck_reason'), render: (x) => t(`ck_br_${x.reason}`) },
          { label: t('officer'), render: (x) => x.officer_name || '—' }
        ], r.blocked, { empty: t('none') })}</section>
        <section class="card"><h2>${t('nav_inspections')} <span class="count">${r.inspections.length}</span></h2>${tableHtml([
          { label: t('time'), render: (x) => fmtDateTime(x.at) }, { label: t('kind'), render: (x) => t(`kind_${x.kind}`) },
          { label: t('inspector'), key: 'inspector_name' },
          { label: t('ck_findings'), wrap: true, render: (x) => (x.findings.length ? html`${x.findings.map((f) => badge(f.label || f.code, 'bad'))}` : badge(t('ck_no_findings'), 'good')) }
        ], r.inspections, { empty: t('none') })}</section>
        ${v ? html`<section class="card"><h2>${t('events')}</h2><ul class="timeline">${r.events.map((e) => html`<li><b>${t(`ev_${e.event_type}`)}</b> <span class="muted small">${fmtDateTime(e.at)} · ${e.actor_name || ''}</span>${e.detail ? html`<div class="small mono">${summarizeDetail(e.detail)}</div>` : ''}</li>`)}</ul></section>` : ''}
      </div>`.html;
  });
}
