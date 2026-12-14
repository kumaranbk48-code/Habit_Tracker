import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import habitsHandler from '../api/_routes/habits.js';
import trackingHandler from '../api/_routes/tracking.js';
import dashboardHandler, { invalidateDashboardCache } from '../api/_routes/dashboard.js';
import reportsHandler from '../api/_routes/reports.js';
import seasonsHandler from '../api/_routes/seasons.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import digestHandler, * as digestModule from '../api/_routes/digest.js';
import { calculateCategoryStreaks, calculateXP } from '../src/hooks/useGamification.js';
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

function createDbMock(t, state, options = {}) {
  const { userId = 'u1', timeZone = 'UTC', missingColumns = new Set() } = options;
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, email: 'u1@example.com', user_metadata: { timezone: timeZone } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, email: 'u1@example.com', user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
    const isFilters = [];
    let selectedCols = '*';
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;
    let rangeWindow = null;

    const checkMissingColumn = (colsStrOrPayload) => {
      if (table !== 'habits' || missingColumns.size === 0) return null;
      if (typeof colsStrOrPayload === 'string' && colsStrOrPayload !== '*') {
        for (const col of missingColumns) {
          if (colsStrOrPayload.includes(col)) {
            return { code: '42703', message: `column habits.${col} does not exist` };
          }
        }
      }
      if (colsStrOrPayload && typeof colsStrOrPayload === 'object') {
        for (const col of missingColumns) {
          if (col in colsStrOrPayload) {
            return { code: 'PGRST204', message: `Could not find the '${col}' column of 'habits' in the schema cache` };
          }
        }
      }
      return null;
    };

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
      const colErr = checkMissingColumn(insertPayload || updatePayload || selectedCols);
      if (colErr) {
        return { data: null, error: colErr };
      }

      const rows = state[table] || (state[table] = []);

      if (insertPayload) {
        const items = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((p, idx) => ({
          id: p.id || `${table}-${rows.length + idx + 1}`,
          ...p,
        }));
        rows.push(...items);
        return {
          data: wantSingle || wantMaybeSingle ? { ...items[0] } : items.map((r) => ({ ...r })),
          error: null,
        };
      }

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
      return { data: result, error: null, count: result.length };
    };

    const chain = {
      select(cols = '*') { selectedCols = cols; return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      is(k, v) { isFilters.push([k, v]); return chain; },
      order() { return chain; },
      limit() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
      insert(payload) { insertPayload = payload; return chain; },
      update(payload) { updatePayload = payload; return chain; },
      delete() { return chain; },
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

test('Audit Item 2: SQL migration exists for day_of_month (1-31 check) and schedule_history, idempotent', () => {
  const sqlPath = path.join(ROOT, 'supabase', 'habit_schedule_columns.sql');
  assert.ok(fs.existsSync(sqlPath), 'supabase/habit_schedule_columns.sql must exist');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS day_of_month/i);
  assert.match(sql, /day_of_month\s*>=\s*1\s*AND\s*day_of_month\s*<=\s*31/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS schedule_history/i);
});

test('Audit Item 2: Monthly shorter-month & February leap/non-leap schedule rules and legacy defaults', () => {
  assert.equal(typeof habitEligibility.validateHabitScheduleInput, 'function');
  assert.equal(typeof habitEligibility.formatHabitScheduleLabel, 'function');

  // Legacy default labels when unset
  const legacyWeekly = { id: 'lw', target_frequency: 'Weekly', days_of_week: null };
  const legacyMonthly = { id: 'lm', target_frequency: 'Monthly', day_of_month: null };
  assert.match(habitEligibility.formatHabitScheduleLabel(legacyWeekly), /Mon.*default/i);
  assert.match(habitEligibility.formatHabitScheduleLabel(legacyMonthly), /1st.*default/i);

  // Explicit 31st of month across rollovers + February leap vs non-leap
  const monthly31 = { id: 'm31', target_frequency: 'Monthly', day_of_month: 31, created_at: '2024-01-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2024-01-31'), true);
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2024-02-28'), false, 'Leap Feb 28 must NOT trigger day 31');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2024-02-29'), true, 'Leap Feb 29 triggers day 31');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2025-02-28'), true, 'Non-leap Feb 28 triggers day 31');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2025-04-30'), true, '30-day Apr 30 triggers day 31');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly31, '2025-04-29'), false);

  // Day 29 in leap vs non-leap Feb
  const monthly29 = { id: 'm29', target_frequency: 'Monthly', day_of_month: 29, created_at: '2024-01-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly29, '2024-02-28'), false);
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly29, '2024-02-29'), true);
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(monthly29, '2025-02-28'), true);

  // Explicit Sunday vs Monday weekly rule
  const weeklySun = { id: 'ws', target_frequency: 'Weekly', days_of_week: ['Sun'], created_at: '2026-12-01T00:00:00Z' };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklySun, '2026-12-13'), true, 'Dec 13, 2026 is Sunday');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(weeklySun, '2026-12-14'), false, 'Dec 14, 2026 is Monday');
});

