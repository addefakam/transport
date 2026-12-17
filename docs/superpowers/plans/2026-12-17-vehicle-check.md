# Vehicle Check Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** plate → verdict + recent history page for inspectors and station admins.
**Architecture:** `checkVehicle(ctx, user, plate, ip)` in `src/services/vehicles.js`; `GET /api/vehicles/check?plate=` (perm `vehicles.check`); page `check` in `public/js/pages-ops.js`; setting `receipt_valid_hours`.
**Spec:** `docs/superpowers/specs/2026-12-17-vehicle-check-design.md`

## Global Constraints
- Afaan Oromoo + English strings; no schema change except default setting.

## Review Focus
- Voided receipt today must not count as passed; corrected must.
- Suspended car with a receipt earlier today shows SUSPENDED, not PASSED.
- Plate typed with different spacing/case finds the car.
- Receipt from yesterday late evening is not valid "today" (local time zone).
- Payment officer and surveyor cannot use the endpoint (403).

### Task 1: API
- [ ] Tests in `test/check.test.js` for every Review Focus line + audit row + hours window + unregistered history. Run → fail.
- [ ] Implement; `npm test` → pass; commit.

### Task 2: Page
- [ ] e2e: inspector checks a plate that exited today → PASSED banner + receipts table; unknown plate → NOT REGISTERED; "Record inspection" opens inspect with plate filled. Run → fail.
- [ ] Implement page, nav, i18n, settings field, inspect prefill; e2e + `npm test` → pass; screenshot; commit; push.
