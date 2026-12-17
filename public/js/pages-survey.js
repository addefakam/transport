// Transport provider survey: data collection form, records, statistics.
import { t } from './i18n.js';
import { get, post, put, html, raw, $, $$, esc, fmtNum, fmtMoney, fmtPct, fmtDateTime, badge, toast, errMsg, modal, tableHtml, debounce } from './core.js';
import { barChart, hBars, lineChart } from './charts.js';
import { can, session } from './app.js';

let metaCache = null;
const loadMeta = async () => (metaCache = await get('/api/surveys/meta'));
const statusBadge = (s) => badge(t(`svs_${s}`), s === 'verified' ? 'good' : s === 'archived' ? 'neutral' : 'info');
const yesNo = (v) => (v ? badge(t('yes'), 'good') : badge(t('no'), 'warn'));
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null && v !== false)).toString();
const hourOpts = (sel) => Array.from({ length: 24 }, (_, h) => html`<option value="${h}" ${raw(String(sel) === String(h) ? 'selected' : '')}>${String(h).padStart(2, '0')}:00</option>`);

// ================================================================= FORM
export async function surveyPage(main, { params, onCleanup }) {
  const editId = params[0] === 'edit' ? Number(params[1]) : null;
  const [meta, rec] = await Promise.all([loadMeta(), editId ? get(`/api/surveys/${editId}`) : null]);
  if (rec && !rec.can_edit) {
    main.innerHTML = html`<div class="page"><div class="alert-box warn">${t('sv_locked')}</div><a class="btn btn-ghost" href="#survey-records/${rec.id}">← ${t('back')}</a></div>`.html;
    return;
  }
  const num = (name, attrs = '') => html`<label>${t(`sv_${name}`)}<input name="${name}" type="number" inputmode="decimal" min="0" ${raw(attrs)}></label>`;
  const txt = (name, attrs = '') => html`<label>${t(`sv_${name}`)}<input name="${name}" ${raw(attrs)}></label>`;
  main.innerHTML = html`<div class="page survey-page">
    <div class="page-head"><div><h1>${rec ? `${t('sv_edit_title')} · ${rec.ref}` : t('sv_title')}</h1><p class="muted">${t('sv_help')}</p></div>
      ${rec ? html`<a class="btn btn-ghost" href="#survey-records/${rec.id}">← ${t('back')}</a>` : ''}</div>
    <div id="sv-draft"></div>
    <div id="sv-result" aria-live="polite"></div>
    <form id="sv-form" class="form" novalidate>
      <section class="card form"><h2><span class="step">1</span>${t('sv_sec_identity')}</h2>
        <div class="grid-2">
          ${txt('provider_name', 'required maxlength="160" autocomplete="off"')}
          <label>${t('sv_provider_type')}<select name="provider_type" required><option value="">—</option>${meta.PROVIDER_TYPES.map((k) => html`<option value="${k}">${t(`pt_${k}`)}</option>`)}</select></label>
          ${txt('association_name', 'maxlength="160"')}
          ${txt('contact_person', 'maxlength="120"')}
          ${txt('phone', 'type="tel" inputmode="tel" maxlength="30" placeholder="09…"')}
        </div></section>
      <section class="card form"><h2><span class="step">2</span>${t('sv_sec_location')}</h2>
        <div class="grid-2">
          <label>${t('sv_area')}<input name="area" required list="sv-areas" maxlength="120" autocomplete="off"><datalist id="sv-areas">${meta.areas.map((a) => html`<option value="${a}">`)}</datalist></label>
          ${txt('locality', 'maxlength="160"')}
        </div>
        <div class="gps-row"><button type="button" class="btn btn-ghost" id="sv-gps">⌖ ${t('get_gps')}</button><span id="sv-gps-out" class="muted small">—</span>
          <input type="hidden" name="lat"><input type="hidden" name="lng"><input type="hidden" name="gps_accuracy"></div></section>
      <section class="card form"><h2><span class="step">3</span>${t('sv_sec_fleet')}</h2>
        <div class="grid-4">${num('vehicles_total', 'required step="1"')}${num('vehicles_operational', 'step="1"')}${num('seats_total', 'step="1"')}${num('avg_vehicle_age', 'step="0.5" max="80"')}</div>
        <label>${t('sv_plates')}<textarea name="plates" rows="3" placeholder="3-12345 OR, 3-22222 OR" autocapitalize="characters" spellcheck="false"></textarea><small class="muted">${t('sv_plates_help')}</small></label>
        ${can('fleet.create') || can('fleet.view.all') ? html`<label>${t('fl_pick_plate')}<input id="sv-plate-pick" list="sv-plate-list" autocomplete="off" autocapitalize="characters" placeholder="3-…"><datalist id="sv-plate-list"></datalist></label>` : ''}
      </section>
      <section class="card form"><h2><span class="step">4</span>${t('sv_sec_staff')}</h2>
        <div class="grid-3">${num('drivers', 'step="1"')}${num('staff_total', 'step="1"')}${num('staff_female', 'step="1"')}</div></section>
      <section class="card form"><h2><span class="step">5</span>${t('sv_sec_ops')}</h2>
        <label>${t('sv_routes_served')}<textarea name="routes_served" rows="2" maxlength="1000"></textarea></label>
        <div class="grid-3">
          ${num('days_per_week', 'step="1" max="7"')}
          <label>${t('sv_start_hour')}<select name="start_hour"><option value="">—</option>${hourOpts('')}</select></label>
          <label>${t('sv_end_hour')}<select name="end_hour"><option value="">—</option>${hourOpts('')}</select></label>
          ${num('trips_per_vehicle_day', 'step="0.5" max="200"')}${num('avg_fare', 'step="0.5"')}${num('daily_passengers', 'step="1"')}
        </div></section>
      <section class="card form"><h2><span class="step">6</span>${t('sv_sec_compliance')}</h2>
        <div class="grid-3">
          ${txt('license_no', 'maxlength="60" autocomplete="off"')}
          <label class="check"><input type="checkbox" name="has_license"> ${t('sv_has_license')}</label>
          <label class="check"><input type="checkbox" name="has_insurance"> ${t('sv_has_insurance')}</label>
          <label id="sv-expiry" hidden>${t('sv_license_expiry')}<input type="date" name="license_expiry"></label>
        </div></section>
      <section class="card form"><h2><span class="step">7</span>${t('sv_sec_feedback')}</h2>
        <fieldset class="seg chips"><legend>${t('sv_challenges')}</legend>
          ${meta.CHALLENGES.map((c) => html`<label><input type="checkbox" name="challenges" value="${c}"> ${t(`ch_${c}`)}</label>`)}</fieldset>
        <fieldset class="seg rating"><legend>${t('sv_satisfaction')}</legend>
          ${[1, 2, 3, 4, 5].map((n) => html`<label><input type="radio" name="satisfaction" value="${n}"> ${'★'.repeat(n)}</label>`)}
          <label><input type="radio" name="satisfaction" value=""> —</label></fieldset>
        <label>${t('sv_needs')}<textarea name="needs" rows="2" maxlength="2000"></textarea></label>
        <label>${t('sv_notes')}<textarea name="notes" rows="2" maxlength="2000"></textarea></label>
      </section>
      <div class="form-actions sticky-actions"><button class="btn btn-primary btn-lg" id="sv-submit">${t('sv_save')}</button></div>
    </form></div>`.html;

  const f = $('#sv-form');
  const draftKey = `survey-draft:${session.user.id}`;
  let saveNow = () => {};
  const expiry = () => { $('#sv-expiry').hidden = !f.has_license.checked; };
  f.has_license.addEventListener('change', expiry);

  const collect = () => {
    const d = {};
    for (const el of f.elements) {
      if (!el.name || el.name === 'challenges') continue;
      if (el.type === 'checkbox') d[el.name] = el.checked;
      else if (el.type === 'radio') { if (el.checked) d[el.name] = el.value; } else d[el.name] = el.value;
    }
    d.challenges = $$('input[name=challenges]:checked', f).map((x) => x.value);
    return d;
  };
  const fill = (r) => {
    for (const el of f.elements) {
      if (!el.name || !(el.name in r)) continue;
      const v = r[el.name];
      if (el.name === 'challenges') el.checked = (v || []).includes(el.value);
      else if (el.type === 'checkbox') el.checked = !!v;
      else if (el.type === 'radio') el.checked = String(v ?? '') === el.value;
      else el.value = Array.isArray(v) ? v.join('\n') : v ?? '';
    }
    if (r.lat != null && r.lat !== '') $('#sv-gps-out').textContent = `${r.lat}, ${r.lng}${r.gps_accuracy ? ` (±${Math.round(r.gps_accuracy)} m)` : ''}`;
    expiry();
  };

  if (rec) fill(rec);
  else {
    // Unsaved work survives a lost connection, a closed tab or a phone call.
    try {
      const saved = JSON.parse(localStorage.getItem(draftKey) || 'null');
      if (saved && Object.values(saved).some((v) => v && v !== '' && !(Array.isArray(v) && !v.length))) {
        fill(saved);
        $('#sv-draft').innerHTML = html`<div class="alert-box info row-between">${t('sv_draft_restored')}<button type="button" class="btn btn-sm btn-ghost" id="sv-discard">${t('sv_discard_draft')}</button></div>`.html;
        $('#sv-discard').addEventListener('click', () => { localStorage.removeItem(draftKey); f.reset(); $('#sv-gps-out').textContent = '—'; expiry(); $('#sv-draft').innerHTML = ''; });
      }
    } catch { /* ignore broken draft */ }
    saveNow = () => { try { if (document.body.contains(f)) localStorage.setItem(draftKey, JSON.stringify(collect())); } catch { /* quota */ } };
    const saveDraft = debounce(saveNow, 400);
    f.addEventListener('input', saveDraft);
    f.addEventListener('change', saveDraft);
    // also when the tab is hidden / closed (phone locked, app switched, reload)
    const onHide = () => saveNow();
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onHide);
    onCleanup(() => { window.removeEventListener('pagehide', onHide); document.removeEventListener('visibilitychange', onHide); });
  }

  // Pick plates from the city vehicle register (typing searches, choosing adds it to the list).
  const pick = $('#sv-plate-pick');
  if (pick) {
    let found = [];
    pick.addEventListener('input', debounce(async () => {
      const q = pick.value.trim();
      if (found.some((v) => v.plate === q)) return;
      found = q.length >= 2 ? await get(`/api/city-vehicles/lookup?q=${encodeURIComponent(q)}`).catch(() => []) : [];
      $('#sv-plate-list').innerHTML = found.map((v) => html`<option value="${v.plate}">${[v.make, v.model].filter(Boolean).join(' ')}</option>`.html).join('');
    }, 250));
    pick.addEventListener('change', () => {
      const v = pick.value.trim();
      if (!found.some((x) => x.plate === v)) return;
      const cur = f.plates.value.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);
      if (!cur.includes(v)) f.plates.value = [...cur, v].join(', ');
      pick.value = '';
      f.dispatchEvent(new Event('change'));
    });
  }

  $('#sv-gps').addEventListener('click', () => {
    if (!navigator.geolocation) { $('#sv-gps-out').textContent = t('gps_unavailable'); return; }
    $('#sv-gps-out').textContent = t('loading');
    navigator.geolocation.getCurrentPosition((p) => {
      f.lat.value = p.coords.latitude.toFixed(6); f.lng.value = p.coords.longitude.toFixed(6); f.gps_accuracy.value = Math.round(p.coords.accuracy);
      $('#sv-gps-out').textContent = `${f.lat.value}, ${f.lng.value} (±${f.gps_accuracy.value} m)`;
      f.dispatchEvent(new Event('change'));
    }, () => { $('#sv-gps-out').textContent = t('gps_unavailable'); }, { enableHighAccuracy: true, timeout: 15000 });
  });

  const markInvalid = (field) => {
    $$('.invalid', f).forEach((x) => x.classList.remove('invalid'));
    const el = field && f.elements[field];
    const target = el instanceof RadioNodeList ? el[0] : el;
    if (target) { (target.closest('label') || target).classList.add('invalid'); target.focus?.(); target.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); }
  };

  const submit = async (confirmDuplicate = false) => {
    const body = { ...collect(), ...(confirmDuplicate ? { confirm_duplicate: true } : {}) };
    // Required fields checked here first for a fast, clear message.
    for (const k of ['provider_name', 'provider_type', 'area', 'vehicles_total']) {
      if (body[k] === '' || body[k] == null) { markInvalid(k); toast(`${t(`sv_${k}`)} — ${t('required')}`, 'bad'); return; }
    }
    saveNow(); // keep a copy until the server confirms
    const btn = $('#sv-submit');
    btn.disabled = true;
    try {
      const saved = rec ? await put(`/api/surveys/${rec.id}`, { ...body, version: rec.version }) : await post('/api/surveys', body);
      markInvalid(null);
      if (rec) { toast(t('saved'), 'good'); location.hash = `#survey-records/${rec.id}`; return; }
      localStorage.removeItem(draftKey);
      f.reset(); expiry(); $('#sv-gps-out').textContent = '—'; $('#sv-draft').innerHTML = '';
      $('#sv-result').innerHTML = html`<div class="alert-box good row-between"><span>✓ ${t('sv_saved')}: <b>${saved.ref}</b> · ${saved.provider_name}
        ${saved.plates.length ? html` · ${t('sv_station_match')}: ${saved.station_vehicles.length}/${saved.plates.length}` : ''}</span>
        <span class="btn-row">${can('survey.view.all') || can('survey.view.own') ? html`<a class="btn btn-sm btn-ghost" href="#survey-records/${saved.id}">${t('sv_open_record')}</a>` : ''}</span></div>`.html;
      window.scrollTo({ top: 0, behavior: 'smooth' });
      f.provider_name.focus();
    } catch (err) {
      if (err.code === 'POSSIBLE_DUPLICATE') {
        const m = modal(t('sv_dup_title'), html`<p>${t('sv_dup_help')}</p>${tableHtml([
          { label: t('sv_ref'), render: (d) => html`<a href="#survey-records/${d.id}" target="_blank" rel="noopener">${d.ref}</a>` },
          { label: t('sv_provider_name'), key: 'provider_name' }, { label: t('sv_area'), key: 'area' },
          { label: t('sv_license_no'), render: (d) => d.license_no || '—' }, { label: t('sv_phone'), render: (d) => d.phone || '—' },
          { label: t('sv_surveyor'), key: 'surveyor_name' }, { label: t('date'), key: 'local_date' }
        ], err.body.error.duplicates)}<div class="form-actions"><button class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary" id="dup-ok">${t('sv_dup_save')}</button></div>`.html, { wide: true });
        $('#dup-ok', m.el).addEventListener('click', () => { m.close(); submit(true); });
      } else {
        markInvalid(err.body?.error?.field);
        toast(errMsg(err), 'bad');
      }
    } finally { btn.disabled = false; }
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); submit(false); });
}

