import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, {
  computePerfectDayCount,
  countActiveGoals,
  invalidateDashboardCache,
} from '../api/_routes/dashboard.js';
import trackingHandler from '../api/_routes/tracking.js';
import { computeHabitProgressSummary } from '../src/lib/habitProgress.js';
import { calculateXP } from '../src/hooks/useGamification.js';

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

function createTableMock(t, state, currentUser = 'u1') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    const gteFilters = {};
    const lteFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) {
        rows = rows.filter((r) => r[k] === v);
      }
      for (const [k, vals] of Object.entries(inFilters)) {
        rows = rows.filter((r) => vals.includes(r[k]));
      }
      for (const [k, val] of Object.entries(gteFilters)) {
        rows = rows.filter((r) => String(r[k]) >= String(val));
      }
      for (const [k, val] of Object.entries(lteFilters)) {
        rows = rows.filter((r) => String(r[k]) <= String(val));
      }
      return rows;
    };

    const execute = async () => {
      if (insertPayload) {
        const row = { id: `${table}-${Date.now()}`, ...insertPayload };
        state[table].push(row);
        return { data: { ...row }, error: null };
      }
      if (updatePayload) {
        const matched = applyFilters();
        const updated = [];
        for (const r of matched) {
          Object.assign(r, updatePayload);
          updated.push({ ...r });
        }
        return { data: wantSingle ? (updated[0] || null) : updated, error: null };
      }
      const matched = applyFilters();
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null };
      }
      return { data: matched.map((r) => ({ ...r })), error: null };
    };

    const builder = {
      select() { return builder; },
      eq(k, v) { filters[k] = v; return builder; },
      in(k, v) { inFilters[k] = v; return builder; },
      gte(k, v) { gteFilters[k] = v; return builder; },
      lte(k, v) { lteFilters[k] = v; return builder; },
      order() { return builder; },
      range(from, to) {
        return execute().then((res) => ({
          ...res,
          data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data,
        }));
      },
      insert(payload) { insertPayload = Array.isArray(payload) ? payload[0] : payload; return builder; },
      update(payload) { updatePayload = payload; return builder; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
    };

    return builder;
  });
}

test('FIX 1: adding a new habit preserves past perfect days and XP', async (t) => {
  const habits = [
    { id: 'h1', user_id: 'u1', created_at: '2026-12-03T08:00:00.000Z', archived_at: null },
  ];
  const tracking = [
    { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-03', status: true },
  ];

  assert.equal(computePerfectDayCount(habits, tracking, 'UTC'), 1);

  const state = {
    habits: [...habits],
    habit_tracking: [...tracking],
    goals: [],
  };
  createTableMock(t, state);

  const resBefore = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} },
    resBefore
  );
  assert.equal(resBefore.statusCode, 200);
  const xpBefore = calculateXP(resBefore.body);
  assert.equal(resBefore.body.perfectDayCount, 1);

  // Add second habit created today (2026-12-06)
  state.habits.push({
    id: 'h2',
    user_id: 'u1',
    created_at: '2026-12-06T09:00:00.000Z',
    archived_at: null,
  });
  invalidateDashboardCache('u1');

  const resAfter = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} },
    resAfter
  );
  assert.equal(resAfter.statusCode, 200);
  const xpAfter = calculateXP(resAfter.body);

  assert.equal(resAfter.body.perfectDayCount, 1, 'Day-3 remains perfect after adding habit today');
  assert.equal(xpAfter, xpBefore, 'XP must not drop when adding a new habit');

  // Day where 1 of 2 existing habits was completed is NOT perfect
  state.habit_tracking.push({
    id: 't2',
    user_id: 'u1',
    habit_id: 'h1',
    completion_date: '2026-12-06',
    status: true,
  });
  assert.equal(computePerfectDayCount(state.habits, state.habit_tracking, 'UTC'), 1);

  // Archived habit still counts through archived_at date inclusive (Dec 4 & Dec 5), then drops out on Dec 6
  const archiveHabits = [
    { id: 'h1', created_at: '2026-12-01T00:00:00Z', archived_at: '2026-12-05T14:00:00Z' },
    { id: 'h2', created_at: '2026-12-01T00:00:00Z', archived_at: null },
  ];
  const archiveTracking = [
    { habit_id: 'h1', completion_date: '2026-12-04', status: true },
    { habit_id: 'h2', completion_date: '2026-12-04', status: true },
    { habit_id: 'h2', completion_date: '2026-12-05', status: true }, // Dec 5 has h1 still eligible (archive day inclusive) -> 1/2 not perfect
    { habit_id: 'h2', completion_date: '2026-12-06', status: true }, // Dec 6 is after Dec 5 -> only h2 eligible -> 1/1 perfect
  ];
  assert.equal(computePerfectDayCount(archiveHabits, archiveTracking, 'UTC'), 2);
});

