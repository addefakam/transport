// Dashboard, analytics, reports, alerts and the live event stream (SSE).
import { Router } from 'express';
import { audit } from '../audit.js';
import { requirePerm, can } from '../security.js';
import { bad, isYmd } from '../util.js';
import { analytics, dashboard } from '../services/analytics.js';
import { buildReport, reportCsv } from '../services/reports.js';
import { ackAlert, alertCounts, listAlerts, runAnalysis } from '../services/alerts.js';

const PERIODS = ['daily', 'weekly', 'monthly', 'yearly'];

export function insightRoutes(ctx) {
  const r = Router();

  r.get('/dashboard', requirePerm('dashboard.view'), (req, res) => res.json(dashboard(ctx)));

  r.get('/analytics', requirePerm('analytics.view'), (req, res) => {
    const from = req.query.from && isYmd(String(req.query.from)) ? String(req.query.from) : undefined;
    const to = req.query.to && isYmd(String(req.query.to)) ? String(req.query.to) : undefined;
    res.json(analytics(ctx, { from, to }));
  });
  r.post('/analytics/run', requirePerm('analytics.view'), (req, res) => res.json({ raised: runAnalysis(ctx) }));

  r.get('/reports', requirePerm('reports.view'), (req, res) => {
    const period = String(req.query.period || 'daily');
    if (!PERIODS.includes(period)) throw bad('INVALID_PERIOD', 'invalid period');
    res.json(buildReport(ctx, period, req.query.date ? String(req.query.date) : undefined));
  });
  r.get('/reports/export.csv', requirePerm('reports.view'), (req, res) => {
    const period = String(req.query.period || 'daily');
    if (!PERIODS.includes(period)) throw bad('INVALID_PERIOD', 'invalid period');
    const rep = buildReport(ctx, period, req.query.date ? String(req.query.date) : undefined);
    audit(ctx, req.user, 'report.export', 'report', `${period}:${rep.from}`, null, req.ip);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="gabaasa-${period}-${rep.from}.csv"`);
    res.send(reportCsv(rep));
  });

  r.get('/alerts', requirePerm('alerts.view'), (req, res) =>
    res.json({ rows: listAlerts(ctx, req.query), counts: alertCounts(ctx) }));
  r.post('/alerts/:id/ack', requirePerm('alerts.ack'), (req, res) => {
    const ok = ackAlert(ctx, Number(req.params.id), req.user);
    if (ok) audit(ctx, req.user, 'alert.ack', 'alert', req.params.id, null, req.ip);
    res.json({ ok });
  });

  // ------------------------------------------------- live updates (SSE)
  r.get('/stream', (req, res) => {
    if (!req.user) return res.status(401).end();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no'
    });
    res.write('retry: 5000\n\n');
    const seeAll = can(req.user.role, 'dashboard.view');
    const send = (ev) => {
      // Officers only receive their own exits; inspectors receive nothing financial.
      if (!seeAll) {
        if (!(ev.type === 'exit' && ev.transaction?.officer_id === req.user.id)) return;
      }
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };
    ctx.bus.on('event', send);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); ctx.bus.off('event', send); });
  });

  return r;
}
