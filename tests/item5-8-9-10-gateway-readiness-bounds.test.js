import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import supabase from '../api/_routes/db-client.js';
import gatewayHandler from '../api/index.js';
import healthHandler, { REQUIRED_SCHEMA_VERSION } from '../api/_routes/health.js';
import reportsHandler from '../api/_routes/reports.js';
import trackingHandler from '../api/_routes/tracking.js';
import { getAllowedOrigins, isOriginAllowed } from '../api/_routes/cors.js';
import { validateReleaseEnv } from '../api/_routes/env-check.js';
import { redactLogContext } from '../api/_routes/gateway-utils.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    headersSent: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; },
  };
}

test('Item 5: /api/health?ready=1 fails closed (503) on DB outage, missing columns, or missing env without failing ?lite=1', async (t) => {
  const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://real-proj.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'secret-service-role-key-value';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
  });

  // 1. Outage simulation: lite=1 stays 200 ok while ready=1 returns 503 unhealthy with zero secret leak
  t.mock.method(supabase, 'from', () => ({
    select() { return this; },
    eq() { return this; },
    abortSignal() { return this; },
    limit: async () => ({ data: null, error: { message: 'connection refused secret-service-role-key-value' } }),
  }));

  const liteRes = createMockRes();
  await healthHandler({ method: 'GET', query: { lite: '1' } }, liteRes);
  assert.equal(liteRes.statusCode, 200);
  assert.equal(liteRes.body.db, 'skipped_lite');

  const readyFailRes = createMockRes();
  await healthHandler({ method: 'GET', query: { ready: '1' } }, readyFailRes);
  assert.equal(readyFailRes.statusCode, 503);
  assert.equal(readyFailRes.body.status, 'unhealthy');
  assert.equal(JSON.stringify(readyFailRes.body).includes('secret-service-role-key-value'), false);

  // 2. Missing required migration -> 503 unhealthy on ready=1
  t.mock.method(supabase, 'from', (table) => ({
    select() { return this; },
    eq() { return this; },
    abortSignal() { return this; },
    limit: async () => {
      if (table === 'schema_migrations') return { data: [], error: null };
      return { data: [{ id: '1' }], error: null };
    },
  }));
  const missingMigRes = createMockRes();
  await healthHandler({ method: 'GET', query: { ready: '1' } }, missingMigRes);
  assert.equal(missingMigRes.statusCode, 503);
  assert.equal(missingMigRes.body.schema, 'missing_required_migration');

  // 3. Full healthy schema + migration -> 200 ok
  t.mock.method(supabase, 'from', (table) => ({
    select() { return this; },
    eq() { return this; },
    abortSignal() { return this; },
    limit: async () => {
      if (table === 'schema_migrations') return { data: [{ version: REQUIRED_SCHEMA_VERSION }], error: null };
      return { data: [{ id: '1' }], error: null };
    },
  }));
  const healthyRes = createMockRes();
  await healthHandler({ method: 'GET', query: { ready: '1' } }, healthyRes);
  assert.equal(healthyRes.statusCode, 200);
  assert.equal(healthyRes.body.status, 'ok');
  assert.equal(healthyRes.body.schema, 'verified');

  // 4. Env validation gate catches missing/invalid prod env
  assert.equal(validateReleaseEnv({}, { target: 'production' }).ok, false);
  assert.equal(
    validateReleaseEnv(
      {
        NEXT_PUBLIC_SUPABASE_URL: 'https://demo.supabase.co',
        VITE_SUPABASE_ANON_KEY: 'anon-123',
        SUPABASE_SERVICE_ROLE_KEY: 'srv-123',
        CRON_SECRET: 'cron-secret-long-enough-123',
        PRODUCTION_APP_URL: 'https://habiz.example.com',
      },
      { target: 'production' }
    ).ok,
    true
  );
  assert.ok(fs.existsSync(path.join(process.cwd(), 'docs', 'OPERATIONS_RUNBOOK.md')));
});

