// City vehicle register: one full profile per vehicle in the city (form, records, statistics).
import { t } from './i18n.js';
import { get, post, put, html, raw, $, $$, esc, fmtNum, fmtPct, fmtDateTime, badge, toast, errMsg, modal, tableHtml, debounce, compressImage, today, addDays } from './core.js';
import { barChart, hBars, lineChart } from './charts.js';
import { can, session } from './app.js';

let metaCache = null;
const loadMeta = async () => (metaCache = await get('/api/city-vehicles/meta'));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null && v !== false)).toString();
const statusBadge = (s) => badge(t(`svs_${s}`), s === 'verified' ? 'good' : s === 'archived' ? 'neutral' : 'info');
const ALERT_DAYS = 30;

/** Badge for an expiry date: expired (red), due within 30 days (amber), valid (green), unknown (grey). */
export function expiryBadge(d) {
  if (!d) return badge(t('fl_doc_unknown'), 'neutral');
  const now = today();
  if (d < now) return badge(`${t('fl_doc_expired')} · ${d}`, 'bad');
  if (d <= addDays(now, ALERT_DAYS)) return badge(`${t('fl_doc_due')} · ${d}`, 'warn');
  return badge(d, 'good');
}
const docStateBadge = (s) => badge(t(`fl_doc_${s}`), { expired: 'bad', due: 'warn', ok: 'good', unknown: 'neutral' }[s]);

const opts = (list, prefix, sel = '') => list.map((k) => html`<option value="${k}" ${raw(String(sel) === String(k) ? 'selected' : '')}>${prefix ? t(`${prefix}${k}`) : k}</option>`);

