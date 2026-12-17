// Database layer: PostgreSQL (Neon) via node-postgres.
// - Lazy connection pool sized for serverless (Vercel functions).
// - `?` placeholders are converted to $1..$n, so SQL stays readable.
// - Integrity triggers (plpgsql) enforce the core business rules in the
//   database itself: completed transactions cannot be deleted or silently
//   altered, a vehicle's route/status cannot change without an approved
//   request, and the audit trail is append-only.
import pg from 'pg';

// Return numbers / ISO strings instead of strings / Date objects.
pg.types.setTypeParser(20, (v) => Number(v)); // int8 (COUNT)
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric
pg.types.setTypeParser(1082, (v) => v); // date → 'YYYY-MM-DD'
pg.types.setTypeParser(1184, (v) => new Date(v).toISOString()); // timestamptz
pg.types.setTypeParser(1114, (v) => new Date(`${v}Z`).toISOString()); // timestamp

export const SCHEMA_VERSION = 4;

/** Convert `?` placeholders (outside quotes) to $1, $2, … */
export function toPg(sql) {
  let out = '';
  let n = 0;
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) { if (c === quote) quote = null; out += c; continue; }
    if (c === "'" || c === '"') { quote = c; out += c; continue; }
    out += c === '?' ? `$${++n}` : c;
  }
  return out;
}

const cache = new Map();
const conv = (sql) => { let s = cache.get(sql); if (!s) { s = toPg(sql); if (cache.size < 2000) cache.set(sql, s); } return s; };

function executor(clientOrPool, inTx) {
  const query = async (sql, params = []) => clientOrPool.query(conv(sql), params);
  return {
    inTx,
    query,
    one: async (sql, ...p) => (await query(sql, p)).rows[0],
    all: async (sql, ...p) => (await query(sql, p)).rows,
    run: async (sql, ...p) => { const r = await query(sql, p); return { changes: r.rowCount, rows: r.rows }; },
    exec: async (sql) => clientOrPool.query(sql)
  };
}

/**
 * Create the database handle.
 * @param {object} o  { connectionString, schema?, max? }
 */
export function createDb(o = {}) {
  const connectionString = o.connectionString || process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set (Neon connection string required)');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(connectionString);
  const pool = new pg.Pool({
    connectionString,
    max: o.max ?? Number(process.env.PG_POOL_MAX || (process.env.VERCEL ? 3 : 10)),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 15_000,
    ssl: local || /sslmode=disable/.test(connectionString) ? false : { rejectUnauthorized: true },
    ...((o.schema ?? process.env.PG_SCHEMA) ? { options: `-c search_path=${o.schema ?? process.env.PG_SCHEMA}` } : {})
  });
  pool.on('error', (e) => console.error('[pg pool]', e.message));
  const base = executor(pool, false);
  return {
    ...base,
    pool,
    /** Run fn(t) inside a transaction; rolls back on any error. */
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await fn(executor(client, true));
        await client.query('COMMIT');
        return r;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      } finally { client.release(); }
    },
    close: () => pool.end()
  };
}

// ----------------------------------------------------------------- schema
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL CONSTRAINT users_role_check CHECK (role IN ('station_admin','payment_officer','field_inspector','system_admin','surveyor')),
  password_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  must_change_password BOOLEAN NOT NULL DEFAULT true,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_username ON users (lower(username));
-- v3: surveyor role (upgrade the constraint on existing databases)
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('station_admin','payment_officer','field_inspector','system_admin','surveyor'));

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL,
  ip TEXT,
  user_agent TEXT,
  revoked BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS routes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  distance_km NUMERIC(8,1),
  fee NUMERIC(12,2) NOT NULL CHECK (fee >= 0),
  expected_trips_per_day NUMERIC(6,2) NOT NULL DEFAULT 4 CHECK (expected_trips_per_day >= 0),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_routes_code ON routes (lower(code));

