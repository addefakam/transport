// Database layer: SQLite (built into Node >= 22.13) with schema, migrations and
// integrity triggers. Triggers enforce the core business rules at the storage
// level so that even a faulty code path cannot delete or silently alter a
// completed transaction, change a vehicle's route/status without approval, or
// rewrite the audit trail.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL CHECK (role IN ('station_admin','payment_officer','field_inspector','system_admin')),
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS routes (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  distance_km REAL,
  fee REAL NOT NULL CHECK (fee >= 0),
  expected_trips_per_day REAL NOT NULL DEFAULT 4 CHECK (expected_trips_per_day >= 0),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS route_fee_history (
  id INTEGER PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  old_fee REAL, new_fee REAL NOT NULL,
  changed_by INTEGER REFERENCES users(id),
  changed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY,
  plate TEXT NOT NULL,
  plate_key TEXT NOT NULL UNIQUE,
  owner_name TEXT NOT NULL,
  owner_phone TEXT,
  driver_name TEXT NOT NULL,
  driver_phone TEXT,
  driver_license TEXT,
  vehicle_type TEXT NOT NULL,
  capacity INTEGER,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','retired')),
  service_obligation INTEGER NOT NULL DEFAULT 1,
  registered_at TEXT NOT NULL,
  registered_by INTEGER REFERENCES users(id),
  updated_at TEXT NOT NULL,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS vehicle_change_requests (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  type TEXT NOT NULL CHECK (type IN ('route_change','suspend_service','resume_service','retire')),
  old_value TEXT, new_value TEXT,
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  applied INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vehicle_events (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  event_type TEXT NOT NULL,
  detail TEXT,
  actor_id INTEGER REFERENCES users(id),
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY,
  tx_no TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  amount REAL NOT NULL CHECK (amount >= 0),
  effective_amount REAL NOT NULL,
  officer_id INTEGER NOT NULL REFERENCES users(id),
  officer_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  local_hour INTEGER NOT NULL,
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided','corrected')),
  receipt_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_tx_date ON transactions(local_date);
CREATE INDEX IF NOT EXISTS ix_tx_vehicle ON transactions(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS ix_tx_officer ON transactions(officer_id, local_date);

CREATE TABLE IF NOT EXISTS tx_adjustments (
  id INTEGER PRIMARY KEY,
  tx_id INTEGER NOT NULL REFERENCES transactions(id),
  type TEXT NOT NULL CHECK (type IN ('void','correct')),
  new_amount REAL,
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  applied INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS exit_attempts (
  id INTEGER PRIMARY KEY,
  plate TEXT NOT NULL,
  vehicle_id INTEGER REFERENCES vehicles(id),
  officer_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  at TEXT NOT NULL,
  local_date TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_attempt_date ON exit_attempts(local_date);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY,
  vehicle_id INTEGER REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  at TEXT NOT NULL,
  local_date TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_entries_date ON entries(local_date);

CREATE TABLE IF NOT EXISTS inspections (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'field' CHECK (kind IN ('field','surprise')),
  vehicle_id INTEGER REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  inspector_id INTEGER NOT NULL REFERENCES users(id),
  at TEXT NOT NULL,
  local_date TEXT NOT NULL,
  lat REAL, lng REAL, gps_accuracy REAL,
  location_text TEXT,
  observed_route_id INTEGER REFERENCES routes(id),
  observed_status TEXT NOT NULL CHECK (observed_status IN ('operating','not_operating','parked')),
  passengers_onboard INTEGER,
  observed_driver TEXT,
  photo_file TEXT,
  notes TEXT,
  findings TEXT NOT NULL,
  discrepancy_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_insp_date ON inspections(local_date);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low','medium','high')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  ref_type TEXT, ref_id INTEGER,
  dedup_key TEXT UNIQUE,
  data TEXT,
  created_at TEXT NOT NULL,
  ack_by INTEGER REFERENCES users(id),
  ack_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_alerts_created ON alerts(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id),
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  user_id INTEGER,
  username TEXT,
  role TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT,
  ip TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backups (
  id INTEGER PRIMARY KEY,
  file TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_by INTEGER,
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------- triggers
-- Completed transactions can never be deleted.
CREATE TRIGGER IF NOT EXISTS trg_tx_no_delete BEFORE DELETE ON transactions
BEGIN SELECT RAISE(ABORT, 'TX_IMMUTABLE: transactions cannot be deleted'); END;

-- Core fields of a transaction are immutable.
CREATE TRIGGER IF NOT EXISTS trg_tx_core_immutable BEFORE UPDATE OF
  tx_no, vehicle_id, plate, route_id, amount, officer_id, officer_name, created_at,
  local_date, local_hour, idempotency_key, receipt_hash ON transactions
BEGIN SELECT RAISE(ABORT, 'TX_IMMUTABLE: transaction core fields cannot change'); END;

-- Status / effective amount may change only through an approved, not yet
-- applied adjustment for that same transaction.
CREATE TRIGGER IF NOT EXISTS trg_tx_status_requires_approval BEFORE UPDATE OF status, effective_amount ON transactions
WHEN NOT EXISTS (SELECT 1 FROM tx_adjustments a WHERE a.tx_id = NEW.id AND a.state = 'approved' AND a.applied = 0)
BEGIN SELECT RAISE(ABORT, 'TX_IMMUTABLE: adjustment requires administrator approval'); END;

CREATE TRIGGER IF NOT EXISTS trg_adj_no_delete BEFORE DELETE ON tx_adjustments
BEGIN SELECT RAISE(ABORT, 'ADJ_IMMUTABLE'); END;

-- Vehicle route/status changes require an approved change request.
CREATE TRIGGER IF NOT EXISTS trg_vehicle_change_requires_approval BEFORE UPDATE OF route_id, status ON vehicles
WHEN (NEW.route_id IS NOT OLD.route_id OR NEW.status IS NOT OLD.status)
 AND NOT EXISTS (SELECT 1 FROM vehicle_change_requests r WHERE r.vehicle_id = NEW.id AND r.state = 'approved' AND r.applied = 0)
BEGIN SELECT RAISE(ABORT, 'VEHICLE_CHANGE_REQUIRES_APPROVAL'); END;

CREATE TRIGGER IF NOT EXISTS trg_vehicle_no_delete BEFORE DELETE ON vehicles
BEGIN SELECT RAISE(ABORT, 'VEHICLE_HISTORY_PRESERVED: vehicles cannot be deleted, retire them instead'); END;

-- Audit trail is append-only.
CREATE TRIGGER IF NOT EXISTS trg_audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'AUDIT_APPEND_ONLY'); END;
CREATE TRIGGER IF NOT EXISTS trg_audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'AUDIT_APPEND_ONLY'); END;
`;

export const DEFAULT_SETTINGS = {
  station_name: 'Buufata Konkolaataa Mootummaa',
  currency: 'ETB',
  exit_cooldown_minutes: '20',
  idle_days_threshold: '3',
  revenue_drop_pct: '30',
  officer_low_pct: '40',
  low_service_pct: '50',
  analysis_interval_minutes: '10',
  backup_interval_hours: '24',
  backup_retention: '14',
  session_hours: '12',
  session_idle_minutes: '120',
  max_failed_logins: '5',
  lockout_minutes: '15',
  operating_start_hour: '5',
  operating_end_hour: '21'
};

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  const now = new Date().toISOString();
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES (?, ?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v, now);
  db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  return db;
}

/** Run fn inside an IMMEDIATE transaction; rolls back on any error. */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

/** Convert null-prototype rows into plain objects (nicer for JSON / tests). */
export const plain = (row) => (row ? { ...row } : row);
export const plainAll = (rows) => rows.map((r) => ({ ...r }));
