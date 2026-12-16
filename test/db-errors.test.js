import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, databaseErrorHint } from '../src/app.js';

async function get(app, url) {
  const s = await new Promise((r) => { const x = app.listen(0, '127.0.0.1', () => r(x)); });
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}${url}`);
    return { status: res.status, body: await res.json() };
  } finally { s.close(); }
}

test('missing DATABASE_URL does not crash the app and reports DB_NOT_CONFIGURED', async () => {
  const saved = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    const { app } = createApp({ serveStatic: false, log: () => {} });
    const r = await get(app, '/api/health');
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'DB_NOT_CONFIGURED');
  } finally { if (saved !== undefined) process.env.DATABASE_URL = saved; }
});

test('unreachable database reports DB_UNAVAILABLE instead of a bare 500', async () => {
  const { app, close } = createApp({ connectionString: 'postgres://u:p@127.0.0.1:1/x?sslmode=disable', serveStatic: false, log: () => {} });
  const r = await get(app, '/api/health');
  await close();
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, 'DB_UNAVAILABLE');
  assert.doesNotMatch(r.body.error.message, /127\.0\.0\.1|u:p/);
});

test('databaseErrorHint ignores ordinary errors', () => {
  assert.equal(databaseErrorHint(new Error('boom')), null);
  assert.match(databaseErrorHint({ code: '28P01', message: 'x' }), /authentication/);
});
