// Local / self-hosted server. On Vercel, api/index.js is used instead.
import { createApp } from './app.js';
import { runAnalysis } from './services/alerts.js';
import { pruneEvents } from './live.js';

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';
const { app, ctx, init, close } = createApp({ noAutoAnalysis: true });

await init();
const server = app.listen(port, host, () => {
  console.log(`Buufata Konkolaataa — server running on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
});

// Always-on process: run analysis on a timer instead of on requests.
const safe = (fn) => () => fn().catch((e) => console.error('[scheduler]', e.message));
const tick = safe(async () => { await runAnalysis(ctx); await pruneEvents(ctx); });
const timers = [setTimeout(tick, 5_000), setInterval(tick, 10 * 60_000)];

const shutdown = () => {
  console.log('Shutting down…');
  timers.forEach((t) => clearInterval(t));
  server.close(() => { close().finally(() => process.exit(0)); });
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
