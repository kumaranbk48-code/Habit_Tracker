import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler from '../api/_routes/dashboard.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import { computeDayHabitStats } from '../src/lib/habitEligibility.js';
import { computeHabitProgressSummary } from '../src/lib/habitProgress.js';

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
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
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
      return true;
    };

    const exec = async () => {
      let result = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) {
        result = result.slice(rangeWindow[0], rangeWindow[1] + 1);
      }
      return { data: result, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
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

test('FIX 3: habit archived today is excluded from today possible count while preserving completions and past archive history', async (t) => {
  const today = '2026-12-12';
  const yesterday = '2026-12-11';
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'H1', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'H2', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    { id: 'h3', user_id: 'u1', habit_name: 'H3', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    { id: 'h4', user_id: 'u1', habit_name: 'H4 Deleted Today', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: '2026-12-12T08:00:00.000Z' },
  ];

  // 1. Ticking the 3 remaining active habits today (h4 unticked and archived today) -> 3/3, 100%, isPerfectDay true
  const logsOther3 = [
    { habit_id: 'h1', completion_date: today, status: true },
    { habit_id: 'h2', completion_date: today, status: true },
    { habit_id: 'h3', completion_date: today, status: true },
  ];
  const statsToday = computeDayHabitStats(habits, logsOther3, today, {
    timeZone: 'UTC',
    todayYMD: today,
  });
  assert.equal(statsToday.possible, 3);
  assert.equal(statsToday.completed, 3);
  assert.equal(statsToday.percent, 100);
  assert.equal(statsToday.isPerfectDay, true);

  const summary = computeHabitProgressSummary(habits, logsOther3, { today, timeZone: 'UTC' });
  assert.equal(summary.possibleCount, 3);
  assert.equal(summary.completedCount, 3);
  assert.equal(summary.isPerfectDay, true);

  // 2. Habit archived yesterday, looked at today -> still excluded
  const habitsArchivedYesterday = [
    ...habits.slice(0, 3),
    { ...habits[3], archived_at: '2026-12-11T08:00:00.000Z' },
  ];
  const statsAfterYesterdayArchive = computeDayHabitStats(habitsArchivedYesterday, logsOther3, today, {
    timeZone: 'UTC',
    todayYMD: today,
  });
  assert.equal(statsAfterYesterdayArchive.possible, 3);

  // 3. Past day before or equal to past archive date -> habit stays possible & counted (F19 preserved)
  const logsPast = [
    { habit_id: 'h1', completion_date: '2026-12-10', status: true },
    { habit_id: 'h4', completion_date: '2026-12-10', status: true },
    { habit_id: 'h1', completion_date: yesterday, status: true },
    { habit_id: 'h4', completion_date: yesterday, status: true },
  ];
  const statsBeforeArchive = computeDayHabitStats(habits, logsPast, '2026-12-10', {
    timeZone: 'UTC',
    todayYMD: today,
  });
  assert.equal(statsBeforeArchive.possible, 4);
  assert.equal(statsBeforeArchive.completed, 2);

  const statsOnPastArchiveDay = computeDayHabitStats(habitsArchivedYesterday, logsPast, yesterday, {
    timeZone: 'UTC',
    todayYMD: today,
  });
  assert.equal(statsOnPastArchiveDay.possible, 3, 'Archive date contributes neither slot nor tick both today and after rollover');
  assert.equal(statsOnPastArchiveDay.completed, 1);

  // 4. Habit archived today was ticked today BEFORE delete -> contributes neither tick nor slot today (possible=3, completed=3)
  const logsWithDeletedTickedToday = [
    ...logsOther3,
    { habit_id: 'h4', completion_date: today, status: true },
  ];
  const statsAll4Ticked = computeDayHabitStats(habits, logsWithDeletedTickedToday, today, {
    timeZone: 'UTC',
    todayYMD: today,
  });
  assert.equal(statsAll4Ticked.possible, 3);
  assert.equal(statsAll4Ticked.completed, 3);
  assert.equal(statsAll4Ticked.percent, 100);
  assert.equal(statsAll4Ticked.isPerfectDay, true);

  // Also verify dashboard, heatmap, and reports APIs ignore the archived-today habit tick cleanly
  const state = {
    habits,
    habit_tracking: [
      { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: today, status: true },
      { id: 't2', user_id: 'u1', habit_id: 'h2', completion_date: today, status: true },
      { id: 't3', user_id: 'u1', habit_id: 'h3', completion_date: today, status: true },
      { id: 't4', user_id: 'u1', habit_id: 'h4', completion_date: today, status: true },
    ],
    goals: [],
  };
  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-12T12:00:00.000Z', async () => {
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC', 'cache-control': 'no-cache' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.totalHabits, 3);
    assert.equal(dashRes.body.completedToday, 3);
    assert.equal(dashRes.body.completionPercentage, 100);
    assert.equal(dashRes.body.perfectDayCount, 1);

    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.equal(heatRes.body.totalHabits, 3);
    assert.deepEqual(heatRes.body.data[today], { completed: 3, total: 3 });

    const repRes = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'weekly' } }, repRes);
    assert.equal(repRes.statusCode, 200);
    const todayRep = repRes.body.dailyBreakdown.find((d) => d.date === today);
    assert.equal(todayRep.possible, 3);
    assert.equal(todayRep.completed, 3);
    assert.equal(todayRep.rate, 100);
  });
});
