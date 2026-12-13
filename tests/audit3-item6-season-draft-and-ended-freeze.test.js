import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import seasonsHandler from '../api/_routes/seasons.js';
import { computeSeasonEndDate } from '../src/lib/habitEligibility.js';
import {
  createInitialSeasonDraftState,
  applyUserDraftEdit,
  reconcileSeasonModalAsyncUpdate,
  createEditSeasonDraftState,
} from '../src/lib/seasonDraft.js';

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

function createSeasonsDbMock(t, state, currentUser = 'u1', { missingEndColumns = false } = {}) {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser, user_metadata: { timezone: 'Asia/Kolkata' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = [];
    let insertPayload = null;
    let updatePayload = null;
    let isDelete = false;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matchRows = () =>
      (state[table] || []).filter((r) =>
        filters.every(([k, op, v]) => {
          if (op === 'in') return v.includes(r[k]);
          if (op === 'gte') return r[k] >= v;
          if (op === 'lte') return r[k] <= v;
          if (op === 'is') return r[k] === v;
          return r[k] === v;
        })
      );

    const execute = async () => {
      if (insertPayload) {
        const rows = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = rows.map((p) => {
          const row = {
            id: p.id || `${table}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            created_at: p.created_at || '2026-11-13T00:00:00Z',
            updated_at: p.updated_at || '2026-11-13T00:00:00Z',
            ...p,
          };
          state[table].push(row);
          return { ...row };
        });
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }
      if (updatePayload) {
        if (
          missingEndColumns &&
          table === 'seasons' &&
          ('ended_at' in updatePayload || 'actual_end_date' in updatePayload)
        ) {
          return {
            data: null,
            error: { code: '42703', message: 'column "ended_at" of relation "seasons" does not exist' },
          };
        }
        const matched = matchRows();
        matched.forEach((r) => Object.assign(r, updatePayload));
        if (wantMaybeSingle || wantSingle) {
          return { data: matched[0] ? { ...matched[0] } : null, error: null };
        }
        return { data: matched, error: null };
      }
      if (isDelete) {
        const removed = [];
        state[table] = (state[table] || []).filter((r) => {
          const hit = filters.every(([k, op, v]) => (op === 'in' ? v.includes(r[k]) : r[k] === v));
          if (hit) removed.push(r);
          return !hit;
        });
        return { data: removed, error: null };
      }
      const matched = matchRows();
      if (table === 'season_habits') {
        const hydrated = matched.map((row) => ({
          ...row,
          habits: (state.habits || []).find((h) => h.id === row.habit_id) || null,
        }));
        return { data: hydrated, error: null };
      }
      if (wantMaybeSingle || wantSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null };
      }
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      delete() { isDelete = true; return chain; },
      eq(c, v) { filters.push([c, 'eq', v]); return chain; },
      in(c, v) { filters.push([c, 'in', v]); return chain; },
      gte(c, v) { filters.push([c, 'gte', v]); return chain; },
      lte(c, v) { filters.push([c, 'lte', v]); return chain; },
      is(c, v) { filters.push([c, 'is', v]); return chain; },
      order() { return chain; },
      range(from, to) {
        const prevExecute = execute;
        const pagedExecute = async () => {
          const res = await prevExecute();
          return { ...res, data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data };
        };
        chain.then = (resolve, reject) => pagedExecute().then(resolve, reject);
        return chain;
      },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return chain;
  });
}

test('Audit Item 6 Repro A: delayed seasons fetch and parallel habit refresh preserve +30 Days, typed name, and habit picks', () => {
  const habitsV1 = [
    { id: 'h1', habit_name: 'Read', status: 'active' },
    { id: 'h2', habit_name: 'Run', status: 'active' },
  ];

  // Modal opens with Start Date 2026-12-13, no active season, seasonsList still empty while loading
  let draft = createInitialSeasonDraftState({
    todayStr: '2026-12-13',
    allHabits: habitsV1,
    activeSeason: null,
    seasonsList: [],
    initialCreateData: null,
  });
  assert.equal(draft.tab, 'create');
  assert.equal(draft.formEndDate, '2027-02-10'); // default 60 days

  // User immediately types name, unselects h2, and clicks +30 Days (Jan 11, 2027)
  draft = applyUserDraftEdit(draft, {
    formName: 'Sprint Focus',
    formDesc: 'Stay sharp',
    formEndDate: computeSeasonEndDate('2026-12-13', 30),
    selectedHabitIds: ['h1'],
  });
  assert.equal(draft.formEndDate, '2027-01-11');
  assert.equal(draft.dirty, true);

  // Delayed initial /api/seasons arrives with past ended seasons AND allHabits gets a new array reference
  const habitsV2 = [...habitsV1, { id: 'h3', habit_name: 'Journal', status: 'active' }];
  const afterFetch = reconcileSeasonModalAsyncUpdate(draft, {
    todayStr: '2026-12-13',
    allHabits: habitsV2,
    activeSeason: null,
    seasonsList: [{ id: 's-old', status: 'ended', name: 'Old Term' }],
  });
  assert.equal(afterFetch.tab, 'create');
  assert.equal(afterFetch.formName, 'Sprint Focus');
  assert.equal(afterFetch.formDesc, 'Stay sharp');
  assert.equal(afterFetch.formStartDate, '2026-12-13');
  assert.equal(afterFetch.formEndDate, '2027-01-11', 'must NOT reset +30 Days back to 60 days (2027-02-10)');
  assert.deepEqual(afterFetch.selectedHabitIds, ['h1']);

  // Editing an existing season also preserves unsaved draft when parallel list/habit refresh lands
  let editDraft = createEditSeasonDraftState({
    season: {
      id: 's-1',
      name: 'Original Name',
      description: 'Desc',
      start_date: '2026-12-01',
      end_date: '2026-12-30',
      activeHabitIds: ['h1', 'h2'],
    },
    allHabits: habitsV1,
  });
  editDraft = applyUserDraftEdit(editDraft, {
    formName: 'Edited Name',
    formEndDate: computeSeasonEndDate('2026-12-01', 90),
    selectedHabitIds: ['h2'],
  });
  const afterParallelRefresh = reconcileSeasonModalAsyncUpdate(editDraft, {
    todayStr: '2026-12-13',
    allHabits: habitsV2,
    activeSeason: { id: 's-1', name: 'Original Name', start_date: '2026-12-01', end_date: '2026-12-30' },
    seasonsList: [{ id: 's-1', status: 'active', name: 'Original Name' }],
  });
  assert.equal(afterParallelRefresh.tab, 'create');
  assert.equal(afterParallelRefresh.editingSeasonId, 's-1');
  assert.equal(afterParallelRefresh.formName, 'Edited Name');
  assert.equal(afterParallelRefresh.formEndDate, '2027-02-28');
  assert.deepEqual(afterParallelRefresh.selectedHabitIds, ['h2']);
});

test('Audit Item 6 Repro B: manual early end freezes review at actual end date in user TZ, ignores post-end check-ins & updated_at, and preserves planned duration', async (t) => {
  const realDateNow = Date.now;
  let currentNowMs = Date.parse('2026-11-13T20:13:00Z'); // 2026-11-14 01:43 IST
  const OrigDate = Date;
  class MockDate extends OrigDate {
    constructor(...args) {
      if (args.length === 0) {
        super(currentNowMs);
      } else {
        super(...args);
      }
    }
    static now() {
      return currentNowMs;
    }
  }
  globalThis.Date = MockDate;
  t.after(() => {
    globalThis.Date = OrigDate;
    Date.now = realDateNow;
  });

  const dbState = {
    seasons: [
      {
        id: 's-early',
        user_id: 'u1',
        name: 'Winter 60',
        start_date: '2026-11-13',
        end_date: '2027-01-11', // 60 days planned
        status: 'active',
        ended_at: null,
        actual_end_date: null,
        created_at: '2026-11-13T01:00:00Z',
        updated_at: '2026-11-13T01:00:00Z',
      },
      {
        id: 's-natural',
        user_id: 'u1',
        name: 'Natural 10',
        start_date: '2026-11-01',
        end_date: '2026-11-10',
        status: 'active',
        ended_at: null,
        actual_end_date: null,
        created_at: '2026-11-01T01:00:00Z',
        updated_at: '2026-11-01T01:00:00Z',
      },
    ],
    habits: [
      { id: 'h-daily', user_id: 'u1', habit_name: 'Deep Work', frequency: 'Daily', status: 'active', season_id: 's-early', created_at: '2026-11-01T00:00:00Z' },
    ],
    season_habits: [
      { id: 'sh-1', user_id: 'u1', season_id: 's-early', habit_id: 'h-daily' },
      { id: 'sh-2', user_id: 'u1', season_id: 's-natural', habit_id: 'h-daily' },
    ],
    habit_tracking: [
      { id: 't1', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-11-13', status: true },
      { id: 't2', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-11-14', status: true },
      // Natural season had 1 completion during Nov 1-10
      { id: 't0', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-11-05', status: true },
    ],
  };
  createSeasonsDbMock(t, dbState, 'u1');

  // 1. Manually end s-early on Nov 14 IST (2026-11-13T20:13:00Z)
  const endRes = createMockRes();
  await seasonsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
    body: { action: 'end_season', id: 's-early' },
  }, endRes);
  assert.equal(endRes.statusCode, 200);
  assert.equal(dbState.seasons[0].status, 'ended');
  assert.equal(dbState.seasons[0].actual_end_date, '2026-11-14');
  assert.equal(dbState.seasons[0].ended_at, '2026-11-13T20:13:00.000Z');

  // 2. Fast-forward to Dec 13 IST; add check-ins after actual end (Nov 20 & Dec 12) + start a Next Season + edit ended season title (changes updated_at!)
  currentNowMs = Date.parse('2026-12-13T10:00:00Z');
  dbState.habit_tracking.push(
    { id: 't-after1', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-11-20', status: true },
    { id: 't-after2', user_id: 'u1', habit_id: 'h-daily', completion_date: '2026-12-12', status: true }
  );
  // Pause habit as if Next Season excluded it, and mutate updated_at via edit
  dbState.habits[0].status = 'paused';
  const editEndedRes = createMockRes();
  await seasonsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
    body: { action: 'edit', id: 's-early', name: 'Winter 60 Renamed' },
  }, editEndedRes);
  assert.equal(editEndedRes.statusCode, 200);
  assert.equal(dbState.seasons[0].updated_at, '2026-12-13T10:00:00.000Z');
  assert.equal(dbState.seasons[0].actual_end_date, '2026-11-14');

  // Open review of s-early on Dec 13 -> MUST still be frozen at Nov 14 (2 days elapsed, 2 completed, planned 60 days)
  const reviewEarly = createMockRes();
  await seasonsHandler({
    method: 'GET',
    query: { action: 'review', id: 's-early' },
    headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
  }, reviewEarly);
  assert.equal(reviewEarly.statusCode, 200);
  assert.equal(reviewEarly.body.totalDurationDays, 60, 'planned duration remains 60');
  assert.equal(reviewEarly.body.daysElapsed, 2, 'actual elapsed frozen at Nov 13..14 (not 31)');
  assert.equal(reviewEarly.body.daysCompleted, 2);
  assert.equal(reviewEarly.body.actualEndDate, '2026-11-14');
  assert.equal(reviewEarly.body.effectiveEndDate, '2026-11-14');
  assert.equal(reviewEarly.body.isEarlyEnded, true);
  assert.equal(reviewEarly.body.habitStats[0].completions, 2);
  assert.equal(reviewEarly.body.habitStats[0].expectedDays, 2);
  assert.equal(reviewEarly.body.habitStats[0].rate, 100);

  // Open review of s-natural (naturally expired Nov 10) on Dec 13 -> uses planned end 2026-11-10 (10 days elapsed)
  const reviewNatural = createMockRes();
  await seasonsHandler({
    method: 'GET',
    query: { action: 'review', id: 's-natural' },
    headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
  }, reviewNatural);
  assert.equal(reviewNatural.statusCode, 200);
  assert.equal(reviewNatural.body.totalDurationDays, 10);
  assert.equal(reviewNatural.body.daysElapsed, 10);
  assert.equal(reviewNatural.body.daysCompleted, 1);
  assert.equal(reviewNatural.body.effectiveEndDate, '2026-11-10');
  assert.equal(reviewNatural.body.isEarlyEnded, false);

  // Reactivating s-early clears ended_at / actual_end_date so active season resumes cleanly
  const reactivateRes = createMockRes();
  await seasonsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
    body: { action: 'reactivate', id: 's-early' },
  }, reactivateRes);
  assert.equal(reactivateRes.statusCode, 200);
  assert.equal(dbState.seasons[0].status, 'active');
  assert.equal(dbState.seasons[0].ended_at, null);
  assert.equal(dbState.seasons[0].actual_end_date, null);
});

test('Audit Item 6 Repro B edge cases: legacy unmigrated ended season, end before planned start, schema fallback, and no 1-of-0 habit rows', async (t) => {
  const dbState = {
    seasons: [
      {
        id: 's-active-no-cols',
        user_id: 'u1',
        name: 'Active Before SQL',
        start_date: '2026-12-01',
        end_date: '2026-12-30',
        status: 'active',
        season_id: 's-active-no-cols',
      },
      {
        id: 's-legacy-no-ts',
        user_id: 'u1',
        name: 'Legacy No End Date',
        start_date: '2026-11-10',
        end_date: '2026-12-20',
        status: 'ended',
        // ended_at & actual_end_date null/missing (legacy DB row before migration), updated_at bumped later
        updated_at: '2026-12-12T10:00:00Z',
      },
      {
        id: 's-ended-before-start',
        user_id: 'u1',
        name: 'Cancelled Early',
        start_date: '2026-12-20',
        end_date: '2027-01-18',
        status: 'ended',
        actual_end_date: '2026-12-13',
        ended_at: '2026-12-13T10:00:00Z',
      },
    ],
    habits: [
      // Weekly habit scheduled ONLY Mondays — logged off-schedule on Wednesday 2026-11-11
      { id: 'h-weekly', user_id: 'u1', habit_name: 'Weekly Sync', frequency: 'Weekly', days_of_week: [1], status: 'paused', season_id: 's-active-no-cols', created_at: '2026-11-01T00:00:00Z' },
    ],
    season_habits: [
      { id: 'sh-l', user_id: 'u1', season_id: 's-legacy-no-ts', habit_id: 'h-weekly' },
      { id: 'sh-e', user_id: 'u1', season_id: 's-ended-before-start', habit_id: 'h-weekly' },
    ],
    habit_tracking: [
      // Off-schedule Wednesday completion (must NEVER produce 1 of 0!)
      { id: 't-off', user_id: 'u1', habit_id: 'h-weekly', completion_date: '2026-11-11', status: true },
    ],
  };

  // Test strict schema requirement: when ended_at/actual_end_date columns do not exist yet, end_season MUST return 503 and leave season active
  createSeasonsDbMock(t, dbState, 'u1', { missingEndColumns: true });

  const endFallbackRes = createMockRes();
  await seasonsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
    body: { action: 'end_season', id: 's-active-no-cols' },
  }, endFallbackRes);
  assert.equal(endFallbackRes.statusCode, 503, 'end_season must refuse status-only fallback and return 503 when migration is missing');
  assert.match(endFallbackRes.body.error, /seasons_ended_at\.sql/);
  assert.equal(dbState.seasons[0].status, 'active', 'Season must remain active after 503');
  assert.equal(dbState.habits[0].status, 'paused', 'Habits must remain untouched after 503');

  // Legacy ended season review without recorded end date MUST explicitly report unknown actual end and not fabricate elapsed metrics
  const legacyRes = createMockRes();
  await seasonsHandler({
    method: 'GET',
    query: { action: 'review', id: 's-legacy-no-ts' },
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
  }, legacyRes);
  assert.equal(legacyRes.statusCode, 200);
  assert.equal(legacyRes.body.isActualEndUnknown, true);
  assert.equal(legacyRes.body.actualEndDate, null);
  assert.equal(legacyRes.body.daysElapsed, null);
  assert.equal(legacyRes.body.overallRate, null);
  assert.equal(legacyRes.body.endDateSource, 'unknown_legacy_end');
  assert.equal(legacyRes.body.habitStats[0].completions, null);
  assert.equal(legacyRes.body.habitStats[0].expectedDays, null);

  // Manually ended BEFORE planned start must return hasStarted=false, daysElapsed=0, zero completions, not negative elapsed days
  const beforeStartRes = createMockRes();
  await seasonsHandler({
    method: 'GET',
    query: { action: 'review', id: 's-ended-before-start' },
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
  }, beforeStartRes);
  assert.equal(beforeStartRes.statusCode, 200);
  assert.equal(beforeStartRes.body.hasStarted, false);
  assert.equal(beforeStartRes.body.daysElapsed, 0);
  assert.equal(beforeStartRes.body.daysCompleted, 0);
  assert.equal(beforeStartRes.body.dayLabel, 'Ended before start');
});