// ============================================================== RECORDS
export async function surveyRecordsPage(main, { params }) {
  if (params[0]) return surveyDetail(main, Number(params[0]));
  const meta = await loadMeta();
  const admin = can('survey.view.all');
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1>${t('nav_survey_records')}</h1><p class="muted" id="sv-sum"></p></div>
      <div class="btn-row">${can('survey.create') ? html`<a class="btn btn-primary" href="#survey">＋ ${t('nav_survey')}</a>` : ''}
      ${admin ? html`<a class="btn btn-ghost" id="sv-csv" href="/api/surveys/export.csv">⤓ ${t('sv_export')}</a>` : ''}</div></div>
    <form class="filters card" id="sv-f">
      <label class="grow">${t('search')}<input name="q" type="search" placeholder="${t('sv_search_ph')}"></label>
      <label>${t('sv_provider_type')}<select name="provider_type"><option value="">${t('all')}</option>${meta.PROVIDER_TYPES.map((k) => html`<option value="${k}">${t(`pt_${k}`)}</option>`)}</select></label>
      <label>${t('sv_area')}<select name="area"><option value="">${t('all')}</option>${meta.areas.map((a) => html`<option value="${a}">${a}</option>`)}</select></label>
      <label>${t('status')}<select name="status"><option value="">${t('all')}</option>${meta.STATUSES.map((s) => html`<option value="${s}">${t(`svs_${s}`)}</option>`)}</select></label>
      <label>${t('from')}<input type="date" name="from"></label><label>${t('to')}<input type="date" name="to"></label>
      <button class="btn btn-primary">${t('search')}</button></form>
    <div class="card" id="sv-list"><div class="loading">${t('loading')}</div></div></div>`.html;
  const f = $('#sv-f');
  let offset = 0;
  const LIMIT = 100;
  const load = async () => {
    const filters = Object.fromEntries(new FormData(f));
    const r = await get(`/api/surveys?${qs({ ...filters, limit: LIMIT, offset })}`);
    if (!$('#sv-list')) return;
    $('#sv-sum').textContent = `${fmtNum(r.total)} ${t('sv_records_count')} · ${fmtNum(r.vehicles)} ${t('kpi_fleet').toLowerCase()}`;
    if (admin) $('#sv-csv').href = `/api/surveys/export.csv?${qs(filters)}`;
    $('#sv-list').innerHTML = html`<div class="scroll-y">${tableHtml([
      { label: t('sv_ref'), render: (x) => html`<a href="#survey-records/${x.id}" class="mono">${x.ref}</a>` },
      { label: t('sv_provider_name'), wrap: true, render: (x) => html`<b>${x.provider_name}</b>${x.association_name ? html`<br><small class="muted">${x.association_name}</small>` : ''}` },
      { label: t('sv_provider_type'), render: (x) => t(`pt_${x.provider_type}`) },
      { label: t('sv_area'), render: (x) => html`${x.area}${x.locality ? html` <small class="muted">· ${x.locality}</small>` : ''}` },
      { label: t('sv_vehicles_short'), num: true, render: (x) => html`${fmtNum(x.vehicles_operational)}<small class="muted">/${fmtNum(x.vehicles_total)}</small>` },
      { label: t('kpi_licensed'), render: (x) => yesNo(x.has_license) },
      { label: t('status'), render: (x) => statusBadge(x.status) },
      ...(admin ? [{ label: t('sv_surveyor'), key: 'surveyor_name' }] : []),
      { label: t('date'), key: 'local_date' }
    ], r.rows, { empty: t('sv_no_data'), rowAttr: (x) => `data-href="#survey-records/${x.id}" class="clickable"` })}</div>
    ${r.total > LIMIT ? html`<div class="pager"><button type="button" class="btn btn-sm btn-ghost" data-pg="-1" ${raw(offset ? '' : 'disabled')}>‹</button>
      <span class="muted small">${fmtNum(offset + 1)}–${fmtNum(Math.min(offset + LIMIT, r.total))} ${t('sv_of')} ${fmtNum(r.total)}</span>
      <button type="button" class="btn btn-sm btn-ghost" data-pg="1" ${raw(offset + LIMIT < r.total ? '' : 'disabled')}>›</button></div>` : ''}`.html;
  };
  f.addEventListener('submit', (e) => { e.preventDefault(); offset = 0; load(); });
  f.addEventListener('change', () => { offset = 0; load(); });
  $('#sv-list').addEventListener('click', (e) => {
    const pg = e.target.closest('[data-pg]');
    if (pg) { offset = Math.max(0, offset + Number(pg.dataset.pg) * LIMIT); load(); return; }
    const tr = e.target.closest('tr[data-href]');
    if (tr && !e.target.closest('a')) location.hash = tr.dataset.href;
  });
  await load();
}

const FIELD_FMT = {
  provider_type: (v) => t(`pt_${v}`), ownership: (v) => t(`own_${v}`),
  has_license: (v) => (v ? t('yes') : t('no')), has_insurance: (v) => (v ? t('yes') : t('no')),
  challenges: (v) => (v || []).map((c) => t(`ch_${c}`)).join(', '), plates: (v) => (v || []).join(', '),
  satisfaction: (v) => (v ? '★'.repeat(v) : '—'), start_hour: (v) => (v == null ? '—' : `${String(v).padStart(2, '0')}:00`),
  end_hour: (v) => (v == null ? '—' : `${String(v).padStart(2, '0')}:00`), avg_fare: (v) => (v == null ? '—' : fmtMoney(v)),
  status: (v) => t(`svs_${v}`)
};
const show = (k, v) => (FIELD_FMT[k] ? FIELD_FMT[k](v) : v == null || v === '' ? '—' : typeof v === 'number' ? fmtNum(v, Number.isInteger(v) ? 0 : 1) : String(v));

async function surveyDetail(main, id) {
  const s = await get(`/api/surveys/${id}`);
  const manage = can('survey.manage');
  const dl = (keys) => html`<dl class="dl">${keys.map((k) => html`<dt>${t(`sv_${k}`)}</dt><dd>${show(k, s[k])}</dd>`)}</dl>`;
  const regKeys = new Set(s.station_vehicles.map((v) => v.plate.toUpperCase().replace(/[^A-Z0-9]/g, '')));
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1><span class="mono">${s.ref}</span> · ${s.provider_name}</h1>
      <p class="muted">${statusBadge(s.status)} ${t(`pt_${s.provider_type}`)} · ${s.area} · ${t('sv_surveyor')}: ${s.surveyor_name} · ${fmtDateTime(s.surveyed_at)}</p>
      ${s.status_note ? html`<p class="small">${t('notes')}: ${s.status_note}</p>` : ''}</div>
      <div class="btn-row">
        <a class="btn btn-ghost" href="#survey-records">← ${t('back')}</a>
        ${s.can_edit ? html`<a class="btn btn-ghost" href="#survey/edit/${s.id}">✎ ${t('sv_edit')}</a>` : ''}
        ${manage && s.status === 'submitted' ? html`<button class="btn btn-primary" data-st="verified">✓ ${t('sv_verify')}</button>` : ''}
        ${manage && s.status !== 'archived' ? html`<button class="btn btn-ghost" data-st="archived">${t('sv_archive')}</button>` : ''}
        ${manage && s.status !== 'submitted' ? html`<button class="btn btn-ghost" data-st="submitted">${t('sv_restore')}</button>` : ''}
      </div></div>
    <div class="grid-2">
      <section class="card"><h2>${t('sv_sec_identity')}</h2>${dl(['provider_type', 'association_name', 'contact_person', 'phone'])}
        <h2>${t('sv_sec_location')}</h2>${dl(['area', 'locality'])}
        ${s.lat != null ? html`<p class="small">${t('sv_coords')}: <a href="https://www.openstreetmap.org/?mlat=${s.lat}&mlon=${s.lng}#map=17/${s.lat}/${s.lng}" target="_blank" rel="noopener noreferrer">${s.lat}, ${s.lng}</a> (±${fmtNum(s.gps_accuracy)} m)</p>` : ''}</section>
      <section class="card"><h2>${t('sv_sec_fleet')}</h2>${dl(['vehicles_total', 'vehicles_operational', 'seats_total', 'avg_vehicle_age'])}
        <h2>${t('sv_sec_staff')}</h2>${dl(['drivers', 'staff_total', 'staff_female'])}</section>
      <section class="card"><h2>${t('sv_sec_ops')}</h2>${dl(['routes_served', 'days_per_week', 'start_hour', 'end_hour', 'trips_per_vehicle_day', 'avg_fare', 'daily_passengers'])}</section>
      <section class="card"><h2>${t('sv_sec_compliance')}</h2>${dl(['license_no', 'has_license', 'license_expiry', 'has_insurance'])}
        <h3>${t('sv_plates')} <span class="count">${s.plates.length}</span></h3>
        ${s.plates.length ? html`<p class="small">${t('sv_station_match')}: <b>${s.station_vehicles.length}</b> / ${s.plates.length}</p>
          <div class="plate-list">${s.plates.map((p) => (regKeys.has(p.toUpperCase().replace(/[^A-Z0-9]/g, ''))
            ? html`<span class="badge badge-good" title="${t('sv_station_match')}">✓ ${p}</span>`
            : html`<span class="badge badge-neutral" title="${t('sv_not_registered')}">${p}</span>`))}</div>` : html`<p class="muted">—</p>`}
        <h3>${t('fl_profiles')} <span class="count">${(s.city_vehicles || []).length}</span></h3>
        ${(s.city_vehicles || []).length ? html`<div class="plate-list">${s.city_vehicles.map((v) => html`<a class="badge badge-info" href="#fleet-records/${v.id}">${v.plate}${v.make ? ` · ${v.make}` : ''}</a>`)}</div>` : ''}
        ${can('fleet.create') && s.status !== 'archived' ? html`<p><a class="btn btn-sm btn-ghost" href="#fleet/survey/${s.id}">＋ ${t('fl_add_from_survey')}</a></p>` : ''}</section>
      <section class="card"><h2>${t('sv_sec_feedback')}</h2>${dl(['challenges', 'satisfaction', 'needs', 'notes'])}</section>
      <section class="card"><h2>${t('sv_history')}</h2>${tableHtml([
        { label: '#', key: 'version' }, { label: t('kind'), render: (r) => t(`rev_${r.action}`) },
        { label: t('user'), key: 'changed_by_name' }, { label: t('time'), render: (r) => fmtDateTime(r.changed_at) },
        { label: '', wrap: true, render: (r) => (r.changes ? html`<ul class="changes">${Object.entries(r.changes).map(([k, c]) => (k === 'note'
          ? html`<li>${t('notes')}: ${c}</li>`
          : html`<li><b>${t(`sv_${k}`) === `sv_${k}` ? t(k) : t(`sv_${k}`)}</b>: <s>${show(k, c.from)}</s> → ${show(k, c.to)}</li>`))}</ul>` : '') }
      ], s.revisions)}</section>
    </div></div>`.html;
  main.querySelectorAll('[data-st]').forEach((b) => b.addEventListener('click', async () => {
    const status = b.dataset.st;
    let note = null;
    if (status === 'archived') {
      note = prompt(t('sv_archive_reason'));
      if (!note) return;
    }
    try { await post(`/api/surveys/${id}/status`, { status, note }); toast(t('saved'), 'good'); surveyDetail(main, id); } catch (err) { toast(errMsg(err), 'bad'); }
  }));
}

