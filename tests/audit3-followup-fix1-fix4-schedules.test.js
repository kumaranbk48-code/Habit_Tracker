import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import supabase from '../api/_routes/db-client.js';
import habitsHandler from '../api/_routes/habits.js';
import trackingHandler from '../api/_routes/tracking.js';
import reportsHandler from '../api/_routes/reports.js';
import {
  getMissingHabitColumnNames,
  isMissingHabitColumnError,
  fetchUserHabitsWithScheduleFallback,
} from '../api/_routes/habit-query.js';
import * as habitEligibility from '../src/lib/habitEligibility.js';
import {
  buildHabitEditFormState,
  buildHabitSubmitPayloads,
} from '../src/lib/habitScheduleForm.js';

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

function createSchemaAwareDbMock(t, state, options = {}) {
  const {
    userId = 'u1',
    timeZone = 'UTC',
    missingColumns = new Set(),
    forceGenericErrorOn = null,
  } = options;

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  let seq = 1;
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

    const findSchemaErr = (targetObjOrSelect) => {
      if (table !== 'habits') return null;
      if (forceGenericErrorOn && typeof targetObjOrSelect === 'object') {
        for (const k of forceGenericErrorOn) {
          if (k in targetObjOrSelect) {
            return { code: '23505', message: 'duplicate key value violates unique constraint on habits' };
          }
        }
      }
      if (missingColumns.size === 0) return null;
      if (typeof targetObjOrSelect === 'string') {
        for (const col of missingColumns) {
          if (targetObjOrSelect.split(',').map((s) => s.trim()).includes(col)) {
            return { code: '42703', message: `column habits.${col} does not exist` };
          }
        }
      } else if (targetObjOrSelect && typeof targetObjOrSelect === 'object') {
        for (const col of missingColumns) {
          if (col in targetObjOrSelect) {
            return {
              code: 'PGRST204',
              message: `Could not find the '${col}' column of 'habits' in the schema cache`,
            };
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
      const colErr = findSchemaErr(insertPayload || updatePayload || selectedCols);
      if (colErr) return { data: null, error: colErr };

      const rows = state[table] || (state[table] = []);
      if (insertPayload) {
        const items = (Array.isArray(insertPayload) ? insertPayload : [insertPayload]).map((p) => ({
          id: p.id || `${table}-${seq++}`,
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
        return {
          data: wantSingle || wantMaybeSingle ? (updated[0] || null) : updated,
          error: null,
        };
      }
      const matched = rows.filter(matches).map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) return { data: matched[0] || null, error: null };
      return { data: matched, error: null, count: matched.length };
    };

    const chain = {
      select(cols = '*') { selectedCols = cols; return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      is(k, v) { isFilters.push([k, v]); return chain; },
      order() { return chain; },
      range() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('Fix 1 (full prior schedule + prospective edits): Weekly [Mon, Wed] preserves Wed Dec 9 1/1 after Dec 10 rename or edit to Mon/Fri', async (t) => {
  const habit = {
    id: 'h-mw',
    user_id: 'u1',
    habit_name: 'Gym Session',
    target_frequency: 'Weekly',
    days_of_week: ['Mon', 'Wed'],
    scheduled_weekday: 'Fri', // legacy precedence: non-empty days_of_week wins over single field!
    day_of_month: null,
    status: 'active',
    created_at: '2026-12-01T00:00:00.000Z',
    archived_at: null,
  };
  const state = {
    habits: [habit],
    habit_tracking: [
      { id: 't-wed', user_id: 'u1', habit_id: 'h-mw', completion_date: '2026-12-09', status: true, quantity_completed: 1 },
    ],
  };
  createSchemaAwareDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    // 1. Metadata-only rename preserves both Mon and Wed and does NOT create a fake schedule change
    const renameRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-mw', habit_name: 'Strength & Mobility' },
    }, renameRes);
    assert.equal(renameRes.statusCode, 200);
    assert.deepEqual(renameRes.body.days_of_week, ['Mon', 'Wed']);
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(renameRes.body, '2026-12-09'), true);

    // 2. Edit Weekly [Mon, Wed] -> ['Mon'] on Dec 10: must NOT ignore 'Wed' by comparing only days_of_week[0]!
    const editMonRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-mw', target_frequency: 'Weekly', days_of_week: ['Mon'] },
    }, editMonRes);
    assert.equal(editMonRes.statusCode, 200);
    assert.equal(editMonRes.body.schedule_history.length, 2);
    assert.deepEqual(editMonRes.body.schedule_history[0], {
      effective_from: '2026-12-01',
      target_frequency: 'Weekly',
      days_of_week: ['Mon', 'Wed'],
      day_of_month: null,
    });
    assert.deepEqual(editMonRes.body.schedule_history[1], {
      effective_from: '2026-12-11',
      target_frequency: 'Weekly',
      days_of_week: ['Mon'],
      day_of_month: null,
    });
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editMonRes.body, '2026-12-09'), true, 'Wed Dec 9 remains scheduled');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editMonRes.body, '2026-12-16'), false, 'Next Wed Dec 16 follows new Mon-only schedule');

    // 3. Edit a second time on the SAME day (Dec 10) to ['Fri'] -> replaces Dec 11 pending entry without losing 2026-12-01 history!
    const editFriRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-mw', target_frequency: 'Weekly', days_of_week: ['Fri'] },
    }, editFriRes);
    assert.equal(editFriRes.statusCode, 200);
    assert.equal(editFriRes.body.schedule_history.length, 2);
    assert.deepEqual(editFriRes.body.schedule_history[0].days_of_week, ['Mon', 'Wed']);
    assert.deepEqual(editFriRes.body.schedule_history[1], {
      effective_from: '2026-12-11',
      target_frequency: 'Weekly',
      days_of_week: ['Fri'],
      day_of_month: null,
    });
    // Still preserves Wed Dec 9 1/1 in Reports!
    const repRes = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'custom', fromDate: '2026-12-09', toDate: '2026-12-10' },
    }, repRes);
    assert.equal(repRes.statusCode, 200);
    const mwStat = repRes.body.habitStats.find((s) => s.id === 'h-mw');
    assert.equal(mwStat.count, 1);
    assert.equal(mwStat.eligibleDays, 1);
    assert.equal(mwStat.rate, 100);
  });
});