// ================================================================= FORM
export async function fleetPage(main, { params, onCleanup }) {
  const editId = params[0] === 'edit' ? Number(params[1]) : null;
  const [meta, rec] = await Promise.all([loadMeta(), editId ? get(`/api/city-vehicles/${editId}`) : null]);
  if (rec && !rec.can_edit) {
    main.innerHTML = html`<div class="page"><div class="alert-box warn">${t('sv_locked')}</div><a class="btn btn-ghost" href="#fleet-records/${rec.id}">← ${t('back')}</a></div>`.html;
    return;
  }
  const txt = (name, attrs = '') => html`<label>${t(`fl_${name}`)}<input name="${name}" ${raw(attrs)}></label>`;
  const num = (name, attrs = '') => html`<label>${t(`fl_${name}`)}<input name="${name}" type="number" inputmode="numeric" min="0" step="1" ${raw(attrs)}></label>`;
  const date = (name) => html`<label>${t(`fl_${name}`)}<input name="${name}" type="date"></label>`;
  const sel = (name, list, prefix) => html`<label>${t(`fl_${name}`)}<select name="${name}"><option value="">—</option>${opts(list, prefix)}</select></label>`;
  const maxYear = Number(today().slice(0, 4)) + 1;
  main.innerHTML = html`<div class="page fleet-page">
    <div class="page-head"><div><h1>${rec ? `${t('fl_edit_title')} · ${rec.ref}` : t('fl_title')}</h1><p class="muted">${t('fl_help')}</p></div>
      ${rec ? html`<a class="btn btn-ghost" href="#fleet-records/${rec.id}">← ${t('back')}</a>` : ''}</div>
    <div id="fl-draft"></div>
    <div id="fl-result" aria-live="polite"></div>
    <form id="fl-form" class="form" novalidate>
      <section class="card form"><h2><span class="step">1</span>${t('fl_sec_identity')}</h2>
        <div class="grid-2">
          ${txt('plate', 'required maxlength="20" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="3-12345 OR"')}
          ${txt('plate_region', 'maxlength="20" placeholder="OR, AA…"')}
          ${txt('chassis_no', 'maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false"')}
          ${txt('engine_no', 'maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false"')}
        </div></section>
      <section class="card form"><h2><span class="step">2</span>${t('fl_sec_vehicle')}</h2>
        <div class="grid-3">
          <label>${t('fl_vehicle_type')}<select name="vehicle_type" required><option value="">—</option>${opts(meta.VEHICLE_TYPES, 'pt_')}</select></label>
          ${txt('make', 'maxlength="60" list="fl-makes" autocomplete="off"')}${txt('model', 'maxlength="60" autocomplete="off"')}
          ${num('year', `min="1950" max="${maxYear}"`)}${txt('colour', 'maxlength="40"')}${num('seats', 'max="200"')}
          ${num('load_kg', 'max="100000"')}${sel('fuel', meta.FUELS, 'fuel_')}${sel('condition', meta.CONDITIONS, 'cond_')}
        </div>
        <datalist id="fl-makes">${['Toyota', 'Isuzu', 'Bajaj', 'TVS', 'Suzuki', 'Hyundai', 'Nissan', 'Mitsubishi', 'Volkswagen', 'Mercedes-Benz', 'FSR', 'Sino', 'Lifan', 'Geely', 'BYD'].map((m) => html`<option value="${m}">`)}</datalist></section>
      <section class="card form"><h2><span class="step">3</span>${t('fl_sec_owner')}</h2>
        <div class="grid-2">
          ${txt('owner_name', 'required maxlength="160" autocomplete="off"')}
          ${txt('owner_phone', 'type="tel" inputmode="tel" maxlength="30" placeholder="09…"')}
          ${txt('owner_national_id', 'maxlength="40" autocomplete="off"')}
          <label>${t('fl_owner_area')}<input name="owner_area" required list="fl-areas" maxlength="120" autocomplete="off"><datalist id="fl-areas">${meta.areas.map((a) => html`<option value="${a}">`)}</datalist></label>
          ${txt('owner_kebele', 'maxlength="60"')}
          <input type="hidden" name="survey_id">
        </div>
        <p class="small muted" id="fl-survey-link"></p></section>
      <section class="card form"><h2><span class="step">4</span>${t('fl_sec_drivers')}</h2>
        <div id="fl-drivers"></div>
        <button type="button" class="btn btn-ghost btn-sm" id="fl-add-driver">＋ ${t('fl_add_driver')}</button></section>
      <section class="card form"><h2><span class="step">5</span>${t('fl_sec_docs')}</h2>
        <div class="grid-3">
          ${txt('insurance_company', 'maxlength="120"')}${date('insurance_expiry')}${date('inspection_expiry')}
          ${txt('permit_no', 'maxlength="60"')}${date('permit_expiry')}
        </div></section>
      <section class="card form"><h2><span class="step">6</span>${t('fl_sec_ops')}</h2>
        <div class="grid-2">
          <label>${t('fl_usual_area')}<input name="usual_area" list="fl-areas" maxlength="120" autocomplete="off"></label>
          ${txt('usual_route', 'maxlength="300"')}
        </div>
        <label>${t('fl_notes')}<textarea name="notes" rows="2" maxlength="2000"></textarea></label></section>
      <section class="card form"><h2><span class="step">7</span>${t('fl_sec_photos')}</h2>
        <div class="grid-2">${['front', 'side'].map((slot) => html`<div class="photo-slot" data-slot="${slot}">
          <label class="photo-label">📷 ${t(`fl_photo_${slot}`)}<input type="file" accept="image/*" capture="environment" data-photo="${slot}"></label>
          <img class="photo-prev" alt="${t(`fl_photo_${slot}`)}" hidden>
          <button type="button" class="btn btn-ghost btn-sm" data-rm="${slot}" hidden>✕ ${t('fl_photo_remove')}</button></div>`)}</div></section>
      <div class="form-actions sticky-actions"><button class="btn btn-primary btn-lg" id="fl-submit">${t('fl_save')}</button></div>
    </form></div>`.html;

  const f = $('#fl-form');
  const draftKey = `fleet-draft:${session.user.id}`;
  const photos = {}; // slot → data URL (new) | null (remove); missing = unchanged
  let saveNow = () => {};

  // ---- drivers (0–10 rows)
  const driverRow = (d = {}) => html`<div class="driver-row card-inset">
      <div class="grid-3">
        <label>${t('fl_driver_name')}<input data-d="name" maxlength="120" value="${d.name || ''}" autocomplete="off"></label>
        <label>${t('fl_driver_phone')}<input data-d="phone" type="tel" inputmode="tel" maxlength="30" value="${d.phone || ''}"></label>
        <label>${t('fl_license_no')}<input data-d="license_no" maxlength="40" value="${d.license_no || ''}" autocomplete="off"></label>
        <label>${t('fl_license_grade')}<select data-d="license_grade"><option value="">—</option>${opts(meta.LICENSE_GRADES, 'lg_', d.license_grade || '')}</select></label>
        <label>${t('fl_license_expiry')}<input data-d="license_expiry" type="date" value="${d.license_expiry || ''}"></label>
        <div class="driver-actions"><button type="button" class="btn btn-ghost btn-sm" data-rm-driver>✕ ${t('fl_remove_driver')}</button></div>
      </div></div>`;
  const setDrivers = (list) => { $('#fl-drivers').innerHTML = list.map((d) => driverRow(d).html).join(''); syncAdd(); };
  const syncAdd = () => { $('#fl-add-driver').hidden = $$('.driver-row', f).length >= 10; };
  const getDrivers = () => $$('.driver-row', f).map((row) => Object.fromEntries($$('[data-d]', row).map((el) => [el.dataset.d, el.value.trim()])))
    .filter((d) => Object.values(d).some(Boolean));
  $('#fl-add-driver').addEventListener('click', () => { $('#fl-drivers').insertAdjacentHTML('beforeend', driverRow().html); syncAdd(); $$('.driver-row [data-d=name]', f).at(-1).focus(); });
  $('#fl-drivers').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rm-driver]');
    if (b) { b.closest('.driver-row').remove(); syncAdd(); f.dispatchEvent(new Event('change')); }
  });

  // ---- photos
  const showPhoto = (slot, src) => {
    const box = $(`.photo-slot[data-slot=${slot}]`, f);
    const img = $('img', box);
    img.hidden = !src; if (src) img.src = src;
    $(`[data-rm=${slot}]`, box).hidden = !src;
  };
  $$('[data-photo]', f).forEach((inp) => inp.addEventListener('change', async () => {
    const file = inp.files?.[0];
    if (!file) return;
    try { photos[inp.dataset.photo] = await compressImage(file, 1600, 0.8); showPhoto(inp.dataset.photo, photos[inp.dataset.photo]); } catch (err) { toast(errMsg(err), 'bad'); }
  }));
  $$('[data-rm]', f).forEach((b) => b.addEventListener('click', () => { photos[b.dataset.rm] = null; showPhoto(b.dataset.rm, null); $(`[data-photo=${b.dataset.rm}]`, f).value = ''; }));

  const collect = () => {
    const d = {};
    for (const el of f.elements) if (el.name) d[el.name] = el.value;
    d.drivers = getDrivers();
    return d;
  };
  const fill = (r) => {
    for (const el of f.elements) if (el.name && el.name in r) el.value = r[el.name] ?? '';
    setDrivers(r.drivers || []);
    $('#fl-survey-link').innerHTML = r.survey ? html`${t('fl_linked_survey')}: <a href="#survey-records/${r.survey.id}">${r.survey.ref}</a> · ${r.survey.provider_name}`.html : '';
  };
  const resetForm = () => { f.reset(); setDrivers([{}]); for (const s of ['front', 'side']) { delete photos[s]; showPhoto(s, null); } $('#fl-survey-link').innerHTML = ''; };

  if (rec) {
    fill(rec);
    for (const s of ['front', 'side']) if (rec.photos[s]) showPhoto(s, `/api/city-vehicles/${rec.id}/photo/${s}?v=${rec.version}`);
  } else {
    setDrivers([{}]);
    // Start from a provider survey record (#fleet/survey/ID): owner details come from it.
    if (params[0] === 'survey' && params[1]) {
      try {
        const s = await get(`/api/surveys/${Number(params[1])}`);
        fill({ owner_name: s.contact_person || s.provider_name, owner_phone: s.phone, owner_area: s.area, owner_kebele: s.locality, vehicle_type: s.provider_type,
          survey_id: s.id, survey: { id: s.id, ref: s.ref, provider_name: s.provider_name }, drivers: [{}] });
      } catch { /* no access to that record: plain form */ }
    }
    try {
      const saved = JSON.parse(localStorage.getItem(draftKey) || 'null');
      if (saved && params[0] !== 'survey' && Object.entries(saved).some(([k, v]) => k !== 'drivers' && v)) {
        fill(saved);
        $('#fl-draft').innerHTML = html`<div class="alert-box info row-between">${t('sv_draft_restored')}<button type="button" class="btn btn-sm btn-ghost" id="fl-discard">${t('sv_discard_draft')}</button></div>`.html;
        $('#fl-discard').addEventListener('click', () => { localStorage.removeItem(draftKey); resetForm(); $('#fl-draft').innerHTML = ''; });
      }
    } catch { /* ignore broken draft */ }
    saveNow = () => { try { if (document.body.contains(f)) localStorage.setItem(draftKey, JSON.stringify(collect())); } catch { /* quota */ } };
    const saveDraft = debounce(saveNow, 400);
    f.addEventListener('input', saveDraft);
    f.addEventListener('change', saveDraft);
    const onHide = () => saveNow();
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onHide);
    onCleanup(() => { window.removeEventListener('pagehide', onHide); document.removeEventListener('visibilitychange', onHide); });
  }

  const markInvalid = (field) => {
    $$('.invalid', f).forEach((x) => x.classList.remove('invalid'));
    const el = field === 'drivers' ? $('#fl-drivers') : field && f.elements[field];
    if (el) { (el.closest?.('label') || el).classList.add('invalid'); el.focus?.(); el.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); }
  };

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = collect();
    for (const k of ['plate', 'vehicle_type', 'owner_name', 'owner_area']) {
      if (!body[k]) { markInvalid(k); toast(`${t(`fl_${k}`)} — ${t('required')}`, 'bad'); return; }
    }
    if (body.drivers.some((d) => !d.name)) { markInvalid('drivers'); toast(`${t('fl_driver_name')} — ${t('required')}`, 'bad'); return; }
    for (const [k, v] of Object.entries(photos)) body[`photo_${k}`] = v;
    saveNow();
    const btn = $('#fl-submit');
    btn.disabled = true;
    try {
      const saved = rec ? await put(`/api/city-vehicles/${rec.id}`, { ...body, version: rec.version }) : await post('/api/city-vehicles', body);
      markInvalid(null);
      if (rec) { toast(t('saved'), 'good'); location.hash = `#fleet-records/${rec.id}`; return; }
      localStorage.removeItem(draftKey);
      resetForm(); $('#fl-draft').innerHTML = '';
      $('#fl-result').innerHTML = html`<div class="alert-box good row-between"><span>✓ ${t('fl_saved')}: <b>${saved.ref}</b> · ${saved.plate} · ${saved.owner_name}
        ${saved.station_vehicle ? html` · ${t('fl_at_station')} (${saved.station_vehicle.route_code})` : ''}</span>
        <a class="btn btn-sm btn-ghost" href="#fleet-records/${saved.id}">${t('sv_open_record')}</a></div>`.html;
      window.scrollTo({ top: 0, behavior: 'smooth' });
      f.plate.focus();
    } catch (err) {
      if (err.code === 'DUPLICATE_VEHICLE') {
        markInvalid('plate');
        modal(t('fl_dup_title'), html`<p>${t('fl_dup_help')}</p>${tableHtml([
          { label: t('sv_ref'), render: (d) => html`<a href="#fleet-records/${d.id}" target="_blank" rel="noopener">${d.ref}</a>` },
          { label: t('fl_plate'), key: 'plate' }, { label: t('fl_chassis_no'), render: (d) => d.chassis_no || '—' },
          { label: t('fl_engine_no'), render: (d) => d.engine_no || '—' }, { label: t('fl_owner_name'), render: (d) => d.owner_name || '—' }
        ], err.body.error.duplicates)}<div class="form-actions"><button class="btn btn-primary" data-close>${t('close')}</button></div>`.html, { wide: true });
      } else {
        markInvalid(err.body?.error?.field);
        toast(errMsg(err), 'bad');
      }
    } finally { btn.disabled = false; }
  });
}

