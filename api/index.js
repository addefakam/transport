// Vercel serverless entry: every /api/* request is routed here (see vercel.json).
// Static files in /public are served by Vercel's CDN.
import { createApp } from '../src/app.js';

const { app } = createApp({ serveStatic: false });
export default app;
