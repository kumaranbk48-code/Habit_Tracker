import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { computePerfectDayCount, invalidateDashboardCache } from '../api/_routes/dashboard.js';
import { computeDayHabitStats } from '../src/lib/habitEligibility.js';
import * as habitProgress from '../src/lib/habitProgress.js';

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

test('FIX 11: paused habits do not erase past perfect days, past-day stats remain 2/3/67, and formatTodayCounts caps counters', async (t) => {
  const habits = [
    { id: 'a', user_id: 'u1', habit_name: 'Habit A', status: 'active', target_frequency: 'Daily', created_at: '2026-12-04T00:00:00.000Z', archived_at: null },
    { id: 'b', user_id: 'u1', habit_name: 'Habit B', status: 'active', target_frequency: 'Daily', created_at: '2026-12-04T00:00:00.000Z', archived_at: null },
    { id: 'c', user_id: 'u1', habit_name: 'Habit C', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-04T00:00:00.000Z', archived_at: null },
  ];

  const tracking = [];
  for (let day = 4; day <= 13; day++) {
    const dateStr = `2026-12-${String(day).padStart(2, '0')}`;
    tracking.push({ id: `ta-${day}`, user_id: 'u1', habit_id: 'a', completion_date: dateStr, status: true });
    tracking.push({ id: `tb-${day}`, user_id: 'u1', habit_id: 'b', completion_date: dateStr, status: true });
    if (day <= 8) {
      tracking.push({ id: `tc-${day}`, user_id: 'u1', habit_id: 'c', completion_date: dateStr, status: true });
    }
  }

  // 1. computePerfectDayCount preserves all 10 perfect days (6 would drop Dec 9-13 before fix)
  assert.equal(
    computePerfectDayCount(habits, tracking, 'UTC', { todayYMD: '2026-12-13' }),
    10
  );

  // 2. Unchanged past-day stat (2026-12-10): paused habit c counts in denominator (2/3, 67%, not perfect)
  const rowsDec10 = tracking.filter((r) => r.completion_date === '2026-12-10');
  const dec10Stats = computeDayHabitStats(habits, rowsDec10, '2026-12-10', {
    timeZone: 'UTC',
    todayYMD: '2026-12-13',
  });
  assert.equal(dec10Stats.completed, 2);
  assert.equal(dec10Stats.possible, 3);
  assert.equal(dec10Stats.percent, 67);
  assert.equal(dec10Stats.isPerfectDay, false);

  // Today (2026-12-13): paused habit excluded from possible -> 2/2, 100%, perfect
  const rowsDec13 = tracking.filter((r) => r.completion_date === '2026-12-13');
  const dec13Stats = computeDayHabitStats(habits, rowsDec13, '2026-12-13', {
    timeZone: 'UTC',
    todayYMD: '2026-12-13',
  });
  assert.equal(dec13Stats.completed, 2);
  assert.equal(dec13Stats.possible, 2);
  assert.equal(dec13Stats.percent, 100);
  assert.equal(dec13Stats.isPerfectDay, true);

  // 3. Through /api/dashboard handler: perfectDayCount = 10
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase, 'from', (table) => {
    const map = { habits, habit_tracking: tracking, goals: [], goal_milestones: [] };
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      order() { return chain; },
      range(from) { return Promise.resolve({ data: from > 0 ? [] : (map[table] || []), error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: map[table] || [], error: null }).then(resolve, reject); },
    };
    return chain;
  });

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    invalidateDashboardCache('u1');
    const res = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.perfectDayCount, 10);
  });

  // 4. formatTodayCounts cases
  assert.equal(typeof habitProgress.formatTodayCounts, 'function');
  assert.deepEqual(habitProgress.formatTodayCounts(4, 3), { completed: 3, possible: 3, percent: 100 });
  assert.deepEqual(habitProgress.formatTodayCounts(1, 0), { completed: 0, possible: 0, percent: 0 });
  assert.deepEqual(habitProgress.formatTodayCounts(2, 3), { completed: 2, possible: 3, percent: 67 });
  assert.deepEqual(habitProgress.formatTodayCounts(0, 0), { completed: 0, possible: 0, percent: 0 });

  // 5. UI files call formatTodayCounts
  for (const rel of [
    'src/pages/Dashboard.jsx',
    'src/pages/Habits.jsx',
    'src/pages/CalendarPage.jsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.includes('formatTodayCounts('), `${rel} must call formatTodayCounts(...)`);
  }
});
