import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';

test('starting sysadmin details are shown until the password is changed', async () => {
  const t = await boot();
  try {
    const anon = t.client();
    const r = await anon.get('/api/auth/initial-login');
    assert.equal(r.status, 200);
    const c = r.body.credentials;
    assert.equal(c.username, 'sysadmin');
    assert.ok(c.password);
    // Stable across requests.
    assert.deepEqual((await anon.get('/api/auth/initial-login')).body.credentials, c);

    const me = t.client();
    assert.equal((await me.login(c.username, c.password)).status, 200);
    assert.equal((await me.post('/api/auth/change-password', { current_password: c.password, new_password: 'NewPassw0rd!' })).status, 200);

    assert.equal((await anon.get('/api/auth/initial-login')).body.credentials, null);
    assert.equal((await t.ctx.db.one("SELECT COUNT(*) n FROM meta WHERE key = 'initial_admin_password'")).n, 0);
  } finally { await t.close(); }
});

test('an unknown random starting password on an unused account is reissued', async () => {
  const t = await boot();
  try {
    // Simulate a database bootstrapped before this feature: password not stored.
    await t.ctx.db.run("DELETE FROM meta WHERE key = 'initial_admin_password'");
    const c = (await t.client().get('/api/auth/initial-login')).body.credentials;
    assert.equal(c.username, 'sysadmin');
    assert.equal((await t.client().login(c.username, c.password)).status, 200);
  } finally { await t.close(); }
});

test('nothing is shown once the account has signed in with an unknown password', async () => {
  const t = await boot();
  try {
    await t.ctx.db.run("DELETE FROM meta WHERE key = 'initial_admin_password'");
    await t.ctx.db.run("UPDATE users SET last_login_at = now() WHERE username = 'sysadmin'");
    assert.equal((await t.client().get('/api/auth/initial-login')).body.credentials, null);
  } finally { await t.close(); }
});
