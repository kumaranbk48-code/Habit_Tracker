import crypto from 'crypto';

const MAX_BODY_BYTES = 100 * 1024;
const rateLimitBuckets = new Map();

export function getOrCreateRequestId(req, res) {
  const incoming = req?.headers?.['x-request-id'];
  const clean = typeof incoming === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(incoming.trim())
    ? incoming.trim()
    : crypto.randomUUID();
  if (typeof res?.setHeader === 'function') {
    res.setHeader('X-Request-Id', clean);
  }
  return clean;
}

export function validateParsedJsonBodySize(req, maxBytes = MAX_BODY_BYTES) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req?.method || '')) {
    return { valid: true };
  }
  if (req?.body === undefined || req?.body === null) {
    return { valid: true };
  }
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      return { valid: false, status: 413, error: 'Payload too large — maximum body size is 100kb' };
    }
    return { valid: true };
  }
  try {
    const serialized = JSON.stringify(req.body);
    if (serialized && Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      return { valid: false, status: 413, error: 'Payload too large — maximum body size is 100kb' };
    }
  } catch {
    return { valid: false, status: 400, error: 'Invalid JSON request body' };
  }
  return { valid: true };
}

export function resolveTrustedClientIp(req) {
  const headers = req?.headers || {};
  const vercelForwarded = typeof headers['x-vercel-forwarded-for'] === 'string'
    ? headers['x-vercel-forwarded-for'].split(',').map((s) => s.trim()).filter(Boolean).pop()
    : null;
  const realIp = typeof headers['x-real-ip'] === 'string' ? headers['x-real-ip'].trim() : null;
  const trustHops = Number(process.env.TRUST_PROXY_HOPS || 0);
  let trustedForwardedIp = null;
  if (trustHops > 0 && typeof headers['x-forwarded-for'] === 'string') {
    const parts = headers['x-forwarded-for'].split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) {
      trustedForwardedIp = parts[Math.max(0, parts.length - trustHops)];
    }
  }
  return (
    vercelForwarded ||
    realIp ||
    trustedForwardedIp ||
    req?.ip ||
    req?.socket?.remoteAddress ||
    'unknown'
  );
}

export function checkGatewayRateLimit({ req, res, routeName }) {
  if (!routeName || routeName === 'health') {
    return { allowed: true };
  }
  const now = Date.now();
  const windowMs = 60 * 1000;
  const hasAuthHeader = Boolean(req?.headers?.authorization);

  let tier = 'anonymous';
  let limit = 120;
  if (routeName === 'account' || routeName === 'digest' || routeName === 'push-subscribe') {
    tier = 'sensitive';
    limit = 30;
  } else if (routeName === 'ai') {
    tier = 'ai';
    limit = 40;
  } else if (hasAuthHeader) {
    tier = 'authed';
    limit = 300;
  }

  const clientIp = resolveTrustedClientIp(req);
  const bucketKey = `${clientIp}:${tier}`;
  let record = rateLimitBuckets.get(bucketKey);

  if (!record || now - record.startTime > windowMs) {
    record = { count: 1, startTime: now };
    rateLimitBuckets.set(bucketKey, record);
  } else {
    record.count += 1;
  }

  if (rateLimitBuckets.size > 2500) {
    for (const [k, v] of rateLimitBuckets.entries()) {
      if (now - v.startTime > windowMs * 2) {
        rateLimitBuckets.delete(k);
      }
    }
  }

  const remaining = Math.max(0, limit - record.count);
  if (typeof res?.setHeader === 'function') {
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
  }

  if (record.count > limit) {
    if (typeof res?.setHeader === 'function') {
      res.setHeader('Retry-After', '60');
    }
    return { allowed: false, limit, remaining: 0 };
  }
  return { allowed: true, limit, remaining };
}

const PRIVATE_CACHE_ROUTES = new Set([
  'account', 'habits', 'goals', 'tracking', 'dashboard', 'reports',
  'reminders', 'milestones', 'achievements', 'heatmap', 'learning',
  'seasons', 'push-subscribe', 'ai',
]);

export function applyRouteCachePolicy(req, res, routeName) {
  if (typeof res?.setHeader !== 'function') return;
  if (req?.headers?.authorization || PRIVATE_CACHE_ROUTES.has(routeName)) {
    res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }
}

export function isValidCalendarYMD(ymd) {
  if (typeof ymd !== 'string') return false;
  const m = ymd.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function redactLogContext(ctx = {}) {
  const safe = {};
  for (const [k, v] of Object.entries(ctx || {})) {
    if (/email|password|token|secret|authorization|habit_name|habitname|goal_name|goalname|title|content|url|endpoint|keys|p256dh|auth|user_id|userid/i.test(k)) {
      continue;
    }
    safe[k] = v;
  }
  return safe;
}