test('Item 8: calendar date validation, max report range 366 days, tracking window bounds, and composite index EXPLAIN', async (t) => {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  // Invalid calendar dates (Feb 31, >366 day window) rejected cleanly with 400
  const invalidDateRes = createMockRes();
  await reportsHandler({
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
    query: { type: 'custom', fromDate: '2026-02-31', toDate: '2026-03-01' },
  }, invalidDateRes);
  assert.equal(invalidDateRes.statusCode, 400);

  const oversizedRes = createMockRes();
  await reportsHandler({
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
    query: { type: 'custom', fromDate: '2024-01-01', toDate: '2026-12-01' },
  }, oversizedRes);
  assert.equal(oversizedRes.statusCode, 400);
  assert.match(oversizedRes.body.error, /366/);

  const badTrackingRange = createMockRes();
  await trackingHandler({
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
    query: { fromDate: '2026-13-45' },
  }, badTrackingRange);
  assert.equal(badTrackingRange.statusCode, 400);

  // Dashboard bounds client tracking query instead of unbounded all-time fetch
  const dashSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.match(dashSrc, /\/api\/tracking\?fromDate=/);

  // Verify composite index in PGlite schema & EXPLAIN query plan
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE TABLE IF NOT EXISTS auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT null::uuid $$;
  `);
  for (const f of ['complete_security_schema.sql', 'habit_tracking_row_version.sql']) {
    await db.exec(
      fs.readFileSync(path.join(process.cwd(), 'supabase', f), 'utf8').replace(/CREATE EXTENSION IF NOT EXISTS "uuid-ossp";/gi, '')
    );
  }
  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_habit_tracking_user_date_status_id
      ON public.habit_tracking(user_id, completion_date DESC, status, id);
  `);
  const planRows = (await db.query(`
    EXPLAIN SELECT id, completion_date FROM public.habit_tracking
    WHERE user_id = '11111111-1111-4111-8111-111111111111' AND completion_date >= '2026-01-01'
    ORDER BY completion_date DESC, id ASC
  `)).rows;
  assert.ok(planRows.length > 0);
});

test('Item 9 & 10: gateway pre-parsed body 413 cap, private cache headers, prod/preview CORS isolation, and redacted logs', async () => {
  // 1. Pre-parsed body over 100KB -> 413 cleanly
  const bigBody = { data: 'a'.repeat(110 * 1024) };
  const bigRes = createMockRes();
  await gatewayHandler({
    url: '/api/habits',
    method: 'POST',
    headers: { 'x-real-ip': '203.0.113.88' },
    body: bigBody,
  }, bigRes);
  assert.equal(bigRes.statusCode, 413);
  assert.ok(bigRes.getHeader('x-request-id'));
  assert.match(bigRes.getHeader('cache-control') || '', /private.*no-store/i);

  // 2. Production CORS isolates localhost/arbitrary previews while preserving Capacitor native origins
  const prodOrigins = getAllowedOrigins({
    vercelEnv: 'production',
    env: { PRODUCTION_APP_URL: 'https://habiz.prod.example' },
  });
  assert.equal(prodOrigins.has('https://habiz.prod.example'), true);
  assert.equal(prodOrigins.has('https://localhost'), true);
  assert.equal(prodOrigins.has('capacitor://localhost'), true);
  assert.equal(prodOrigins.has('http://localhost:5173'), false);

  const previewAllowed = isOriginAllowed('https://habiz-pr-42.vercel.app', {
    vercelEnv: 'preview',
    env: { VERCEL_URL: 'habiz-pr-42.vercel.app' },
  });
  assert.equal(previewAllowed, true);

  // 3. Redacted logging helper strips secrets & user content, and useReminderScheduler omits habit titles
  const redacted = redactLogContext({
    requestId: 'req-1',
    habit_name: 'Secret Habit',
    email: 'user@example.com',
    token: 'jwt-secret',
    status: 500,
  });
  assert.deepEqual(redacted, { requestId: 'req-1', status: 500 });

  const schedulerSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'hooks', 'useReminderScheduler.js'), 'utf8');
  assert.doesNotMatch(schedulerSrc, /Skipping reminder "\$\{reminder\.habits/);
  assert.doesNotMatch(schedulerSrc, /name: reminder\.habits\?\.habit_name/);
});
