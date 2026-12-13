import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler from '../api/_routes/dashboard.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import seasonsHandler from '../api/_routes/seasons.js';
import { calculateXP } from '../src/hooks/useGamification.js';
import { computeHabitProgressSummary } from '../src/lib/habitProgress.js';
import { calculateMonthlyAnalytics, getCellStatus } from '../src/lib/calendarLogic.js';
import * as habitEligibility from '../src/lib/habitEligibility.js';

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
    let updatePayload = null;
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
      const rows = state[table] || [];
      if (updatePayload) {
        const updated = [];
        for (const r of rows) {
          if (matches(r)) {
            Object.assign(r, updatePayload);
            updated.push({ ...r });
          }
        }
        return { data: wantSingle || wantMaybeSingle ? (updated[0] || null) : updated, error: null };
      }

      let result = rows.filter(matches).map((r) => ({ ...r }));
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
      update(payload) { updatePayload = payload; return chain; },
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

test('F19: shared habitEligibility enforces inclusive [created_at, archived_at] window and caps percentages at 100', () => {
  assert.equal(typeof habitEligibility.isHabitEligibleOnDate, 'function');
  assert.equal(typeof habitEligibility.computeDayHabitStats, 'function');

  const archivedToday = {
    id: 'h4',
    status: 'active',
    created_at: '2026-12-01T08:00:00.000Z',
    archived_at: '2026-12-06T12:00:00.000Z',
  };

  assert.equal(habitEligibility.isHabitEligibleOnDate(archivedToday, '2026-11-30', { timeZone: 'UTC' }), false);
  assert.equal(habitEligibility.isHabitEligibleOnDate(archivedToday, '2026-12-01', { timeZone: 'UTC' }), true);
  assert.equal(habitEligibility.isHabitEligibleOnDate(archivedToday, '2026-12-05', { timeZone: 'UTC' }), true);
  assert.equal(habitEligibility.isHabitEligibleOnDate(archivedToday, '2026-12-06', { timeZone: 'UTC' }), false);
  assert.equal(habitEligibility.isHabitEligibleOnDate(archivedToday, '2026-12-07', { timeZone: 'UTC' }), false);

  // Ineligible post-archive completion rows must NOT inflate completed above eligible possible
  const live = { id: 'h1', status: 'active', created_at: '2026-12-01T00:00:00.000Z', archived_at: null };
  const oldDeleted = { id: 'h2', status: 'active', created_at: '2026-12-01T00:00:00.000Z', archived_at: '2026-12-05T10:00:00.000Z' };
  const stats = habitEligibility.computeDayHabitStats(
    [live, oldDeleted],
    [
      { habit_id: 'h1', completion_date: '2026-12-06', status: true },
      { habit_id: 'h2', completion_date: '2026-12-06', status: true },
    ],
    '2026-12-06',
    { timeZone: 'UTC' }
  );
  assert.equal(stats.possible, 1);
  assert.equal(stats.completed, 1);
  assert.equal(stats.percent, 100);
});

