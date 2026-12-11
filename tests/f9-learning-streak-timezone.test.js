import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import goalsHandler from '../api/_routes/goals.js';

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

function createDbMock(t, state, currentUser = 'u1', userMetaTz = 'UTC') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser, user_metadata: { timezone: userMetaTz } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser, user_metadata: { timezone: userMetaTz } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    let rowLimit = null;
    let rangeBounds = null;
    let insertPayload = null;
    let orderCol = null;
    let orderAsc = true;
    let headLimitZero = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) {
        rows = rows.filter((r) => r[k] === v);
      }
      if (orderCol) {
        rows.sort((a, b) => {
          const av = String(a[orderCol] ?? '');
          const bv = String(b[orderCol] ?? '');
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (rangeBounds) {
        rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      } else if (rowLimit !== null) {
        rows = rows.slice(0, rowLimit);
      }
      return rows.map((r) => ({ ...r }));
    };

    const exec = async () => {
      if (insertPayload) {
        if (Array.isArray(insertPayload)) {
          const inserted = insertPayload.map((item, idx) => ({
            id: item.id || `${table}-${state[table].length + idx + 1}`,
            ...item,
          }));
          state[table].push(...inserted);
          return { data: inserted.map((r) => ({ ...r })), error: null };
        }
        const row = { id: insertPayload.id || `${table}-${state[table].length + 1}`, ...insertPayload };
        state[table].push(row);
        return { data: { ...row }, error: null };
      }
      if (headLimitZero) {
        return { data: [], error: null };
      }
      return { data: applyFilters(), error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { filters[k] = v; return chain; },
      gte() { return chain; },
      order(col, opts = {}) {
        if (!orderCol) {
          orderCol = col;
          orderAsc = opts?.ascending !== false;
        }
        return chain;
      },
      limit(n) {
        if (n === 0) headLimitZero = true;
        else rowLimit = n;
        return chain;
      },
      range(from, to) { rangeBounds = [from, to]; return exec(); },
      insert(payload) { insertPayload = payload; return chain; },
      single() { return exec().then((r) => ({ data: Array.isArray(r.data) ? r.data[0] : r.data, error: null })); },
      maybeSingle() {
        return exec().then((r) => ({
          data: Array.isArray(r.data) ? (r.data[0] || null) : r.data,
          error: null,
        }));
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

test('F9: 60 activities on 60 consecutive days give Active Days 60 and streak 60 (no 50-row cap)', async (t) => {
  const baseMs = Date.UTC(2026, 11, 10, 12, 0, 0); // 2026-12-10T12:00:00Z
  const activities = [];
  for (let i = 0; i < 60; i++) {
    activities.push({
      id: `act-${i}`,
      user_id: 'u1',
      created_at: new Date(baseMs - i * 86400000).toISOString(),
    });
  }
  const state = {
    learning_journeys: [],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_activities: activities,
  };

  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-10T12:00:00.000Z', async () => {
    const res = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.stats.totalActiveDays, 60, 'Active Days must not be truncated at 50');
    assert.equal(res.body.stats.streak, 60, 'Streak must count all 60 consecutive days');
  });
});

test('F9: today with no activity yet preserves yesterday streak until end of day', async (t) => {
  // Today = 2026-12-10, activities only on Dec 9, Dec 8, Dec 7
  const state = {
    learning_journeys: [],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_activities: [
      { id: 'a1', user_id: 'u1', created_at: '2026-12-09T10:00:00.000Z' },
      { id: 'a2', user_id: 'u1', created_at: '2026-12-08T10:00:00.000Z' },
      { id: 'a3', user_id: 'u1', created_at: '2026-12-07T10:00:00.000Z' },
    ],
  };

  createDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-10T12:00:00.000Z', async () => {
    const res = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.stats.streak, 3, 'Today without activity yet must not reset ongoing 3-day streak');
  });
});

test('F9: learning streak/active days and create_journey/goals start_date honor x-timezone (Asia/Kolkata)', async (t) => {
  // 2026-12-09T19:00:00Z = 2026-12-10 00:30 IST (Dec 10 in Kolkata, Dec 9 in UTC!)
  // 2026-12-10T10:00:00Z = 2026-12-10 15:30 IST (still Dec 10 in Kolkata, different UTC day from 19:00Z!)
  // 2026-12-08T19:00:00Z = 2026-12-09 00:30 IST (Dec 9 in Kolkata!)
  const state = {
    learning_journeys: [],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_activities: [
      { id: 'k1', user_id: 'u1', created_at: '2026-12-09T19:00:00.000Z' },
      { id: 'k2', user_id: 'u1', created_at: '2026-12-10T10:00:00.000Z' },
      { id: 'k3', user_id: 'u1', created_at: '2026-12-08T19:00:00.000Z' },
    ],
    goals: [],
  };

  createDbMock(t, state, 'u1', 'UTC');

  // Clock is Dec 10 16:00 IST (10:30 UTC)
  await withMockedClock('2026-12-10T10:30:00.000Z', async () => {
    const res = createMockRes();
    await learningHandler({
      method: 'GET',
      query: { action: 'dashboard' },
      headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.stats.totalActiveDays, 2, 'Two timestamps on Dec 10 IST + one on Dec 9 IST = 2 active days');
    assert.equal(res.body.stats.streak, 2);
  });

  // Clock is Dec 10 01:00 IST (Dec 9 19:30 UTC): create_journey and POST /api/goals must store start_date = 2026-12-10
  await withMockedClock('2026-12-09T19:30:00.000Z', async () => {
    const jRes = createMockRes();
    await learningHandler({
      method: 'POST',
      query: { action: 'create_journey' },
      headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
      body: { title: 'Rust Basics', topics: [] },
    }, jRes);
    assert.equal(jRes.statusCode, 201);
    assert.equal(jRes.body.journey.start_date, '2026-12-10', 'Journey start_date must use x-timezone date');

    const gRes = createMockRes();
    await goalsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'Asia/Kolkata' },
      body: { goal_name: 'Finish Book', target_date: '2026-12-31' },
    }, gRes);
    assert.equal(gRes.statusCode, 201);
    assert.equal(gRes.body.start_date, '2026-12-10', 'Goal start_date must use x-timezone date');
  });
});

