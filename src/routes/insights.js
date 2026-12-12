// Dashboard, analytics, reports, alerts, the live event feed and the cron hook.
import { Router } from 'express';
import crypto from 'node:crypto';
import { audit } from '../audit.js';
import { requirePerm, can, requireAuth } from '../security.js';
import { AppError, bad, isYmd } from '../util.js';
import { analytics, dashboard } from '../services/analytics.js';
import { buildReport, reportCsv } from '../services/reports.js';
import { ackAlert, alertCounts, listAlerts, maybeRunAnalysis, runAnalysis } from '../services/alerts.js';
import { eventsAfter, pruneEvents } from '../live.js';

const PERIODS = ['daily', 'weekly', 'monthly', 'yearly'];

// Opportunistic analysis (Vercel has no always-on scheduler). At most one
// request per interval wins the claim and runs it; failures never break the request.
const kick = (ctx) => (ctx.noAutoAnalysis ? null : maybeRunAnalysis(ctx).catch((e) => console.error('[analysis]', e.message)));

export function insightRoutes(ctx) {
  const r = Router();

  r.get('/dashboard', requirePerm('dashboard.view'), async (req, res) => {
    await kick(ctx);
    res.json(await dashboard(ctx));
  });

  r.get('/analytics', requirePerm('analytics.view'), async (req, res) => {
    const from = req.query.from && isYmd(String(req.query.from)) ? String(req.query.from) : undefined;
    const to = req.query.to && isYmd(String(req.query.to)) ? String(req.query.to) : undefined;
    res.json(await analytics(ctx, { from, to }));
  });
  r.post('/analytics/run', requirePerm('analytics.view'), async (req, res) => res.json({ raised: await runAnalysis(ctx) }));

  const report = async (req) => {
    const period = String(req.query.period || 'daily');
    if (!PERIODS.includes(period)) throw bad('INVALID_PERIOD', 'invalid period');
    return buildReport(ctx, period, req.query.date ? String(req.query.date) : undefined);
  };
  r.get('/reports', requirePerm('reports.view'), async (req, res) => res.json(await report(req)));
  r.get('/reports/export.csv', requirePerm('reports.view'), async (req, res) => {
    const rep = await report(req);
    await audit(ctx, req.user, 'report.export', 'report', `${rep.period}:${rep.from}`, null, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="gabaasa-${rep.period}-${rep.from}.csv"`);
    res.send(reportCsv(rep));
  });

  r.get('/alerts', requirePerm('alerts.view'), async (req, res) => {
    const [rows, counts] = await Promise.all([listAlerts(ctx, req.query), alertCounts(ctx)]);
    res.json({ rows, counts });
  });
  r.post('/alerts/:id/ack', requirePerm('alerts.ack'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw bad('VALIDATION', 'invalid id');
    const ok = await ackAlert(ctx, id, req.user);
    if (ok) await audit(ctx, req.user, 'alert.ack', 'alert', id, null, req.ip);
    res.json({ ok });
  });

  // ------------------------------------------- live updates (polling feed)
  // GET /api/live            → { last_id }  (cursor to start from)
  // GET /api/live?after=<id> → { last_id, events[] }
  r.get('/live', requireAuth, async (req, res) => {
    const after = Number(req.query.after);
    const seeAll = can(req.user.role, 'dashboard.view');
    if (seeAll) await kick(ctx);
    res.json(await eventsAfter(ctx, req.user, Number.isSafeInteger(after) && after >= 0 ? after : null, seeAll));
  });

  // ------------------------------------------- scheduled job (Vercel Cron)
  r.get('/cron/daily', async (req, res) => {
    const secret = process.env.CRON_SECRET;
    const got = String(req.headers.authorization || '');
    const want = `Bearer ${secret}`;
    if (!secret || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) {
      throw new AppError(401, 'UNAUTHORIZED', 'cron secret required');
    }
    const raised = await runAnalysis(ctx);
    await pruneEvents(ctx);
    const old = new Date(ctx.clock().getTime() - 7 * 86400_000).toISOString();
    const s = await ctx.db.run('DELETE FROM sessions WHERE expires_at < ? OR (revoked AND created_at < ?)', old, old);
    res.json({ ok: true, raised, sessions_removed: s.changes });
  });

  return r;
}
