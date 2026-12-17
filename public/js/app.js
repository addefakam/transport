// SPA shell: session, role-based navigation, hash router, live event feed (polling).
import { t, setLang, getLang } from './i18n.js';
import { get, post, html, raw, $, $$, esc, setCurrency, toast, errMsg } from './core.js';
import * as ops from './pages-ops.js';
import * as ins from './pages-insight.js';
import * as adm from './pages-admin.js';
import * as sv from './pages-survey.js';
import * as fl from './pages-fleet.js';
import { FIELD, registerServiceWorker, installButton, bindInstall, offlineView } from './pwa.js';

const state = { user: null, station: '', stream: null, listeners: new Set() };
export const session = state;

/** Pages: route → { perm (any of), title, render }. */
const PAGES = {
  dashboard: { icon: '◧', label: 'nav_dashboard', perms: ['dashboard.view'], render: ins.dashboardPage },
  exit: { icon: '⇥', label: 'nav_exit', perms: ['exit.approve'], render: ops.exitPage },
  'my-transactions': { icon: '≡', label: 'nav_my_tx', perms: ['transactions.view.own'], render: ops.transactionsPage },
  inspect: { icon: '⌖', label: 'nav_inspection', perms: ['inspections.create'], render: ops.inspectPage },
  check: { icon: '✓', label: 'nav_check', perms: ['vehicles.check'], render: ops.checkPage },
  vehicles: { icon: '⛟', label: 'nav_vehicles', perms: ['vehicles.manage', 'vehicles.view'], render: ops.vehiclesPage, hideFor: ['payment_officer', 'field_inspector'] },
  routes: { icon: '⤳', label: 'nav_routes', perms: ['routes.manage'], render: ops.routesPage },
  transactions: { icon: '≡', label: 'nav_transactions', perms: ['transactions.view.all'], render: ops.transactionsPage },
  approvals: { icon: '✓', label: 'nav_approvals', perms: ['adjustments.decide', 'vehicles.change.approve'], render: ops.approvalsPage },
  analytics: { icon: '◔', label: 'nav_analytics', perms: ['analytics.view'], render: ins.analyticsPage },
  reports: { icon: '▤', label: 'nav_reports', perms: ['reports.view'], render: ins.reportsPage },
  inspections: { icon: '☷', label: 'nav_inspections', perms: ['inspections.view'], render: ops.inspectionsPage },
  alerts: { icon: '⚠', label: 'nav_alerts', perms: ['alerts.view'], render: ins.alertsPage },
  // Transport provider survey (one sidebar group with three pages)
  survey: { icon: '✎', label: 'nav_survey', group: 'survey', perms: ['survey.create'], render: sv.surveyPage },
  'survey-records': { icon: '☰', label: 'nav_survey_records', group: 'survey', perms: ['survey.view.all', 'survey.view.own'], render: sv.surveyRecordsPage },
  'survey-stats': { icon: '◔', label: 'nav_survey_stats', group: 'survey', perms: ['survey.stats'], render: sv.surveyStatsPage },
  // City vehicle register (same sidebar group): one profile per vehicle
  fleet: { icon: '⛍', label: 'nav_fleet', group: 'survey', perms: ['fleet.create'], render: fl.fleetPage },
  'fleet-records': { icon: '☷', label: 'nav_fleet_records', group: 'survey', perms: ['fleet.view.all', 'fleet.view.own'], render: fl.fleetRecordsPage },
  'fleet-stats': { icon: '◑', label: 'nav_fleet_stats', group: 'survey', perms: ['fleet.stats'], render: fl.fleetStatsPage },
  users: { icon: '☺', label: 'nav_users', perms: ['users.manage'], render: adm.usersPage },
  settings: { icon: '⚙', label: 'nav_settings', perms: ['settings.manage'], render: adm.settingsPage },
  backups: { icon: '⛁', label: 'nav_backups', perms: ['backups.manage'], render: adm.backupsPage },
  audit: { icon: '⎘', label: 'nav_audit', perms: ['audit.view'], render: adm.auditPage },
  account: { icon: '⚿', label: 'nav_account', perms: [], render: adm.accountPage }
};
const HOME = { station_admin: 'dashboard', payment_officer: 'exit', field_inspector: 'inspect', system_admin: 'users', surveyor: 'survey' };
const GROUPS = { survey: { icon: '▦', label: 'nav_survey_group' } };

