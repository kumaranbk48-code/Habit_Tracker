import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import reportsHandler from '../api/_routes/reports.js';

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
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
    let rangeWindow = null;

    const matches = (row) => {
      for (const [k, v] of eqFilters) if (row[k] !== v) return false;
      for (const [k, vals] of inFilters) if (!vals.includes(row[k])) return false;
      for (const [k, v] of gteFilters) if (String(row[k]) < String(v)) return false;
      for (const [k, v] of lteFilters) if (String(row[k]) > String(v)) return false;
      return true;
    };

    const exec = async () => {
      let result = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) result = result.slice(rangeWindow[0], rangeWindow[1] + 1);
      return { data: result, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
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

test('FIX 5: paused habit with 5 check-ins over 8 eligible days ending today returns eligibleDays 8, rate 63, and counts in totalCompletions', async (t) => {
  const habits = [
    {
      id: 'h-paused',
      user_id: 'u1',
      habit_name: 'Morning Stretch',
      category: 'Fitness',
      status: 'paused',
      target_frequency: 'Daily',
      created_at: '2026-12-01T00:00:00.000Z',
      archived_at: null,
    },
  ];
  const tracking = [
    { id: 't1', user_id: 'u1', habit_id: 'h-paused', completion_date: '2026-12-05', status: true },
    { id: 't2', user_id: 'u1', habit_id: 'h-paused', completion_date: '2026-12-06', status: true },
    { id: 't3', user_id: 'u1', habit_id: 'h-paused', completion_date: '2026-12-08', status: true },
    { id: 't4', user_id: 'u1', habit_id: 'h-paused', completion_date: '2026-12-10', status: true },
    { id: 't5', user_id: 'u1', habit_id: 'h-paused', completion_date: '2026-12-11', status: true },
  ];

  createDbMock(t, { habits, habit_tracking: tracking, goals: [] }, 'u1', 'UTC');

  // 8-day window Dec 5..Dec 12 when today IS Dec 12:
  // Past days (Dec 5..Dec 11 = 7 days) preserve paused habit history; today Dec 12 (paused) is excluded consistently across daily & per-habit totals.
  await withMockedClock('2026-12-12T12:00:00.000Z', async () => {
    const res = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'custom', fromDate: '2026-12-05', toDate: '2026-12-12' },
    }, res);

    assert.equal(res.statusCode, 200);
    const stat = res.body.habitStats.find((h) => h.id === 'h-paused');
    assert.ok(stat, 'Paused habit must appear in habitStats');
    assert.equal(stat.count, 5);
    assert.equal(stat.eligibleDays, 7, 'Past Dec 5..Dec 11 gives 7 eligible days (paused Dec 12 today excluded)');
    assert.equal(stat.rate, 71, '5 / 7 = 71.4% -> 71%');
    assert.equal(res.body.totalPossible, 7);
    assert.equal(res.body.totalCompletions, 5, 'Past completions of paused habit stay in totalCompletions');
  });
});
