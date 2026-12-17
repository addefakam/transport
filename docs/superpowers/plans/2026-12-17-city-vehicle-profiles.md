# City Vehicle Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A city-wide register with one full, deduplicated, history-preserving profile per transport vehicle, under the Survey sidebar group.

**Architecture:** New tables `city_vehicles`, `city_vehicle_revisions`, `city_vehicle_photos` (schema v4), a service `src/services/city-vehicles.js` modelled on `src/services/surveys.js`, routes `src/routes/city-vehicles.js` under `/api/city-vehicles`, and SPA pages in `public/js/pages-fleet.js`. Linked to station `vehicles` and to survey records by `plate_key`.

**Tech Stack:** Node 22 ESM, Express 5, PostgreSQL (`pg` via `createDb`), vanilla JS SPA, node:test, Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-12-17-city-vehicle-profiles-design.md`

## Global Constraints
- Afaan Oromoo first, English second: every new UI string has `om` and `en` keys in `public/js/i18n.js`; server error messages in Afaan Oromoo.
- `SCHEMA_VERSION = 4`; DDL idempotent (`IF NOT EXISTS`, `DROP TRIGGER IF EXISTS`).
- Profiles are never deleted: trigger raises `CITY_VEHICLE_HISTORY_PRESERVED`; revisions immutable. Add the code to the INTEGRITY regex in `src/app.js`.
- Permissions: `fleet.create` = station_admin, field_inspector, surveyor; `fleet.view.own` = field_inspector, surveyor; `fleet.view.all`, `fleet.manage`, `fleet.stats` = station_admin.
- Author edits only while status `submitted` and within setting `survey_edit_hours`; `fleet.manage` any time. Optimistic `version` check → 409 `STALE_VERSION`.
- Photos: reuse inspection photo rules (jpeg/png/webp data URL, magic bytes, ≤ 3 MB) — move `parsePhoto` to `src/util.js` and import it in both places.
- Alert window: 30 days. Station link is automatic by `plate_key`, never stored.
- No change to station registration, exits or approval behaviour.
- No GPS location on vehicle profiles (owner decision).

## Review Focus
- Same car typed differently ("3-12345 OR" vs "3 12345or", VIN with spaces/lowercase) → treated as the same car (409 `DUPLICATE_VEHICLE`). Test in Task 1.
- Editing a profile without changing plate/VIN/engine must not trip duplicate check against itself. Test in Task 1.
- Surveyor A cannot read or edit surveyor B's profile (403/404), but plate lookup for the survey picker returns only plate + make/model. Test in Tasks 1 & 3.
- Missing expiry dates are "unknown", not "expired", in alerts and stats. Test in Task 2.
- Year of manufacture in the future or < 1950 rejected; driver list > 10 rejected. Test in Task 1.

---

### Task 1: Schema, core service, routes

**Files:**
- Modify: `src/db.js`, `src/security.js`, `src/util.js`, `src/services/inspections.js`, `src/app.js`
- Create: `src/services/city-vehicles.js`, `src/routes/city-vehicles.js`
- Test: `test/city-vehicles.test.js`

**Interfaces:**
- Produces (service): `VEHICLE_TYPES` (= survey `PROVIDER_TYPES`), `FUELS = ['petrol','diesel','electric','hybrid','other']`, `CONDITIONS = ['good','fair','poor']`, `LICENSE_GRADES = ['1','2','3','4','5','public_1','public_2','other']`, `STATUSES = ['submitted','verified','archived']`;
  `createVehicle(ctx, user, body, ip) → profile`, `updateVehicle(ctx, user, id, body, ip) → profile`, `setVehicleStatus(ctx, user, id, status, note, ip) → profile`, `getVehicle(ctx, id, user) → profile`, `getVehiclePhoto(ctx, id, slot) → {mime,data}`.
- Profile shape: all columns + `ref` (`CV-00001`), `drivers` (array of `{name, phone, license_no, license_grade, license_expiry}`), `photos` (`{front: bool, side: bool}`), `station_vehicle` (`{id, plate, route_code, status}` or null), `survey` (`{id, ref, provider_name}` or null), `revisions`, `can_edit`, `registered_by_name`.
- Produces (util): `parsePhoto(dataUrl) → {mime, data} | null`, `vinKey(v) → string|null` (uppercase, A–Z0–9 only).
- Routes: `POST /api/city-vehicles`, `GET/PUT /api/city-vehicles/:id`, `POST /api/city-vehicles/:id/status`, `GET /api/city-vehicles/:id/photo/:slot` (slot `front|side`).

Columns of `city_vehicles`: `plate, plate_key UNIQUE (partial: WHERE status <> 'archived'), plate_region, chassis_no, chassis_key, engine_no, engine_key, vehicle_type, make, model, year, colour, seats, load_kg, fuel, owner_name, owner_phone, owner_phone_key, owner_national_id, owner_area, owner_kebele, survey_id REFERENCES transport_surveys, drivers JSONB, insurance_company, insurance_expiry DATE, inspection_expiry DATE, permit_no, permit_expiry DATE, usual_area, usual_route, condition, notes, status, registered_by, registered_at, updated_at, local_date, version`. Indexes on chassis_key, engine_key, owner_phone_key, vehicle_type, owner_area.

Required fields: plate, vehicle_type, owner_name, owner_area.

- [ ] **Step 1: Write failing tests** in `test/city-vehicles.test.js` (use `fixture` from `test/helpers.js`, pattern of the survey suite):
  - `surveyor registers a full profile` → 201, `ref` matches `/^CV-\d{5}$/`, `revisions.length === 1`, audit row `city_vehicle.create`.
  - `station link is automatic` → plate of a seeded station vehicle gives `station_vehicle.plate` equal to it; another plate gives `null`.
  - `duplicate plate, chassis or engine is blocked` → second create with `plate: '3 12345or'` (first was `3-12345 OR`) → 409 `DUPLICATE_VEHICLE` with `duplicates[0].ref`; same for `chassis_no` lowercased with spaces, and `engine_no`.
  - `archived profile frees its plate` → archive (with note) then re-create same plate → 201.
  - `edit without identity change passes; edit keeps a diff revision` → PUT changing only `colour` → 200, `revisions.length === 2`, latest revision `changes.colour` = `[old, new]`.
  - `stale version rejected` → PUT with old `version` → 409 `STALE_VERSION`.
  - `author edit window` → after clock +49 h author PUT → 403; station_admin PUT → 200.
  - `other surveyor cannot read` → sv2 GET sv1's profile → 404.
  - `validation` → `year: 2030` (clock 2026) → 400 field `year`; `year: 1949` → 400; 11 drivers → 400 field `drivers`; bad `fuel` → 400.
  - `photos stored and served` → create with tiny valid JPEG data URL as `photo_front` → `photos.front === true`; GET `/photo/front` → 200 `image/jpeg`; bad data → 400 `INVALID_PHOTO`.
  - `cannot delete` → `DELETE FROM city_vehicles` via `t.ctx.db.run` rejects matching `/CITY_VEHICLE_HISTORY_PRESERVED/`.
  - `payment_officer forbidden` → POST → 403.
- [ ] **Step 2: Run** `node --test test/city-vehicles.test.js` — expect failures (404 routes).
- [ ] **Step 3: Implement** schema (v4) + triggers, permissions, `parsePhoto`/`vinKey` move, service, routes, mount in `src/app.js`. Duplicate check: `plate_key = ? OR chassis_key = ? OR engine_key = ?` (nulls ignored), excluding archived and self; inside `tx` with `FOR UPDATE` on update. Photos upsert into `city_vehicle_photos(vehicle_id, slot, mime, data)` PK `(vehicle_id, slot)`; `photo_front`/`photo_side` absent = unchanged, `null` = remove.
- [ ] **Step 4: Run** `node --test test/city-vehicles.test.js` and `npm test` — all pass.
- [ ] **Step 5: Commit** `Fleet register: city vehicle profiles (schema, service, API)`.

### Task 2: Records list, document alerts, stats, CSV

**Files:** Modify `src/services/city-vehicles.js`, `src/routes/city-vehicles.js`, `src/services/backup.js`; Test `test/city-vehicles.test.js`

**Interfaces:**
- `listVehicles(ctx, f) → {rows, total, page, pages}`; filters `q` (plate/owner/make/model/chassis), `type`, `area`, `fuel`, `status`, `doc` (`expired|due|ok`), `registered_by`, `page`, `limit≤100`.
- `documentAlerts(ctx, f) → {expired: n, due: n, rows: [{id, ref, plate, owner_name, doc, expiry, days_left}]}` where `doc ∈ insurance|inspection|permit|driver_license`; null expiry is skipped.
- `vehicleStats(ctx, f) → {totals:{vehicles, verified, at_station, with_expired_docs, expired_rate}, by_type, by_fuel, by_area, by_condition, by_age:[{band:'0-5'|'6-10'|'11-15'|'16-20'|'21+'|'unknown', n}], docs:{insurance, inspection, permit:{ok,due,expired,unknown}}, progress}` excluding archived.
- `vehiclesCsv(ctx, f) → string` (BOM-prefixed, one row per vehicle, drivers joined by `; `).
- Routes: `GET /api/city-vehicles` (own only without `fleet.view.all`), `/alerts`, `/stats` (`fleet.stats`), `/export.csv` (audited `city_vehicle.export`), `/meta` (enum lists + survey areas). Declare these before `/:id`.
- `EXPORT_TABLES` in backup gains `transport_surveys, survey_revisions, city_vehicles, city_vehicle_revisions, city_vehicle_photos` (photos base64 like inspection photos).

- [ ] **Step 1: Failing tests:** list filter by `q` and `type` returns expected count; surveyor list only own; alerts with clock 2026-12-01: insurance 2026-11-20 → expired, 2026-12-20 → due (`days_left 19`), 2027-06-01 → absent, null → absent; stats `by_age` puts year 2010 in `16-20`, null year in `unknown`; `docs.insurance.unknown` counts nulls; CSV starts `/^\uFEFF?/` with header containing `plate` and row count = vehicles+1; backup export includes `city_vehicles`.
- [ ] **Step 2: Run** — fail.
- [ ] **Step 3: Implement** with SQL date comparisons against the local date (`localParts(ctx.clock(), ctx.tz).date`).
- [ ] **Step 4: Run** `npm test` — pass.
- [ ] **Step 5: Commit** `Fleet register: records, document alerts, stats, export`.

### Task 3: Link with the provider survey

**Files:** Modify `src/services/surveys.js`, `src/routes/city-vehicles.js`, `public/js/pages-survey.js`; Test `test/city-vehicles.test.js`

**Interfaces:**
- `GET /api/city-vehicles/lookup?q=` (`fleet.create` or view perms) → `[{id, plate, make, model, vehicle_type}]`, max 20, any author, non-archived — powers a `<datalist>` on the survey plates field.
- `getSurvey` adds `city_vehicles: [{id, ref, plate, make, model}]` matched by plate keys or `survey_id`.
- Profile form accepts `survey_id`; must exist and not be archived (400 `INVALID_SURVEY`).

- [ ] **Step 1: Failing tests:** lookup by partial plate returns only the four public fields; survey detail lists the profile; bad `survey_id` → 400.
- [ ] **Step 2: Run** — fail. **Step 3: Implement.** **Step 4: Run** `npm test` — pass.
- [ ] **Step 5: Commit** `Fleet register: link profiles with provider survey`.

### Task 4: Frontend pages

**Files:** Create `public/js/pages-fleet.js`; Modify `public/js/app.js`, `public/js/i18n.js`, `public/css/app.css`, `scripts/e2e.js`

**Interfaces:** pages `fleet` (register form, also edit via `#fleet?id=N`), `fleet-records` (list + detail + verify/archive/restore + history + photos), `fleet-stats` (KPIs, charts via `public/js/charts.js`, alerts table), all `group: 'survey'`, perms `fleet.create` / view / `fleet.stats`. HOME for surveyor stays `survey`.

