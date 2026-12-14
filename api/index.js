import habitsHandler from './_routes/habits.js';
import goalsHandler from './_routes/goals.js';
import trackingHandler from './_routes/tracking.js';
import dashboardHandler from './_routes/dashboard.js';
import reportsHandler from './_routes/reports.js';
import remindersHandler from './_routes/reminders.js';
import milestonesHandler from './_routes/milestones.js';
import achievementsHandler from './_routes/achievements.js';
import heatmapHandler from './_routes/heatmap.js';
import digestHandler from './_routes/digest.js';
import pushSubscribeHandler from './_routes/push-subscribe.js';
import pushSendHandler from './_routes/push-send.js';
import learningHandler from './_routes/learning.js';
import accountHandler from './_routes/account.js';
import seasonsHandler from './_routes/seasons.js';
import aiHandler from './_routes/ai.js';
import healthHandler from './_routes/health.js';
import { applyCors } from './_routes/cors.js';
import {
  applyRouteCachePolicy,
  checkGatewayRateLimit,
  getOrCreateRequestId,
  redactLogContext,
  validateParsedJsonBodySize,
} from './_routes/gateway-utils.js';

const ROUTE_MAP = {
  habits: habitsHandler,
  goals: goalsHandler,
  tracking: trackingHandler,
  dashboard: dashboardHandler,
  reports: reportsHandler,
  reminders: remindersHandler,
  milestones: milestonesHandler,
  achievements: achievementsHandler,
  heatmap: heatmapHandler,
  digest: digestHandler,
  'push-subscribe': pushSubscribeHandler,
  'push-send': pushSendHandler,
  learning: learningHandler,
  account: accountHandler,
  seasons: seasonsHandler,
  ai: aiHandler,
  health: healthHandler,
};

export default async function handler(req, res) {
  const requestId = getOrCreateRequestId(req, res);

  try {
    if (applyCors(req, res)) return;

    const urlObj = new URL(req.url, 'http://localhost');
    const pathSegments = urlObj.pathname.replace(/^\/api\/?/, '').split('/');
    const routeName = (pathSegments[0] || '').toLowerCase().trim();

    applyRouteCachePolicy(req, res, routeName);

    const rateResult = checkGatewayRateLimit({ req, res, routeName });
    if (!rateResult.allowed) {
      return res.status(429).json({
        error: 'Too many requests — please slow down',
        requestId,
      });
    }

    if (!req.query) {
      req.query = {};
      for (const [k, v] of urlObj.searchParams.entries()) {
        req.query[k] = v;
      }
    }

    const MAX_BODY_BYTES = 100 * 1024;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method || '')) {
      if (req.body === undefined) {
        if (typeof req.on !== 'function') {
          req.body = {};
        } else {
          const contentLength = Number(req.headers?.['content-length'] || 0);
          if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
            return res.status(413).json({ error: 'Payload too large — maximum body size is 100kb', requestId });
          }

          const bodyResult = await new Promise((resolve) => {
            let settled = false;
            const chunks = [];
            let totalBytes = 0;

            const settle = (result) => {
              if (!settled) {
                settled = true;
                resolve(result);
              }
            };

            req.on('data', (chunk) => {
              if (settled) return;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
              totalBytes += buf.length;
              if (totalBytes > MAX_BODY_BYTES) {
                chunks.length = 0;
                req.resume?.();
                return settle({ status: 413, error: 'Payload too large — maximum body size is 100kb' });
              }
              chunks.push(buf);
            });

            req.on('end', () => {
              if (settled) return;
              const raw = Buffer.concat(chunks).toString('utf8').trim();
              if (!raw) {
                return settle({ body: {} });
              }
              try {
                return settle({ body: JSON.parse(raw) });
              } catch {
                return settle({ status: 400, error: 'Invalid JSON request body' });
              }
            });

            req.on('error', () => {
              settle({ status: 400, error: 'Invalid request body stream' });
            });
          });

          if (bodyResult.status) {
            return res.status(bodyResult.status).json({ error: bodyResult.error, requestId });
          }
          req.body = bodyResult.body;
        }
      } else {
        const parsedCheck = validateParsedJsonBodySize(req, MAX_BODY_BYTES);
        if (!parsedCheck.valid) {
          return res.status(parsedCheck.status).json({ error: parsedCheck.error, requestId });
        }
      }
    }

    const routeHandler = ROUTE_MAP[routeName];
    if (routeHandler) {
      return await routeHandler(req, res);
    }

    if (!routeName) {
      return res.status(200).json({ status: 'ok', service: 'HabiZ API Gateway', requestId });
    }

    return res.status(404).json({ error: `API route /api/${routeName} not found`, requestId });
  } catch (err) {
    console.error('[api/index] Gateway error', redactLogContext({ requestId, errorName: err?.name || 'Error' }));
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Internal Server Error', requestId });
    }
  }
}
