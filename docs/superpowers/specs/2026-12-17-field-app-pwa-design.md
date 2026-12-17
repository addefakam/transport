# Field app (survey + vehicle register) at its own URL, installable — design

## Intent
Field staff (surveyors, inspectors) get a slim app with only the transport
survey and city vehicle register, at its own address, installable on a phone
home screen and able to open with a poor connection. The full station system
stays unchanged at `/` (and also becomes installable).

## Decided (owner approved)
- URL: `/qorannoo/` on the same deployment; same accounts, same API and data.
- Menu: only the Qorannoo Geejjibaa pages (new survey, survey records, register
  vehicle, vehicle records, and both statistics pages for station admins) + account.
  On phones the menu is a bottom tab bar.
- Own name "Qorannoo Geejjibaa", own icon/colour, "Install app" button
  (Android/desktop install prompt; iPhone: Share → Add to Home Screen steps).
- Offline: the app shell opens without a connection; forms keep drafts as now;
  sending needs a connection (no background sync).
- Roles with no survey/vehicle permission (payment officer, system admin) see
  "this app is not for your role" with a link to the main system and logout.
- Custom domain later = Vercel domain setting only, no code change.

## Approaches
1. **Same SPA, second entry page with a mode flag — chosen.** `public/qorannoo/index.html`
   sets `<html data-app="field">`; `app.js` filters pages. No duplicated code.
2. Separate build / separate Vercel project — rejected: duplicate code and deploys.
3. Separate hand-written mini app — rejected: two copies of the same pages.

## How
- Manifests: `/qorannoo/manifest.webmanifest` (scope/start_url `/qorannoo/`,
  id, PNG icons 192/512 + maskable) and PNG icons added to `/manifest.webmanifest`.
- One service worker file `/sw.js`, registered with scope `/qorannoo/`
  (`?app=field`) or `/`; network-first for same-origin GET assets and pages with
  cache fallback (updates show immediately when online); `/api/` never cached.
- Routing: Vercel rewrites `/qorannoo` and `/qorannoo/(.*)` → `/qorannoo/index.html`
  before the main catch-all; Express fallback does the same locally.
- CSP unchanged (`default-src 'self'` covers worker and manifest); no inline script.

## Non-goals
Offline submission queue, push notifications, app-store packaging.
