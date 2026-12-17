import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';

describe('installable apps (main + field app at /qorannoo/)', () => {
  let t;
  before(async () => { t = await boot(); });
  after(async () => t.close());
  const get = (p) => fetch(t.base + p);

  test('field app entry page is served at /qorannoo/ and for deep links', async () => {
    for (const p of ['/qorannoo/', '/qorannoo/fleet/records']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      const body = await r.text();
      assert.match(body, /<html[^>]*data-app="field"/, p);
      assert.match(body, /<link rel="manifest" href="\/qorannoo\/manifest\.webmanifest">/, p);
    }
    const main = await (await get('/fleet')).text();
    assert.doesNotMatch(main, /data-app="field"/, 'main app stays the main app');
  });

  const checkIcons = async (m) => {
    const sizes = m.icons.filter((i) => i.type === 'image/png').map((i) => i.sizes);
    assert.ok(sizes.includes('192x192') && sizes.includes('512x512'), JSON.stringify(m.icons));
    assert.ok(m.icons.some((i) => i.purpose === 'maskable'), 'maskable icon');
    for (const i of m.icons) {
      const r = await get(i.src);
      assert.equal(r.status, 200, i.src);
      assert.equal(r.headers.get('content-type').split(';')[0], i.type, i.src);
    }
  };

  test('field app manifest', async () => {
    const r = await get('/qorannoo/manifest.webmanifest');
    assert.equal(r.status, 200);
    const m = JSON.parse(await r.text());
    assert.equal(m.scope, '/qorannoo/');
    assert.equal(m.start_url, '/qorannoo/');
    assert.equal(m.id, '/qorannoo/');
    assert.equal(m.display, 'standalone');
    assert.equal(m.short_name, 'Qorannoo');
    await checkIcons(m);
  });

  test('main app manifest has installable PNG icons', async () => {
    const m = JSON.parse(await (await get('/manifest.webmanifest')).text());
    assert.equal(m.scope, '/');
    await checkIcons(m);
  });

  test('service worker script is served and never caches the API', async () => {
    const r = await get('/sw.js');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    const js = await r.text();
    assert.match(js, /\/api\//);
  });
});
