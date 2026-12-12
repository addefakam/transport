import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/security.js';

export const PW = 'Passw0rd!x';

/** Boot an isolated app instance with a controllable clock. */
export async function boot({ start = '2026-06-10T07:00:00Z' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-test-'));
  let now = new Date(start);
  const clock = () => new Date(now);
  const { app, ctx, close } = createApp({ dbPath: ':memory:', clock, uploadDir: path.join(dir, 'up'), backupDir: path.join(dir, 'bk'), log: () => {} });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const mkUser = (username, role, full_name = username, mustChange = 0) => {
    const r = ctx.db.prepare(`INSERT INTO users(username,full_name,role,password_hash,active,must_change_password,created_at)
                              VALUES (?,?,?,?,1,?,?)`).run(username, full_name, role, hashPassword(PW), mustChange, clock().toISOString());
    return Number(r.lastInsertRowid);
  };

  const client = () => {
    let cookie = '';
    const call = async (method, url, body, { raw = false, headers = {} } = {}) => {
      const res = await fetch(base + url, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', ...(cookie ? { cookie } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      if (raw) return res;
      const text = await res.text();
      let json; try { json = JSON.parse(text); } catch { json = text; }
      return { status: res.status, body: json };
    };
    return {
      get: (u, o) => call('GET', u, undefined, o), post: (u, b, o) => call('POST', u, b ?? {}, o),
      patch: (u, b, o) => call('PATCH', u, b ?? {}, o), put: (u, b, o) => call('PUT', u, b ?? {}, o),
      login: async (username, password = PW) => call('POST', '/api/auth/login', { username, password }),
      get cookie() { return cookie; }
    };
  };

  const as = async (username) => { const c = client(); const r = await c.login(username); if (r.status !== 200) throw new Error(`login ${username}: ${JSON.stringify(r.body)}`); return c; };

  return {
    ctx, base, client, as, mkUser,
    setNow: (iso) => { now = new Date(iso); },
    advance: (ms) => { now = new Date(now.getTime() + ms); },
    close: async () => { await new Promise((r) => server.close(r)); server.closeAllConnections?.(); close(); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

/** Standard fixture: users of every role, two routes, three vehicles. */
export async function fixture(opts) {
  const t = await boot(opts);
  t.ids = {
    sys: t.mkUser('sys', 'system_admin', 'Sys Admin'),
    admin: t.mkUser('admin', 'station_admin', 'Bulchaa Buufataa'),
    admin2: t.mkUser('admin2', 'station_admin', 'Bulchaa Lammaffaa'),
    off1: t.mkUser('off1', 'payment_officer', 'Caaltuu Kaffaltii'),
    off2: t.mkUser('off2', 'payment_officer', 'Gammachuu Kaffaltii'),
    insp: t.mkUser('insp', 'field_inspector', 'Lammii Sakatta\'aa')
  };
  t.admin = await t.as('admin');
  t.off1 = await t.as('off1');
  t.off2 = await t.as('off2');
  t.insp = await t.as('insp');
  t.sys = await t.as('sys');
  const r1 = await t.admin.post('/api/routes', { code: 'ADA-01', name: 'Adaamaa – Finfinnee', origin: 'Adaamaa', destination: 'Finfinnee', fee: 50, expected_trips_per_day: 4, distance_km: 99 });
  const r2 = await t.admin.post('/api/routes', { code: 'ADA-02', name: 'Adaamaa – Asallaa', origin: 'Adaamaa', destination: 'Asallaa', fee: 35, expected_trips_per_day: 3 });
  t.routes = [r1.body, r2.body];
  const mk = (plate, route) => t.admin.post('/api/vehicles', { plate, owner_name: 'Abbaa ' + plate, driver_name: 'Kona ' + plate, vehicle_type: 'minibus', capacity: 12, route_id: route.id });
  t.vehicles = [(await mk('3-12345 OR', r1.body)).body, (await mk('3-22222 OR', r1.body)).body, (await mk('3-33333 OR', r2.body)).body];
  return t;
}