test('Fix 1 (prospective next-day rule & twice-in-one-day revert): Daily checked Thu Dec 10 edited to Sunday stays 1/1 today, not due Dec 11, due Dec 13', async (t) => {
  const state = {
    habits: [
      {
        id: 'h-daily',
        user_id: 'u1',
        habit_name: 'Morning Walk',
        target_frequency: 'Daily',
        days_of_week: null,
        day_of_month: null,
        schedule_history: [{ effective_from: '2026-12-01', target_frequency: 'Daily', days_of_week: null, day_of_month: null }],
        status: 'active',
        created_at: '2026-12-01T00:00:00.000Z',
        archived_at: null,
      },
    ],
    habit_tracking: [
      { id: 't-thu', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-10', status: true },
    ],
  };
  createSchemaAwareDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    const editRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-daily', target_frequency: 'Weekly', days_of_week: ['Sun'] },
    }, editRes);
    assert.equal(editRes.statusCode, 200);

    // Pending badge points to Dec 11
    const pending = habitEligibility.getPendingScheduleChange(editRes.body, '2026-12-10');
    assert.equal(pending?.effective_from, '2026-12-11');
    assert.equal(pending?.label, 'Every Sun');

    // Today Thu Dec 10 remains Daily -> valid 1/1!
    assert.equal(habitEligibility.resolveHabitScheduleForDate(editRes.body, '2026-12-10').target_frequency, 'Daily');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-10'), true);
    const thuStats = habitEligibility.computeDayHabitStats([editRes.body], state.habit_tracking, '2026-12-10', {
      timeZone: 'UTC',
      todayYMD: '2026-12-10',
      respectSchedule: true,
    });
    assert.equal(thuStats.completed, 1);
    assert.equal(thuStats.possible, 1);

    // Tomorrow Fri Dec 11 is NOT due; Sun Dec 13 IS due
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-11'), false);
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editRes.body, '2026-12-13'), true);

    // Editing back to Daily on Dec 10 removes tomorrow's pending entry cleanly
    const revertRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-daily', target_frequency: 'Daily' },
    }, revertRes);
    assert.equal(revertRes.statusCode, 200);
    assert.equal(revertRes.body.schedule_history.length, 1);
    assert.equal(habitEligibility.getPendingScheduleChange(revertRes.body, '2026-12-10'), null);
  });
});

