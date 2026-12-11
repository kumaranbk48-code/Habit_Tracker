import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import reportsHandler, { computeEffectiveReportWindow } from '../api/_routes/reports.js';
import { calculateMonthlyAnalytics } from '../src/lib/calendarLogic.js';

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

test('F3: custom range caps at today, pre-creation days contribute 0 possible, Nov 2026 (2 habits Nov 14, 3 done) gives 3/34 = 9% matching Calendar, and future-created habits omitted', async (t) => {
  // 1. Custom range capped at today
  const customWin = computeEffectiveReportWindow({
    type: 'custom',
    fromDate: '2026-12-01',
    toDate: '2026-12-20',
    today: '2026-12-09',
  });
  assert.equal(customWin.fromDate, '2026-12-01');
  assert.equal(customWin.toDate, '2026-12-09');
  assert.equal(customWin.daysCount, 9);

  // 2. Nov 2026 example + future habit created in Dec 2026
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Read', status: 'active', target_frequency: 'Daily', created_at: '2026-11-14T08:00:00Z', archived_at: null },
    { id: 'h2', user_id: 'u1', habit_name: 'Walk', status: 'active', target_frequency: 'Daily', created_at: '2026-11-14T08:00:00Z', archived_at: null },
    { id: 'h-future', user_id: 'u1', habit_name: 'Future Habit', status: 'active', target_frequency: 'Daily', created_at: '2026-12-05T08:00:00Z', archived_at: null },
  ];
  const tracking = [
    { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-14', status: true },
    { id: 't2', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-15', status: true },
    { id: 't3', user_id: 'u1', habit_id: 'h2', completion_date: '2026-11-16', status: true },
  ];

  const state = {
    habits,
    habit_tracking: tracking,
    goals: [],
  };
  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-09T12:00:00.000Z', async () => {
    const repRes = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'monthly', fromDate: '2026-11-01', toDate: '2026-11-30' },
    }, repRes);

    assert.equal(repRes.statusCode, 200);
    assert.equal(repRes.body.daysCount, 30);
    assert.equal(repRes.body.totalCompletions, 3);
    // Nov 1..13 = 0 possible; Nov 14..30 = 17 days * 2 habits = 34 possible; 3/34 = 9%
    assert.equal(repRes.body.totalPossible, 34, 'Pre-creation days must contribute 0 possible, not today habit count');
    assert.equal(repRes.body.completionRate, 9);

    const nov10 = repRes.body.dailyBreakdown.find((d) => d.date === '2026-11-10');
    assert.equal(nov10.possible, 0);
    assert.equal(nov10.rate, 0);

    // Future-created habit (created Dec 5) MUST be omitted from Nov 2026 habitStats
    assert.equal(repRes.body.habitStats.some((s) => s.id === 'h-future'), false);

    // Per-habit rate uses 17 eligible days (not 30 days)
    const h1Stat = repRes.body.habitStats.find((s) => s.id === 'h1');
    const h2Stat = repRes.body.habitStats.find((s) => s.id === 'h2');
    assert.equal(h1Stat.rate, 12, '2/17 = 12%');
    assert.equal(h2Stat.rate, 6, '1/17 = 6%');

    // Matches Calendar monthly calculation for Nov 2026 (month index 10)
    const cal = calculateMonthlyAnalytics(habits, tracking, 2026, 10, '2026-12-09');
    assert.equal(cal.totalScheduledOpportunities, repRes.body.totalPossible);
    assert.equal(cal.completedScheduledOpportunities, repRes.body.totalCompletions);
    assert.equal(cal.completionRate, repRes.body.completionRate);
  });
});