test('Audit Item 2: POST/PUT /api/habits validates Weekly & Monthly schedules, preserves past schedule_history on edit, and supports schema fallbacks', async (t) => {
  const state = { habits: [], habit_tracking: [] };
  createDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    // 1. Missing Weekly weekday -> 400
    const badWeekly = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Weekly Review', target_frequency: 'Weekly', days_of_week: null },
    }, badWeekly);
    assert.equal(badWeekly.statusCode, 400);

    // 2. Missing / out-of-range Monthly day -> 400
    for (const badDom of [null, undefined, 0, 32, 1.5, 'abc']) {
      const badMonthly = createMockRes();
      await habitsHandler({
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
        body: { habit_name: 'Monthly Audit', target_frequency: 'Monthly', day_of_month: badDom },
      }, badMonthly);
      assert.equal(badMonthly.statusCode, 400, `day_of_month=${badDom} must return 400`);
    }

    // 3. Create Weekly (Sun) habit created Dec 1
    const goodWeekly = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Sunday Review', target_frequency: 'Weekly', days_of_week: ['Sun'], created_at: '2026-12-01T00:00:00.000Z' },
    }, goodWeekly);
    assert.equal(goodWeekly.statusCode, 201);
    assert.deepEqual(goodWeekly.body.days_of_week, ['Sun']);
    assert.equal(goodWeekly.body.day_of_month, null);

    // 4. Create Monthly (31st) quantity habit
    const goodMonthly = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: {
        habit_name: 'Save Budget',
        target_frequency: 'Monthly',
        day_of_month: 31,
        tracking_type: 'quantity',
        target_quantity: 100,
        unit: 'usd',
      },
    }, goodMonthly);
    assert.equal(goodMonthly.statusCode, 201);
    assert.equal(goodMonthly.body.day_of_month, 31);

    // 5. Edit Weekly habit on Dec 10 from Sun -> Mon: past Sunday Dec 6 MUST stay scheduled!
    const editRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: goodWeekly.body.id, target_frequency: 'Weekly', days_of_week: ['Mon'] },
    }, editRes);
    assert.equal(editRes.statusCode, 200);
    assert.deepEqual(editRes.body.days_of_week, ['Mon']);
    assert.equal(
      habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-06'),
      true,
      'Past Sunday Dec 6 stays valid under schedule_history after editing to Mon on Dec 10'
    );
    assert.equal(
      habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-13'),
      false,
      'Subsequent Sunday Dec 13 uses updated Mon schedule (not due)'
    );
    assert.equal(
      habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-14'),
      true,
      'Subsequent Monday Dec 14 is scheduled under updated schedule'
    );
  });

  // 6. Schema fallback check BEFORE migration runs: Daily & Weekly keep working; Monthly returns clear 503 naming migration
  const fallbackState = { habits: [], habit_tracking: [] };
  createDbMock(t, fallbackState, {
    userId: 'u1',
    timeZone: 'UTC',
    missingColumns: new Set(['day_of_month', 'schedule_history']),
  });
  await withMockedClock('2026-12-13T10:00:00.000Z', async () => {
    const dailyRes = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Walk', target_frequency: 'Daily' },
    }, dailyRes);
    assert.equal(dailyRes.statusCode, 201, 'Daily habit creation works before day_of_month/schedule_history migration');

    const weeklyRes = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Sync', target_frequency: 'Weekly', days_of_week: ['Sun'] },
    }, weeklyRes);
    assert.equal(weeklyRes.statusCode, 503, 'Weekly creation requires schedule_history and refuses partial write with 503');
    assert.match(weeklyRes.body.error, /schedule_history/);
    assert.doesNotMatch(weeklyRes.body.error, /day_of_month/, 'Weekly error must not misreport schedule_history as day_of_month');
    assert.match(weeklyRes.body.error, /habit_schedule_columns\.sql/);

    const monthlyBeforeSql = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Bills', target_frequency: 'Monthly', day_of_month: 15 },
    }, monthlyBeforeSql);
    assert.equal(monthlyBeforeSql.statusCode, 503);
    assert.match(monthlyBeforeSql.body.error, /habit_schedule_columns\.sql/);
  });
});