test('Fix 1 (UI metadata omission, legacy unset/multi-day defaults, and older-client API compatibility)', async (t) => {
  // 1. UI Edit helper never marks schedule dirty on open, shows legacy default, and omits schedule fields on metadata rename
  const legacyNullWeekly = {
    id: 'h-leg-w',
    habit_name: 'Old Weekly',
    target_frequency: 'Weekly',
    days_of_week: null,
    day_of_month: null,
    tracking_type: 'boolean',
    status: 'active',
  };
  const editInit = buildHabitEditFormState(legacyNullWeekly, '2026-12-10');
  assert.equal(editInit.scheduleDirty, false);
  assert.equal(editInit.form.scheduled_weekday, 'Mon', 'UI displays effective legacy default Mon');
  assert.equal(editInit.isLegacyUnsetWeekly, true);

  const metaSave = buildHabitSubmitPayloads({
    form: { ...editInit.form, habit_name: 'Renamed Old Weekly' },
    editingHabit: legacyNullWeekly,
    scheduleDirty: false,
    todayYMD: '2026-12-10',
  });
  assert.equal(metaSave.valid, true);
  assert.equal('target_frequency' in metaSave.apiPayload, false, 'Metadata save omits target_frequency from request');
  assert.equal('days_of_week' in metaSave.apiPayload, false, 'Metadata save omits days_of_week from request');
  assert.equal('day_of_month' in metaSave.apiPayload, false, 'Metadata save omits day_of_month from request');
  assert.equal('days_of_week' in metaSave.optimisticPatch, false, 'Optimistic patch does not materialize default Mon');

  // Legacy Weekly [Mon, Wed] shows comma-joined label & allows rename without forcing picker
  const legacyMulti = { id: 'h-mw', habit_name: 'Multi', target_frequency: 'Weekly', days_of_week: ['Mon', 'Wed'] };
  assert.equal(habitEligibility.formatHabitScheduleLabel(legacyMulti, '2026-12-10'), 'Every Mon, Wed');
  const multiInit = buildHabitEditFormState(legacyMulti, '2026-12-10');
  assert.deepEqual(multiInit.legacyDaysPreview, ['Mon', 'Wed']);
  const multiMetaSave = buildHabitSubmitPayloads({
    form: { ...multiInit.form, habit_name: 'Multi Renamed' },
    editingHabit: legacyMulti,
    scheduleDirty: false,
    todayYMD: '2026-12-10',
  });
  assert.equal(multiMetaSave.valid, true);
  assert.equal('days_of_week' in multiMetaSave.apiPayload, false);

  // 2. Older API client compatibility & explicit 400 validation on empty/multi-day new Weekly
  const state = { habits: [{ ...legacyNullWeekly, user_id: 'u1', created_at: '2026-12-01T00:00:00Z' }] };
  createSchemaAwareDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    // Explicit empty or multi-day new Weekly -> 400
    for (const badBody of [
      { habit_name: 'Bad Empty', target_frequency: 'Weekly', days_of_week: [] },
      { habit_name: 'Bad Multi', target_frequency: 'Weekly', days_of_week: ['Mon', 'Wed'] },
    ]) {
      const res = createMockRes();
      await habitsHandler({ method: 'POST', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, body: badBody }, res);
      assert.equal(res.statusCode, 400);
    }

    // Older client omits weekday on POST Weekly -> legacy Mon default
    const oldPostW = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'Legacy Client Weekly', target_frequency: 'Weekly' },
    }, oldPostW);
    assert.equal(oldPostW.statusCode, 201);
    assert.deepEqual(oldPostW.body.days_of_week, ['Mon']);

    // Older client PUT with unchanged frequency & omitted day fields preserves existing null schedule
    const oldPutSameFreq = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-leg-w', habit_name: 'Legacy Meta', target_frequency: 'Weekly' },
    }, oldPutSameFreq);
    assert.equal(oldPutSameFreq.statusCode, 200);
    assert.equal(oldPutSameFreq.body.days_of_week, null, 'Unchanged frequency with omitted days preserves null');

    // Older client PUT changing Weekly -> Monthly with omitted day_of_month uses Day 1 prospectively
    const oldPutChangedFreq = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-leg-w', target_frequency: 'Monthly' },
    }, oldPutChangedFreq);
    assert.equal(oldPutChangedFreq.statusCode, 200);
    assert.equal(oldPutChangedFreq.body.day_of_month, 1);
    assert.equal(oldPutChangedFreq.body.schedule_history[1].effective_from, '2026-12-11');
    assert.equal(oldPutChangedFreq.body.schedule_history[1].day_of_month, 1);
  });

  // Unset target_frequency legacy record with custom days_of_week stays preserved across edits
  const unsetFreqHabit = {
    id: 'h-unset',
    target_frequency: null,
    days_of_week: ['Mon', 'Wed'],
    created_at: '2026-12-01T00:00:00Z',
  };
  const updatedUnset = {
    ...unsetFreqHabit,
    target_frequency: 'Daily',
    days_of_week: null,
    schedule_history: habitEligibility.buildUpdatedScheduleHistory(
      unsetFreqHabit,
      { target_frequency: 'Daily', days_of_week: null, day_of_month: null },
      '2026-12-01',
      '2026-12-10'
    ),
  };
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(updatedUnset, '2026-12-09'), true);
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(updatedUnset, '2026-12-08'), false, 'Tue Dec 8 must stay unscheduled under prior unset-frequency [Mon, Wed]');
});