// Field app (/qorannoo/): only the survey and vehicle register pages.
const FIELD_PAGES = ['survey', 'fleet', 'survey-records', 'fleet-records', 'survey-stats', 'fleet-stats', 'account'];
// The survey and vehicle register live only in the field app; the main system has the station pages.
const inApp = (k) => k === 'account' || (FIELD ? FIELD_PAGES.includes(k) : !FIELD_PAGES.includes(k));
const home = () => (FIELD ? FIELD_PAGES.find((k) => k !== 'account' && allowed(PAGES[k])) : HOME[state.user.role]);

export const can = (perm) => !!state.user?.permissions.includes(perm);
const allowed = (p) => !p.perms.length || p.perms.some(can);

/** Subscribe to live server events while the current page is shown. */
export function onLive(fn) { state.listeners.add(fn); return () => state.listeners.delete(fn); }

// Live updates by polling /api/live (works on serverless hosting: no long-lived
// connections). Faster while the tab is visible, slower in the background.
function startStream() {
  state.stream?.close();
  let cursor = null;
  let stopped = false;
  let timer = null;
  const relay = (data) => { state.listeners.forEach((fn) => fn(data)); if (data.type === 'alert') bumpAlerts(data.alert); };
  const tick = async () => {
    if (stopped) return;
    try {
      const r = await get(cursor == null ? '/api/live' : `/api/live?after=${cursor}`);
      if (stopped) return;
      cursor = r.last_id;
      r.events.forEach(relay);
      $('#live-dot')?.classList.add('on');
    } catch {
      $('#live-dot')?.classList.remove('on');
    }
    if (!stopped) timer = setTimeout(tick, document.hidden ? 20_000 : 4_000);
  };
  const wake = () => { if (!document.hidden && !stopped) { clearTimeout(timer); tick(); } };
  document.addEventListener('visibilitychange', wake);
  tick();
  state.stream = { close() { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', wake); } };
}

function bumpAlerts(alert) {
  if (!can('alerts.view')) return;
  const b = $('#alert-count');
  if (b) { b.textContent = String((+b.textContent || 0) + 1); b.hidden = false; }
  if (alert?.severity === 'high') toast(`⚠ ${alert.title}: ${alert.message}`, 'bad', 7000);
}

async function refreshAlertCount() {
  if (!can('alerts.view')) return;
  try {
    const r = await get('/api/alerts?status=open&limit=1');
    const n = r.counts.reduce((a, c) => a + c.n, 0);
    const b = $('#alert-count');
    if (b) { b.textContent = String(n); b.hidden = !n; }
  } catch { /* ignore */ }
}

// ------------------------------------------------------------------ login
function loginView(msg) {
  state.stream?.close();
  document.body.className = 'is-login';
  $('#app').innerHTML = html`
    <main class="login-wrap">
      <form class="login-card" id="login-form" autocomplete="on">
        <div class="brand-lg"><span class="logo" aria-hidden="true">⛟</span><div><strong>${FIELD ? t('field_title') : t('app_title')}</strong><small>${FIELD ? t('field_sub') : t('app_sub')}</small></div></div>
        <h1>${t('login_title')}</h1>
        <p class="muted">${t('login_help')}</p>
        ${msg ? html`<div class="alert-box bad">${msg}</div>` : ''}
        <div id="initial-login"></div>
        <label>${t('username')}<input name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        <label>${t('password')}<input name="password" type="password" required autocomplete="current-password"></label>
        <button class="btn btn-primary btn-block" type="submit">${t('login')}</button>
        <div class="lang-row">${langSwitch()}</div>
      </form>
    </main>`.html;
  bindLang();
  showInitialLogin();
  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      await post('/api/auth/login', { username: f.username.value.trim(), password: f.password.value });
      await boot();
    } catch (err) {
      loginView(errMsg(err));
    } finally { btn.disabled = false; }
  });
}

// Starting sysadmin sign-in details: the server only returns them until the
// starting password has been changed.
async function showInitialLogin() {
  let c = null;
  try { c = (await get('/api/auth/initial-login')).credentials; } catch { return; }
  const box = $('#initial-login');
  if (!c || !box) return;
  box.innerHTML = html`<div class="alert-box warn initial-login">
      <div>${t('initial_login_title')}</div>
      <dl><dt>${t('username')}</dt><dd><code>${c.username}</code></dd>
          <dt>${t('password')}</dt><dd><code>${c.password}</code></dd></dl>
      <small>${t('initial_login_note')}</small>
      <button type="button" class="btn btn-block" id="use-initial">${t('initial_login_use')}</button>
    </div>`.html;
  $('#use-initial').addEventListener('click', () => {
    const f = $('#login-form');
    f.username.value = c.username;
    f.password.value = c.password;
    f.querySelector('button[type=submit]').focus();
  });
}

