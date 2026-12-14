import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

import habitsHandler from './api/_routes/habits.js';
import goalsHandler from './api/_routes/goals.js';
import trackingHandler from './api/_routes/tracking.js';
import dashboardHandler from './api/_routes/dashboard.js';
import reportsHandler from './api/_routes/reports.js';
import remindersHandler from './api/_routes/reminders.js';
import milestonesHandler from './api/_routes/milestones.js';
import achievementsHandler from './api/_routes/achievements.js';
import heatmapHandler from './api/_routes/heatmap.js';
import digestHandler from './api/_routes/digest.js';
import pushSubscribeHandler from './api/_routes/push-subscribe.js';
import pushSendHandler from './api/_routes/push-send.js';
import learningHandler from './api/_routes/learning.js';
import accountHandler from './api/_routes/account.js';
import seasonsHandler from './api/_routes/seasons.js';
import aiHandler from './api/_routes/ai.js';
import healthHandler from './api/_routes/health.js';
import {
  applyRouteCachePolicy,
  checkGatewayRateLimit,
  getOrCreateRequestId,
  redactLogContext,
} from './api/_routes/gateway-utils.js';

const app = express();
const trustProxyHops = parseInt(process.env.TRUST_PROXY_HOPS || '0', 10);
app.set('trust proxy', trustProxyHops > 0 ? trustProxyHops : false);
const PORT = process.env.PORT || process.env.API_PORT || 3001;

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '100kb' }));

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) {
    return next();
  }
  const requestId = getOrCreateRequestId(req, res);
  const routeName = req.path.replace(/^\/api\/?/, '').split('/')[0]?.toLowerCase() || '';
  applyRouteCachePolicy(req, res, routeName);

  const rateResult = checkGatewayRateLimit({ req, res, routeName });
  if (!rateResult.allowed) {
    return res.status(429).json({ error: 'Too many requests — please slow down', requestId });
  }
  next();
});

function wrap(handler) {
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (err) {
      next(err);
    }
  };
}

app.all('/api/health',         wrap(healthHandler));
app.all('/api/habits',         wrap(habitsHandler));
app.all('/api/goals',          wrap(goalsHandler));
app.all('/api/tracking',       wrap(trackingHandler));
app.all('/api/dashboard',      wrap(dashboardHandler));
app.all('/api/reports',        wrap(reportsHandler));
app.all('/api/reminders',      wrap(remindersHandler));
app.all('/api/milestones',     wrap(milestonesHandler));
app.all('/api/achievements',   wrap(achievementsHandler));
app.all('/api/heatmap',        wrap(heatmapHandler));
app.all('/api/digest',         wrap(digestHandler));
app.all('/api/push-subscribe', wrap(pushSubscribeHandler));
app.all('/api/push-send',      wrap(pushSendHandler));
app.all('/api/learning',       wrap(learningHandler));
app.all('/api/learning/*',     wrap(learningHandler));
app.all('/api/account',        wrap(accountHandler));
app.all('/api/seasons',        wrap(seasonsHandler));
app.all('/api/seasons/*',      wrap(seasonsHandler));
app.all('/api/ai',             wrap(aiHandler));

app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found' });
});

app.use(express.static(path.join(__dirname, 'dist')));

const SPA_ROUTE_RE = /^\/(?:login|habits|goals|calendar|reports|learning(?:\/journey\/[^/]+)?|reminders|profile|privacy|terms)?\/?$/;

app.all('*', (req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (SPA_ROUTE_RE.test(req.path)) {
      const distIndex = path.join(__dirname, 'dist', 'index.html');
      if (fs.existsSync(distIndex)) {
        res.sendFile(distIndex);
        return;
      }
    }
    const dist404 = path.join(__dirname, 'dist', '404.html');
    const public404 = path.join(__dirname, 'public', '404.html');
    const target404 = fs.existsSync(dist404) ? dist404 : public404;
    if (fs.existsSync(target404)) {
      res.status(404).sendFile(target404);
      return;
    }
    res.status(404).type('html').send('<!doctype html><html><body><h1>404 Page Not Found</h1></body></html>');
  } else {
    res.status(404).json({ error: 'Endpoint not found' });
  }
});

app.use((err, req, res, _next) => {
  void _next;
  const requestId = getOrCreateRequestId(req, res);
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large — maximum body size is 100kb', requestId });
  }
  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
    return res.status(400).json({ error: 'Malformed JSON payload', requestId });
  }
  console.error('[Server Error]', redactLogContext({ requestId, path: req?.path, errorName: err?.name || 'Error' }));
  const status = typeof err.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  res.status(status).json({ error: status === 500 ? 'Internal server error' : (err.message || 'Error processing request'), requestId });
});

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nError: Port ${PORT} is already in use by another process.\n`);
    process.exit(1);
  } else {
    console.error('Server error:', err);
    process.exit(1);
  }
});