CREATE TABLE IF NOT EXISTS route_fee_history (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  old_fee NUMERIC(12,2), new_fee NUMERIC(12,2) NOT NULL,
  changed_by INTEGER REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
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
  service_obligation BOOLEAN NOT NULL DEFAULT true,
  registered_at TIMESTAMPTZ NOT NULL,
  registered_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMPTZ NOT NULL,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS vehicle_change_requests (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  type TEXT NOT NULL CHECK (type IN ('route_change','suspend_service','resume_service','retire')),
  old_value TEXT, new_value TEXT,
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  applied BOOLEAN NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_vcr_one_pending ON vehicle_change_requests (vehicle_id) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS vehicle_events (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  event_type TEXT NOT NULL,
  detail TEXT,
  actor_id INTEGER REFERENCES users(id),
  at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_vehicle_events ON vehicle_events(vehicle_id, at);

CREATE TABLE IF NOT EXISTS daily_counters (local_date DATE PRIMARY KEY, n INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tx_no TEXT NOT NULL UNIQUE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  route_id INTEGER NOT NULL REFERENCES routes(id),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  effective_amount NUMERIC(12,2) NOT NULL,
  officer_id INTEGER NOT NULL REFERENCES users(id),
  officer_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL,
  local_hour SMALLINT NOT NULL,
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided','corrected')),
  receipt_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_tx_date ON transactions(local_date);
CREATE INDEX IF NOT EXISTS ix_tx_vehicle ON transactions(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS ix_tx_officer ON transactions(officer_id, local_date);
CREATE INDEX IF NOT EXISTS ix_tx_created ON transactions(created_at);

CREATE TABLE IF NOT EXISTS tx_adjustments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tx_id INTEGER NOT NULL REFERENCES transactions(id),
  type TEXT NOT NULL CHECK (type IN ('void','correct')),
  new_amount NUMERIC(12,2),
  reason TEXT NOT NULL,
  requested_by INTEGER NOT NULL REFERENCES users(id),
  requested_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected')),
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  applied BOOLEAN NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_adj_one_pending ON tx_adjustments (tx_id) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS exit_attempts (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plate TEXT NOT NULL,
  vehicle_id INTEGER REFERENCES vehicles(id),
  officer_id INTEGER NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_attempt_date ON exit_attempts(local_date);

CREATE TABLE IF NOT EXISTS entries (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vehicle_id INTEGER REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_entries_date ON entries(local_date);

CREATE TABLE IF NOT EXISTS inspections (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'field' CHECK (kind IN ('field','surprise')),
  vehicle_id INTEGER REFERENCES vehicles(id),
  plate TEXT NOT NULL,
  inspector_id INTEGER NOT NULL REFERENCES users(id),
  at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL,
  lat DOUBLE PRECISION, lng DOUBLE PRECISION, gps_accuracy DOUBLE PRECISION,
  location_text TEXT,
  observed_route_id INTEGER REFERENCES routes(id),
  observed_status TEXT NOT NULL CHECK (observed_status IN ('operating','not_operating','parked')),
  passengers_onboard INTEGER,
  observed_driver TEXT,
  has_photo BOOLEAN NOT NULL DEFAULT false,
  notes TEXT,
  findings JSONB NOT NULL,
  discrepancy_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_insp_date ON inspections(local_date);

-- Photos live in the database (serverless functions have no persistent disk).
CREATE TABLE IF NOT EXISTS inspection_photos (
  inspection_id INTEGER PRIMARY KEY REFERENCES inspections(id),
  mime TEXT NOT NULL,
  data BYTEA NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('low','medium','high')),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  ref_type TEXT, ref_id INTEGER,
  dedup_key TEXT UNIQUE,
  data JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  ack_by INTEGER REFERENCES users(id),
  ack_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_alerts_created ON alerts(created_at);

-- Live event feed (replaces in-memory pub/sub; works across serverless instances).
CREATE TABLE IF NOT EXISTS live_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type TEXT NOT NULL,
  officer_id INTEGER,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id),
  updated_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL,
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

-- City-wide survey (census) of transport providers.
CREATE TABLE IF NOT EXISTS transport_surveys (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider_name TEXT NOT NULL,
  provider_type TEXT NOT NULL,
  ownership TEXT NOT NULL,
  association_name TEXT,
  license_no TEXT,
  license_key TEXT,
  contact_person TEXT,
  phone TEXT,
  phone_key TEXT,
  area TEXT NOT NULL,
  locality TEXT,
  lat DOUBLE PRECISION, lng DOUBLE PRECISION, gps_accuracy DOUBLE PRECISION,
  vehicles_total INTEGER NOT NULL CHECK (vehicles_total >= 0),
  vehicles_operational INTEGER NOT NULL CHECK (vehicles_operational >= 0 AND vehicles_operational <= vehicles_total),
  seats_total INTEGER CHECK (seats_total >= 0),
  avg_vehicle_age NUMERIC(5,1),
  drivers INTEGER CHECK (drivers >= 0),
  staff_total INTEGER CHECK (staff_total >= 0),
  staff_female INTEGER CHECK (staff_female >= 0),
  routes_served TEXT,
  days_per_week SMALLINT CHECK (days_per_week BETWEEN 0 AND 7),
  start_hour SMALLINT CHECK (start_hour BETWEEN 0 AND 23),
  end_hour SMALLINT CHECK (end_hour BETWEEN 0 AND 23),
  trips_per_vehicle_day NUMERIC(6,1),
  avg_fare NUMERIC(10,2),
  daily_passengers INTEGER CHECK (daily_passengers >= 0),
  has_license BOOLEAN NOT NULL DEFAULT false,
  license_expiry DATE,
  has_insurance BOOLEAN NOT NULL DEFAULT false,
  plates JSONB NOT NULL DEFAULT '[]',
  challenges JSONB NOT NULL DEFAULT '[]',
  satisfaction SMALLINT CHECK (satisfaction BETWEEN 1 AND 5),
  needs TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','verified','archived')),
  status_note TEXT,
  surveyor_id INTEGER NOT NULL REFERENCES users(id),
  surveyed_at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL,
  updated_at TIMESTAMPTZ,
  updated_by INTEGER REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS ix_survey_date ON transport_surveys(local_date);
CREATE INDEX IF NOT EXISTS ix_survey_area ON transport_surveys(area);
CREATE INDEX IF NOT EXISTS ix_survey_license ON transport_surveys(license_key);
CREATE INDEX IF NOT EXISTS ix_survey_phone ON transport_surveys(phone_key);

-- Every edit / status change of a survey record (who, when, what changed).
CREATE TABLE IF NOT EXISTS survey_revisions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  survey_id INTEGER NOT NULL REFERENCES transport_surveys(id),
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  changes JSONB,
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_survey_rev ON survey_revisions(survey_id);

-- City-wide vehicle register: one profile per vehicle (station or not).
CREATE TABLE IF NOT EXISTS city_vehicles (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  plate TEXT NOT NULL,
  plate_key TEXT NOT NULL,
  plate_region TEXT,
  chassis_no TEXT, chassis_key TEXT,
  engine_no TEXT, engine_key TEXT,
  vehicle_type TEXT NOT NULL,
  make TEXT, model TEXT,
  year SMALLINT CHECK (year BETWEEN 1950 AND 2200),
  colour TEXT,
  seats INTEGER CHECK (seats >= 0),
  load_kg INTEGER CHECK (load_kg >= 0),
  fuel TEXT CHECK (fuel IN ('petrol','diesel','electric','hybrid','other')),
  owner_name TEXT NOT NULL,
  owner_phone TEXT, owner_phone_key TEXT,
  owner_national_id TEXT,
  owner_area TEXT NOT NULL,
  owner_kebele TEXT,
  survey_id INTEGER REFERENCES transport_surveys(id),
  drivers JSONB NOT NULL DEFAULT '[]',
  insurance_company TEXT,
  insurance_expiry DATE,
  inspection_expiry DATE,
  permit_no TEXT,
  permit_expiry DATE,
  usual_area TEXT,
  usual_route TEXT,
  condition TEXT CHECK (condition IN ('good','fair','poor')),
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','verified','archived')),
  status_note TEXT,
  registered_by INTEGER NOT NULL REFERENCES users(id),
  registered_at TIMESTAMPTZ NOT NULL,
  local_date DATE NOT NULL,
  updated_at TIMESTAMPTZ,
  updated_by INTEGER REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_cv_plate ON city_vehicles(plate_key) WHERE status <> 'archived';
CREATE INDEX IF NOT EXISTS ix_cv_chassis ON city_vehicles(chassis_key);
CREATE INDEX IF NOT EXISTS ix_cv_engine ON city_vehicles(engine_key);
CREATE INDEX IF NOT EXISTS ix_cv_owner_phone ON city_vehicles(owner_phone_key);
CREATE INDEX IF NOT EXISTS ix_cv_type ON city_vehicles(vehicle_type);
CREATE INDEX IF NOT EXISTS ix_cv_area ON city_vehicles(owner_area);
CREATE INDEX IF NOT EXISTS ix_cv_survey ON city_vehicles(survey_id);

CREATE TABLE IF NOT EXISTS city_vehicle_revisions (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vehicle_id INTEGER NOT NULL REFERENCES city_vehicles(id),
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  changes JSONB,
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_cv_rev ON city_vehicle_revisions(vehicle_id);

CREATE TABLE IF NOT EXISTS city_vehicle_photos (
  vehicle_id INTEGER NOT NULL REFERENCES city_vehicles(id),
  slot TEXT NOT NULL CHECK (slot IN ('front','side')),
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  PRIMARY KEY (vehicle_id, slot)
);

CREATE TABLE IF NOT EXISTS backups (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  file TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,
  created_by INTEGER,
  created_at TIMESTAMPTZ NOT NULL
);

-- ---------------------------------------------------------------- triggers
CREATE OR REPLACE FUNCTION fn_raise_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '%', TG_ARGV[0]; END $$;

CREATE OR REPLACE FUNCTION fn_tx_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tx_no, NEW.vehicle_id, NEW.plate, NEW.route_id, NEW.amount, NEW.officer_id, NEW.officer_name, NEW.created_at,
      NEW.local_date, NEW.local_hour, NEW.idempotency_key, NEW.receipt_hash)
     IS DISTINCT FROM
     (OLD.tx_no, OLD.vehicle_id, OLD.plate, OLD.route_id, OLD.amount, OLD.officer_id, OLD.officer_name, OLD.created_at,
      OLD.local_date, OLD.local_hour, OLD.idempotency_key, OLD.receipt_hash) THEN
    RAISE EXCEPTION 'TX_IMMUTABLE: transaction core fields cannot change';
  END IF;
  IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.effective_amount IS DISTINCT FROM OLD.effective_amount)
     AND NOT EXISTS (SELECT 1 FROM tx_adjustments a WHERE a.tx_id = NEW.id AND a.state = 'approved' AND NOT a.applied) THEN
    RAISE EXCEPTION 'TX_IMMUTABLE: adjustment requires administrator approval';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION fn_vehicle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.route_id IS DISTINCT FROM OLD.route_id OR NEW.status IS DISTINCT FROM OLD.status)
     AND NOT EXISTS (SELECT 1 FROM vehicle_change_requests r WHERE r.vehicle_id = NEW.id AND r.state = 'approved' AND NOT r.applied) THEN
    RAISE EXCEPTION 'VEHICLE_CHANGE_REQUIRES_APPROVAL';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_tx_no_delete ON transactions;
CREATE TRIGGER trg_tx_no_delete BEFORE DELETE ON transactions FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('TX_IMMUTABLE: transactions cannot be deleted');
DROP TRIGGER IF EXISTS trg_tx_guard ON transactions;
CREATE TRIGGER trg_tx_guard BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION fn_tx_guard();
DROP TRIGGER IF EXISTS trg_tx_no_truncate ON transactions;
CREATE TRIGGER trg_tx_no_truncate BEFORE TRUNCATE ON transactions EXECUTE FUNCTION fn_raise_immutable('TX_IMMUTABLE: transactions cannot be truncated');
DROP TRIGGER IF EXISTS trg_adj_no_delete ON tx_adjustments;
CREATE TRIGGER trg_adj_no_delete BEFORE DELETE ON tx_adjustments FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('ADJ_IMMUTABLE');
DROP TRIGGER IF EXISTS trg_vehicle_guard ON vehicles;
CREATE TRIGGER trg_vehicle_guard BEFORE UPDATE ON vehicles FOR EACH ROW EXECUTE FUNCTION fn_vehicle_guard();
DROP TRIGGER IF EXISTS trg_vehicle_no_delete ON vehicles;
CREATE TRIGGER trg_vehicle_no_delete BEFORE DELETE ON vehicles FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('VEHICLE_HISTORY_PRESERVED: vehicles cannot be deleted, retire them instead');
DROP TRIGGER IF EXISTS trg_survey_no_delete ON transport_surveys;
CREATE TRIGGER trg_survey_no_delete BEFORE DELETE ON transport_surveys FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('SURVEY_HISTORY_PRESERVED: survey records cannot be deleted, archive them instead');
DROP TRIGGER IF EXISTS trg_survey_rev_immutable ON survey_revisions;
CREATE TRIGGER trg_survey_rev_immutable BEFORE UPDATE OR DELETE ON survey_revisions FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('SURVEY_HISTORY_PRESERVED');
DROP TRIGGER IF EXISTS trg_cv_no_delete ON city_vehicles;
CREATE TRIGGER trg_cv_no_delete BEFORE DELETE ON city_vehicles FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('CITY_VEHICLE_HISTORY_PRESERVED: vehicle profiles cannot be deleted, archive them instead');
DROP TRIGGER IF EXISTS trg_cv_rev_immutable ON city_vehicle_revisions;
CREATE TRIGGER trg_cv_rev_immutable BEFORE UPDATE OR DELETE ON city_vehicle_revisions FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('CITY_VEHICLE_HISTORY_PRESERVED');
DROP TRIGGER IF EXISTS trg_audit_no_update ON audit_log;
CREATE TRIGGER trg_audit_no_update BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION fn_raise_immutable('AUDIT_APPEND_ONLY');
DROP TRIGGER IF EXISTS trg_audit_no_truncate ON audit_log;
CREATE TRIGGER trg_audit_no_truncate BEFORE TRUNCATE ON audit_log EXECUTE FUNCTION fn_raise_immutable('AUDIT_APPEND_ONLY');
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
  session_hours: '12',
  session_idle_minutes: '120',
  max_failed_logins: '5',
  lockout_minutes: '15',
  operating_start_hour: '5',
  operating_end_hour: '21',
  survey_areas: '',
  survey_edit_hours: '48',
  receipt_valid_hours: '0'
};

/** Create / upgrade the schema. Idempotent and safe to run concurrently. */
export async function migrate(db) {
  await db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(918273645)');
    const has = await t.one("SELECT to_regclass('meta') IS NOT NULL AS ok");
    const ver = has.ok ? (await t.one("SELECT value FROM meta WHERE key = 'schema_version'"))?.value : null;
    if (ver !== String(SCHEMA_VERSION)) {
      await t.exec(SCHEMA);
      await t.run("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", String(SCHEMA_VERSION));
    }
    const entries = Object.entries(DEFAULT_SETTINGS);
    await t.query(`INSERT INTO settings(key, value, updated_at) VALUES ${entries.map((_, i) => `($${i * 2 + 1}, $${i * 2 + 2}, now())`).join(',')}
                   ON CONFLICT (key) DO NOTHING`, entries.flat());
  });
}
