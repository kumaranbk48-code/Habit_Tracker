import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import { computeDayHabitStats, countHabitEligibleDaysInRange } from '../src/lib/habitEligibility.js';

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

test('FIX 4: pausing a habit preserves past day completions, denominators, percentages, and heatmap history', async (t) => {
  const pastDay = '2026-12-10';
  const today = '2026-12-12';
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Active', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Paused', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00.000Z', archived_at: null },
  ];

  // 1. Past day, 2 habits both completed, one now paused -> completed 2, possible 2, percent 100
  const bothDonePast = [
    { habit_id: 'h1', completion_date: pastDay, status: true },
    { habit_id: 'h2', completion_date: pastDay, status: true },
  ];
  const pastBoth = computeDayHabitStats(habits, bothDonePast, pastDay, {
    timeZone: 'UTC',
    includePaused: false,
    todayYMD: today,
  });
  assert.equal(pastBoth.completed, 2);
  assert.equal(pastBoth.possible, 2);
  assert.equal(pastBoth.percent, 100);
  assert.equal(pastBoth.isPerfectDay, true);

  // 2. Past day, 2 habits, only the paused one completed -> completed 1, possible 2, percent 50
  const onlyPausedPast = [
    { habit_id: 'h2', completion_date: pastDay, status: true },
  ];
  const pastPausedOnly = computeDayHabitStats(habits, onlyPausedPast, pastDay, {
    timeZone: 'UTC',
    includePaused: false,
    todayYMD: today,
  });
  assert.equal(pastPausedOnly.completed, 1);
  assert.equal(pastPausedOnly.possible, 2);
  assert.equal(pastPausedOnly.percent, 50);
  assert.equal(pastPausedOnly.isPerfectDay, false);

  // 3. Past day, 2 habits, 1 done (active), then pause the undone one -> isPerfectDay stays false (today flips to true)
  const onlyActivePast = [
    { habit_id: 'h1', completion_date: pastDay, status: true },
  ];
  const pastNotPerfect = computeDayHabitStats(habits, onlyActivePast, pastDay, {
    timeZone: 'UTC',
    includePaused: false,
    todayYMD: today,
  });
  assert.equal(pastNotPerfect.completed, 1);
  assert.equal(pastNotPerfect.possible, 2);
  assert.equal(pastNotPerfect.isPerfectDay, false);

  // 4. Today with the same data -> possible counts only active habit (1), so 1 active done today isPerfectDay true
  const onlyActiveToday = [
    { habit_id: 'h1', completion_date: today, status: true },
  ];
  const todayStats = computeDayHabitStats(habits, onlyActiveToday, today, {
    timeZone: 'UTC',
    includePaused: false,
    todayYMD: today,
  });
  assert.equal(todayStats.completed, 1);
  assert.equal(todayStats.possible, 1);
  assert.equal(todayStats.percent, 100);
  assert.equal(todayStats.isPerfectDay, true);

  // countHabitEligibleDaysInRange across 2026-12-08..2026-12-12: 4 past days count (Dec 8..11), Dec 12 (today) excluded
  const pausedEligibleDays = countHabitEligibleDaysInRange(habits[1], '2026-12-08', '2026-12-12', {
    timeZone: 'UTC',
    includePaused: false,
    todayYMD: today,
  });
  assert.equal(pausedEligibleDays, 4, 'Paused habit counts past days before todayYMD and excludes todayYMD+');

  // 5. Heatmap API returns past date with completed 2 and total 2
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in() { return chain; },
      gte() { return chain; },
      lte() { return chain; },
      order() { return chain; },
      range(from) {
        if (from > 0) return Promise.resolve({ data: [], error: null });
        if (table === 'habits') return Promise.resolve({ data: habits, error: null });
        if (table === 'habit_tracking') return Promise.resolve({ data: bothDonePast, error: null });
        return Promise.resolve({ data: [], error: null });
      },
    };
    return chain;
  });

  await withMockedClock('2026-12-12T12:00:00.000Z', async () => {
    const res = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalHabits, 1, 'Today active totalHabits remains 1');
    assert.deepEqual(res.body.data[pastDay], { completed: 2, total: 2 });
  });
});
