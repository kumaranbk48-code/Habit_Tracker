import supabase from './db-client.js';
import { applyCors } from './cors.js';
import { getOrCreateRequestId } from './gateway-utils.js';

export const REQUIRED_SCHEMA_VERSION = '20261214_01_security_and_reliability_hardening';
const READINESS_TIMEOUT_MS = 3500;

async function runWithAbortTimeout(fn, timeoutMs = READINESS_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error('Readiness check timeout'));
        reject(new Error('Readiness check timeout'));
      }, timeoutMs);
    });
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const requestId = getOrCreateRequestId(req, res);

  if (typeof res.setHeader === 'function') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
  }

  const version =
    process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ||
    process.env.npm_package_version ||
    '1.0.0';

  // Explicit uncached liveness probe: always fast, never blocks on DB or schema migrations.
  // Deep connectivity + required-column/migration checks run under ?ready=1.
  const strictReadiness = req?.query?.ready === '1' || req?.query?.ready === 'true';
  const isLite =
    !strictReadiness ||
    req?.query?.lite === '1' ||
    req?.query?.lite === 'true' ||
    req?.method === 'HEAD';
  if (isLite) {
    return res.status(200).json({
      status: 'ok',
      mode: 'liveness',
      timestamp: new Date().toISOString(),
      version,
      db: 'skipped_lite',
      requestId,
    });
  }
  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const hasServiceKey = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
  const isProd = process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  const isMockedDb = Boolean(supabase.from?.mock);
  const isDummyTestUrl = !supaUrl || supaUrl.includes('.invalid') || supaUrl.includes('unconfigured');

  if (!isMockedDb && (isDummyTestUrl || !hasServiceKey)) {
    if (isProd || strictReadiness) {
      return res.status(503).json({
        status: 'unhealthy',
        mode: 'readiness',
        timestamp: new Date().toISOString(),
        version,
        db: !hasServiceKey ? 'missing_config' : 'unconfigured',
        envOk: false,
        requestId,
      });
    }
    return res.status(200).json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      version,
      db: !hasServiceKey ? 'missing_service_key' : 'skipped',
      requestId,
    });
  }

  let db = 'unreachable';
  let schemaOk = true;
  let schemaDetail = 'verified';

  try {
    const pingRes = await runWithAbortTimeout(async (signal) => {
      const q = supabase.from('habits').select('id').limit(1);
      if (typeof q?.abortSignal === 'function') q.abortSignal(signal);
      return await q;
    });

    if (pingRes?.error) {
      db = 'degraded';
      return res.status(503).json({
        status: 'unhealthy',
        mode: 'readiness',
        timestamp: new Date().toISOString(),
        version,
        db,
        schema: 'unverified',
        requestId,
      });
    }

    db = 'ok';

    if (strictReadiness) {
      const schemaRes = await runWithAbortTimeout(async (signal) => {
        const [habCols, trackCols, seaCols, migRow] = await Promise.all([
          (() => {
            const q = supabase.from('habits').select('id, archived_at, schedule_history').limit(1);
            if (typeof q?.abortSignal === 'function') q.abortSignal(signal);
            return q;
          })(),
          (() => {
            const q = supabase.from('habit_tracking').select('row_version').limit(1);
            if (typeof q?.abortSignal === 'function') q.abortSignal(signal);
            return q;
          })(),
          (() => {
            const q = supabase.from('seasons').select('actual_end_date').limit(1);
            if (typeof q?.abortSignal === 'function') q.abortSignal(signal);
            return q;
          })(),
          (() => {
            const q = supabase
              .from('schema_migrations')
              .select('version')
              .eq('version', REQUIRED_SCHEMA_VERSION)
              .limit(1);
            if (typeof q?.abortSignal === 'function') q.abortSignal(signal);
            return q;
          })(),
        ]);
        return { habCols, trackCols, seaCols, migRow };
      });

      const missingColumns = Boolean(
        schemaRes.habCols?.error ||
        schemaRes.trackCols?.error ||
        schemaRes.seaCols?.error
      );
      const missingMigrationRow = Boolean(
        schemaRes.migRow?.error ||
        !Array.isArray(schemaRes.migRow?.data) ||
        schemaRes.migRow.data.length === 0
      );

      if (missingColumns || missingMigrationRow) {
        schemaOk = false;
        schemaDetail = missingColumns ? 'missing_required_columns' : 'missing_required_migration';
      }
    }
  } catch {
    db = 'unreachable';
    return res.status(503).json({
      status: 'unhealthy',
      mode: strictReadiness ? 'readiness' : 'health',
      timestamp: new Date().toISOString(),
      version,
      db,
      requestId,
    });
  }

  if (!schemaOk) {
    return res.status(503).json({
      status: 'unhealthy',
      mode: 'readiness',
      timestamp: new Date().toISOString(),
      version,
      db,
      schema: schemaDetail,
      requiredMigration: REQUIRED_SCHEMA_VERSION,
      requestId,
    });
  }

  return res.status(200).json({
    status: 'ok',
    mode: strictReadiness ? 'readiness' : 'health',
    timestamp: new Date().toISOString(),
    version,
    db,
    ...(strictReadiness ? { schema: schemaDetail, requiredMigration: REQUIRED_SCHEMA_VERSION } : {}),
    requestId,
  });
}
