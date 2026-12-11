import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import heatmapHandler from '../api/_routes/heatmap.js';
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

    const exec = async () => ({
      data: (state[table] || []).filter(matches).map((r) => ({ ...r })),
      error: null,
    });

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) {
        return exec().then((r) => ({ ...r, data: r.data.slice(from, to + 1) }));
      },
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

test('F7: heatmap uses per-day eligible habit denominator and caps displayed % and intensity level at 100%', async (t) => {
  assert.equal(typeof habitEligibility.getHeatmapLevel, 'function');

  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Habit 1', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Habit 2', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h3', user_id: 'u1', habit_name: 'Habit 3', status: 'active', target_frequency: 'Daily', created_at: '2026-12-05T00:00:00Z', archived_at: null },
  ];
  const tracking = [
    // Nov 10: only h1 existed (1/1 = 100%, NOT 1/3 = 33%)
    { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-10', status: true },
    // Dec 2: h1 and h2 existed (2/2 = 100%, NOT 2/3 = 67%)
    { id: 't2', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-02', status: true },
    { id: 't3', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-02', status: true },
    // Dec 6: all 3 existed, 1 completed (1/3 = 33%)
    { id: 't4', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-06', status: true },
  ];

  createDbMock(t, { habits, habit_tracking: tracking }, 'u1', 'UTC');

  await withMockedClock('2026-12-09T12:00:00.000Z', async () => {
    const res = createMockRes();
    await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.totalHabits, 3);

    assert.deepEqual(res.body.data['2026-11-10'], { completed: 1, total: 1 });
    assert.deepEqual(res.body.data['2026-12-02'], { completed: 2, total: 2 });
    assert.deepEqual(res.body.data['2026-12-06'], { completed: 1, total: 3 });

    // Tooltip math uses dayData.total even though fallback totalHabits is 3
    assert.deepEqual(habitEligibility.computeHeatmapCellStats(res.body.data['2026-11-10'], 3), { completed: 1, total: 1, pct: 100 });
    assert.deepEqual(habitEligibility.computeHeatmapCellStats(res.body.data['2026-12-02'], 3), { completed: 2, total: 2, pct: 100 });
    assert.deepEqual(habitEligibility.computeHeatmapCellStats(res.body.data['2026-12-06'], 3), { completed: 1, total: 3, pct: 33 });

    // Over-100% completions cap cleanly at 100% and level 4
    assert.deepEqual(habitEligibility.computeHeatmapCellStats({ completed: 4, total: 2 }, 3), { completed: 4, total: 2, pct: 100 });
    assert.equal(habitEligibility.getHeatmapLevel(4, 2), 4);
    assert.equal(habitEligibility.getHeatmapLevel(1, 0), 4);
    assert.equal(habitEligibility.getHeatmapLevel(0, 3), 0);

    const heatmapUi = fs.readFileSync(path.join(ROOT, 'src', 'components', 'HabitHeatmap.jsx'), 'utf8');
    assert.ok(heatmapUi.includes('getHeatmapLevel'));
  });
});