function langSwitch() {
  return html`<div class="lang-switch" role="group" aria-label="Language">
    <button type="button" data-lang="om" class="${getLang() === 'om' ? 'on' : ''}">Afaan Oromoo</button>
    <button type="button" data-lang="en" class="${getLang() === 'en' ? 'on' : ''}">English</button></div>`;
}
function bindLang() {
  $$('[data-lang]').forEach((b) => b.addEventListener('click', () => { setLang(b.dataset.lang); state.user ? renderShell() : loginView(); }));
}

function passwordChangeView() {
  document.body.className = 'is-login';
  $('#app').innerHTML = html`<main class="login-wrap"><form class="login-card" id="pw-form">
    <h1>${t('change_password')}</h1><div class="alert-box warn">${t('pw_must_change')}</div>
    <label>${t('current_password')}<input name="current_password" type="password" required autocomplete="current-password"></label>
    <label>${t('new_password')}<input name="new_password" type="password" required minlength="8" autocomplete="new-password"></label>
    <label>${t('confirm_password')}<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
    <p class="muted small">${t('pw_policy')}</p>
    <div id="pw-err"></div>
    <button class="btn btn-primary btn-block">${t('save')}</button>
    <button class="btn btn-ghost btn-block" type="button" id="pw-logout">${t('logout')}</button></form></main>`.html;
  $('#pw-logout').addEventListener('click', logout);
  $('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.new_password.value !== f.confirm.value) { $('#pw-err').innerHTML = html`<div class="alert-box bad">${t('pw_mismatch')}</div>`.html; return; }
    try {
      await post('/api/auth/change-password', { current_password: f.current_password.value, new_password: f.new_password.value });
      toast(t('pw_changed'), 'good');
      await boot();
    } catch (err) { $('#pw-err').innerHTML = html`<div class="alert-box bad">${errMsg(err)}</div>`.html; }
  });
}

async function logout() {
  try { await post('/api/auth/logout'); } catch { /* ignore */ }
  state.user = null;
  location.hash = '';
  loginView();
}

// ------------------------------------------------------------------ shell
const navLink = ([k, p], cls = '') => html`<a href="#${k}" data-nav="${k}" class="${cls}"><span class="nav-ic" aria-hidden="true">${p.icon}</span>${t(p.label)}</a>`;
/** Sidebar entries; pages that share a `group` are shown together under one collapsible heading. */
function navHtml(nav) {
  const done = new Set();
  return nav.map(([k, p]) => {
    if (!p.group || FIELD) return navLink([k, p]);
    if (done.has(p.group)) return '';
    done.add(p.group);
    const g = GROUPS[p.group];
    const items = nav.filter(([, q]) => q.group === p.group);
    return html`<details class="nav-group" data-group="${p.group}" open><summary><span class="nav-ic" aria-hidden="true">${g.icon}</span>${t(g.label)}</summary>
      ${items.map((it) => navLink(it, 'sub'))}</details>`;
  });
}

function renderShell() {
  document.body.className = FIELD ? 'field-mode' : '';
  const u = state.user;
  const nav = Object.entries(PAGES).filter(([k, p]) => k !== 'account' && inApp(k) && allowed(p) && !(p.hideFor || []).includes(u.role));
  if (!nav.length) return wrongAppView();
  $('#app').innerHTML = html`
    <a class="skip" href="#main">Skip</a>
    <header class="topbar">
      <button class="icon-btn menu-btn" id="menu-btn" aria-label="Menu" aria-expanded="false">☰</button>
      <div class="brand"><span class="logo" aria-hidden="true">⛟</span><div><strong>${FIELD ? t('field_title') : state.station || t('app_title')}</strong><small>${FIELD ? state.station || t('app_title') : t('app_title')}</small></div></div>
      <div class="top-right">
        <span class="live" title="${t('live')}"><i id="live-dot"></i>${t('live')}</span>
        ${installButton()}
        ${can('alerts.view') && !FIELD ? html`<a class="icon-btn bell" href="#alerts" aria-label="${t('nav_alerts')}">🔔<b id="alert-count" hidden>0</b></a>` : ''}
        ${langSwitch()}
        <a class="user-chip" href="#account"><span class="avatar">${u.full_name.slice(0, 1)}</span><span><b>${u.full_name}</b><small>${t(`role_${u.role}`)}</small></span></a>
        <button class="btn btn-ghost btn-sm" id="logout-btn">${t('logout')}</button>
      </div>
    </header>
    <nav class="sidebar" id="sidebar" aria-label="Main">
      ${navHtml(nav)}
      <a href="#account" data-nav="account"><span class="nav-ic" aria-hidden="true">${PAGES.account.icon}</span>${t('nav_account')}</a>
      <div class="sidebar-lang">${langSwitch()}</div>
    </nav>
    <div class="scrim" id="scrim"></div>
    <main id="main" class="main" tabindex="-1"></main>`.html;
  bindLang();
  bindInstall($('#app'));
  $('#logout-btn').addEventListener('click', logout);
  const toggle = (open) => { document.body.classList.toggle('nav-open', open); $('#menu-btn').setAttribute('aria-expanded', String(open)); };
  $('#menu-btn').addEventListener('click', () => toggle(!document.body.classList.contains('nav-open')));
  $('#scrim').addEventListener('click', () => toggle(false));
  $('#sidebar').addEventListener('click', (e) => { if (e.target.closest('a')) toggle(false); });
  route();
  refreshAlertCount();
}

