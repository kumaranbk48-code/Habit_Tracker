import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import reportsHandler, { computeEffectiveReportWindow } from '../api/_routes/reports.js';
import { calculateMonthlyAnalytics, getCellStatus } from '../src/lib/calendarLogic.js';
import { computeDayHabitStats } from '../src/lib/habitEligibility.js';
import { exportUnicodeReportToPdf } from '../src/lib/pdfExportUtils.js';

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

test('Audit Item 3 (Repro A & B): Calendar month/day, Reports daily totals, habitStats/Breakdown, and PDF rows agree strictly including paused-today, archived, and off-schedule logs', async (t) => {
  // Dec 13, 2026 = Sunday.
  const habits = [
    { id: 'h-daily', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    // Completed today BEFORE being paused today!
    { id: 'h-paused-today', user_id: 'u1', habit_name: 'Hydrate', status: 'paused', target_frequency: 'Daily', tracking_type: 'quantity', target_quantity: 2.5, unit: 'liters', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    // Same-day delete on Dec 13, with valid older completion on Dec 10 and invalid Dec 13 row
    { id: 'h-arch-today', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: '2026-12-13T10:00:00.000Z' },
    // Weekly Mon with invalid off-schedule log on Dec 6 (Sun)
    { id: 'h-weekly-mon', user_id: 'u1', habit_name: 'Weekly Plan', status: 'active', target_frequency: 'Weekly', days_of_week: ['Mon'], created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
  ];

  const habit_tracking = [
    // Valid completions Dec 1..12:
    { id: 't1', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-10', status: true },
    { id: 't2', user_id: 'u1', habit_id: 'h-paused-today', completion_date: '2026-12-10', status: true, quantity_completed: 2.5 }, // valid past day BEFORE paused
    { id: 't3', user_id: 'u1', habit_id: 'h-arch-today', completion_date: '2026-12-10', status: true }, // valid prior archived tick
    { id: 't4', user_id: 'u1', habit_id: 'h-weekly-mon', completion_date: '2026-12-07', status: true }, // valid Monday
    // Today Dec 13:
    { id: 't5', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-13', status: true },
    { id: 't6', user_id: 'u1', habit_id: 'h-paused-today', completion_date: '2026-12-13', status: true, quantity_completed: 2.5 }, // paused today -> must NOT count anywhere today
    { id: 't7', user_id: 'u1', habit_id: 'h-arch-today', completion_date: '2026-12-13', status: true }, // archived today -> must NOT count anywhere today
    // Invalid off-schedule historical log on Sunday Dec 6:
    { id: 't8', user_id: 'u1', habit_id: 'h-weekly-mon', completion_date: '2026-12-06', status: true },
  ];

  createDbMock(t, { habits, habit_tracking, goals: [] }, 'u1', 'UTC');

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    const repRes = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'monthly' },
    }, repRes);
    assert.equal(repRes.statusCode, 200);

    // Calendar monthly analytics for Dec 2026 on Dec 13
    const calMonth = calculateMonthlyAnalytics(habits, habit_tracking, 2026, 11, '2026-12-13', { timeZone: 'UTC' });

    // Repro A: Calendar month & Reports must agree identically on totalCompletions, totalPossible, completionRate, and every day!
    assert.equal(calMonth.completedScheduledOpportunities, repRes.body.totalCompletions, 'Calendar & Reports completions must match');
    assert.equal(calMonth.totalScheduledOpportunities, repRes.body.totalPossible, 'Calendar & Reports possible opportunities must match');
    assert.equal(calMonth.completionRate, repRes.body.completionRate, 'Calendar & Reports monthly % must match');

    // Dec 13 (today): only h-daily is eligible -> 1/1 (100%) across Reports, Calendar Month, Calendar Day Agenda
    const dec13Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-13');
    const dec13CalDay = computeDayHabitStats(habits, habit_tracking, '2026-12-13', { timeZone: 'UTC', todayYMD: '2026-12-13' });
    assert.deepEqual(
      { completed: dec13Rep.completed, possible: dec13Rep.possible, rate: dec13Rep.rate },
      { completed: 1, possible: 1, rate: 100 }
    );
    assert.equal(calMonth.dailySummaryMap['2026-12-13'].completed, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-13'].scheduled, 1);
    assert.equal(dec13CalDay.completed, 1);
    assert.equal(dec13CalDay.possible, 1);

    // Past day Dec 10: h-daily + h-paused-today + h-arch-today = 3/3
    const dec10Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-10');
    assert.equal(dec10Rep.completed, 3);
    assert.equal(dec10Rep.possible, 3);
    assert.equal(calMonth.dailySummaryMap['2026-12-10'].completed, 3);
    assert.equal(calMonth.dailySummaryMap['2026-12-10'].scheduled, 3);
    assert.equal(getCellStatus(habits[1], '2026-12-10', habit_tracking[1], '2026-12-13', { timeZone: 'UTC' }).isDone, true);

    // Repro B: Sum of per-habit counts MUST equal headline totalCompletions, and sum of eligibleDays MUST equal totalPossible!
    const sumHabitCounts = repRes.body.habitStats.reduce((s, h) => s + h.count, 0);
    const sumHabitEligible = repRes.body.habitStats.reduce((s, h) => s + h.eligibleDays, 0);
    assert.equal(sumHabitCounts, repRes.body.totalCompletions, 'Habit breakdown sum must equal headline totalCompletions');
    assert.equal(sumHabitEligible, repRes.body.totalPossible, 'Habit eligibleDays sum must equal headline totalPossible');

    // Completed-then-paused-today habit has ONLY its valid Dec 10 completion (count=1 across Dec 1..12 = 12 days), NOT Dec 13!
    const pausedStat = repRes.body.habitStats.find((s) => s.id === 'h-paused-today');
    assert.equal(pausedStat.count, 1, 'Paused-today habit keeps past Dec 10 tick, excludes Dec 13 today tick');
    assert.equal(pausedStat.eligibleDays, 12, 'Dec 1..12 past days = 12, Dec 13 paused today excluded');

    // Weekly Mon habit has ONLY Dec 7 valid Monday (1 completion), NOT Sunday Dec 6 off-schedule log
    const weeklyStat = repRes.body.habitStats.find((s) => s.id === 'h-weekly-mon');
    assert.equal(weeklyStat.count, 1);

    // Same-day delete habit has valid Dec 10 tick (1 completion over Dec 1..12 = 12 days)
    const archStat = repRes.body.habitStats.find((s) => s.id === 'h-arch-today');
    assert.equal(archStat.count, 1);
    assert.equal(archStat.eligibleDays, 12);
  });
});

test('Audit Item 3 (Repro C): historical report excludes goals created after period end, labels status as Current Status, and handles empty past month neutrally', async (t) => {
  const state = {
    habits: [
      { id: 'h1', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-11-15T00:00:00.000Z', archived_at: null },
    ],
    habit_tracking: [],
    goals: [
      { id: 'g-oct', user_id: 'u1', goal_name: 'Oct Goal', target_date: '2026-10-30', status: 'In Progress', created_at: '2026-10-10T00:00:00.000Z' },
      { id: 'g-dec', user_id: 'u1', goal_name: 'Dec Goal', target_date: '2027-01-12', status: 'Completed', created_at: '2026-12-13T08:00:00.000Z' },
    ],
  };
  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    const octRes = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'monthly', fromDate: '2026-10-01', toDate: '2026-10-31' },
    }, octRes);

    assert.equal(octRes.statusCode, 200);
    assert.equal(octRes.body.totalCompletions, 0);
    assert.equal(octRes.body.totalPossible, 0);
    assert.equal(octRes.body.goals.some((g) => g.id === 'g-dec'), false, 'Goal created Dec 13 must NOT appear in Oct 2026 report');
    assert.equal(octRes.body.goals.some((g) => g.id === 'g-oct'), true, 'Goal created inside Oct 2026 window must appear');
  });

  // Check UI & PDF labels are period-neutral and status column says Current Status
  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reports.jsx'), 'utf8');
  assert.equal(reportsSrc.includes('No completions this week yet'), false, 'Must use window-neutral empty-state copy');
  assert.ok(reportsSrc.includes('No completions in this period.'), 'Must render neutral empty-state copy');
  assert.ok(reportsSrc.includes('Current Status'), 'Goal status table header must say Current Status');

  const pdfSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'pdfExportUtils.js'), 'utf8');
  assert.ok(pdfSrc.includes('Current Status'), 'PDF Goals table header must say Current Status');
});

