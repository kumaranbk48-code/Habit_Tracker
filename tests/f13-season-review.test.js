import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import seasonsHandler from '../api/_routes/seasons.js';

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
    let wantSingle = false;
    let wantMaybeSingle = false;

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

    const exec = async () => {
      const matched = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] || null, error: null };
      }
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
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

test('F13: season review uses max(start, created_at), never falls back to all habits, and shows "Starts in N days" before start', async (t) => {
  const habits = [
    { id: 'h1', user_id: 'u1', habit_name: 'Old Habit', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z' },
    { id: 'h2', user_id: 'u1', habit_name: 'Mid Habit', status: 'active', target_frequency: 'Daily', created_at: '2026-12-05T00:00:00Z' },
    { id: 'h3', user_id: 'u1', habit_name: 'Paused Habit', status: 'paused', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z' },
    { id: 'h-outside', user_id: 'u1', habit_name: 'Outside Habit', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z' },
  ];

  // Season dec 1..dec 9 with 0 assigned habits in season_habits (must NOT fall back to all 4 habits!)
  const emptySeason = {
    id: 's-empty',
    user_id: 'u1',
    name: 'Empty Season',
    start_date: '2026-12-01',
    end_date: '2026-12-09',
    status: 'active',
  };

  // Season dec 1..dec 20 with h1 (9 eligible days Dec 1..9), h2 (5 eligible days Dec 5..9), h3 paused (8 past days Dec 1..8 count per FIX 4, Dec 9 excluded)
  const activeSeason = {
    id: 's-active',
    user_id: 'u1',
    name: 'December Sprint',
    start_date: '2026-12-01',
    end_date: '2026-12-20',
    status: 'active',
  };

  // Upcoming season starting Dec 14 (5 days after Dec 9!)
  const futureSeason = {
    id: 's-future',
    user_id: 'u1',
    name: 'Mid-Dec Focus',
    start_date: '2026-12-14',
    end_date: '2027-01-12',
    status: 'active',
  };

  const state = {
    habits,
    habit_tracking: [
      { id: 't1', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-05', status: true },
      { id: 't2', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-06', status: true },
      { id: 't3', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-07', status: true },
      { id: 't4', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-09', status: true },
    ],
    seasons: [activeSeason, futureSeason, emptySeason],
    season_habits: [
      { season_id: 's-active', habit_id: 'h1', user_id: 'u1', habits: habits[0] },
      { season_id: 's-active', habit_id: 'h2', user_id: 'u1', habits: habits[1] },
      { season_id: 's-active', habit_id: 'h3', user_id: 'u1', habits: habits[2] },
    ],
  };

  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-09T12:00:00.000Z', async () => {
    // 1. Empty season_habits must NEVER fall back to all user habits
    const emptyRes = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's-empty' },
    }, emptyRes);
    assert.equal(emptyRes.statusCode, 200);
    assert.equal(emptyRes.body.habitStats.length, 0, 'Must never fall back to all habits when season has none');
    assert.equal(emptyRes.body.overallRate, 0);

    // 2. Active season uses max(season start, habit created_at) excluding paused habits
    const revRes = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's-active' },
    }, revRes);
    assert.equal(revRes.statusCode, 200);
    assert.equal(revRes.body.daysElapsed, 9);
    const h1Stat = revRes.body.habitStats.find((s) => s.id === 'h1');
    const h2Stat = revRes.body.habitStats.find((s) => s.id === 'h2');
    const h3Stat = revRes.body.habitStats.find((s) => s.id === 'h3');
    assert.equal(h1Stat.expectedDays, 9);
    assert.equal(h2Stat.expectedDays, 5, 'h2 created Dec 5 only has 5 eligible days through Dec 9, not 9');
    assert.equal(h2Stat.rate, 60, '3 / 5 = 60%');
    assert.equal(h3Stat.expectedDays, 8, 'Paused habit keeps past days Dec 1..8 (< Dec 9) and excludes today Dec 9');
    assert.equal(revRes.body.overallRate, Math.round((4 / 22) * 100));

    // 3. Future season returns "Starts in 5 days" and dayNumber 0 / progressPct 0 before start
    const listRes = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: {},
    }, listRes);
    assert.equal(listRes.statusCode, 200);
    const futureItem = listRes.body.seasons.find((s) => s.id === 's-future');
    assert.equal(futureItem.hasStarted, false);
    assert.equal(futureItem.daysUntilStart, 5);
    assert.equal(futureItem.dayNumber, 0);
    assert.equal(futureItem.progressPct, 0);
    assert.equal(futureItem.dayLabel, 'Starts in 5 days');

    const futureRev = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's-future' },
    }, futureRev);
    assert.equal(futureRev.statusCode, 200);
    assert.equal(futureRev.body.daysElapsed, 0);
    assert.equal(futureRev.body.daysUntilStart, 5);

    // 4. UI components display "Starts in N days" when season starts in future
    for (const rel of ['src/components/SeasonBar.jsx', 'src/components/SeasonManagerModal.jsx', 'src/pages/Dashboard.jsx']) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(code.includes('Starts in '), `${rel} must display Starts in N days before start`);
    }
  });
});
