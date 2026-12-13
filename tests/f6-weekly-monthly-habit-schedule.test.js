import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { computePerfectDayCount } from '../api/_routes/dashboard.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import { computeHabitProgressSummary } from '../src/lib/habitProgress.js';
import { calculateMonthlyAnalytics, isHabitScheduledOnDate as calIsHabitScheduledOnDate } from '../src/lib/calendarLogic.js';
import * as habitEligibility from '../src/lib/habitEligibility.js';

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

test('F6: shared matchesHabitScheduleOnDate enforces Daily, Weekly (chosen weekday / Mon default), and Monthly (chosen day / 1st default)', () => {
  assert.equal(typeof habitEligibility.matchesHabitScheduleOnDate, 'function');
  assert.equal(calIsHabitScheduledOnDate, habitEligibility.isHabitScheduledOnDate);

  const weeklyDefaultMon = { id: 'w1', target_frequency: 'Weekly', created_at: '2026-12-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklyDefaultMon, '2026-12-06'), false, 'Sunday not due');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklyDefaultMon, '2026-12-07'), true, 'Monday due');

  const weeklyWed = { id: 'w2', target_frequency: 'Weekly', days_of_week: ['Wed'], created_at: '2026-12-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklyWed, '2026-12-07'), false, 'Monday not due for Wed habit');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklyWed, '2026-12-09'), true, 'Wednesday due for Wed habit');

  const monthlyDefault1st = { id: 'm1', target_frequency: 'Monthly', created_at: '2026-12-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthlyDefault1st, '2026-12-01'), true, '1st of month due');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthlyDefault1st, '2026-12-06'), false, '6th of month not due');

  const monthly15 = { id: 'm2', target_frequency: 'Monthly', day_of_month: 15, created_at: '2026-12-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly15, '2026-12-01'), false);
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly15, '2026-12-15'), true);
});

test('F6: Dashboard, Habits, Reports, Heatmap, and Calendar share weekly/monthly due rules and perfect day ignores habits not due', async (t) => {
  // Dec 1 2026 = Tue (Daily + Monthly due -> 2), Dec 6 2026 = Sun (Daily only -> 1), Dec 7 2026 = Mon (Daily + Weekly -> 2)
  const habits = [
    { id: 'h-daily', user_id: 'u1', habit_name: 'Water', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-weekly', user_id: 'u1', habit_name: 'Review', status: 'active', target_frequency: 'Weekly', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-monthly', user_id: 'u1', habit_name: 'Budget', status: 'active', target_frequency: 'Monthly', created_at: '2026-12-01T00:00:00Z', archived_at: null },
  ];
  const tracking = [
    // Dec 6 (Sunday): Daily done (only Daily is due -> 1/1 = 100%, perfect day!)
    { id: 't1', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-06', status: true },
    // Dec 7 (Monday): Daily done, Weekly not done (Weekly IS due Monday -> 1/2 = 50%, NOT perfect)
    { id: 't2', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-07', status: true },
  ];

  const state = {
    habits,
    habit_tracking: tracking,
    goals: [],
  };
  createDbMock(t, state, 'u1', 'UTC');

  // Day 1: Sunday Dec 6 -> only Daily is due (1/1 = 100%, perfect day!)
  await withMockedClock('2026-12-06T12:00:00.000Z', async () => {
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.totalHabits, 1, 'Dashboard totalHabits on Sunday excludes Weekly & Monthly habits not due');
    assert.equal(dashRes.body.completedToday, 1);
    assert.equal(dashRes.body.completionPercentage, 100);
    assert.equal(dashRes.body.perfectDayCount, 1, 'Sunday with all due habits done (1/1) is a perfect day');

    const habitsBanner = computeHabitProgressSummary(habits, tracking, { today: '2026-12-06', timeZone: 'UTC' });
    assert.equal(habitsBanner.possibleCount, 1);
    assert.equal(habitsBanner.completedCount, 1);
    assert.equal(habitsBanner.percent, 100);
    assert.equal(habitsBanner.isPerfectDay, true);

    const calMonth = calculateMonthlyAnalytics(habits, tracking, 2026, 11, '2026-12-06');
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].scheduled, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].rate, 100);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].isAllDone, true);

    const repRes = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'weekly' } }, repRes);
    assert.equal(repRes.statusCode, 200);
    const sunRep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-06');
    assert.equal(sunRep.possible, 1, 'Reports Sunday possible must exclude unscheduled Weekly/Monthly');
    assert.equal(repRes.body.dailyBreakdown.some((d) => d.date > '2026-12-06'), false, 'Reports must never measure future days');

    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.equal(heatRes.body.totalHabits, 1);
    assert.deepEqual(heatRes.body.data['2026-12-06'], { completed: 1, total: 1 });
  });

  // Day 2: Monday Dec 7 -> Daily + Weekly are due (1/2 = 50%, NOT perfect)
  await withMockedClock('2026-12-07T12:00:00.000Z', async () => {
    const dashMon = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, dashMon);
    assert.equal(dashMon.statusCode, 200);
    assert.equal(dashMon.body.totalHabits, 2, 'Monday totalHabits = 2 (Daily + Weekly)');
    assert.equal(dashMon.body.completedToday, 1);
    assert.equal(dashMon.body.completionPercentage, 50);
    assert.equal(dashMon.body.perfectDayCount, 1, 'Only Dec 6 is perfect; Dec 7 (1/2) is not');

    const habitsMon = computeHabitProgressSummary(habits, tracking, { today: '2026-12-07', timeZone: 'UTC' });
    assert.equal(habitsMon.possibleCount, 2);
    assert.equal(habitsMon.percent, 50);
    assert.equal(habitsMon.isPerfectDay, false);

    const heatMon = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatMon);
    assert.equal(heatMon.statusCode, 200);
    assert.equal(heatMon.body.totalHabits, 2);
    assert.deepEqual(heatMon.body.data['2026-12-07'], { completed: 1, total: 2 });

    const repMonRes = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'weekly' } }, repMonRes);
    assert.equal(repMonRes.statusCode, 200);
    const monRep = repMonRes.body.dailyBreakdown.find((d) => d.date === '2026-12-07');
    assert.equal(monRep.possible, 2, 'Reports Monday possible must include Daily + Weekly');
  });

  // Dec 6 perfect day directly via computePerfectDayCount
  assert.equal(computePerfectDayCount(habits, tracking, 'UTC'), 1);
});
