// Application factory — used by the Vercel function, the local server and the tests.
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createDb, migrate } from './db.js';
import { audit } from './audit.js';
import { AppError, TZ } from './util.js';
import { authMiddleware, csrfGuard, hashPassword, securityHeaders } from './security.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { operationRoutes } from './routes/operations.js';
import { insightRoutes } from './routes/insights.js';
import { surveyRoutes } from './routes/surveys.js';
import { cityVehicleRoutes } from './routes/city-vehicles.js';
import { newInitialPassword, rememberInitialPassword } from './services/initial-login.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INTEGRITY = /TX_IMMUTABLE|AUDIT_APPEND_ONLY|VEHICLE_CHANGE_REQUIRES_APPROVAL|VEHICLE_HISTORY_PRESERVED|ADJ_IMMUTABLE|SURVEY_HISTORY_PRESERVED|CITY_VEHICLE_HISTORY_PRESERVED/;

/**
 * @param {object} opts
 * @param {string} [opts.connectionString]  Postgres URL (defaults to DATABASE_URL)
 * @param {string} [opts.schema]            search_path schema (tests)
 * @param {() => Date} [opts.clock]         injectable clock (tests)
 * @param {boolean} [opts.serveStatic]      serve /public (local server; Vercel serves it from the CDN)
 * @param {boolean} [opts.noAutoAnalysis]   disable request-triggered analysis (tests)
 */
export function createApp(opts = {}) {
  // A missing DATABASE_URL must not crash the serverless function at import
  // time (Vercel then answers every request with an opaque 500). Keep the
  // reason and report it from each API request instead.
  let db = opts.db || null;
  let dbConfigError = null;
  if (!db) {
    try { db = createDb({ connectionString: opts.connectionString, schema: opts.schema, max: opts.poolMax }); }
    catch (e) { dbConfigError = e; console.error('[db]', e.message); }
  }
  const ctx = {
    db, tz: opts.tz || TZ,
    clock: opts.clock || (() => new Date()),
    noAutoAnalysis: !!opts.noAutoAnalysis
  };
  const log = opts.log === undefined ? console.log : opts.log;

  // Schema + first account, once per process (cold start). Requests wait for it.
  let ready = null;
  const init = () => {
    if (dbConfigError) {
      return Promise.reject(new AppError(503, 'DB_NOT_CONFIGURED',
        'Database is not configured: set DATABASE_URL (Neon pooled connection string) in the Vercel project settings and redeploy.'));
    }
    ready ??= (async () => {
      if (opts.migrate !== false) await migrate(db);
      await bootstrapAdmin(ctx, log);
    })().catch((e) => { ready = null; throw e; });
    return ready;
  };

  const app = express();
  app.disable('x-powered-by');
  if (process.env.VERCEL || process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY || 1);
  app.use(securityHeaders);

  if (opts.serveStatic !== false) {
    app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: opts.staticMaxAge ?? '1h' }));
  }

  const api = express.Router();
  api.use(async (req, res, next) => { try { await init(); next(); } catch (e) { next(e); } });
  api.use(express.json({ limit: '6mb' }));
  api.use(authMiddleware(ctx));
  api.use(csrfGuard);
  api.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  api.get('/health', async (req, res) => {
    await db.one('SELECT 1 ok');
    res.json({ ok: true, time: ctx.clock().toISOString() });
  });
  api.use('/auth', authRoutes(ctx));
  api.use('/admin', adminRoutes(ctx));
  api.use(operationRoutes(ctx));
  api.use(insightRoutes(ctx));
  api.use(surveyRoutes(ctx));
  api.use(cityVehicleRoutes(ctx));
  api.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'API endpoint not found')));
  app.use('/api', api);

  if (opts.serveStatic !== false) {
    // field app (survey + vehicle register) has its own entry page; everything else is the main app
    app.get(/^\/qorannoo(\/.*)?$/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'qorannoo', 'index.html')));
    app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Invalid JSON' } });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: { code: 'TOO_LARGE', message: 'Payload too large' } });
    const msg = String(err?.message || '');
    if (INTEGRITY.test(msg)) return res.status(409).json({ error: { code: 'INTEGRITY_RULE', message: msg } });
    if (err?.code === '40001' || err?.code === '40P01') {
      return res.status(503).json({ error: { code: 'RETRY', message: 'Busy, please retry' } });
    }
    const dbHint = databaseErrorHint(err);
    if (dbHint) {
      console.error('[db]', err?.code || '', msg);
      return res.status(503).json({ error: { code: 'DB_UNAVAILABLE', message: `Database connection failed: ${dbHint}` } });
    }
    console.error(err);
    res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Internal server error' } });
  });

  app.locals.ctx = ctx;
  return { app, ctx, init, close: () => db?.close() };
}

/**
 * Recognise failures to reach / log in to Postgres and return a short,
 * safe hint (no host names or credentials), or null for other errors.
 */
export function databaseErrorHint(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  if (code === '28P01' || code === '28000') return 'authentication failed — check the user/password in DATABASE_URL.';
  if (code === '3D000') return 'the database named in DATABASE_URL does not exist.';
  if (code === '42501') return 'the database user lacks permission to create the schema.';
  if (code === '53300') return 'too many connections — use the Neon pooled (-pooler) connection string.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'database host not found — check the host in DATABASE_URL.';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT') return 'the database server could not be reached.';
  if (/timeout exceeded when trying to connect|Connection terminated/i.test(msg)) return 'timed out connecting — the Neon project may be suspended or unreachable.';
  if (/certificate|SSL|self[- ]signed/i.test(msg)) return 'SSL negotiation failed — make sure DATABASE_URL ends with ?sslmode=require.';
  if (/endpoint.*(not found|disabled|suspended)|compute time quota/i.test(msg)) return 'the Neon endpoint is disabled or out of quota.';
  if (/password authentication failed|no pg_hba/i.test(msg)) return 'authentication failed — check the user/password in DATABASE_URL.';
  return null;
}

async function bootstrapAdmin(ctx, log) {
  const n = (await ctx.db.one('SELECT COUNT(*) n FROM users')).n;
  if (n > 0) return;
  const password = process.env.ADMIN_PASSWORD || newInitialPassword();
  await ctx.db.tx(async (t) => {
    await t.query('SELECT pg_advisory_xact_lock(4242003)');
    if ((await t.one('SELECT COUNT(*) n FROM users')).n > 0) return;
    const u = await t.one(`INSERT INTO users(username,full_name,role,password_hash,active,must_change_password,created_at)
        VALUES ('sysadmin','System Administrator','system_admin',?,true,true,?) RETURNING id`, hashPassword(password), ctx.clock().toISOString());
    await rememberInitialPassword(t, password);
    await audit({ ...ctx, db: t }, null, 'system.bootstrap', 'user', u.id, { username: 'sysadmin' });
    if (!process.env.ADMIN_PASSWORD) log?.(`\n[bootstrap] Initial account → username: sysadmin  password: ${password}  (change required at first login)\n`);
  });
}