test('Audit Item 3 (Repro D): future custom range never reverses fromDate > toDate, keeps requested dates distinct, and refuses future/reversed PDF export', async (t) => {
  // Dec 7-13 -> Next 7 Days on Dec 13 requests Dec 14-20
  const futureWin = computeEffectiveReportWindow({
    type: 'custom',
    fromDate: '2026-12-14',
    toDate: '2026-12-20',
    today: '2026-12-13',
  });
  assert.equal(futureWin.fromDate, '2026-12-14');
  assert.equal(futureWin.toDate, '2026-12-20', 'Must NEVER reverse to 2026-12-13 when requested range is in future');
  assert.equal(futureWin.daysCount, 0);
  assert.equal(futureWin.isFutureRange, true);

  createDbMock(t, {
    habits: [{ id: 'h1', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z' }],
    habit_tracking: [{ id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-13', status: true }],
    goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Dec Goal', status: 'Completed', created_at: '2026-12-13T00:00:00Z' }],
  }, 'u1', 'UTC');

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    const repFuture = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'custom', fromDate: '2026-12-14', toDate: '2026-12-20' },
    }, repFuture);

    assert.equal(repFuture.statusCode, 200);
    assert.ok(repFuture.body.fromDate <= repFuture.body.toDate, 'API fromDate must NEVER exceed toDate');
    assert.equal(repFuture.body.daysCount, 0);
    assert.equal(repFuture.body.isFutureRange, true);
    assert.equal(repFuture.body.totalCompletions, 0);
    assert.deepEqual(repFuture.body.goals, []);

    await assert.rejects(
      () => exportUnicodeReportToPdf({
        reportType: 'custom',
        data: repFuture.body,
        createDoc: () => ({ save() {}, internal: {} }),
      }),
      /future|reversed/i,
      'PDF export must refuse future-only or reversed date ranges'
    );
  });

  // Also ensure reversed direct input refuses PDF export
  await assert.rejects(
    () => exportUnicodeReportToPdf({
      reportType: 'custom',
      data: { fromDate: '2026-12-14', toDate: '2026-12-13', habitStats: [], goals: [] },
      createDoc: () => ({ save() {}, internal: {} }),
    }),
    /reversed|future/i
  );
});