test('Audit Item 2: POST /api/tracking rejects off-schedule check-ins (boolean, quantity, timer), allows scheduled & undo/removal, and filters invalid logs across all aggregates', async (t) => {
  // Dec 13, 2026 = Sunday.
  // Weekly habit scheduled Monday; Monthly habit scheduled 1st; Daily habit scheduled every day.
  // Habit created Dec 1, weeklySunHistory edited on Dec 10 from Sun->Mon has valid history on Dec 6!
  const habits = [
    {
      id: 'h-daily',
      user_id: 'u1',
      habit_name: 'Water',
      status: 'active',
      target_frequency: 'Daily',
      tracking_type: 'quantity',
      target_quantity: 2,
      unit: 'liters',
      created_at: '2026-12-01T00:00:00.000Z',
      archived_at: null,
    },
    {
      id: 'h-weekly-mon',
      user_id: 'u1',
      habit_name: 'Weekly Mon',
      status: 'active',
      target_frequency: 'Weekly',
      days_of_week: ['Mon'],
      tracking_type: 'boolean',
      created_at: '2026-12-01T00:00:00.000Z',
      archived_at: null,
    },
    {
      id: 'h-weekly-edited',
      user_id: 'u1',
      habit_name: 'Weekly Edited',
      status: 'active',
      target_frequency: 'Weekly',
      days_of_week: ['Mon'],
      schedule_history: [
        { effective_from: '2026-12-01', target_frequency: 'Weekly', days_of_week: ['Sun'], day_of_month: null },
        { effective_from: '2026-12-10', target_frequency: 'Weekly', days_of_week: ['Mon'], day_of_month: null },
      ],
      tracking_type: 'boolean',
      created_at: '2026-12-01T00:00:00.000Z',
      archived_at: null,
    },
    {
      id: 'h-monthly-1st',
      user_id: 'u1',
      habit_name: 'Monthly 1st',
      status: 'active',
      target_frequency: 'Monthly',
      day_of_month: 1,
      tracking_type: 'quantity',
      target_quantity: 10,
      unit: 'pages',
      created_at: '2026-12-01T00:00:00.000Z',
      archived_at: null,
    },
  ];

  // Historical raw logs include VALID scheduled logs AND INVALID off-schedule logs (Dec 13 is Sun, Dec 5 is Sat)
  const habit_tracking = [
    // Valid scheduled logs:
    { id: 't-valid-dec6', user_id: 'u1', habit_id: 'h-weekly-edited', completion_date: '2026-12-06', status: true, quantity_completed: 1 }, // Sun Dec 6 before Dec 10 edit!
    { id: 't-valid-dec1', user_id: 'u1', habit_id: 'h-monthly-1st', completion_date: '2026-12-01', status: true, quantity_completed: 10 }, // 1st of month!
    { id: 't-valid-dec13', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-13', status: true, quantity_completed: 2 },
    // Invalid off-schedule logs stored in DB (preserved in DB, excluded from stats):
    { id: 't-bad-mon-on-sun', user_id: 'u1', habit_id: 'h-weekly-mon', completion_date: '2026-12-13', status: true, quantity_completed: 1 },
    { id: 't-bad-mon-on-sat', user_id: 'u1', habit_id: 'h-monthly-1st', completion_date: '2026-12-13', status: true, quantity_completed: 10 },
  ];

  const state = {
    profiles: [{ id: 'u1', digest_enabled: true, digest_unsubscribed_at: null }],
    habits,
    habit_tracking,
    goals: [],
    goal_milestones: [],
    seasons: [{ id: 's1', user_id: 'u1', name: 'Dec Focus', start_date: '2026-12-01', end_date: '2026-12-31', status: 'active' }],
    season_habits: habits.map((h) => ({ season_id: 's1', habit_id: h.id, user_id: 'u1', habits: h })),
  };
  createDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    // 1. Reject off-schedule check-in (Weekly Mon checked on Sunday Dec 13, boolean & timer)
    const offWeeklyRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-weekly-mon', completion_date: '2026-12-13', status: true, completion_source: 'timer' },
    }, offWeeklyRes);
    assert.equal(offWeeklyRes.statusCode, 400);

    // 2. Reject off-schedule quantity check-in (Monthly 1st logged on Dec 13)
    const offMonthlyRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-monthly-1st', completion_date: '2026-12-13', action: 'add', amount: 5 },
    }, offMonthlyRes);
    assert.equal(offMonthlyRes.statusCode, 400);

    // 3. DO NOT block removal / undo of an existing off-schedule entry
    const undoOffRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-monthly-1st', completion_date: '2026-12-13', status: false, action: 'reset', amount: 0 },
    }, undoOffRes);
    assert.equal(undoOffRes.statusCode, 200);
    // Restore t-bad-mon-on-sat back to true to verify aggregate filtering preserves raw rows while ignoring them!
    const badRow = habit_tracking.find((r) => r.id === 't-bad-mon-on-sat');
    badRow.status = true;
    badRow.quantity_completed = 10;

    // 4. Dashboard excludes invalid off-schedule logs from XP, completions, streak, and weeklyData
    invalidateDashboardCache('u1');
    const dashRes = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC', 'cache-control': 'no-cache' }, query: {} }, dashRes);
    assert.equal(dashRes.statusCode, 200);
    // Only 3 valid completions (dec1, dec6, dec13), NOT 5!
    assert.equal(dashRes.body.totalAllTimeCompletions, 3, 'Dashboard lifetime XP count excludes off-schedule rows');
    assert.equal(dashRes.body.completedToday, 1);
    assert.equal(dashRes.body.totalHabits, 1);

    // 5. Reports excludes invalid off-schedule logs from habitStats, habitBreakdown, PDF totals
    const repRes = createMockRes();
    await reportsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { type: 'monthly' } }, repRes);
    assert.equal(repRes.statusCode, 200);
    const weeklyMonStat = repRes.body.habitStats.find((s) => s.id === 'h-weekly-mon');
    assert.equal(weeklyMonStat.count, 0, 'Off-schedule row must not appear in Reports habitStats or Breakdown');
    assert.equal(repRes.body.habitBreakdown.some((s) => s.id === 'h-weekly-mon'), false);
    const editedStat = repRes.body.habitStats.find((s) => s.id === 'h-weekly-edited');
    assert.equal(editedStat.count, 1, 'Valid pre-edit Sun Dec 6 completion stays in Reports');

    // 6. Season Review excludes invalid off-schedule logs (never "1 of 0 days")
    const seasonRes = createMockRes();
    await seasonsHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: { action: 'review', id: 's1' } }, seasonRes);
    assert.equal(seasonRes.statusCode, 200);
    const seasonMon = seasonRes.body.habitStats.find((s) => s.id === 'h-weekly-mon');
    const seasonMonthly = seasonRes.body.habitStats.find((s) => s.id === 'h-monthly-1st');
    assert.equal(seasonMon.completions, 0);
    assert.equal(seasonMonthly.completions, 1, 'Dec 1 valid only; Dec 13 invalid log excluded');

    // 7. Heatmap excludes invalid off-schedule logs
    const heatRes = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, heatRes);
    assert.equal(heatRes.statusCode, 200);
    assert.deepEqual(heatRes.body.data['2026-12-13'], { completed: 1, total: 1 });
    assert.deepEqual(heatRes.body.data['2026-12-06'], { completed: 1, total: 2 });

    // 8. Category streaks (Profile badges) filter out invalid off-schedule rows while preserving scheduled completions
    const streaks = calculateCategoryStreaks(habits, habit_tracking, { timeZone: 'UTC' });
    assert.equal(streaks.weeklyStreak, 1, 'Only Dec 6 (Sun before edit) is a valid weekly week, not Dec 13 invalid Mon log');
    assert.equal(streaks.monthlyStreak, 1, 'Valid Dec 1 monthly completion builds 1-month streak');
    const badOnlyMonthly = calculateCategoryStreaks(
      [{ id: 'm-only', target_frequency: 'Monthly', day_of_month: 1, created_at: '2026-12-01T00:00:00Z' }],
      [{ habit_id: 'm-only', completion_date: '2026-12-13', status: true }],
      { timeZone: 'UTC' }
    );
    assert.equal(badOnlyMonthly.monthlyStreak, 0, 'Off-schedule monthly row must not grant monthly streak');

    // 9. Digest also filters invalid off-schedule rows cleanly from XP & weekly completions
    const sentEmails = [];
    t.mock.method(supabase.auth.admin, 'getUserById', async (id) => ({
      data: { user: { id, email: 'u1@example.com', user_metadata: { full_name: 'Tester', timezone: 'UTC' } } },
      error: null,
    }));
    digestModule.setResendClientForTest({
      emails: {
        send: async (msg) => { sentEmails.push(msg); return { id: 'm1' }; },
      },
    });
    const origCron = process.env.CRON_SECRET;
    const origResend = process.env.RESEND_API_KEY;
    process.env.CRON_SECRET = 'secret-test';
    process.env.RESEND_API_KEY = 're_test';
    try {
      const digestRes = createMockRes();
      await digestHandler({
        method: 'POST',
        headers: { 'x-cron-secret': 'secret-test' },
      }, digestRes);
      assert.equal(digestRes.statusCode, 200);
      assert.equal(sentEmails.length, 1);
      // Valid completions = 3 (Dec 1, Dec 6, Dec 13); 1-day current streak (Dec 13 valid only; Dec 6 was Sunday last week)
      // Wait: calculateHabitStreaksFromDates has Dec 13 (i=0) -> streak 1 -> 3*10 + 1*2 + 0 perfectDays = 32 XP (never counting 5 raw rows!)
      const html = sentEmails[0].html;
      // 3 valid completions (30) + 1 streak day (2) + 1 perfect day on Dec 13 (50) = 82 XP (never 102 from raw rows)
      assert.ok(html.includes('>82<'), 'Digest XP must equal 82 from valid scheduled completions (never 102 from raw rows)');
    } finally {
      digestModule.setResendClientForTest(null);
      if (origCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = origCron;
      if (origResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = origResend;
    }
  });
});

test('Audit Item 2 UI controls: Habits, HabitGroupTable, FocusTimerModal, and LearningJourneyDetail respect schedule eligibility while allowing Undo', () => {
  for (const rel of [
    'src/pages/Habits.jsx',
    'src/components/HabitGroupTable.jsx',
    'src/components/FocusTimerModal.jsx',
    'src/pages/LearningJourneyDetail.jsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(
      src.includes('matchesHabitScheduleOnDate') || src.includes('isHabitScheduledOnDate'),
      `${rel} must check habit schedule eligibility`
    );
  }
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Habits.jsx'), 'utf8');
  assert.ok(habitsSrc.includes('day_of_month'), 'Habits form must expose day_of_month control');
  assert.ok(habitsSrc.includes('days_of_week') || habitsSrc.includes('scheduled_weekday'), 'Habits form must expose weekday selector');
});
