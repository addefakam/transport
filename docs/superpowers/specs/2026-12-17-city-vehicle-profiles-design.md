# City vehicle profiles — design

## Intent
Give every transport vehicle in the city one full profile, whether or not it
ever uses a station. The owner will first use the data to understand the
city's fleet, then build full fleet management on top of it, so the profile is
the city's master vehicle record and must stay stable, deduplicated and
auditable.

## Goals
- New page **Konkolaattota / Vehicles** under the Survey sidebar group.
- One profile per car: identity (plate unique city-wide, plate region, chassis/VIN,
  engine no.), vehicle (type, make, model, year, colour, seats, load capacity,
  fuel), owner (name, phone, national ID, sub-city/kebele, link to the private
  provider's survey record), drivers (list: name, phone, licence no., grade,
  expiry), documents (insurance company + expiry, annual inspection expiry,
  transport permit no. + expiry), operation (usual area/route, condition,
  station link by plate — automatic), photos (front, side) and GPS at capture.
- Duplicate blocking on plate key, chassis key or engine key.
- Full edit history (revisions, no delete), verify / archive / restore by admin.
- Document alerts: expired or due within 30 days (insurance, inspection,
  permit, driver licence) — list + KPI on the page.
- Stats: by type, age band, fuel, area, condition; share with expired documents.
- CSV export. Mobile-first, Afaan Oromoo + English.
- Survey form: plates for a provider can be picked from existing profiles
  (free text still accepted); provider detail lists linked profiles.

## Non-goals
- No change to station registration, exits or approval rules.
- No fleet-management workflows yet (assignments, maintenance, fines).
- No external registry integration.

## Anti-goals
- Two profiles for the same car.
- Losing history of what a profile said earlier.

## Approaches
1. **Separate city register (`city_vehicles` table) — chosen.** Independent of
   station `vehicles`, linked by plate key. Keeps station rules untouched and
   lets any car be profiled.
2. Extend station `vehicles` with nullable route — rejected: station cars carry
   a service obligation and approval rules that don't apply city-wide.
3. Store profiles as JSON inside survey records — rejected: no city-wide
   uniqueness, poor base for later fleet management.

## Decided
- Permissions follow the survey: create = station_admin, field_inspector,
  surveyor; view own vs all, manage, stats = as survey permissions.
- Author may edit within `survey_edit_hours` while unverified; managers anytime.
- Photos stored in Postgres like inspection photos (size-limited JPEG/PNG/WebP).
- Schema version bump to 4, idempotent DDL, integrity triggers block deletes.

## Left to the builder
Exact field lengths, page layout, chart choices (existing charts.js), seed data.
