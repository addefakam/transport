# Field App PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** `/qorannoo/` installable field app with only survey + vehicle pages; main app installable too.
**Architecture:** second entry HTML with `data-app="field"`; `public/js/pwa.js` (SW registration + install button); `/sw.js` network-first cache.
**Tech Stack:** vanilla JS SPA, Express static, Vercel rewrites, Playwright e2e.
**Spec:** `docs/superpowers/specs/2026-12-17-field-app-pwa-design.md`

## Global Constraints
- No inline scripts (CSP `script-src 'self'`). Afaan Oromoo + English strings.
- `/api/` responses never cached by the service worker.

## Review Focus
- Logged-in user opening `/qorannoo/#dashboard` must not see station pages → field home.
- Deep link `/qorannoo/anything` on Vercel and locally serves the field app, not the main app.
- Offline reload of `/qorannoo/` shows the app shell (not a browser error page).
- New deploy is picked up online without manual cache clearing (network-first).
- System admin in the field app gets the role message, not an empty menu.

### Task 1: Static entry, manifests, icons, routing
Files: `public/qorannoo/index.html`, `public/qorannoo/manifest.webmanifest`, `public/icons/*.png`, `public/manifest.webmanifest`, `public/sw.js`, `src/app.js`, `vercel.json`; Test `test/pwa.test.js`.
- [ ] Tests: `/qorannoo/` and `/qorannoo/x/y` → html with `data-app="field"`; field manifest scope/start_url `/qorannoo/`, 192+512 PNG icons served as image/png; main manifest has PNG icons; `/sw.js` served as JavaScript. Run → fail.
- [ ] Implement; run `npm test` → pass; commit.

### Task 2: Field mode in the SPA + install/offline
Files: `public/js/app.js`, `public/js/pwa.js`, `public/js/i18n.js`, `public/css/app.css`, `scripts/e2e.js`.
- [ ] e2e checks: surveyor on mobile at `/qorannoo/` sees only survey/vehicle nav (bottom bar), `#dashboard` redirects to field home; service worker controls the page; offline reload renders the shell; system admin sees role message. Run → fail.
- [ ] Implement; run e2e + `npm test` → pass; screenshots; commit; push.