// ============================================================== RECORDS
export async function fleetRecordsPage(main, { params }) {
  if (params[0]) return fleetDetail(main, Number(params[0]));
  const meta = await loadMeta();
  const admin = can('fleet.view.all');
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1>${t('nav_fleet_records')}</h1><p class="muted" id="fl-sum"></p></div>
      <div class="btn-row">${can('fleet.create') ? html`<a class="btn btn-primary" href="#fleet">＋ ${t('nav_fleet')}</a>` : ''}
      ${admin ? html`<a class="btn btn-ghost" id="fl-csv" href="/api/city-vehicles/export.csv">⤓ ${t('sv_export')}</a>` : ''}</div></div>
    <form class="filters card" id="fl-f">
      <label class="grow">${t('search')}<input name="q" type="search" placeholder="${t('fl_search_ph')}"></label>
      <label>${t('fl_vehicle_type')}<select name="type"><option value="">${t('all')}</option>${opts(meta.VEHICLE_TYPES, 'pt_')}</select></label>
      <label>${t('fl_owner_area')}<select name="area"><option value="">${t('all')}</option>${opts(meta.areas)}</select></label>
      <label>${t('fl_docs')}<select name="doc"><option value="">${t('all')}</option>${['expired', 'due', 'ok'].map((k) => html`<option value="${k}">${t(`fl_doc_${k}`)}</option>`)}</select></label>
      <label>${t('status')}<select name="status"><option value="">${t('all')}</option>${opts(meta.STATUSES, 'svs_')}</select></label>
      <button class="btn btn-primary">${t('search')}</button></form>
    <div class="card" id="fl-list"><div class="loading">${t('loading')}</div></div></div>`.html;
  const f = $('#fl-f');
  let page = 1;
  const load = async () => {
    const filters = Object.fromEntries(new FormData(f));
    const r = await get(`/api/city-vehicles?${qs({ ...filters, page })}`);
    if (!$('#fl-list')) return;
    $('#fl-sum').textContent = `${fmtNum(r.total)} ${t('fl_vehicles_count')}`;
    if (admin) $('#fl-csv').href = `/api/city-vehicles/export.csv?${qs(filters)}`;
    $('#fl-list').innerHTML = html`<div class="scroll-y">${tableHtml([
      { label: t('sv_ref'), render: (x) => html`<a href="#fleet-records/${x.id}" class="mono">${x.ref}</a>` },
      { label: t('fl_plate'), render: (x) => html`<b class="mono">${x.plate}</b>${x.at_station ? html` <span class="badge badge-info" title="${t('fl_at_station')}">⛟</span>` : ''}` },
      { label: t('fl_vehicle'), wrap: true, render: (x) => html`${t(`pt_${x.vehicle_type}`)}<br><small class="muted">${[x.make, x.model, x.year].filter(Boolean).join(' ') || '—'}</small>` },
      { label: t('fl_owner_name'), wrap: true, render: (x) => html`${x.owner_name}<br><small class="muted">${x.owner_area}</small>` },
      { label: t('fl_docs'), render: (x) => docStateBadge(x.doc_state) },
      { label: t('status'), render: (x) => statusBadge(x.status) },
      ...(admin ? [{ label: t('fl_registered_by'), key: 'registered_by_name' }] : []),
      { label: t('date'), key: 'local_date' }
    ], r.rows, { empty: t('fl_no_data'), rowAttr: (x) => `data-href="#fleet-records/${x.id}" class="clickable"` })}</div>
    ${r.pages > 1 ? html`<div class="pager"><button type="button" class="btn btn-sm btn-ghost" data-pg="-1" ${raw(page > 1 ? '' : 'disabled')}>‹</button>
      <span class="muted small">${fmtNum(page)} / ${fmtNum(r.pages)}</span>
      <button type="button" class="btn btn-sm btn-ghost" data-pg="1" ${raw(page < r.pages ? '' : 'disabled')}>›</button></div>` : ''}`.html;
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); page = 1; load(); });
  f.addEventListener('change', () => { page = 1; load(); });
  $('#fl-list').addEventListener('click', (e) => {
    const pg = e.target.closest('[data-pg]');
    if (pg) { page = Math.max(1, page + Number(pg.dataset.pg)); load(); return; }
    const tr = e.target.closest('tr[data-href]');
    if (tr && !e.target.closest('a')) location.hash = tr.dataset.href;
  });
  await load();
}

const driversText = (ds) => (ds || []).map((d) => d.name).join(', ');
const FMT = {
  vehicle_type: (v) => t(`pt_${v}`), fuel: (v) => (v ? t(`fuel_${v}`) : '—'), condition: (v) => (v ? t(`cond_${v}`) : '—'),
  drivers: driversText, status: (v) => t(`svs_${v}`), survey_id: (v) => (v ? `SV-${String(v).padStart(5, '0')}` : '—'),
  photo_front: (v) => (v ? '📷' : '—'), photo_side: (v) => (v ? '📷' : '—'), year: (v) => (v == null ? '—' : String(v))
};
const show = (k, v) => (FMT[k] ? FMT[k](v) : v == null || v === '' ? '—' : typeof v === 'number' ? fmtNum(v) : String(v));
const label = (k) => (t(`fl_${k}`) === `fl_${k}` ? t(k) : t(`fl_${k}`));

async function fleetDetail(main, id) {
  const v = await get(`/api/city-vehicles/${id}`);
  const manage = can('fleet.manage');
  const dl = (keys) => html`<dl class="dl">${keys.map((k) => html`<dt>${label(k)}</dt><dd>${show(k, v[k])}</dd>`)}</dl>`;
  const docRow = (k, extra = '') => html`<dt>${label(k)}</dt><dd>${expiryBadge(v[k])}${extra ? html` <small class="muted">${extra}</small>` : ''}</dd>`;
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1><span class="mono">${v.ref}</span> · <span class="mono">${v.plate}</span></h1>
      <p class="muted">${statusBadge(v.status)} ${t(`pt_${v.vehicle_type}`)} · ${[v.make, v.model, v.year].filter(Boolean).join(' ') || '—'} · ${t('fl_registered_by')}: ${v.registered_by_name} · ${fmtDateTime(v.registered_at)}</p>
      ${v.status_note ? html`<p class="small">${t('notes')}: ${v.status_note}</p>` : ''}</div>
      <div class="btn-row">
        <a class="btn btn-ghost" href="#fleet-records">← ${t('back')}</a>
        ${v.can_edit ? html`<a class="btn btn-ghost" href="#fleet/edit/${v.id}">✎ ${t('sv_edit')}</a>` : ''}
        ${manage && v.status === 'submitted' ? html`<button class="btn btn-primary" data-st="verified">✓ ${t('sv_verify')}</button>` : ''}
        ${manage && v.status !== 'archived' ? html`<button class="btn btn-ghost" data-st="archived">${t('sv_archive')}</button>` : ''}
        ${manage && v.status !== 'submitted' ? html`<button class="btn btn-ghost" data-st="submitted">${t('sv_restore')}</button>` : ''}
      </div></div>
    <div class="grid-2">
      <section class="card"><h2>${t('fl_sec_identity')}</h2>${dl(['plate', 'plate_region', 'chassis_no', 'engine_no'])}
        <p class="small">${v.station_vehicle
          ? html`⛟ ${t('fl_at_station')}: <b>${v.station_vehicle.route_code}</b> · ${t(`vstatus_${v.station_vehicle.status}`)}`
          : html`<span class="muted">${t('fl_not_at_station')}</span>`}</p>
        <h2>${t('fl_sec_vehicle')}</h2>${dl(['vehicle_type', 'make', 'model', 'year', 'colour', 'seats', 'load_kg', 'fuel', 'condition'])}</section>
      <section class="card"><h2>${t('fl_sec_owner')}</h2>${dl(['owner_name', 'owner_phone', 'owner_national_id', 'owner_area', 'owner_kebele'])}
        ${v.survey ? html`<p class="small">${t('fl_linked_survey')}: <a href="#survey-records/${v.survey.id}">${v.survey.ref}</a> · ${v.survey.provider_name}</p>` : ''}
        <h2>${t('fl_sec_docs')}</h2><dl class="dl">
          <dt>${t('fl_insurance_company')}</dt><dd>${v.insurance_company || '—'}</dd>${docRow('insurance_expiry')}${docRow('inspection_expiry')}
          <dt>${t('fl_permit_no')}</dt><dd>${v.permit_no || '—'}</dd>${docRow('permit_expiry')}</dl></section>
      <section class="card"><h2>${t('fl_sec_drivers')} <span class="count">${v.drivers.length}</span></h2>${tableHtml([
        { label: t('fl_driver_name'), key: 'name' }, { label: t('fl_driver_phone'), render: (d) => d.phone || '—' },
        { label: t('fl_license_no'), render: (d) => d.license_no || '—' }, { label: t('fl_license_grade'), render: (d) => (d.license_grade ? t(`lg_${d.license_grade}`) : '—') },
        { label: t('fl_license_expiry'), render: (d) => expiryBadge(d.license_expiry) }
      ], v.drivers, { empty: t('fl_no_drivers') })}
        <h2>${t('fl_sec_ops')}</h2>${dl(['usual_area', 'usual_route', 'notes'])}</section>
      <section class="card"><h2>${t('fl_sec_photos')}</h2>
        ${v.photos.front || v.photos.side ? html`<div class="grid-2">${['front', 'side'].filter((s) => v.photos[s]).map((s) => html`<figure class="photo-fig">
          <img class="photo-full" src="/api/city-vehicles/${v.id}/photo/${s}?v=${v.version}" alt="${t(`fl_photo_${s}`)}" loading="lazy"><figcaption class="small muted">${t(`fl_photo_${s}`)}</figcaption></figure>`)}</div>`
          : html`<p class="muted">—</p>`}</section>
      <section class="card"><h2>${t('sv_history')}</h2>${tableHtml([
        { label: '#', key: 'version' }, { label: t('kind'), render: (r) => t(`rev_${r.action}`) },
        { label: t('user'), key: 'changed_by_name' }, { label: t('time'), render: (r) => fmtDateTime(r.changed_at) },
        { label: '', wrap: true, render: (r) => (r.changes ? html`<ul class="changes">${Object.entries(r.changes).map(([k, c]) => (k === 'note'
          ? html`<li>${t('notes')}: ${c}</li>`
          : html`<li><b>${label(k)}</b>: <s>${show(k, c.from)}</s> → ${show(k, c.to)}</li>`))}</ul>` : '') }
      ], v.revisions)}</section>
    </div></div>`.html;
  main.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => {
    const status = b.dataset.st;
    let note = null;
    if (status === 'archived') { note = prompt(t('sv_archive_reason')); if (!note) return; }
    try { await post(`/api/city-vehicles/${id}/status`, { status, note }); toast(t('saved'), 'good'); fleetDetail(main, id); } catch (err) { toast(errMsg(err), 'bad'); }
  }));
}

