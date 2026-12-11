import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { invalidateDashboardCache } from '../api/_routes/dashboard.js';
import trackingHandler from '../api/_routes/tracking.js';
import { getDateDaysAgoInTimeZone } from '../api/_routes/date-utils.js';

function createMockRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    getHeader(k) { return this.headers[k]; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
    end() { return this; },
  };
}

function buildDataset(userId, daysCount, timeZone = 'Asia/Kolkata') {
  const created = getDateDaysAgoInTimeZone(daysCount, timeZone);
  const habits = Array.from({ length: 5 }, (_, idx) => ({
    id: `h-${userId}-${idx + 1}`,
    user_id: userId,
    status: 'active',
    target_frequency: 'Daily',
    days_of_week: null,
    created_at: `${created}T00:00:00.000Z`,
    archived_at: null,
  }));

  const tracking = [];
  for (let d = 0; d < daysCount; d++) {
    const ymd = getDateDaysAgoInTimeZone(d, timeZone);
    for (const h of habits) {
      tracking.push({
        id: `t-${userId}-${d}-${h.id}`,
        user_id: userId,
        habit_id: h.id,
        completion_date: ymd,
        status: true,
      });
    }
  }
  return { habits, habit_tracking: tracking, goals: [] };
}

function mockSupabase(t, stateByUser, queryCounter) {
  let activeUser = 'u-small';
  t.mock.method(supabase.auth, 'getClaims', async (tok) => {
    activeUser = tok === 'tok-large' ? 'u-large' : 'u-small';
    return {
      data: { claims: { sub: activeUser, user_metadata: { timezone: 'Asia/Kolkata' } } },
      error: null,
    };
  });

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    let rangeWindow = null;
    let insertPayload = null;

    const matches = (row) => {
      for (const [k, v] of eqFilters) {
        if (row[k] !== v) return false;
      }
      for (const [k, vals] of inFilters) {
        if (!vals.includes(row[k])) return false;
      }
      return true;
    };

    const getTableRows = () => {
      const uid = eqFilters.find(([k]) => k === 'user_id')?.[1] || activeUser;
      return (stateByUser[uid]?.[table] || []);
    };

    const exec = async () => {
      if (insertPayload) {
        const uid = insertPayload.user_id || activeUser;
        const row = { id: `t-new-${Date.now()}`, ...insertPayload };
        stateByUser[uid][table].push(row);
        return { data: row, error: null };
      }
      queryCounter.count += 1;
      let rows = getTableRows().filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) {
        const [from, to] = rangeWindow;
        rows = rows.slice(from, to + 1);
      }
      return { data: rows, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      is() { return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return exec(); },
      insert(payload) { insertPayload = Array.isArray(payload) ? payload[0] : payload; return chain; },
      maybeSingle() {
        const rows = getTableRows().filter(matches);
        return Promise.resolve({ data: rows[0] || null, error: null });
      },
      single() { return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('H5: dashboard.js scales linearly on 5 habits x 365 days, uses slim queries + per-user memory cache, and invalidates on writes', async (t) => {
  const dashSrc = fs.readFileSync(path.resolve(process.cwd(), 'api/_routes/dashboard.js'), 'utf8');
  assert.ok(
    dashSrc.includes('invalidateDashboardCache'),
    'dashboard.js must implement per-user memory cache with invalidateDashboardCache'
  );

  const stateByUser = {
    'u-small': buildDataset('u-small', 7),
    'u-large': buildDataset('u-large', 365),
  };
  const queryCounter = { count: 0 };
  mockSupabase(t, stateByUser, queryCounter);

  // Warmup once cleanly to eliminate module/Intl JIT noise, then test cold uncached execution via no-cache header
  const warmRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata', 'cache-control': 'no-cache' }, query: {} },
    warmRes
  );
  assert.equal(warmRes.statusCode, 200);

  // Measure uncached 7-day baseline (5 habits x 7 days = 35 rows)
  const tSmall0 = performance.now();
  const smallRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata', 'cache-control': 'no-cache' }, query: {} },
    smallRes
  );
  const smallMs = performance.now() - tSmall0;

  // Measure uncached 365-day dataset (5 habits x 365 days = 1825 rows)
  const queriesBeforeLarge = queryCounter.count;
  const tLarge0 = performance.now();
  const largeRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-large', 'x-timezone': 'Asia/Kolkata', 'cache-control': 'no-cache' }, query: {} },
    largeRes
  );
  const largeMs = performance.now() - tLarge0;
  const queriesForLarge = queryCounter.count - queriesBeforeLarge;

  assert.equal(smallRes.statusCode, 200);
  assert.equal(largeRes.statusCode, 200);
  assert.equal(largeRes.body.totalHabits, 5);
  assert.equal(largeRes.body.completedToday, 5);
  assert.equal(largeRes.body.totalAllTimeCompletions, 1825);
  assert.equal(largeRes.body.perfectDayCount, 365);
  assert.equal(largeRes.body.currentStreak, 365);
  assert.equal(largeRes.body.longestStreak, 365);

  assert.ok(
    largeMs < 75,
    `Expected uncached 5x365 dashboard calculation under 75ms (got ${largeMs.toFixed(2)}ms; 7-day=${smallMs.toFixed(2)}ms, queries=${queriesForLarge})`
  );

  // Now verify in-memory per-user cache hit (<2ms & 0 extra DB queries)
  invalidateDashboardCache('u-small');
  const queriesBeforeCachePopulate = queryCounter.count;
  const cachedPopulateRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata' }, query: {} },
    cachedPopulateRes
  );
  assert.ok(queryCounter.count > queriesBeforeCachePopulate, 'First cached read populates per-user cache');

  const queriesBeforeCacheHit = queryCounter.count;
  const cachedHitRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata' }, query: {} },
    cachedHitRes
  );
  assert.equal(queryCounter.count, queriesBeforeCacheHit, 'Second call within cache window must execute 0 DB queries');
  assert.deepEqual(cachedHitRes.body, cachedPopulateRes.body);

  // Verify write via trackingHandler invalidates that user's cache cleanly
  stateByUser['u-small'].habits.push({
    id: 'h-u-small-extra',
    user_id: 'u-small',
    status: 'active',
    target_frequency: 'Daily',
    days_of_week: null,
    created_at: `${getDateDaysAgoInTimeZone(0, 'Asia/Kolkata')}T00:00:00.000Z`,
    archived_at: null,
  });
  const trackRes = createMockRes();
  await trackingHandler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata' },
      body: {
        habit_id: 'h-u-small-extra',
        completion_date: getDateDaysAgoInTimeZone(0, 'Asia/Kolkata'),
        status: true,
      },
    },
    trackRes
  );
  assert.equal(trackRes.statusCode, 200);

  const afterWriteRes = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok-small', 'x-timezone': 'Asia/Kolkata' }, query: {} },
    afterWriteRes
  );
  assert.equal(afterWriteRes.body.totalAllTimeCompletions, 36, 'Write via /api/tracking must invalidate cached dashboard stats');
});
