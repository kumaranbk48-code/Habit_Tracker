import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { computePerfectDayCount } from '../api/_routes/dashboard.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import { computeHabitProgressSummary } from '../src/lib/habitProgress.js';
import { calculateMonthlyAnalytics } from '../src/lib/calendarLogic.js';
import { computeDayHabitStats, computeHeatmapCellStats, isHabitEligibleOnDate } from '../src/lib/habitEligibility.js';

const ROOT = process.cwd();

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

function createDbMock(t, state, userId = 'u1', timeZone = 'UTC') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
    const isFilters = [];
    let wantSingle = false;
    let wantMaybeSingle = false;
    let rangeWindow = null;

    const matches = (row) => {
      for (const [k, v] of eqFilters) {
        if (row[k] !== v) return false;
      }
      for (const [k, vals] of inFilters) {
        if (!vals.includes(row[k])) return false;
      }
      for (const [k, v] of gteFilters) {
        if (String(row[k]) < String(v)) return false;
      }
      for (const [k, v] of lteFilters) {
        if (String(row[k]) > String(v)) return false;
      }
      for (const [k, v] of isFilters) {
        if ((row[k] ?? null) !== v) return false;
      }
      return true;
    };

    const exec = async () => {
      let result = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) {
        result = result.slice(rangeWindow[0], rangeWindow[1] + 1);
      }
      if (wantSingle || wantMaybeSingle) {
        return { data: result[0] || null, error: null };
      }
      return { data: result, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      is(k, v) { isFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };

    return chain;
  });
}

function withMockedClock(isoString, fn) {
  const OrigDate = globalThis.Date;
  const fixedTs = new OrigDate(isoString).getTime();
  class MockDate extends OrigDate {
    constructor(...args) {
      super(...(args.length === 0 ? [fixedTs] : args));
    }
    static now() {
      return fixedTs;
    }
  }
  globalThis.Date = MockDate;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.Date = OrigDate;
    });
}

test('F5: 4 habits with 1 paused and 1 active done gives 1/3 = 33% consistently across Dashboard, Habits, Calendar, Reports, and Heatmap', async (t) => {
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h3', user_id: 'u1', habit_name: 'Write', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h4', user_id: 'u1', habit_name: 'Swim', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
  ];
  const tracking = [
    { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-06', status: true },
  ];

  const state = {
    habits,
    habit_tracking: tracking,
    goals: [],
  };
  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-06T12:00:00.000Z', async () => {
    // 1. Dashboard API (also drives Weekly Completion tile & perfect-day XP)
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.totalHabits, 3, 'Paused habit must be excluded from Dashboard totalHabits');
    assert.equal(dashRes.body.completedToday, 1);
    assert.equal(dashRes.body.completionPercentage, 33);
    assert.deepEqual(dashRes.body.weeklyData.find((d) => d.date === '2026-12-06'), { date: '2026-12-06', completed: 1, total: 3 });

    // 2. Dashboard client helper
    const dashClient = computeDayHabitStats(habits, tracking, '2026-12-06', { timeZone: 'UTC' });
    assert.equal(dashClient.completed, 1);
    assert.equal(dashClient.possible, 3);
    assert.equal(dashClient.percent, 33);

    // 3. Habits page banner
    const habitsSummary = computeHabitProgressSummary(habits, tracking, { today: '2026-12-06', timeZone: 'UTC' });
    assert.equal(habitsSummary.completedCount, 1);
    assert.equal(habitsSummary.possibleCount, 3);
    assert.equal(habitsSummary.percent, 33);

    // 4. Calendar monthly analytics & CalendarPage day agenda filtering
    const calMonth = calculateMonthlyAnalytics(habits, tracking, 2026, 11, '2026-12-06');
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].completed, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].scheduled, 3);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].rate, 33);

    const eligibleOnCalDay = habits.filter((h) => isHabitEligibleOnDate(h, '2026-12-06', { timeZone: 'UTC' }));
    assert.equal(eligibleOnCalDay.length, 3);
    const calPageCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'CalendarPage.jsx'), 'utf8');
    assert.ok(calPageCode.includes('isHabitEligibleOnDate'), 'CalendarPage must exclude paused habits via isHabitEligibleOnDate');

    // 5. Reports weekly & monthly
    for (const type of ['weekly', 'monthly']) {
      const repRes = createMockRes();
      await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type } }, repRes);
      assert.equal(repRes.statusCode, 200);
      const dec6Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-06');
      assert.equal(dec6Rep.completed, 1);
      assert.equal(dec6Rep.possible, 3);
      assert.equal(dec6Rep.rate, 33);
    }

    // 6. Heatmap API + Tooltip
    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.equal(heatRes.body.totalHabits, 3, 'Heatmap totalHabits must exclude paused habits');
    assert.deepEqual(heatRes.body.data['2026-12-06'], { completed: 1, total: 3 });
    assert.deepEqual(computeHeatmapCellStats(heatRes.body.data['2026-12-06'], heatRes.body.totalHabits), { completed: 1, total: 3, pct: 33 });

    // 7. Perfect day ignores paused habit when all 3 active habits are completed
    const perfectTracking = [
      { id: 'p1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-06', status: true },
      { id: 'p2', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-06', status: true },
      { id: 'p3', user_id: 'u1', habit_id: 'h3', completion_date: '2026-12-06', status: true },
    ];
    assert.equal(computePerfectDayCount(habits, perfectTracking, 'UTC'), 1);

    // 8. All-paused case produces 0 possible and 0% without NaN or fallback to paused count
    const allPausedHabits = habits.map((h) => ({ ...h, status: 'paused' }));
    const repPaused = createMockRes();
    state.habits = allPausedHabits;
    state.habit_tracking = [];
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'weekly' } }, repPaused);
    assert.equal(repPaused.statusCode, 200);
    assert.equal(repPaused.body.totalPossible, 0);
    assert.equal(repPaused.body.completionRate, 0);
  });
});