test('FIX 2: Habits progress banner & perfect-day calculation ignore paused habits and handle 0 active', () => {
  const habitsWithPaused = [
    { id: 'h1', habit_name: 'Read', status: 'active' },
    { id: 'h2', habit_name: 'Run', status: 'paused' },
    { id: 'h3', habit_name: 'Meditate', status: 'paused' },
  ];
  const tracking = [
    { habit_id: 'h1', status: true },
    { habit_id: 'h2', status: true }, // paused habit completion must be ignored
  ];

  const summary = computeHabitProgressSummary(habitsWithPaused, tracking);
  assert.equal(summary.activeCount, 1);
  assert.equal(summary.completedCount, 1);
  assert.equal(summary.percent, 100);
  assert.equal(summary.isPerfectDay, true);
  assert.equal(summary.hasZeroActive, false);

  // Unpausing h2 drops percent to 50 and clears perfect day
  const unpaused = habitsWithPaused.map((h) => (h.id === 'h2' ? { ...h, status: 'active' } : h));
  const afterResume = computeHabitProgressSummary(unpaused, [{ habit_id: 'h1', status: true }]);
  assert.equal(afterResume.activeCount, 2);
  assert.equal(afterResume.completedCount, 1);
  assert.equal(afterResume.percent, 50);
  assert.equal(afterResume.isPerfectDay, false);

  // All habits paused edge case: no NaN / Infinity
  const allPaused = habitsWithPaused.map((h) => ({ ...h, status: 'paused' }));
  const zeroSummary = computeHabitProgressSummary(allPaused, []);
  assert.equal(zeroSummary.activeCount, 0);
  assert.equal(Number.isFinite(zeroSummary.percent), true);
  assert.equal(zeroSummary.percent, 0);
  assert.equal(zeroSummary.isPerfectDay, false);
  assert.equal(zeroSummary.hasZeroActive, true);
});

test('FIX 3: paused habit completion is blocked in UI components and rejected 400 on /api/tracking until resumed', async (t) => {
  const state = {
    habits: [{ id: 'h1', user_id: 'u1', tracking_type: 'boolean', target_quantity: null, status: 'paused', archived_at: null }],
    habit_tracking: [],
    reminder_events: [],
  };
  createTableMock(t, state);

  const today = new Date().toISOString().split('T')[0];

  const pausedRes = createMockRes();
  await trackingHandler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { habit_id: 'h1', completion_date: today, status: true },
    },
    pausedRes
  );
  assert.equal(pausedRes.statusCode, 400);
  assert.match(pausedRes.body.error, /paused/i);
  assert.equal(state.habit_tracking.length, 0, 'Must not insert completion for paused habit');

  // After resume -> completing succeeds
  state.habits[0].status = 'active';
  const activeRes = createMockRes();
  await trackingHandler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { habit_id: 'h1', completion_date: today, status: true },
    },
    activeRes
  );
  assert.equal(activeRes.statusCode, 200);
  assert.equal(state.habit_tracking.length, 1);

  const habitsCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Habits.jsx'), 'utf8');
  const tableCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'HabitGroupTable.jsx'), 'utf8');
  assert.ok(habitsCode.includes("habit.status === 'paused' ? ("), 'Habits.jsx hides Mark Done & QuantityTracker when paused');
  assert.ok(habitsCode.includes('No active habits'), 'Habits.jsx renders clean zero-active banner state');
  assert.ok(tableCode.includes("habit.status === 'paused' ? ("), 'HabitGroupTable.jsx hides Mark Done & QuantityTracker when paused');
});

test('FIX 4: Dashboard returns activeGoals excluding Completed and On Hold and renders it', async (t) => {
  assert.equal(
    countActiveGoals([
      { status: 'In Progress' },
      { status: 'Not Started' },
      { status: 'Completed' },
      { status: 'On Hold' },
    ]),
    2
  );

  const state = {
    habits: [],
    habit_tracking: [],
    goals: [
      { id: 'g1', user_id: 'u1', status: 'In Progress' },
      { id: 'g2', user_id: 'u1', status: 'Completed' },
      { id: 'g3', user_id: 'u1', status: 'On Hold' },
      { id: 'g4', user_id: 'u1', status: 'In Progress' },
    ],
  };
  createTableMock(t, state);

  const res = createMockRes();
  await dashboardHandler(
    { method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} },
    res
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.activeGoals, 2);
  assert.equal(res.body.completedGoals, 1);
  assert.equal(res.body.totalGoals, 4);

  const dashboardCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.ok(dashboardCode.includes('stats?.activeGoals ?? 0'), 'Dashboard displays activeGoals next to Active Goals');
});
