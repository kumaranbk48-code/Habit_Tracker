import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { invalidateDashboardCache } from '../api/_routes/dashboard.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import { calculateXP } from '../src/hooks/useGamification.js';
import { calculateMonthlyAnalytics, getCellStatus } from '../src/lib/calendarLogic.js';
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

function createDbMock(t, state, userId = 'u1', timeZone = 'Asia/Kolkata') {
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

test('Audit Item 1 (Repro): same-day archived habits contribute neither ticks nor slots, never trigger false Perfect Day, and stay invariant across reload and date rollover', async (t) => {
  // Mirror production audit repro: 3 due active habits (1 completed) + 2 habits ticked today then deleted today
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-12-10T06:00:00.000Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-12-10T06:00:00.000Z', archived_at: null },
    { id: 'h3', user_id: 'u1', habit_name: 'Meditate', status: 'active', target_frequency: 'Daily', created_at: '2026-12-10T06:00:00.000Z', archived_at: null },
    // Archived today (2026-12-13 01:30 IST = 2026-12-12T20:00:00.000Z)
    { id: 'h4', user_id: 'u1', habit_name: 'Temp 1', status: 'active', target_frequency: 'Daily', created_at: '2026-12-10T06:00:00.000Z', archived_at: '2026-12-12T20:00:00.000Z' },
    { id: 'h5', user_id: 'u1', habit_name: 'Temp 2', status: 'active', target_frequency: 'Daily', created_at: '2026-12-10T06:00:00.000Z', archived_at: '2026-12-13T08:00:00.000Z' },
  ];

  // Historical valid ticks on Dec 12 for h1..h4 (keeps earlier history), plus Dec 13 ticks on h1, h4, h5
  const habit_tracking = [
    { id: 't-12-1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-12', status: true },
    { id: 't-12-4', user_id: 'u1', habit_id: 'h4', completion_date: '2026-12-12', status: true },
    { id: 't-13-1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-13', status: true },
    { id: 't-13-4', user_id: 'u1', habit_id: 'h4', completion_date: '2026-12-13', status: true },
    { id: 't-13-5', user_id: 'u1', habit_id: 'h5', completion_date: '2026-12-13', status: true },
  ];

  // Direct shared helper check BEFORE any UI numerical cap
  const directToday = computeDayHabitStats(habits, habit_tracking, '2026-12-13', {
    timeZone: 'Asia/Kolkata',
    todayYMD: '2026-12-13',
  });
  assert.equal(directToday.possible, 3, 'Only 3 active eligible habits today');
  assert.equal(directToday.completed, 1, 'Archived-today ticks must NOT inflate completed count (1, not 3)');
  assert.equal(directToday.eligibleCompleted, 1);
  assert.equal(directToday.percent, 33);
  assert.equal(directToday.isPerfectDay, false, 'Must NOT show Perfect Day when only 1 of 3 active habits is done');

  // Adding a 4th active habit gives 1/4, not 3/4
  const fourActiveHabits = [
    ...habits,
    { id: 'h6', user_id: 'u1', habit_name: 'Journal', status: 'active', target_frequency: 'Daily', created_at: '2026-12-13T09:00:00.000Z', archived_at: null },
  ];
  const withFourth = computeDayHabitStats(fourActiveHabits, habit_tracking, '2026-12-13', {
    timeZone: 'Asia/Kolkata',
    todayYMD: '2026-12-13',
  });
  assert.equal(withFourth.possible, 4);
  assert.equal(withFourth.completed, 1, 'Adding 1 uncompleted active habit gives 1/4, never 3/4');

  const state = { habits, habit_tracking, goals: [], goal_milestones: [] };
  createDbMock(t, state, 'u1', 'Asia/Kolkata');

  let dec12XpFromOlderHistory = 0;

  // Same-day API & UI helpers on 2026-12-13 (IST)
  await withMockedClock('2026-12-13T10:00:00.000Z', async () => {
    invalidateDashboardCache('u1');
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata', 'cache-control': 'no-cache' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.totalHabits, 3);
    assert.equal(dashRes.body.completedToday, 1);
    assert.equal(dashRes.body.completionPercentage, 33);
    assert.equal(dashRes.body.currentStreak, 2, 'Dec 12 + Dec 13 (from live h1) = 2');
    // totalAllTimeCompletions excludes Dec 13 rows for archived-today h4/h5, keeping Dec 12 h1+h4 and Dec 13 h1 (=3)
    assert.equal(dashRes.body.totalAllTimeCompletions, 3);
    dec12XpFromOlderHistory = calculateXP(dashRes.body);
    assert.equal(dec12XpFromOlderHistory, 34);

    const habitsBanner = computeHabitProgressSummary(habits, habit_tracking, { today: '2026-12-13', timeZone: 'Asia/Kolkata' });
    assert.equal(habitsBanner.possibleCount, 3);
    assert.equal(habitsBanner.completedCount, 1);
    assert.equal(habitsBanner.percent, 33);

    const calMonth = calculateMonthlyAnalytics(habits, habit_tracking, 2026, 11, '2026-12-13', { timeZone: 'Asia/Kolkata' });
    assert.equal(calMonth.dailySummaryMap['2026-12-13'].completed, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-13'].scheduled, 3);
    assert.equal(calMonth.dailySummaryMap['2026-12-12'].completed, 2);
    assert.equal(calMonth.dailySummaryMap['2026-12-12'].scheduled, 5);

    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.deepEqual(heatRes.body.data['2026-12-13'], { completed: 1, total: 3 });
    assert.deepEqual(heatRes.body.data['2026-12-12'], { completed: 2, total: 5 });

    const repRes = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' }, query: { type: 'monthly' } }, repRes);
    assert.equal(repRes.statusCode, 200);
    const dec13Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-13');
    const dec12Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-12');
    assert.equal(dec13Rep.completed, 1);
    assert.equal(dec13Rep.possible, 3);
    assert.equal(dec12Rep.completed, 2);
    assert.equal(dec12Rep.possible, 5);
  });

  // Rollover check on 2026-12-14: Dec 13 MUST NOT flip from 1/3 to 3/5 after midnight rollover!
  await withMockedClock('2026-12-14T10:00:00.000Z', async () => {
    invalidateDashboardCache('u1');
    const dashNext = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata', 'cache-control': 'no-cache' }, query: {} }, dashNext);
    assert.equal(dashNext.statusCode, 200);
    assert.deepEqual(
      dashNext.body.weeklyData.find((d) => d.date === '2026-12-13'),
      { date: '2026-12-13', completed: 1, total: 3 },
      'Date rollover must NOT alter 2026-12-13 completed or possible counts'
    );
    assert.deepEqual(
      dashNext.body.weeklyData.find((d) => d.date === '2026-12-12'),
      { date: '2026-12-12', completed: 2, total: 5 },
      'Earlier history (2026-12-12) stays preserved after rollover'
    );
    assert.equal(calculateXP(dashNext.body), dec12XpFromOlderHistory, 'XP stays stable across date rollover');

    const repNext = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' }, query: { type: 'weekly' } }, repNext);
    assert.equal(repNext.statusCode, 200);
    const dec13RepAfter = repNext.body.dailyBreakdown.find((d) => d.date === '2026-12-13');
    assert.equal(dec13RepAfter.completed, 1);
    assert.equal(dec13RepAfter.possible, 3);
  });
});

test('Audit Item 1 edge cases: mixed rows, all habits archived, no due habits, and previously archived habit with valid older completions', () => {
  const habits = [
    { id: 'h-live', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-paused', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-weekly-mon', status: 'active', target_frequency: 'Weekly', days_of_week: ['Mon'], created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-prev-arch', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: '2026-12-05T12:00:00Z' },
  ];

  // Sunday 2026-12-06: eligible = h-live only (h-paused paused, h-weekly-mon Mon only, h-prev-arch archived Dec 5)
  const mixedLogs = [
    { habit_id: 'h-live', completion_date: '2026-12-06', status: true },
    { habit_id: 'h-paused', completion_date: '2026-12-06', status: true },
    { habit_id: 'h-weekly-mon', completion_date: '2026-12-06', status: true },
    { habit_id: 'h-prev-arch', completion_date: '2026-12-06', status: true },
    { habit_id: null, completion_date: '2026-12-06', status: true },
    // Valid older completions for previously archived habit
    { habit_id: 'h-prev-arch', completion_date: '2026-12-04', status: true },
    { habit_id: 'h-live', completion_date: '2026-12-04', status: true },
  ];

  const sundayStats = computeDayHabitStats(habits, mixedLogs, '2026-12-06', { timeZone: 'UTC', todayYMD: '2026-12-06' });
  assert.equal(sundayStats.possible, 1);
  assert.equal(sundayStats.completed, 1);
  assert.equal(sundayStats.percent, 100);
  assert.equal(sundayStats.isPerfectDay, true);

  // Older day Dec 4 (< Dec 5): previously archived habit h-prev-arch keeps valid older slot + completion
  // (h-live + h-paused [past day includes paused] + h-prev-arch = 3 possible; h-live + h-prev-arch = 2 completed)
  const dec4Stats = computeDayHabitStats(habits, mixedLogs, '2026-12-04', { timeZone: 'UTC', todayYMD: '2026-12-06' });
  assert.equal(dec4Stats.possible, 3);
  assert.equal(dec4Stats.completed, 2);
  assert.equal(dec4Stats.eligibleHabitIds ? true : dec4Stats.eligibleHabits.some((h) => h.id === 'h-prev-arch'), true);
  assert.equal(dec4Stats.percent, 67);

  // Archive day itself (Dec 5) contributes neither tick nor slot for h-prev-arch
  const dec5Stats = computeDayHabitStats(habits, [
    { habit_id: 'h-live', completion_date: '2026-12-05', status: true },
    { habit_id: 'h-prev-arch', completion_date: '2026-12-05', status: true },
  ], '2026-12-05', { timeZone: 'UTC', todayYMD: '2026-12-06' });
  assert.equal(dec5Stats.eligibleHabits.some((h) => h.id === 'h-prev-arch'), false);
  assert.equal(dec5Stats.completedHabitIds.has('h-prev-arch'), false);

  // All habits archived on today
  const allArchived = [
    { id: 'a1', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: '2026-12-06T09:00:00Z' },
    { id: 'a2', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: '2026-12-04T09:00:00Z' },
  ];
  const allArchLogs = [
    { habit_id: 'a1', completion_date: '2026-12-06', status: true },
    { habit_id: 'a2', completion_date: '2026-12-06', status: true },
  ];
  const zeroToday = computeDayHabitStats(allArchived, allArchLogs, '2026-12-06', { timeZone: 'UTC', todayYMD: '2026-12-06' });
  assert.equal(zeroToday.possible, 0);
  assert.equal(zeroToday.completed, 0);
  assert.equal(zeroToday.percent, 0);
  assert.equal(zeroToday.isPerfectDay, false);

  // No due habits today (only paused + off-schedule weekly)
  const noDueToday = computeDayHabitStats(
    [
      { id: 'p1', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z' },
      { id: 'w1', status: 'active', target_frequency: 'Weekly', days_of_week: ['Mon'], created_at: '2026-12-01T00:00:00Z' },
    ],
    [{ habit_id: 'p1', completion_date: '2026-12-06', status: true }],
    '2026-12-06',
    { timeZone: 'UTC', todayYMD: '2026-12-06' }
  );
  assert.equal(noDueToday.possible, 0);
  assert.equal(noDueToday.completed, 0);
  assert.equal(noDueToday.percent, 0);
  assert.equal(noDueToday.isPerfectDay, false);

  // Calendar getCellStatus also treats archive date as excluded consistently
  assert.equal(getCellStatus(allArchived[0], '2026-12-06', { status: true }, '2026-12-06').type, 'ARCHIVED');
});
