// Centralized CORS Handler with separate production, preview, and dev allowlists
const DEV_AND_TEST_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
];

const NATIVE_CAPACITOR_ORIGINS = [
  'https://localhost',
  'capacitor://localhost',
  'http://localhost',
];

function normalizeOrigin(origin) {
  return String(origin || '').trim().replace(/\/$/, '');
}

export function getAllowedOrigins({
  vercelEnv = process.env.VERCEL_ENV || '',
  nodeEnv = process.env.NODE_ENV || '',
  env = process.env,
} = {}) {
  const isProduction = vercelEnv === 'production' || (!vercelEnv && nodeEnv === 'production');
  const isPreview = vercelEnv === 'preview';

  const explicitExtra = String(env.ALLOWED_CORS_ORIGINS || '')
    .split(',')
    .map((s) => normalizeOrigin(s))
    .filter(Boolean);

  const prodOrigins = [
    env.PRODUCTION_APP_URL,
    env.APP_URL,
    env.VITE_APP_URL,
    env.NEXT_PUBLIC_APP_URL,
  ]
    .map((s) => normalizeOrigin(s))
    .filter(Boolean);

  if (isProduction) {
    return new Set([
      ...NATIVE_CAPACITOR_ORIGINS,
      ...prodOrigins,
      ...explicitExtra,
    ]);
  }

  if (isPreview) {
    const previewHosts = [
      env.PREVIEW_APP_URL,
      env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '',
      env.VERCEL_BRANCH_URL ? `https://${env.VERCEL_BRANCH_URL}` : '',
    ]
      .map((s) => normalizeOrigin(s))
      .filter(Boolean);

    return new Set([
      ...NATIVE_CAPACITOR_ORIGINS,
      ...previewHosts,
      ...prodOrigins,
      ...explicitExtra,
    ]);
  }

  return new Set([
    ...DEV_AND_TEST_ORIGINS,
    ...NATIVE_CAPACITOR_ORIGINS,
    ...prodOrigins,
    ...explicitExtra,
  ]);
}

export function isOriginAllowed(origin, envOverride) {
  const normalized = normalizeOrigin(origin);
  if (!normalized || normalized === '*') return false;
  const allowed = getAllowedOrigins(envOverride);
  return allowed.has(normalized);
}

export function applyCors(req, res) {
  const origin = req?.headers?.origin;
  if (typeof res?.setHeader === 'function') {
    res.setHeader('Vary', 'Origin');

    if (origin && isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-cron-secret, x-timezone, X-Client-Idempotency-Key, X-Request-Id'
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'X-Total-Count, X-Limit, X-Offset, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After'
    );
    res.setHeader('Access-Control-Max-Age', '86400');
  }

  if (req?.method === 'OPTIONS') {
    const statusRes = res.status(204);
    if (typeof statusRes?.end === 'function') {
      statusRes.end();
    } else if (typeof statusRes?.json === 'function') {
      statusRes.json({});
    }
    return true;
  }
  return false;
}