test('F19 required same-day + next-day test: 3 live + 1 deleted today (only live done counts on delete day, earlier history/streak/XP preserved across rollover)', async (t) => {
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T06:00:00.000Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T06:00:00.000Z', archived_at: null },
    { id: 'h3', user_id: 'u1', habit_name: 'Meditate', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T06:00:00.000Z', archived_at: null },
    { id: 'h4', user_id: 'u1', habit_name: 'Journal', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T06:00:00.000Z', archived_at: '2026-12-06T12:00:00.000Z' },
  ];

  // Yesterday (Dec 5): ONLY h4 (deleted Dec 6) was completed so streak on Dec 6 depends on deleted habit's history
  // Today (Dec 6): h1 (live) + h4 (deleted today) completed -> h4 contributes neither tick nor slot on Dec 6 (= 1 of 3)
  const tracking = [
    { id: 't0', user_id: 'u1', habit_id: 'h4', completion_date: '2026-12-05', status: true },
    { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-06', status: true },
    { id: 't2', user_id: 'u1', habit_id: 'h4', completion_date: '2026-12-06', status: true },
  ];

  const state = {
    habits,
    habit_tracking: tracking,
    goals: [],
    seasons: [{
      id: 's1',
      user_id: 'u1',
      name: 'Dec Focus',
      start_date: '2026-12-01',
      end_date: '2026-12-10',
      status: 'active',
    }],
    season_habits: habits.map((h) => ({ season_id: 's1', habit_id: h.id, user_id: 'u1', habits: h })),
  };

  createDbMock(t, state, 'u1', 'UTC');

  let xpSameDay = 0;

  // --- DAY 1: 2026-12-06 (same day h4 was deleted) ---
  await withMockedClock('2026-12-06T16:00:00.000Z', async () => {
    // 1. Dashboard API (feeds weekly tile, XP, streak, stats)
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    assert.equal(dashRes.body.completedToday, 1, 'Dashboard API completedToday excludes deleted-today habit completion');
    assert.equal(dashRes.body.totalHabits, 3, 'Dashboard API totalHabits excludes habit deleted today');
    assert.equal(dashRes.body.completionPercentage, 33);
    assert.equal(dashRes.body.currentStreak, 2, 'Streak preserves deleted habit tick from Dec 5 + live h1 on Dec 6');
    const dec6Week = dashRes.body.weeklyData.find((d) => d.date === '2026-12-06');
    assert.deepEqual(dec6Week, { date: '2026-12-06', completed: 1, total: 3 });
    xpSameDay = calculateXP(dashRes.body);
    assert.ok(xpSameDay >= 20, 'XP must count Dec 5 deleted-habit completion + Dec 6 live completion');

    // 2. Dashboard tile & ring client helper
    const dashUiToday = habitEligibility.computeDayHabitStats(habits, tracking, '2026-12-06', { timeZone: 'UTC', todayYMD: '2026-12-06' });
    assert.equal(dashUiToday.completed, 1);
    assert.equal(dashUiToday.possible, 3);
    assert.equal(dashUiToday.percent, 33);

    // 3. Habits page banner (only 3 live active cards, 1/3 completed)
    const habitsBanner = computeHabitProgressSummary(habits, tracking, { today: '2026-12-06', timeZone: 'UTC' });
    assert.equal(habitsBanner.activeHabits.length, 3, 'Live active list excludes archived habit');
    assert.equal(habitsBanner.completedCount, 1);
    assert.equal(habitsBanner.possibleCount, 3);
    assert.equal(habitsBanner.percent, 33);

    // 4. Calendar day + Monthly analytics agree on 1/3 for Dec 6 and preserve 1/4 for Dec 5
    const calMonth = calculateMonthlyAnalytics(habits, tracking, 2026, 11, '2026-12-06', { timeZone: 'UTC' });
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].completed, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].scheduled, 3);
    assert.equal(calMonth.dailySummaryMap['2026-12-06'].rate, 33);
    assert.equal(calMonth.dailySummaryMap['2026-12-05'].completed, 1);
    assert.equal(calMonth.dailySummaryMap['2026-12-05'].scheduled, 4);

    const untickedArchiveDayHabit = { ...habits[3], archived_at: '2026-12-06T12:00:00.000Z' };
    const prevDayCell = getCellStatus(untickedArchiveDayHabit, '2026-12-05', null, '2026-12-06', { timeZone: 'UTC' });
    assert.notEqual(prevDayCell.type, 'ARCHIVED', 'Habit remains eligible on days before archive date');
    assert.equal(prevDayCell.scheduled, true);
    const sameDayCell = getCellStatus(untickedArchiveDayHabit, '2026-12-06', null, '2026-12-06', { timeZone: 'UTC' });
    assert.equal(sameDayCell.type, 'ARCHIVED', 'Archive date excludes habit cleanly on calendar');

    // 5. Reports weekly & monthly
    for (const type of ['weekly', 'monthly']) {
      const repRes = createMockRes();
      await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type } }, repRes);
      assert.equal(repRes.statusCode, 200);
      const dec6Rep = repRes.body.dailyBreakdown.find((d) => d.date === '2026-12-06');
      assert.equal(dec6Rep.completed, 1, `Reports ${type} completed today must be 1`);
      assert.equal(dec6Rep.possible, 3, `Reports ${type} possible today excludes habit deleted today`);
      assert.equal(dec6Rep.rate, 33, `Reports ${type} rate today must be 33%`);
    }

    // 6. Heatmap API + Heatmap tooltip helper
    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.equal(heatRes.body.totalHabits, 3);
    assert.deepEqual(heatRes.body.data['2026-12-06'], { completed: 1, total: 3 });
    assert.deepEqual(heatRes.body.data['2026-12-05'], { completed: 1, total: 4 });
    const tooltip = habitEligibility.computeHeatmapCellStats(heatRes.body.data['2026-12-06'], heatRes.body.totalHabits);
    assert.deepEqual(tooltip, { completed: 1, total: 3, pct: 33 });

    // Confirm Dashboard.jsx, Habits.jsx, and HabitHeatmap.jsx use the shared logic
    const dashCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
    const habitsCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Habits.jsx'), 'utf8');
    const heatmapUiCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'HabitHeatmap.jsx'), 'utf8');
    assert.ok(dashCode.includes('/api/habits?includeArchived=true'));
    assert.ok(habitsCode.includes('/api/habits?includeArchived=true'));
    assert.ok(heatmapUiCode.includes('computeHeatmapCellStats'));
  });

  // --- DAY 2: 2026-12-07 (day after h4 deletion) ---
  await withMockedClock('2026-12-07T10:00:00.000Z', async () => {
    const dashNext = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, dashNext);
    assert.equal(dashNext.statusCode, 200);
    assert.equal(dashNext.body.totalHabits, 3, 'Next day keeps deleted habit out of possible');
    assert.equal(dashNext.body.completedToday, 0);
    assert.equal(dashNext.body.currentStreak, 2, 'Streak from Dec 5-6 stays intact on morning of Dec 7');
    assert.equal(calculateXP(dashNext.body), xpSameDay, 'XP preserves deleted habit ticks across date rollover');
    assert.deepEqual(
      dashNext.body.weeklyData.find((d) => d.date === '2026-12-06'),
      { date: '2026-12-06', completed: 1, total: 3 },
      'Dec 6 stays 1/3 after date rollover (historical display never mutates)'
    );
    assert.deepEqual(
      dashNext.body.weeklyData.find((d) => d.date === '2026-12-05'),
      { date: '2026-12-05', completed: 1, total: 4 },
      'Dec 5 keeps 1/4 history'
    );
    assert.deepEqual(
      dashNext.body.weeklyData.find((d) => d.date === '2026-12-07'),
      { date: '2026-12-07', completed: 0, total: 3 },
      'Dec 7 possible stays 3'
    );

    const habitsNext = computeHabitProgressSummary(habits, tracking, { today: '2026-12-07', timeZone: 'UTC' });
    assert.equal(habitsNext.possibleCount, 3);

    const calNext = calculateMonthlyAnalytics(habits, tracking, 2026, 11, '2026-12-07', { timeZone: 'UTC' });
    assert.equal(calNext.dailySummaryMap['2026-12-05'].completed, 1);
    assert.equal(calNext.dailySummaryMap['2026-12-05'].scheduled, 4);
    assert.equal(calNext.dailySummaryMap['2026-12-06'].completed, 1);
    assert.equal(calNext.dailySummaryMap['2026-12-06'].scheduled, 3);
    assert.equal(calNext.dailySummaryMap['2026-12-07'].scheduled, 3);

    const repNext = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'weekly' } }, repNext);
    assert.equal(repNext.statusCode, 200);
    const dec6RepNext = repNext.body.dailyBreakdown.find((d) => d.date === '2026-12-06');
    const dec7RepNext = repNext.body.dailyBreakdown.find((d) => d.date === '2026-12-07');
    assert.equal(dec6RepNext.completed, 1);
    assert.equal(dec6RepNext.possible, 3);
    assert.equal(dec7RepNext.possible, 3);

    const heatNext = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatNext);
    assert.equal(heatNext.statusCode, 200);
    assert.equal(heatNext.body.totalHabits, 3);
    assert.deepEqual(heatNext.body.data['2026-12-06'], { completed: 1, total: 3 });
    assert.deepEqual(heatNext.body.data['2026-12-05'], { completed: 1, total: 4 });
    assert.deepEqual(
      habitEligibility.computeHeatmapCellStats(heatNext.body.data['2026-12-05'], heatNext.body.totalHabits),
      { completed: 1, total: 4, pct: 25 }
    );

    // Season review counts h4 on Dec 1..Dec 5 (5 days, excluding Dec 6 archive day)
    const seasonRes = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's1' },
    }, seasonRes);
    assert.equal(seasonRes.statusCode, 200);
    const h4Stat = seasonRes.body.habitStats.find((s) => s.id === 'h4');
    assert.equal(h4Stat.completions, 1);
    assert.equal(h4Stat.expectedDays, 5, 'Archived Dec 6 habit has 5 eligible days Dec 1..Dec 5');
  });
});