// ================================================================ STATS
export async function fleetStatsPage(main, { onCleanup }) {
  const meta = await loadMeta();
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1>${t('nav_fleet_stats')}</h1><p class="muted" id="fs-sub"></p></div>
      <button class="btn btn-ghost no-print" id="fs-print">⎙ ${t('print')}</button></div>
    <form class="filters card no-print" id="fs-f">
      <label>${t('fl_owner_area')}<select name="area"><option value="">${t('all')}</option>${opts(meta.areas)}</select></label>
      <label>${t('fl_vehicle_type')}<select name="type"><option value="">${t('all')}</option>${opts(meta.VEHICLE_TYPES, 'pt_')}</select></label>
      <label class="check"><input type="checkbox" name="status" value="verified"> ${t('sv_only_verified')}</label>
      <button class="btn btn-primary">${t('generate')}</button></form>
    <div id="fs-body"><div class="loading">${t('loading')}</div></div></div>`.html;
  const f = $('#fs-f');
  $('#fs-print').addEventListener('click', () => window.print());
  let draw = null;
  const load = async () => {
    const filters = Object.fromEntries(new FormData(f));
    const [s, al] = await Promise.all([get(`/api/city-vehicles/stats?${qs(filters)}`), get(`/api/city-vehicles/alerts?${qs({ area: filters.area, type: filters.type })}`)]);
    if (!$('#fs-body')) return;
    const T = s.totals;
    $('#fs-sub').textContent = `${fmtNum(T.vehicles)} ${t('fl_vehicles_count')}`;
    if (!T.vehicles) { $('#fs-body').innerHTML = html`<div class="card empty">${t('fl_no_data')}</div>`.html; return; }
    const kpi = (lbl, value, sub = '') => html`<div class="kpi"><span>${lbl}</span><b>${value}</b>${sub ? html`<small>${sub}</small>` : ''}</div>`;
    const docRows = ['insurance', 'inspection', 'permit'].map((k) => ({ k, ...s.docs[k] }));
    $('#fs-body').innerHTML = html`
      <div class="kpis">
        <div class="kpi kpi-hero"><span>${t('fl_kpi_vehicles')}</span><b>${fmtNum(T.vehicles)}</b>
          <small>${t('kpi_verified')}: ${fmtNum(T.verified)} (${fmtPct(T.verified_rate)}) · ${t('kpi_seats')}: ${fmtNum(T.seats)}</small></div>
        ${kpi(t('fl_kpi_expired'), fmtNum(T.with_expired_docs), fmtPct(T.expired_rate))}
        ${kpi(t('fl_kpi_due'), fmtNum(T.with_due_docs), t('fl_within_days'))}
        ${kpi(t('fl_at_station'), fmtNum(T.at_station), fmtPct(T.at_station_rate))}
        ${kpi(t('kpi_avg_age'), T.avg_age == null ? '—' : `${fmtNum(T.avg_age, 1)} ${t('sv_years')}`)}
      </div>
      <div class="grid-2">
        <section class="card"><h2>${t('sv_by_type')}</h2><div id="fs-type"></div></section>
        <section class="card"><h2>${t('fl_by_area')}</h2><div id="fs-area"></div></section>
        <section class="card"><h2>${t('fl_by_age')}</h2><div id="fs-age"></div></section>
        <section class="card"><h2>${t('fl_by_fuel')}</h2><div id="fs-fuel"></div>
          <h2>${t('fl_by_condition')}</h2><div id="fs-cond"></div></section>
      </div>
      <section class="card"><h2>${t('fl_docs_status')}</h2>${tableHtml([
        { label: t('fl_docs'), render: (r) => t(`fl_docname_${r.k}`) },
        { label: t('fl_doc_ok'), num: true, render: (r) => fmtNum(r.ok) }, { label: t('fl_doc_due'), num: true, render: (r) => fmtNum(r.due) },
        { label: t('fl_doc_expired'), num: true, render: (r) => html`<span class="${r.expired ? 'warn-text' : ''}">${fmtNum(r.expired)}</span>` },
        { label: t('fl_doc_unknown'), num: true, render: (r) => fmtNum(r.unknown) }
      ], docRows)}</section>
      <section class="card"><h2>${t('fl_alerts')} <span class="count">${fmtNum(al.expired + al.due)}</span></h2>
        <div class="scroll-y">${tableHtml([
          { label: t('fl_plate'), render: (r) => html`<a class="mono" href="#fleet-records/${r.id}">${r.plate}</a>` },
          { label: t('fl_docs'), render: (r) => html`${t(`fl_docname_${r.doc}`)}${r.who ? html` <small class="muted">· ${r.who}</small>` : ''}` },
          { label: t('fl_expiry'), render: (r) => expiryBadge(r.expiry) },
          { label: t('fl_days_left'), num: true, render: (r) => fmtNum(r.days_left) },
          { label: t('fl_owner_name'), wrap: true, render: (r) => html`${r.owner_name}${r.owner_phone ? html`<br><small class="muted">${r.owner_phone}</small>` : ''}` }
        ], al.rows, { empty: t('fl_no_alerts') })}</div></section>
      <section class="card"><h2>${t('fl_progress')}</h2><div id="fs-prog"></div></section>`.html;
    draw = () => {
      if (!$('#fs-type')) return;
      const lbl = (prefix) => (r) => (r.k == null ? t('fl_doc_unknown') : prefix ? t(`${prefix}${r.k}`) : r.k);
      hBars($('#fs-type'), { data: s.by_type, value: (r) => r.n, label: lbl('pt_'), valueFormat: (n) => fmtNum(n) });
      hBars($('#fs-area'), { data: s.by_area, value: (r) => r.n, label: lbl(''), valueFormat: (n) => fmtNum(n) });
      hBars($('#fs-fuel'), { data: s.by_fuel, value: (r) => r.n, label: lbl('fuel_'), valueFormat: (n) => fmtNum(n) });
      hBars($('#fs-cond'), { data: s.by_condition, value: (r) => r.n, label: lbl('cond_'), valueFormat: (n) => fmtNum(n) });
      barChart($('#fs-age'), { data: s.by_age, value: (r) => r.n, label: (r) => (r.band === 'unknown' ? '?' : r.band), yFormat: (n) => fmtNum(n), height: 180,
        tipFormat: (r) => `${esc(fmtNum(r.n))} ${esc(t('fl_vehicles_count'))} · ${esc(r.band === 'unknown' ? t('fl_doc_unknown') : `${r.band} ${t('sv_years')}`)}` });
      lineChart($('#fs-prog'), { data: s.progress, x: (r) => r.d.slice(5), series: [{ key: 'cumulative', label: t('fl_kpi_vehicles'), cls: 'series-1' }],
        yFormat: (n) => fmtNum(n), height: 200, tipFormat: (r) => `<b>${esc(fmtNum(r.cumulative))}</b> ${esc(t('fl_vehicles_count'))} (+${esc(fmtNum(r.n))})` });
    };
    draw();
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); load(); });
  f.addEventListener('change', load);
  const onResize = () => draw?.();
  window.addEventListener('chart-resize', onResize);
  onCleanup(() => window.removeEventListener('chart-resize', onResize));
  await load();
}