test('Fix 1 (legacy non-empty days_of_week on Daily/Monthly): honors days_of_week on reads & baseline seeding while keeping explicit rules for new/edited habits', async (t) => {
  const legacyMonthlyWed = {
    id: 'h-leg-m-wed',
    user_id: 'u1',
    habit_name: 'Legacy Monthly Wed',
    target_frequency: 'Monthly',
    days_of_week: ['Wed'],
    day_of_month: null,
    status: 'active',
    created_at: '2026-12-01T00:00:00.000Z',
    archived_at: null,
  };
  const legacyDailyWed = {
    id: 'h-leg-d-wed',
    user_id: 'u1',
    habit_name: 'Legacy Daily Wed',
    target_frequency: 'Daily',
    days_of_week: ['Wed'],
    day_of_month: null,
    status: 'active',
    created_at: '2026-12-01T00:00:00.000Z',
    archived_at: null,
  };

  // 1. Reads with NO edit: Monthly [Wed] counts Wednesday Dec 9 tick; Daily [Wed] does NOT add other days
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(legacyMonthlyWed, '2026-12-09'), true, 'Legacy Monthly [Wed] matches Wed Dec 9');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(legacyMonthlyWed, '2026-12-01'), false, 'Legacy Monthly [Wed] honors [Wed] before default 1st');
  assert.equal(habitEligibility.formatHabitScheduleLabel(legacyMonthlyWed, '2026-12-09'), 'Every Wed');

  assert.equal(habitEligibility.matchesHabitScheduleOnDate(legacyDailyWed, '2026-12-09'), true, 'Legacy Daily [Wed] matches Wed Dec 9');
  assert.equal(habitEligibility.matchesHabitScheduleOnDate(legacyDailyWed, '2026-12-10'), false, 'Legacy Daily [Wed] must NOT add Thu Dec 10');
  assert.equal(
    habitEligibility.countHabitEligibleDaysInRange(legacyDailyWed, '2026-12-07', '2026-12-13', { timeZone: 'UTC' }),
    1,
    'Legacy Daily [Wed] only counts 1 eligible day across the week'
  );

  const wedDayStats = habitEligibility.computeDayHabitStats(
    [legacyMonthlyWed, legacyDailyWed],
    [
      { id: 't-m', habit_id: 'h-leg-m-wed', completion_date: '2026-12-09', status: true },
      { id: 't-d', habit_id: 'h-leg-d-wed', completion_date: '2026-12-09', status: true },
    ],
    '2026-12-09',
    { timeZone: 'UTC', todayYMD: '2026-12-10', respectSchedule: true }
  );
  assert.equal(wedDayStats.completed, 2);
  assert.equal(wedDayStats.possible, 2);

  const thuDayStats = habitEligibility.computeDayHabitStats(
    [legacyMonthlyWed, legacyDailyWed],
    [],
    '2026-12-10',
    { timeZone: 'UTC', todayYMD: '2026-12-10', respectSchedule: true }
  );
  assert.equal(thuDayStats.possible, 0, 'Neither legacy [Wed] habit adds Thursday as possible');

  // 2. API Reports + Edit + Create behavior
  const state = {
    habits: [{ ...legacyMonthlyWed }, { ...legacyDailyWed }],
    habit_tracking: [
      { id: 't-m', user_id: 'u1', habit_id: 'h-leg-m-wed', completion_date: '2026-12-09', status: true },
      { id: 't-d', user_id: 'u1', habit_id: 'h-leg-d-wed', completion_date: '2026-12-09', status: true },
    ],
  };
  createSchemaAwareDbMock(t, state, { userId: 'u1', timeZone: 'UTC' });

  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    // Reports counts Wed Dec 9 tick on unedited legacy Monthly [Wed] and only Wed eligible day for Daily [Wed]
    const repBefore = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'custom', fromDate: '2026-12-07', toDate: '2026-12-10' },
    }, repBefore);
    assert.equal(repBefore.statusCode, 200);
    const mStatBefore = repBefore.body.habitStats.find((s) => s.id === 'h-leg-m-wed');
    const dStatBefore = repBefore.body.habitStats.find((s) => s.id === 'h-leg-d-wed');
    assert.equal(mStatBefore.count, 1);
    assert.equal(mStatBefore.eligibleDays, 1);
    assert.equal(dStatBefore.count, 1);
    assert.equal(dStatBefore.eligibleDays, 1);

    // Edit legacy Monthly [Wed] -> explicit Monthly 15th: seeds baseline [Wed] in schedule_history[0] & applies 15th prospectively
    const editMRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-leg-m-wed', target_frequency: 'Monthly', day_of_month: 15 },
    }, editMRes);
    assert.equal(editMRes.statusCode, 200);
    assert.equal(editMRes.body.days_of_week, null);
    assert.equal(editMRes.body.day_of_month, 15);
    assert.deepEqual(editMRes.body.schedule_history[0], {
      effective_from: '2026-12-01',
      target_frequency: 'Monthly',
      days_of_week: ['Wed'],
      day_of_month: null,
    });
    assert.deepEqual(editMRes.body.schedule_history[1], {
      effective_from: '2026-12-11',
      target_frequency: 'Monthly',
      days_of_week: null,
      day_of_month: 15,
    });
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editMRes.body, '2026-12-09'), true, 'Past Wed Dec 9 tick stays valid via baseline history');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editMRes.body, '2026-12-15'), true, 'Edited Monthly 15th takes effect');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editMRes.body, '2026-12-16'), false, 'Next Wed Dec 16 follows explicit Monthly rule');

    // Edit legacy Daily [Wed] -> explicit Daily (clearing days_of_week): seeds baseline [Wed], becomes daily starting Dec 11
    const editDRes = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-leg-d-wed', target_frequency: 'Daily', days_of_week: null },
    }, editDRes);
    assert.equal(editDRes.statusCode, 200);
    assert.equal(editDRes.body.days_of_week, null);
    assert.deepEqual(editDRes.body.schedule_history[0], {
      effective_from: '2026-12-01',
      target_frequency: 'Daily',
      days_of_week: ['Wed'],
      day_of_month: null,
    });
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editDRes.body, '2026-12-10'), false, 'Today Dec 10 still keeps baseline [Wed]');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(editDRes.body, '2026-12-11'), true, 'Tomorrow Dec 11 follows explicit Daily');

    // Newly created Daily/Monthly habits keep explicit frequency rules even if stale days_of_week is sent
    const newDaily = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'New Explicit Daily', target_frequency: 'Daily', days_of_week: ['Wed'] },
    }, newDaily);
    assert.equal(newDaily.statusCode, 201);
    assert.equal(newDaily.body.days_of_week, null);
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(newDaily.body, '2026-12-10'), true);

    const newMonthly = createMockRes();
    await habitsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_name: 'New Explicit Monthly', target_frequency: 'Monthly', day_of_month: 15, days_of_week: ['Wed'] },
    }, newMonthly);
    assert.equal(newMonthly.statusCode, 201);
    assert.equal(newMonthly.body.days_of_week, null);
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(newMonthly.body, '2026-12-16'), false, 'Wed Dec 16 is not due under explicit Monthly 15th');
    assert.equal(habitEligibility.matchesHabitScheduleOnDate(newMonthly.body, '2026-12-15'), true);
  });
});

