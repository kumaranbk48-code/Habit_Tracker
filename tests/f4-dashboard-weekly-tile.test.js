import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler from '../api/_routes/dashboard.js';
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
    const matches = (row) => {
      for (const [k, v] of eqFilters) {
        if (row[k] !== v) return false;
      }
      for (const [k, vals] of inFilters) {
        if (!vals.includes(row[k])) return false;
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
      order() { return chain; },
      range(from, to) { return exec().then((r) => ({ ...r, data: r.data.slice(from, to + 1) })); },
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

test('F4: Dashboard Weekly Completion tile computes real done/possible for current week up to today and removes hard-coded "↑ 12%"', async (t) => {
  assert.equal(typeof habitEligibility.computeWeeklyCompletionSummary, 'function');

  // Today = Wednesday 2026-12-09. Current week starts Sunday 2026-12-06 (4 days: Dec 6, 7, 8, 9).
  // Last week: Sun 2026-11-29..Sat 2026-12-05 (7 days).
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-11-25T00:00:00Z' },
    { id: 'h2', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-11-25T00:00:00Z' },
  ];
  // Current week Dec 6..9 (possible = 4 * 2 = 8):
  // Done: 2 on Dec 6, 2 on Dec 7, 1 on Dec 8, 1 on Dec 9 = 6 / 8 = 75% (even though today Dec 9 alone is 1/2 = 50%!)
  // Previous week Nov 29..Dec 5 (possible = 7 * 2 = 14): 7 done -> 50% -> delta = +25%
  const tracking = [
    { id: 'w1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-06', status: true },
    { id: 'w2', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-06', status: true },
    { id: 'w3', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-07', status: true },
    { id: 'w4', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-07', status: true },
    { id: 'w5', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-08', status: true },
    { id: 'w6', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-09', status: true },
    // 7 completions last week (Nov 29..Dec 5) = 7/14 = 50%
    { id: 'p1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-29', status: true },
    { id: 'p2', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-30', status: true },
    { id: 'p3', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-01', status: true },
    { id: 'p4', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-02', status: true },
    { id: 'p5', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-03', status: true },
    { id: 'p6', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-04', status: true },
    { id: 'p7', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-05', status: true },
  ];

  const weekly = habitEligibility.computeWeeklyCompletionSummary(habits, tracking, '2026-12-09', { timeZone: 'UTC' });
  assert.equal(weekly.done, 6);
  assert.equal(weekly.possible, 8);
  assert.equal(weekly.rate, 75, 'Current week completion rate must be 6/8 = 75%, not today 50%');
  assert.equal(weekly.previousRate, 50);
  assert.equal(weekly.delta, 25);

  createDbMock(t, { habits, habit_tracking: tracking, goals: [] }, 'u1', 'UTC');
  await withMockedClock('2026-12-09T12:00:00.000Z', async () => {
    const res = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.weeklyCompletionRate, 75);
    assert.equal(res.body.weeklyCompleted, 6);
    assert.equal(res.body.weeklyPossible, 8);
    assert.equal(res.body.weeklyDelta, 25);
  });

  const dashCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.equal(dashCode.includes('↑ 12%'), false, 'Dashboard.jsx must not have hard-coded "↑ 12%"');
  assert.ok(dashCode.includes('computeWeeklyCompletionSummary'), 'Dashboard.jsx must use computeWeeklyCompletionSummary');
});
