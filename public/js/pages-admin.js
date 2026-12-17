// System administration pages: users & roles, settings, data export, audit trail, own account.
import { t } from './i18n.js';
import { get, post, patch, put, html, raw, $, fmtDateTime, fmtNum, toast, errMsg, modal, formData, tableHtml, badge } from './core.js';
import { can, session } from './app.js';

const ROLES = ['station_admin', 'payment_officer', 'field_inspector', 'surveyor', 'system_admin'];

function showTempPassword(username, pw) {
  modal(t('temp_password'), html`<p>${t('user')}: <b>${username}</b></p><p class="temp-pw mono">${pw}</p><p class="muted small">${t('temp_password_note')}</p>
    <div class="form-actions"><button class="btn btn-primary" data-close>${t('close')}</button></div>`.html);
}

export async function usersPage(main) {
  const load = async () => {
    const rows = (await get('/api/admin/users')).rows;
    main.innerHTML = html`<div class="page">
      <div class="page-head"><h1>${t('nav_users')}</h1>${can('users.manage') ? html`<button class="btn btn-primary" id="add-u">+ ${t('add_user')}</button>` : ''}</div>
      <div class="card">${tableHtml([
        { label: t('username'), render: (u) => html`<b>${u.username}</b>` }, { label: t('full_name'), key: 'full_name' },
        { label: t('role'), render: (u) => badge(t(`role_${u.role}`), u.role === 'system_admin' ? 'info' : 'neutral') },
        { label: t('phone'), render: (u) => u.phone || '—' },
        { label: t('status'), render: (u) => html`${badge(u.active ? t('active') : t('inactive'), u.active ? 'good' : 'neutral')} ${u.locked_until && new Date(u.locked_until) > new Date() ? badge(t('locked'), 'bad') : ''} ${u.must_change_password ? badge(t('temp_password'), 'warn') : ''}` },
        { label: t('last_login'), render: (u) => fmtDateTime(u.last_login_at) },
        { label: '', render: (u) => html`<div class="btn-row"><button class="btn btn-sm btn-ghost" data-edit="${u.id}">${t('edit')}</button>
            <button class="btn btn-sm btn-ghost" data-reset="${u.id}">${t('reset_password')}</button>
            ${u.id !== session.user.id ? html`<button class="btn btn-sm ${u.active ? 'btn-bad' : 'btn-good'}" data-toggle="${u.id}">${u.active ? t('deactivate') : t('activate')}</button>` : ''}</div>` }
      ], rows)}</div></div>`.html;
    $('#add-u')?.addEventListener('click', () => userForm(null));
    main.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => userForm(rows.find((u) => u.id === +b.dataset.edit))));
    main.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
      const u = rows.find((x) => x.id === +b.dataset.reset);
      if (!confirm(`${t('reset_password')}: ${u.username}?`)) return;
      try { const r = await post(`/api/admin/users/${u.id}/reset-password`); showTempPassword(u.username, r.temporary_password); load(); } catch (err) { toast(errMsg(err), 'bad'); }
    }));
    main.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      const u = rows.find((x) => x.id === +b.dataset.toggle);
      if (!confirm(`${u.active ? t('deactivate') : t('activate')}: ${u.username}?`)) return;
      try { await patch(`/api/admin/users/${u.id}`, { active: !u.active }); load(); } catch (err) { toast(errMsg(err), 'bad'); }
    }));
  };
  const userForm = (u) => {
    const m = modal(u ? `${t('edit')} — ${u.username}` : t('add_user'), html`<form class="form" id="uf">
      ${u ? '' : html`<label>${t('username')}<input name="username" required pattern="[A-Za-z0-9._\\-]{3,40}" autocapitalize="none"></label>`}
      <label>${t('full_name')}<input name="full_name" required value="${u?.full_name || ''}"></label>
      <label>${t('phone')}<input name="phone" type="tel" value="${u?.phone || ''}"></label>
      <label>${t('role')}<select name="role">${ROLES.map((r) => html`<option value="${r}" ${raw(u?.role === r ? 'selected' : '')}>${t(`role_${r}`)}</option>`)}</select></label>
      <div class="form-actions"><button type="button" class="btn btn-ghost" data-close>${t('cancel')}</button><button class="btn btn-primary">${t('save')}</button></div></form>`.html);
    $('#uf', m.el).addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const body = formData(e.target);
        if (u) { await patch(`/api/admin/users/${u.id}`, body); m.close(); toast(t('saved'), 'good'); } else {
          const r = await post('/api/admin/users', body); m.close(); showTempPassword(r.user.username, r.temporary_password);
        }
        load();
      } catch (err) { toast(errMsg(err), 'bad'); }
    });
  };
  await load();
}

export async function settingsPage(main) {
  const s = (await get('/api/admin/settings')).settings;
  const groups = [
    ['station_name', 'currency'],
    ['exit_cooldown_minutes', 'operating_start_hour', 'operating_end_hour', 'receipt_valid_hours'],
    ['idle_days_threshold', 'revenue_drop_pct', 'officer_low_pct', 'low_service_pct', 'analysis_interval_minutes'],
    ['session_hours', 'session_idle_minutes', 'max_failed_logins', 'lockout_minutes'],
    ['survey_edit_hours']
  ];
  main.innerHTML = html`<div class="page"><div class="page-head"><h1>${t('settings_title')}</h1></div>
    <form id="sf" class="form">${groups.map((g) => html`<section class="card grid-2">${g.map((k) => html`<label>${t(`set_${k}`)}<input name="${k}" value="${s[k] ?? (k === 'receipt_valid_hours' ? 0 : '')}" ${raw(['station_name', 'currency'].includes(k) ? 'required' : 'type="number" required')}></label>`)}</section>`)}
    <section class="card"><label>${t('set_survey_areas')}<textarea name="survey_areas" rows="3" maxlength="4000" placeholder="…">${s.survey_areas || ''}</textarea></label></section>
    <div class="form-actions"><button class="btn btn-primary">${t('save')}</button></div></form></div>`.html;
  $('#sf').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await put('/api/admin/settings', { ...formData(e.target), survey_areas: e.target.survey_areas.value }); toast(t('saved'), 'good'); } catch (err) { toast(errMsg(err), 'bad'); }
  });
}