test('Fix 4: strict missing-column detection, days_of_week read fallback without check-in guessing, and 503 on unmigrated schedule writes', async (t) => {
  // 1. Missing schedule_history must NEVER match day_of_month or generic 'habits' text, nor non-schema codes
  const schedHistErr = {
    code: 'PGRST204',
    message: "Could not find the 'schedule_history' column of 'habits' in the schema cache",
  };
  assert.equal(isMissingHabitColumnError(schedHistErr, ['day_of_month']), false);
  assert.equal(isMissingHabitColumnError(schedHistErr, ['schedule_history']), true);
  assert.deepEqual(getMissingHabitColumnNames(schedHistErr, ['day_of_month', 'schedule_history']), ['schedule_history']);
  assert.equal(isMissingHabitColumnError({ code: '23505', message: 'column habits.day_of_month duplicate' }, ['day_of_month']), false);

  // 2. Read fallback safely omits days_of_week / day_of_month / schedule_history / archived_at
  const stateMissingDays = {
    habits: [
      { id: 'h-mw', user_id: 'u1', habit_name: 'Gym', status: 'active', target_frequency: 'Weekly', days_of_week: ['Mon', 'Wed'], created_at: '2026-12-01T00:00:00Z' },
    ],
    habit_tracking: [
      { id: 't-wed', user_id: 'u1', habit_id: 'h-mw', completion_date: '2026-12-09', status: true },
    ],
  };
  createSchemaAwareDbMock(t, stateMissingDays, {
    userId: 'u1',
    timeZone: 'UTC',
    missingColumns: new Set(['days_of_week', 'day_of_month', 'schedule_history']),
  });
  const readFallback = await fetchUserHabitsWithScheduleFallback(supabase, 'u1');
  assert.equal(readFallback.error, null);
  assert.equal(readFallback.data.length, 1);
  assert.equal(readFallback.omittedColumns.includes('days_of_week'), true);

  // Logging a Weekly check-in on Monday when days_of_week was omitted by fallback MUST return 503 (never treat fallback as Monday!)
  await withMockedClock('2026-12-14T10:00:00.000Z', async () => {
    const checkInRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-mw', completion_date: '2026-12-14', status: true },
    }, checkInRes);
    assert.equal(checkInRes.statusCode, 503);
    assert.match(checkInRes.body.error, /days_of_week/);
  });

  // 3. Pre-migration Weekly [Mon, Wed] -> Fri returns 503 naming schedule_history (never day_of_month), keeps [Mon, Wed], metadata rename succeeds 200
  const preMigState = {
    habits: [
      { id: 'h-mw', user_id: 'u1', habit_name: 'Gym', status: 'active', target_frequency: 'Weekly', days_of_week: ['Mon', 'Wed'], created_at: '2026-12-01T00:00:00Z' },
    ],
    habit_tracking: [
      { id: 't-wed', user_id: 'u1', habit_id: 'h-mw', completion_date: '2026-12-09', status: true },
    ],
  };
  createSchemaAwareDbMock(t, preMigState, {
    userId: 'u1',
    timeZone: 'UTC',
    missingColumns: new Set(['day_of_month', 'schedule_history']),
  });
  await withMockedClock('2026-12-10T10:00:00.000Z', async () => {
    const preEdit = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-mw', target_frequency: 'Weekly', days_of_week: ['Fri'] },
    }, preEdit);
    assert.equal(preEdit.statusCode, 503);
    assert.match(preEdit.body.error, /schedule_history/);
    assert.doesNotMatch(preEdit.body.error, /day_of_month/);
    assert.deepEqual(preMigState.habits[0].days_of_week, ['Mon', 'Wed'], 'Existing [Mon, Wed] must remain untouched after 503');

    // Metadata rename still succeeds 200 and preserves both days
    const metaRename = createMockRes();
    await habitsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { id: 'h-mw', habit_name: 'Gym Renamed' },
    }, metaRename);
    assert.equal(metaRename.statusCode, 200);
    assert.equal(metaRename.body.habit_name, 'Gym Renamed');
    assert.deepEqual(metaRename.body.days_of_week, ['Mon', 'Wed']);
  });

  // 4. Verify SQL file drops legacy 7-day default conditionally without bulk rewriting rows
  const sql = fs.readFileSync(path.join(ROOT, 'supabase', 'habit_schedule_columns.sql'), 'utf8');
  assert.match(sql, /ALTER COLUMN days_of_week DROP DEFAULT/i);
  assert.doesNotMatch(sql, /^\s*UPDATE\s+public\.habits\b/im, 'Must not bulk-rewrite existing habit rows');
});