let cleanup = [];
async function route() {
  if (!state.user) return;
  const [name, ...rest] = (location.hash.slice(1) || home()).split('/');
  if (!inApp(name)) { location.replace(`#${home()}`); return; }
  const page = PAGES[name];
  cleanup.forEach((f) => f()); cleanup = [];
  document.querySelectorAll('.modal-backdrop').forEach((m) => m.remove());
  state.listeners.clear();
  $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === name));
  $$('.nav-group').forEach((g) => { const on = !!g.querySelector('a.active'); g.classList.toggle('has-active', on); if (on) g.open = true; });
  const main = $('#main');
  if (!main) return;
  if (!page) { main.innerHTML = html`<div class="page"><div class="empty">${t('not_found')}</div></div>`.html; return; }
  if (!allowed(page)) { main.innerHTML = html`<div class="page"><div class="alert-box bad">${t('forbidden_page')}</div></div>`.html; return; }
  main.innerHTML = html`<div class="page"><div class="loading">${t('loading')}</div></div>`.html;
  document.title = `${t(page.label)} — ${FIELD ? t('field_title') : t('app_title')}`;
  try {
    const c = await page.render(main, { params: rest, user: state.user, onCleanup: (f) => cleanup.push(f) });
    if (typeof c === 'function') cleanup.push(c);
  } catch (err) {
    if (err?.status === 401) return;
    main.innerHTML = html`<div class="page"><div class="alert-box bad">${t('error')}: ${errMsg(err)}</div></div>`.html;
  }
}

async function boot() {
  try {
    const me = await get('/api/auth/me');
    state.user = me.user; state.station = me.station; window.__tz = me.tz;
    setCurrency(me.currency);
    if (me.user.must_change_password) return passwordChangeView();
    renderShell();
    startStream();
  } catch (err) {
    if (err.code === 'PASSWORD_CHANGE_REQUIRED') return passwordChangeView();
    if (!err.status && !navigator.onLine) return offlineView(boot); // no connection: keep the app open
    if (!err.status && err.name === 'TypeError') return offlineView(boot);
    loginView();
  }
}

/** Signed in to the app that has no pages for this role: point to the other app. */
function wrongAppView() {
  document.body.className = 'is-login';
  $('#app').innerHTML = html`<main class="login-wrap"><div class="login-card" id="field-role-msg">
      <div class="brand-lg"><span class="logo" aria-hidden="true">⛟</span><div><strong>${FIELD ? t('field_title') : t('app_title')}</strong><small>${state.user.full_name} · ${t(`role_${state.user.role}`)}</small></div></div>
      <p>${FIELD ? t('field_not_for_role') : t('main_not_for_role')}</p>
      <a class="btn btn-primary btn-block" href="${FIELD ? '/' : '/qorannoo/'}">${FIELD ? t('field_open_main') : t('main_open_field')}</a>
      <button class="btn btn-ghost btn-block" id="logout-btn">${t('logout')}</button></div></main>`.html;
  $('#logout-btn').addEventListener('click', logout);
}

window.addEventListener('hashchange', route);
window.addEventListener('unauthenticated', () => { if (state.user) { state.user = null; loginView(); } });
window.addEventListener('pwchange', () => passwordChangeView());
window.addEventListener('resize', (() => { let id; return () => { clearTimeout(id); id = setTimeout(() => state.user && window.dispatchEvent(new Event('chart-resize')), 200); }; })());

setLang(getLang());
registerServiceWorker();
boot();

export { raw, esc };
