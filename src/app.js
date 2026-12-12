// Application factory — used by the server and by the test-suite.
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import { audit } from './audit.js';
import { AppError, TZ, settingNum } from './util.js';
import { authMiddleware, csrfGuard, hashPassword, securityHeaders } from './security.js';
import { authRoutes } from './routes/auth.js';
import { adminRoutes } from './routes/admin.js';
import { operationRoutes } from './routes/operations.js';
import { insightRoutes } from './routes/insights.js';
import { runAnalysis } from './services/alerts.js';
import { maybeAutoBackup } from './services/backup.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {object} opts
 * @param {string} [opts.dbPath]       SQLite file (':memory:' for tests)
 * @param {() => Date} [opts.clock]    injectable clock (tests)
 * @param {boolean} [opts.schedulers]  run periodic analysis + automatic backups
 */
export function createApp(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(ROOT, 'data');
  const db = openDatabase(opts.dbPath || process.env.DB_PATH || path.join(dataDir, 'station.db'));
  const bus = new EventEmitter();
  bus.setMaxListeners(500);
  const ctx = {
    db, bus, tz: opts.tz || TZ,
    clock: opts.clock || (() => new Date()),
    uploadDir: opts.uploadDir || path.join(dataDir, 'uploads'),
    backupDir: opts.backupDir || process.env.BACKUP_DIR || path.join(ROOT, 'backups'),
    timers: []
  };

  bootstrapAdmin(ctx, opts.log ?? console.log);

  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);
  app.use(securityHeaders);
  app.use(express.json({ limit: '6mb' }));
  app.use(authMiddleware(ctx));
  app.use('/api', csrfGuard);
  app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

  app.get('/api/health', (req, res) => res.json({ ok: true, time: ctx.clock().toISOString() }));
  app.use('/api/auth', authRoutes(ctx));
  app.use('/api/admin', adminRoutes(ctx));
  app.use('/api', operationRoutes(ctx));
  app.use('/api', insightRoutes(ctx));
  app.use('/api', (req, res, next) => next(new AppError(404, 'NOT_FOUND', 'API endpoint not found')));

  app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', maxAge: opts.staticMaxAge ?? '1h' }));
  app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Invalid JSON' } });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: { code: 'TOO_LARGE', message: 'Payload too large' } });
    const msg = String(err?.message || '');
    if (/TX_IMMUTABLE|AUDIT_APPEND_ONLY|VEHICLE_CHANGE_REQUIRES_APPROVAL|VEHICLE_HISTORY_PRESERVED|ADJ_IMMUTABLE/.test(msg)) {
      return res.status(409).json({ error: { code: 'INTEGRITY_RULE', message: msg } });
    }
    console.error(err);
    res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Internal server error' } });
  });

  if (opts.schedulers) startSchedulers(ctx);
  ctx.onSettingsChanged = () => { if (opts.schedulers) { stopSchedulers(ctx); startSchedulers(ctx); } };
  app.locals.ctx = ctx;
  return { app, ctx, close: () => { stopSchedulers(ctx); db.close(); } };
}

function bootstrapAdmin(ctx, log) {
  const n = ctx.db.prepare('SELECT COUNT(*) n FROM users').get().n;
  if (n > 0) return;
  const password = process.env.ADMIN_PASSWORD || `Admin-${crypto.randomBytes(5).toString('hex')}1`;
  ctx.db.prepare(`INSERT INTO users(username,full_name,role,password_hash,active,must_change_password,created_at)
                  VALUES ('sysadmin','System Administrator','system_admin',?,1,1,?)`).run(hashPassword(password), ctx.clock().toISOString());
  audit(ctx, null, 'system.bootstrap', 'user', 1, { username: 'sysadmin' });
  if (!process.env.ADMIN_PASSWORD) log?.(`\n[bootstrap] Initial account → username: sysadmin  password: ${password}  (change required at first login)\n`);
}

function startSchedulers(ctx) {
  const every = settingNum(ctx.db, 'analysis_interval_minutes', 10) * 60_000;
  const safe = (fn) => () => { try { fn(); } catch (e) { console.error('[scheduler]', e); } };
  const analysis = safe(() => runAnalysis(ctx));
  const backup = safe(() => maybeAutoBackup(ctx));
  ctx.timers.push(setTimeout(analysis, 5_000), setInterval(analysis, every));
  ctx.timers.push(setTimeout(backup, 10_000), setInterval(backup, 15 * 60_000));
  // Expire stale sessions daily.
  ctx.timers.push(setInterval(safe(() => ctx.db.prepare('DELETE FROM sessions WHERE expires_at < ?')
    .run(new Date(ctx.clock().getTime() - 7 * 86400_000).toISOString())), 86400_000));
  for (const t of ctx.timers) t.unref?.();
}
function stopSchedulers(ctx) {
  for (const t of ctx.timers) { clearTimeout(t); clearInterval(t); }
  ctx.timers = [];
}