// ================================================================ STATS
export async function surveyStatsPage(main, { onCleanup }) {
  const meta = await loadMeta();
  main.innerHTML = html`<div class="page">
    <div class="page-head"><div><h1>${t('nav_survey_stats')}</h1><p class="muted" id="ss-sub"></p></div>
      <button class="btn btn-ghost no-print" id="ss-print">⎙ ${t('print')}</button></div>
    <form class="filters card no-print" id="ss-f">
      <label>${t('sv_area')}<select name="area"><option value="">${t('all')}</option>${meta.areas.map((a) => html`<option value="${a}">${a}</option>`)}</select></label>
      <label>${t('sv_provider_type')}<select name="provider_type"><option value="">${t('all')}</option>${meta.PROVIDER_TYPES.map((k) => html`<option value="${k}">${t(`pt_${k}`)}</option>`)}</select></label>
      <label>${t('from')}<input type="date" name="from"></label><label>${t('to')}<input type="date" name="to"></label>
      <label class="check"><input type="checkbox" name="status" value="verified"> ${t('sv_only_verified')}</label>
      <button class="btn btn-primary">${t('generate')}</button></form>
    <div id="ss-body"><div class="loading">${t('loading')}</div></div></div>`.html;
  const f = $('#ss-f');
  $('#ss-print').addEventListener('click', () => window.print());
  let draw = null;
  const load = async () => {
    const filters = Object.fromEntries(new FormData(f));
    const s = await get(`/api/surveys/stats?${qs(filters)}`);
    if (!$('#ss-body')) return;
    const T = s.totals;
    $('#ss-sub').textContent = T.providers ? `${T.first_date} – ${T.last_date} · ${fmtNum(T.providers)} ${t('sv_records_count')}` : '';
    if (!T.providers) { $('#ss-body').innerHTML = html`<div class="card empty">${t('sv_no_data')}</div>`.html; return; }
    const kpi = (label, value, sub = '') => html`<div class="kpi"><span>${label}</span><b>${value}</b>${sub ? html`<small>${sub}</small>` : ''}</div>`;
    $('#ss-body').innerHTML = html`
      <div class="kpis">
        <div class="kpi kpi-hero"><span>${t('kpi_providers')}</span><b>${fmtNum(T.providers)}</b>
          <small>${t('kpi_verified')}: ${fmtNum(T.verified)} (${fmtPct(T.verified_rate)}) · ${t('kpi_coverage')}: ${s.coverage.configured ? `${s.coverage.covered}/${s.coverage.configured}` : fmtNum(T.areas)}</small></div>
        ${kpi(t('kpi_fleet'), fmtNum(T.vehicles), `${t('kpi_operational')}: ${fmtNum(T.operational)} (${fmtPct(T.operational_rate)})`)}
        ${kpi(t('kpi_seats'), fmtNum(T.seats), `${t('kpi_trips')}: ${fmtNum(T.daily_trips)}`)}
        ${kpi(t('kpi_passengers'), fmtNum(T.daily_passengers), t('sv_daily_passengers'))}
      </div>
      <div class="kpis kpis-sm">
        ${kpi(t('kpi_licensed'), fmtPct(T.licensed_rate), `${fmtNum(T.licensed)} / ${fmtNum(T.providers)}`)}
        ${kpi(t('kpi_expired'), html`<span class="${T.license_expired ? 'warn-text' : ''}">${fmtNum(T.license_expired)}</span>`)}
        ${kpi(t('kpi_insured'), fmtPct(T.insured_rate), `${fmtNum(T.insured)} / ${fmtNum(T.providers)}`)}
        ${kpi(t('kpi_station_reg'), T.plates_reported ? fmtPct(T.plates_registered_rate) : '—', `${fmtNum(T.plates_registered)} / ${fmtNum(T.plates_reported)}`)}
        ${kpi(t('kpi_female'), T.staff ? fmtPct(T.female_share) : '—', `${fmtNum(T.staff_female)} / ${fmtNum(T.staff)}`)}
        ${kpi(t('kpi_satisfaction'), T.avg_satisfaction == null ? '—' : `${fmtNum(T.avg_satisfaction, 1)} / 5`, T.avg_age == null ? '' : `${t('kpi_avg_age')}: ${fmtNum(T.avg_age, 1)} ${t('sv_years')}`)}
      </div>
      <div class="grid-2">
        <section class="card"><h2>${t('sv_by_type')}</h2><div id="ss-type"></div></section>
        <section class="card"><h2>${t('sv_by_area')}</h2><div id="ss-area"></div>
          ${s.coverage.missing.length ? html`<p class="small"><b>${t('sv_missing_areas')}:</b> ${s.coverage.missing.join(', ')}</p>` : ''}</section>
      </div>
      <section class="card"><h2>${t('sv_hourly')}</h2><div id="ss-hourly"></div></section>
      <div class="grid-2">
        <section class="card"><h2>${t('sv_challenges_chart')}</h2><div id="ss-ch"></div></section>
        <section class="card"><h2>${t('sv_sat_dist')}</h2><div id="ss-sat"></div></section>
      </div>
      <section class="card"><h2>${t('sv_by_type')}</h2>${tableHtml([
        { label: t('sv_provider_type'), render: (r) => t(`pt_${r.k}`) }, { label: t('kpi_providers'), num: true, render: (r) => fmtNum(r.providers) },
        { label: t('kpi_fleet'), num: true, render: (r) => fmtNum(r.vehicles) }, { label: t('kpi_operational'), num: true, render: (r) => fmtNum(r.operational) },
        { label: t('kpi_seats'), num: true, render: (r) => fmtNum(r.seats) }, { label: t('kpi_passengers'), num: true, render: (r) => fmtNum(r.daily_passengers) },
        { label: t('sv_avg_fare_short'), num: true, render: (r) => (r.avg_fare == null ? '—' : fmtMoney(r.avg_fare)) },
        { label: t('sv_trips_per_vehicle_day'), num: true, render: (r) => (r.avg_trips == null ? '—' : fmtNum(r.avg_trips, 1)) },
        { label: t('kpi_licensed'), num: true, render: (r) => fmtPct(r.licensed_rate) }
      ], s.by_type)}</section>
      <div class="grid-2">
        <section class="card"><h2>${t('sv_progress')}</h2><div id="ss-prog"></div></section>
        <section class="card"><h2>${t('sv_by_surveyor')}</h2>${tableHtml([
          { label: t('sv_surveyor'), key: 'k' }, { label: t('sv_records_count'), num: true, render: (r) => fmtNum(r.n) },
          { label: t('kpi_fleet'), num: true, render: (r) => fmtNum(r.vehicles) }, { label: t('date'), key: 'last_date' }
        ], s.by_surveyor)}</section>
      </div>`.html;

    draw = () => {
      if (!$('#ss-type')) return;
      hBars($('#ss-type'), { data: s.by_type, value: (r) => r.vehicles, label: (r) => t(`pt_${r.k}`), valueFormat: (v) => fmtNum(v), sub: (r) => `${fmtNum(r.providers)} ${t('kpi_providers').toLowerCase()}` });
      hBars($('#ss-area'), { data: s.by_area, value: (r) => r.vehicles, label: (r) => r.k, valueFormat: (v) => fmtNum(v), sub: (r) => `${fmtNum(r.providers)} ${t('kpi_providers').toLowerCase()} · ${t('kpi_licensed').toLowerCase()} ${fmtPct(r.licensed_rate)}` });
      hBars($('#ss-ch'), { data: s.challenges, value: (r) => r.n, label: (r) => t(`ch_${r.k}`), valueFormat: (v) => fmtNum(v), sub: (r) => fmtPct(r.share) });
      barChart($('#ss-sat'), { data: s.satisfaction, value: (r) => r.n, label: (r) => `${r.k}★`, yFormat: (v) => fmtNum(v), height: 160,
        tipFormat: (r) => `${esc(fmtNum(r.n))} ${esc(t('kpi_providers').toLowerCase())}` });
      barChart($('#ss-hourly'), { data: s.hourly, value: (r) => r.vehicles, label: (r) => String(r.hour).padStart(2, '0'), yFormat: (v) => fmtNum(v),
        tipFormat: (r) => `${esc(fmtNum(r.vehicles))} ${esc(t('kpi_fleet').toLowerCase())} · ${esc(fmtNum(r.providers))} ${esc(t('kpi_providers').toLowerCase())}` });
      lineChart($('#ss-prog'), { data: s.progress, x: (r) => r.d.slice(5), series: [{ key: 'cumulative', label: t('kpi_providers'), cls: 'series-1' }],
        yFormat: (v) => fmtNum(v), height: 200,
        tipFormat: (r) => `<b>${esc(fmtNum(r.cumulative))}</b> ${esc(t('kpi_providers').toLowerCase())} (+${esc(fmtNum(r.n))})` });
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
