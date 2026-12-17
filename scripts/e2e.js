// End-to-end UI test: boots an isolated server with a fresh database, then
// drives the real web interface in Chromium (Playwright) through each role.
// Usage: npm run test:e2e   (requires Playwright + Chromium to be available)
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/security.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('Playwright is not installed — skipping e2e.'); process.exit(0); }

// Isolated throw-away schema in the test database.
const DB = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5432/postgres';
const schema = `e2e_${crypto.randomBytes(5).toString('hex')}`;
const adminQuery = async (sql) => { const c = new pg.Client({ connectionString: DB }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
await adminQuery(`CREATE SCHEMA ${schema}`);
const shots = process.env.E2E_SHOTS || null;
const { app, ctx, init, close } = createApp({ connectionString: DB, schema, log: () => {}, noAutoAnalysis: true });
await init();
const PW = 'E2eTest2026';
const mk = (u, n, r) => ctx.db.run(`INSERT INTO users(username,full_name,role,password_hash,active,must_change_password,created_at) VALUES (?,?,?,?,true,false,?)`,
  u, n, r, hashPassword(PW), new Date().toISOString());
await mk('admin', 'Bulchaa E2E', 'station_admin'); await mk('officer', 'Kaffaltii E2E', 'payment_officer'); await mk('inspector', 'Sakatta\'aa E2E', 'field_inspector'); await mk('root', 'Sys E2E', 'system_admin'); await mk('surveyor', 'Qorataa E2E', 'surveyor');

const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const errors = [];
let step = 0;
const results = [];

async function login(user, viewport = { width: 1366, height: 860 }, start = '/') {
  const context = await browser.newContext({ viewport, geolocation: { latitude: 8.54, longitude: 39.27 }, permissions: ['geolocation'] });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${user}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text()) && !/status of 40[49]/.test(m.text()) && !/ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${user}: ${m.text()}`); });
  page.on('dialog', (d) => d.accept(''));
  await page.goto(base + start);
  await page.fill('input[name=username]', user);
  await page.fill('input[name=password]', PW);
  await page.click('button[type=submit]');
  await page.waitForSelector('#main .page h1');
  return { page, context };
}
async function check(name, fn) {
  step++;
  try { await fn(); results.push(`ok ${step} - ${name}`); } catch (e) { results.push(`not ok ${step} - ${name}\n   ${e.message}`); }
}
const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true }); };

try {
  // ------------------------------------------------ station admin setup
  const A = await login('admin');
  await check('admin lands on the dashboard', async () => { assert.match(await A.page.textContent('h1'), /Daashboordii/); });
  await check('admin creates a route via the UI', async () => {
    await A.page.goto(`${base}/#routes`);
    await A.page.click('#add-r');
    await A.page.fill('#rf [name=code]', 'ADA-FIN'); await A.page.fill('#rf [name=name]', 'Adaamaa – Finfinnee');
    await A.page.fill('#rf [name=origin]', 'Adaamaa'); await A.page.fill('#rf [name=destination]', 'Finfinnee');
    await A.page.fill('#rf [name=fee]', '110');
    await A.page.click('#rf button.btn-primary');
    await A.page.waitForSelector('text=ADA-FIN');
  });
  await check('admin registers a vehicle via the UI', async () => {
    await A.page.goto(`${base}/#vehicles`);
    await A.page.click('#add-v');
    await A.page.fill('#vf [name=plate]', '3-54321 OR'); await A.page.fill('#vf [name=owner_name]', 'Abdii Bulchaa');
    await A.page.fill('#vf [name=driver_name]', 'Boruu Tufaa');
    await A.page.click('#vf button.btn-primary');
    await A.page.waitForSelector('text=3-54321 OR');
  });

  // ------------------------------------------------ payment officer
  const O = await login('officer', { width: 390, height: 844 });
  await check('officer lands on the payment/exit page (mobile)', async () => { await O.page.waitForSelector('#approve-btn'); });
  await check('plate preview shows registration status', async () => {
    await O.page.fill('#plate', '3-54321 or');
    await O.page.waitForSelector('.pv-good');
  });
  await check('one APPROVE EXIT press records payment + exit and shows the receipt', async () => {
    await O.page.click('#approve-btn');
    await O.page.waitForSelector('#receipt');
    const txt = await O.page.textContent('#receipt');
    assert.match(txt, /EX-\d{8}-00001/); assert.match(txt, /110\.00/); assert.match(txt, /Kaffaltii E2E/);
    await shot(O.page, 'officer-receipt');
  });
  await check('immediate repeat is blocked as duplicate', async () => {
    await O.page.fill('#plate', '3-54321 OR');
    await O.page.click('#approve-btn');
    await O.page.waitForSelector('.bad-card');
    assert.match(await O.page.textContent('.bad-card'), /DUPLICATE_EXIT/);
  });
  await check('unregistered vehicle shows a warning and is blocked', async () => {
    await O.page.fill('#plate', '9-99999 AA');
    await O.page.waitForSelector('.pv-bad');
    await O.page.click('#approve-btn');
    await O.page.waitForSelector('.bad-card >> text=VEHICLE_NOT_REGISTERED');
    await shot(O.page, 'officer-blocked');
  });
  await check('officer requests a correction on own transaction', async () => {
    await O.page.click('[data-adj]');
    await O.page.fill('#adj-form [name=new_amount]', '55');
    await O.page.fill('#adj-form [name=reason]', 'Imala walakkaa qofa');
    await O.page.click('#adj-form button.btn-primary');
    await O.page.waitForSelector('.toast-good');
  });
  await check('officer cannot open admin pages', async () => {
    await O.page.goto(`${base}/#dashboard`);
    await O.page.waitForSelector('.alert-box.bad');
  });

  // ------------------------------------------------ field inspector
  const I = await login('inspector', { width: 390, height: 844 });
  await check('inspector checks a car that paid today: PASSED with receipt history', async () => {
    await I.page.goto(`${base}/#check`);
    await I.page.fill('#ck-plate', '3 54321 or');
    await I.page.click('#ck-form button');
    await I.page.waitForSelector('.verdict.verdict-passed');
    assert.match(await I.page.textContent('.verdict'), /EX-\d{8}-\d{5}/);
    assert.ok(await I.page.locator('#ck-receipts tbody tr').count() >= 1);
    await shot(I.page, 'check-passed');
  });
  await check('unknown plate shows NOT REGISTERED; record inspection opens with the plate filled', async () => {
    await I.page.fill('#ck-plate', 'AB-7777');
    await I.page.click('#ck-form button');
    await I.page.waitForSelector('.verdict.verdict-not_registered');
    await I.page.click('#ck-inspect');
    await I.page.waitForSelector('#insp-form:not([hidden])');
    assert.equal(await I.page.inputValue('#ip'), 'AB-7777');
    await I.page.goto(`${base}/#inspect`);
  });
  await check('inspector records a field inspection; system flags discrepancies', async () => {
    await I.page.fill('#ip', 'XX-1234');
    await I.page.click('#lookup button');
    await I.page.waitForSelector('#insp-form:not([hidden])');
    await I.page.fill('#insp-form [name=location_text]', 'Karaa Mojoo');
    await I.page.click('#insp-form button.btn-lg');
    await I.page.waitForSelector('#insp-result .findings');
    assert.match(await I.page.textContent('#insp-result'), /hin galmoofne/);
    await shot(I.page, 'inspector-findings');
  });

  // ------------------------------------------------ admin oversight
  await check('dashboard reflects the live transaction and alerts', async () => {
    await A.page.goto(`${base}/#dashboard`);
    await A.page.waitForSelector('.kpi-hero');
    assert.match(await A.page.textContent('.kpi-hero'), /110\.00/);
    assert.ok(await A.page.$('#ch-trend svg'));
    await shot(A.page, 'admin-dashboard');
  });
  await check('live feed: a new gate event refreshes the open dashboard (polling)', async () => {
    await A.page.waitForSelector('#live-dot.on', { timeout: 10_000 });
    const refreshed = A.page.waitForRequest((r) => r.url().endsWith('/api/dashboard'), { timeout: 15_000 });
    // officer tries the same vehicle again → blocked duplicate → live event
    await O.page.evaluate(() => fetch('/api/exits', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ plate: '3-54321 OR' }) }));
    await refreshed;
  });
  await check('admin approves the correction; transaction becomes "corrected"', async () => {
    await A.page.goto(`${base}/#approvals`);
    await A.page.waitForSelector('[data-adj][data-ok="1"]');
    await shot(A.page, 'admin-approvals');
    await A.page.click('[data-adj][data-ok="1"]');
    await A.page.waitForSelector('.toast-good');
    await A.page.goto(`${base}/#transactions`);
    await A.page.waitForSelector('#tx-list .badge:has-text("Sirreeffame")');
  });
  await check('alerts page lists unregistered-vehicle and duplicate alerts', async () => {
    await A.page.goto(`${base}/#alerts`);
    await A.page.waitForSelector('.alert-item');
    const txt = await A.page.textContent('#al-list');
    assert.match(txt, /hin galmoofne/); assert.match(txt, /deddeebi/);
  });
  await check('analytics and reports render', async () => {
    await A.page.goto(`${base}/#analytics`); await A.page.waitForSelector('#a-trend svg');
    await A.page.goto(`${base}/#reports`); await A.page.waitForSelector('.report-head');
  });
  await check('language switch to English works', async () => {
    await A.page.click('.topbar [data-lang=en]');
    await A.page.waitForSelector('text=Reports');
  });

  // ------------------------------------------------ transport provider survey
  await check('main system has no survey or vehicle-register pages', async () => {
    await A.page.goto(`${base}/#dashboard`);
    await A.page.waitForSelector('#sidebar a[data-nav=dashboard].active');
    const navs = await A.page.$$eval('#sidebar a[data-nav]', (as) => as.map((a) => a.dataset.nav));
    for (const k of ['survey', 'survey-records', 'survey-stats', 'fleet', 'fleet-records', 'fleet-stats']) assert.ok(!navs.includes(k), k);
    assert.equal(await A.page.locator('.nav-group').count(), 0);
    await A.page.goto(`${base}/#survey-records`);
    await A.page.waitForFunction(() => location.hash === '#dashboard');
  });
  await check('a surveyor signing in to the main system is sent to the field app', async () => {
    const R = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await R.newPage();
    await p.goto(base);
    await p.fill('input[name=username]', 'surveyor'); await p.fill('input[name=password]', PW); await p.click('button[type=submit]');
    await p.waitForSelector('#field-role-msg');
    assert.equal(await p.getAttribute('#field-role-msg a.btn-primary', 'href'), '/qorannoo/');
    await R.close();
  });
  const Q = await login('surveyor', { width: 390, height: 844 }, '/qorannoo/');
  const fillSurvey = async (name) => {
    await Q.page.fill('#sv-form [name=provider_name]', name);
    await Q.page.selectOption('#sv-form [name=provider_type]', 'bajaj');
    await Q.page.fill('#sv-form [name=phone]', '0911 000 222');
    await Q.page.fill('#sv-form [name=area]', 'Boolee');
    await Q.page.fill('#sv-form [name=vehicles_total]', '2');
    await Q.page.fill('#sv-form [name=vehicles_operational]', '2');
    await Q.page.fill('#sv-form [name=plates]', '3-54321 OR');
    await Q.page.check('#sv-form [name=has_license]');
    await Q.page.click('#sv-form .chips label:has-text("Gatii boba")');
    await Q.page.click('#sv-form .rating label:nth-child(5)');
  };
  await check('surveyor lands on the survey form in the field app', async () => {
    assert.match(await Q.page.textContent('h1'), /Qorannoo dhiyeessitoota/);
    const navs = await Q.page.$$eval('#sidebar a[data-nav]', (as) => as.map((a) => a.dataset.nav).filter((n) => n !== 'account'));
    assert.equal(navs.length, 4, 'survey, survey records, register vehicle, vehicle records');
  });
  await check('required fields are checked before sending', async () => {
    await Q.page.click('#sv-submit');
    await Q.page.waitForSelector('label.invalid [name=provider_name]');
  });
  await check('surveyor records a provider (mobile) and gets a reference number', async () => {
    await fillSurvey('Baajaajii E2E');
    await Q.page.click('#sv-submit');
    await Q.page.waitForSelector('#sv-result .alert-box.good');
    assert.match(await Q.page.textContent('#sv-result'), /SV-\d{5}/);
    assert.match(await Q.page.textContent('#sv-result'), /1\/1/, 'plate matched to the station register');
    await shot(Q.page, 'surveyor-saved');
  });
  await check('possible duplicate asks for confirmation', async () => {
    await fillSurvey('Baajaajii E2E');
    await Q.page.click('#sv-submit');
    await Q.page.waitForSelector('.modal #dup-ok');
    await Q.page.click('.modal [data-close]');
  });
  await check('unsaved form survives a reload (draft)', async () => {
    await Q.page.reload();
    await Q.page.waitForSelector('#sv-discard');
    assert.equal(await Q.page.inputValue('#sv-form [name=provider_name]'), 'Baajaajii E2E');
    await Q.page.click('#sv-discard');
    assert.equal(await Q.page.inputValue('#sv-form [name=provider_name]'), '');
  });
  await check('admin opens the record, sees history, verifies it', async () => {
    await A.page.click('.topbar [data-lang=om]');
    await A.page.goto(`${base}/qorannoo/#survey-records`);
    await A.page.waitForSelector('#sv-list tbody tr');
    await A.page.click('#sv-list tbody tr:first-child td:nth-child(2)');
    await A.page.waitForSelector('[data-st="verified"]');
    await A.page.click('[data-st="verified"]');
    await A.page.waitForSelector('.page-head .badge-good');
    assert.match(await A.page.textContent('#main'), /Mirkanaa'e/);
  });
  await check('survey statistics render', async () => {
    await A.page.goto(`${base}/qorannoo/#survey-stats`);
    await A.page.waitForSelector('#ss-hourly svg');
    assert.match(await A.page.textContent('.kpi-hero'), /1/);
    await shot(A.page, 'survey-stats');
  });

  // ------------------------------------------------ city vehicle register
  await check('surveyor registers a full vehicle profile (mobile)', async () => {
    await Q.page.goto(`${base}/qorannoo/#fleet`);
    await Q.page.waitForSelector('#fl-form');
    await Q.page.click('#fl-submit');
    await Q.page.waitForSelector('label.invalid [name=plate]');
    await Q.page.fill('#fl-form [name=plate]', '3-77777 OR');
    await Q.page.fill('#fl-form [name=chassis_no]', 'JTFSX23P0E2E');
    await Q.page.selectOption('#fl-form [name=vehicle_type]', 'minibus_taxi');
    await Q.page.fill('#fl-form [name=make]', 'Toyota');
    await Q.page.fill('#fl-form [name=model]', 'Hiace');
    await Q.page.fill('#fl-form [name=year]', '2014');
    await Q.page.selectOption('#fl-form [name=fuel]', 'diesel');
    await Q.page.fill('#fl-form [name=owner_name]', 'Abbaa Konkolaataa E2E');
    await Q.page.fill('#fl-form [name=owner_area]', 'Boolee');
    await Q.page.fill('#fl-form .driver-row [data-d=name]', 'Kona E2E');
    await Q.page.fill('#fl-form .driver-row [data-d=license_expiry]', '2020-01-01');
    await Q.page.click('#fl-add-driver');
    assert.equal(await Q.page.locator('#fl-form .driver-row').count(), 2);
    await Q.page.locator('#fl-form .driver-row').nth(1).locator('[data-rm-driver]').click();
    await Q.page.fill('#fl-form [name=insurance_expiry]', '2020-06-30');
    await Q.page.click('#fl-submit');
    await Q.page.waitForSelector('#fl-result .alert-box.good');
    assert.match(await Q.page.textContent('#fl-result'), /CV-\d{5}/);
    await shot(Q.page, 'fleet-saved');
  });
  await check('the same car cannot be registered twice', async () => {
    await Q.page.fill('#fl-form [name=plate]', '3 77777 or');
    await Q.page.selectOption('#fl-form [name=vehicle_type]', 'bajaj');
    await Q.page.fill('#fl-form [name=owner_name]', 'Nama Biraa');
    await Q.page.fill('#fl-form [name=owner_area]', 'Lugo');
    await Q.page.click('#fl-submit');
    await Q.page.waitForSelector('.modal');
    assert.match(await Q.page.textContent('.modal'), /CV-\d{5}/);
    await Q.page.click('.modal [data-close]');
  });
  await check('admin sees the profile, its expired documents, and verifies it', async () => {
    await A.page.goto(`${base}/qorannoo/#fleet-records`);
    await A.page.waitForSelector('#fl-list tbody tr');
    assert.match(await A.page.textContent('#fl-list'), /3-77777 OR/);
    await A.page.click('#fl-list tbody tr:first-child td:nth-child(3)');
    await A.page.waitForSelector('[data-st="verified"]');
    assert.ok(await A.page.locator('#main .badge-bad').count() >= 2, 'insurance and driver licence shown as expired');
    await A.page.click('[data-st="verified"]');
    await A.page.waitForSelector('.page-head .badge-good');
    await shot(A.page, 'fleet-detail');
  });
  await check('vehicle statistics render with document alerts', async () => {
    await A.page.goto(`${base}/qorannoo/#fleet-stats`);
    await A.page.waitForSelector('#fs-age svg');
    await A.page.waitForSelector('#fs-type .hbar, #fs-type > *');
    assert.match(await A.page.textContent('#fs-body'), /3-77777 OR/);
    await shot(A.page, 'fleet-stats');
  });

  // ------------------------------------------------ field app (/qorannoo/), installable
  const F = await login('surveyor', { width: 390, height: 844 }, '/qorannoo/');
  await check('field app shows only survey and vehicle pages, as a bottom bar on phones', async () => {
    assert.match(await F.page.textContent('.topbar .brand'), /Qorannoo Geejjibaa/);
    const navs = await F.page.$$eval('#sidebar a[data-nav]', (as) => as.map((a) => a.dataset.nav));
    assert.deepEqual(navs.filter((n) => n !== 'account').sort(), ['fleet', 'fleet-records', 'survey', 'survey-records']);
    const box = await F.page.locator('#sidebar').boundingBox();
    assert.ok(box && box.y > 600 && box.height < 120, `bottom bar, got ${JSON.stringify(box)}`);
    assert.equal(await F.page.locator('#menu-btn').isVisible(), false);
  });
  await check('station pages are not reachable from the field app', async () => {
    await F.page.goto(`${base}/qorannoo/#dashboard`);
    await F.page.waitForFunction(() => location.hash === '#survey');
    await F.page.waitForSelector('#sv-form');
  });
  await check('field app is installable: manifest + service worker control the page', async () => {
    assert.equal(await F.page.getAttribute('link[rel=manifest]', 'href'), '/qorannoo/manifest.webmanifest');
    await F.page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 });
    const scope = await F.page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).scope);
    assert.match(scope, /\/qorannoo\/$/);
  });
  await check('field app opens without a connection', async () => {
    await F.context.setOffline(true);
    await F.page.reload();
    await F.page.waitForSelector('#offline-box');
    await shot(F.page, 'field-offline');
    await F.context.setOffline(false);
    await F.page.click('#offline-retry');
    await F.page.waitForSelector('#sv-form');
    await shot(F.page, 'field-app');
  });
  await check('field app tells a system administrator it is not for that role', async () => {
    const R = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await R.newPage();
    await p.goto(`${base}/qorannoo/`);
    await p.fill('input[name=username]', 'root'); await p.fill('input[name=password]', PW); await p.click('button[type=submit]');
    await p.waitForSelector('#field-role-msg');
    assert.equal(await p.getAttribute('#field-role-msg a[href="/"]', 'href'), '/');
    await R.close();
  });

  // ------------------------------------------------ system administrator
  const S = await login('root');
  await check('system admin creates a user and gets a temporary password', async () => {
    await S.page.goto(`${base}/#users`);
    await S.page.click('#add-u');
    await S.page.fill('#uf [name=username]', 'newofficer'); await S.page.fill('#uf [name=full_name]', 'New Officer');
    await S.page.selectOption('#uf [name=role]', 'payment_officer');
    await S.page.click('#uf button.btn-primary');
    await S.page.waitForSelector('.temp-pw');
  });
  await check('system admin downloads a full data export', async () => {
    await S.page.goto(`${base}/#backups`);
    const dl = S.page.waitForEvent('download');
    await S.page.click('#bk-now');
    assert.match((await dl).suggestedFilename(), /^export-.*\.json\.gz$/);
    await S.page.waitForSelector('#main td .mono');
  });
  await check('audit chain verifies in the UI', async () => {
    await S.page.goto(`${base}/#audit`);
    await S.page.click('#verify');
    await S.page.waitForSelector('.alert-box.good');
  });
  await check('no unexpected browser errors', async () => { assert.deepEqual(errors, []); });
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
  await close();
  await adminQuery(`DROP SCHEMA ${schema} CASCADE`);
}
console.log(results.join('\n'));
const failed = results.filter((r) => r.startsWith('not ok')).length;
console.log(`\n# e2e: ${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
