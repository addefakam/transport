# Vehicle check (Mirkaneessi) — design

## Intent
Every car must take a receipt before leaving the station (existing APPROVE EXIT
flow). Staff checking cars on the road need to type a plate and see at once
whether the car passed properly (has a valid receipt) and its recent history.

## Decided (owner approved option A)
- New main-system page **Mirkaneessi / Check vehicle** for field inspectors and
  station admins (new permission `vehicles.check`), behind login, full details.
- Verdict banner, in priority order: NOT REGISTERED · RETIRED · SUSPENDED ·
  PASSED (valid receipt) · NO RECEIPT.
- Valid receipt = non-voided exit transaction (corrected counts) on today's local
  date; setting `receipt_valid_hours` (default 0 = "today") switches to a rolling
  window of N hours.
- History: last 10 receipts (time, amount, officer, status), last 10 blocked exit
  attempts, last 5 inspections with findings, last 10 status/route events.
  Unregistered plates still show blocked attempts and inspections by plate.
- "Record inspection" button opens the inspection page with the plate filled in.
- Every check is written to the audit trail (`vehicle.check`).

## Approaches
1. **New read endpoint + page reusing existing tables — chosen.** No schema change.
2. Extend the inspection page — rejected: an inspection is a formal record; a
   check must be quick and leave only an audit line.
3. Public page without login — not chosen (option B); would need reduced data.

## Non-goals
Public lookup, QR codes on receipts, field-app copy of the page.