- [ ] **Step 1: Add e2e checks** in `scripts/e2e.js`: surveyor opens `#fleet`, fills plate/type/owner/area + one driver, submits → success and ref `CV-`; duplicate plate shows duplicate message; admin sees it in `#fleet-records`, verifies; `#fleet-stats` renders at least one chart; mobile viewport nav shows the three new entries.
- [ ] **Step 2: Run** `NODE_PATH=$(npm root -g) npm run test:e2e` — new checks fail.
- [ ] **Step 3: Implement** form sections: Identity, Vehicle, Owner, Drivers (add/remove rows, max 10), Documents, Operation, Photos (camera capture, client downscale to ≤1600 px JPEG), with localStorage draft `fleet-draft:<userId>` (same pattern as survey) and highlighted invalid fields; expiry badges (red expired / amber due / grey unknown). No inline handlers (CSP).
- [ ] **Step 4: Run** e2e and `npm test` — pass; take desktop + mobile screenshots and look at them.
- [ ] **Step 5: Commit** `Fleet register: pages, translations, e2e`.

### Task 5: Demo data and docs

**Files:** Modify `scripts/seed-demo.js`, `README.md`

- [ ] **Step 1:** Seed ~300 profiles (plates from survey records and station vehicles plus extras), realistic makes per type (Toyota Hiace, Bajaj RE, Isuzu, etc.), ~15% expired and ~10% due documents, some missing dates.
- [ ] **Step 2: Run** seed into schema `demo` and confirm counts via `/api/city-vehicles/stats`.
- [ ] **Step 3:** README section: who can register, edit rules, alerts.
- [ ] **Step 4: Run** `npm test` + e2e — pass. **Step 5: Commit** `Fleet register: demo data and docs`; push to `claude/modest-lamport-l8pr0t`.