export async function backupsPage(main) {
  const load = async () => {
    const rows = (await get('/api/admin/backups')).rows;
    main.innerHTML = html`<div class="page"><div class="page-head"><h1>${t('nav_backups')}</h1><button class="btn btn-primary" id="bk-now">⤓ ${t('backup_now')}</button></div>
      <div class="card"><p class="muted">${t('backup_note')}</p></div>
      <div class="card">${tableHtml([
        { label: t('time'), render: (b) => fmtDateTime(b.created_at) }, { label: t('file'), render: (b) => html`<span class="mono small">${b.file}</span>` },
        { label: t('size'), num: true, render: (b) => `${fmtNum(b.size / 1024, 0)} KB` },
        { label: t('user'), render: (b) => b.created_by_name || 'system' }
      ], rows)}</div></div>`.html;
    $('#bk-now').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        // POST (anti-forgery header) → blob → browser download.
        const res = await fetch('/api/admin/backups/export', { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'same-origin' });
        if (!res.ok) throw new Error((await res.json().catch(() => null))?.error?.message || `HTTP ${res.status}`);
        const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'export.json.gz';
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        toast(t('saved'), 'good');
        load();
      } catch (err) { toast(errMsg(err), 'bad'); btn.disabled = false; }
    });
  };
  await load();
}

export async function auditPage(main) {
  main.innerHTML = html`<div class="page"><div class="page-head"><h1>${t('nav_audit')}</h1><button class="btn btn-ghost" id="verify">🛡 ${t('audit_verify')}</button></div>
    <div id="verify-out"></div>
    <form class="filters card" id="au-f"><label>${t('username')}<input name="username"></label><label>${t('action')}<input name="action" placeholder="exit., vehicle., auth."></label>
      <label>${t('from')}<input type="date" name="from"></label><label>${t('to')}<input type="date" name="to"></label><button class="btn btn-primary">${t('search')}</button></form>
    <div class="card" id="au-list"></div></div>`.html;
  const load = async () => {
    const q = new URLSearchParams(formData($('#au-f'))); q.set('limit', '300');
    const r = await get(`/api/admin/audit?${q}`);
    $('#au-list').innerHTML = html`<div class="muted small">${t('total')}: ${fmtNum(r.total)}</div>${tableHtml([
      { label: '#', key: 'id' }, { label: t('time'), render: (a) => fmtDateTime(a.at) }, { label: t('user'), render: (a) => html`<b>${a.username}</b> <small class="muted">${a.role}</small>` },
      { label: t('action'), render: (a) => html`<code>${a.action}</code>` }, { label: t('entity'), render: (a) => (a.entity ? `${a.entity} ${a.entity_id ?? ''}` : '—') },
      { label: t('details'), wrap: true, render: (a) => html`<span class="mono small detail-cell">${a.detail || ''}</span>` }, { label: t('ip'), render: (a) => a.ip || '—' }
    ], r.rows)}`.html;
  };
  $('#au-f').addEventListener('submit', (e) => { e.preventDefault(); load(); });
  $('#verify').addEventListener('click', async () => {
    const v = await get('/api/admin/audit/verify');
    $('#verify-out').innerHTML = html`<div class="alert-box ${v.valid ? 'good' : 'bad'}">${v.valid ? `✔ ${t('audit_valid')}` : `✖ ${t('audit_broken')} #${v.brokenAt}`} (${fmtNum(v.checked)})</div>`.html;
  });
  await load();
}

export async function accountPage(main) {
  const u = session.user;
  main.innerHTML = html`<div class="page narrow"><div class="page-head"><h1>${t('nav_account')}</h1></div>
    <section class="card"><dl class="dl"><dt>${t('full_name')}</dt><dd>${u.full_name}</dd><dt>${t('username')}</dt><dd>${u.username}</dd><dt>${t('role')}</dt><dd>${t(`role_${u.role}`)}</dd>
      <dt>${t('last_login')}</dt><dd>${fmtDateTime(u.last_login_at)}</dd></dl></section>
    <form class="card form" id="pw"><h2>${t('change_password')}</h2>
      <label>${t('current_password')}<input type="password" name="current_password" required autocomplete="current-password"></label>
      <label>${t('new_password')}<input type="password" name="new_password" required minlength="8" autocomplete="new-password"></label>
      <label>${t('confirm_password')}<input type="password" name="confirm" required minlength="8" autocomplete="new-password"></label>
      <p class="muted small">${t('pw_policy')}</p><div class="form-actions"><button class="btn btn-primary">${t('save')}</button></div></form></div>`.html;
  $('#pw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.new_password.value !== f.confirm.value) return toast(t('pw_mismatch'), 'bad');
    try { await post('/api/auth/change-password', { current_password: f.current_password.value, new_password: f.new_password.value }); toast(t('pw_changed'), 'good'); f.reset(); } catch (err) { toast(errMsg(err), 'bad'); }
  });
}