test('Fix 4 (Postgres SQL preview): habit_schedule_columns, seasons_ended_at, and habit_tracking_row_version apply cleanly and idempotently without bulk-rewriting rows', async () => {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE public.habits (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      habit_name TEXT NOT NULL,
      target_frequency TEXT DEFAULT 'Daily',
      days_of_week TEXT[] DEFAULT ARRAY['Mon','Tue','Wed','Thu','Fri','Sat','Sun'],
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE public.habit_tracking (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      habit_id UUID NOT NULL REFERENCES public.habits(id) ON DELETE CASCADE,
      completion_date DATE NOT NULL,
      status BOOLEAN DEFAULT TRUE,
      quantity_completed NUMERIC DEFAULT 0,
      UNIQUE(habit_id, completion_date, user_id)
    );
    CREATE TABLE public.seasons (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      name TEXT NOT NULL,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      status TEXT DEFAULT 'active'
    );
    INSERT INTO public.habits (id, user_id, habit_name, days_of_week) VALUES
      ('11111111-1111-1111-1111-111111111111', '99999999-9999-9999-9999-999999999999', 'Legacy7', ARRAY['Mon','Tue','Wed','Thu','Fri','Sat','Sun']),
      ('11111111-1111-1111-1111-111111111112', '99999999-9999-9999-9999-999999999999', 'LegacyNull', NULL);
    INSERT INTO public.seasons (id, user_id, name, start_date, end_date, status) VALUES
      ('33333333-3333-3333-3333-333333333331', '99999999-9999-9999-9999-999999999999', 'LegacySeason', '2026-11-13', '2027-01-11', 'ended');
  `);

  for (const rel of ['habit_schedule_columns.sql', 'seasons_ended_at.sql', 'habit_tracking_row_version.sql']) {
    const migrationSql = fs.readFileSync(path.join(ROOT, 'supabase', rel), 'utf8');
    await pg.exec(migrationSql);
    await pg.exec(migrationSql); // idempotency check
  }

  // Legacy 7-day default dropped from habits.days_of_week, while existing rows stay intact
  const defRes = await pg.query(`
    SELECT pg_get_expr(d.adbin, d.adrelid) AS default_expr
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.habits'::regclass AND a.attname = 'days_of_week'
  `);
  assert.equal(defRes.rows[0].default_expr, null);

  const habitRows = await pg.query('SELECT habit_name, days_of_week, day_of_month, schedule_history FROM public.habits ORDER BY habit_name');
  assert.deepEqual(habitRows.rows[0].days_of_week, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  assert.equal(habitRows.rows[1].days_of_week, null);

  // Inserting a new Weekly habit omitting days_of_week defaults to NULL instead of 7 days
  await pg.query(`INSERT INTO public.habits (user_id, habit_name, target_frequency) VALUES ('99999999-9999-9999-9999-999999999999', 'NewDailyNoDefault', 'Daily')`);
  const newHabit = await pg.query(`SELECT days_of_week FROM public.habits WHERE habit_name = 'NewDailyNoDefault'`);
  assert.equal(newHabit.rows[0].days_of_week, null);

  // Out-of-range day_of_month rejected by check constraint
  await assert.rejects(
    pg.query(`INSERT INTO public.habits (user_id, habit_name, day_of_month) VALUES ('99999999-9999-9999-9999-999999999999', 'BadDom', 32)`),
    /habits_day_of_month_range/
  );

  // Legacy ended season keeps actual_end_date & ended_at as NULL
  const seasonRows = await pg.query('SELECT status, ended_at, actual_end_date FROM public.seasons');
  assert.equal(seasonRows.rows[0].status, 'ended');
  assert.equal(seasonRows.rows[0].ended_at, null);
  assert.equal(seasonRows.rows[0].actual_end_date, null);

  await pg.close();
});
