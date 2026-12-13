import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';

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

test('FIX 2: Learning dashboard streak & totalActiveDays include non-null learning_tasks.completed_at in user timezone', async (t) => {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: {
      claims: {
        sub: 'u-learn',
        email: 'learn@example.com',
        user_metadata: { timezone: 'Asia/Kolkata' },
      },
    },
    error: null,
  }));

  let tasksData = [];
  let activitiesData = [];

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      order() { return chain; },
      range(from) {
        if (table === 'learning_activities') {
          return Promise.resolve({ data: from > 0 ? [] : activitiesData, error: null });
        }
        return Promise.resolve({ data: [], error: null });
      },
      then(resolve, reject) {
        const map = {
          learning_journeys: [],
          learning_phases: [],
          learning_topics: [],
          learning_tasks: tasksData,
          learning_activities: activitiesData,
        };
        return Promise.resolve({ data: map[table] || [], error: null }).then(resolve, reject);
      },
    };
    return chain;
  });

  // 1. One task completed today and no learning_activities rows -> streak 1, totalActiveDays 1
  await withMockedClock('2026-12-12T10:00:00.000Z', async () => {
    tasksData = [{ id: 'tk1', completed: true, completed_at: '2026-12-12T06:00:00.000Z' }];
    activitiesData = [];
    const res1 = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, res1);
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.stats.streak, 1);
    assert.equal(res1.body.stats.totalActiveDays, 1);

    // 2. Two tasks completed on consecutive days -> streak 2
    tasksData = [
      { id: 'tk1', completed: true, completed_at: '2026-12-11T09:00:00.000Z' },
      { id: 'tk2', completed: true, completed_at: '2026-12-12T09:00:00.000Z' },
    ];
    const res2 = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.stats.streak, 2);
    assert.equal(res2.body.stats.totalActiveDays, 2);
  });

  // 3. Task completed at 00:20 IST on 2026-12-12 (= 2026-12-11T18:50:00Z UTC) counts for 2026-12-12 IST, not UTC Dec 11
  await withMockedClock('2026-12-11T19:00:00.000Z', async () => {
    // Clock is 00:30 IST on 2026-12-12; task completed at 00:20 IST on 2026-12-12
    tasksData = [{ id: 'tk3', completed: true, completed_at: '2026-12-11T18:50:00.000Z' }];
    const resIst = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, resIst);
    assert.equal(resIst.statusCode, 200);
    assert.equal(resIst.body.stats.streak, 1);
    assert.equal(resIst.body.stats.totalActiveDays, 1);

    // Same timestamp read in UTC when clock is already Dec 11 UTC vs Dec 12 UTC:
    // If the task counted only on UTC date (2026-12-11), under Asia/Kolkata on Dec 12 without Dec 11 activity streak stays 1 only if today=Dec 11;
    // Verify at Dec 13 IST (2026-12-12T20:00:00Z) that a Dec 12 IST completion gives streak 1 (yesterday), whereas under UTC Dec 11 it would be 2 days ago -> streak 0!
  });

  await withMockedClock('2026-12-12T20:00:00.000Z', async () => {
    // Now it's 2026-12-13 01:30 IST. A completion at 2026-12-11T18:50:00Z (2026-12-12 00:20 IST) is yesterday in IST -> streak 1!
    tasksData = [{ id: 'tk3', completed: true, completed_at: '2026-12-11T18:50:00.000Z' }];
    const resNext = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, resNext);
    assert.equal(resNext.statusCode, 200);
    assert.equal(resNext.body.stats.streak, 1, '00:20 IST Dec 12 completion must be yesterday on Dec 13 IST (not Dec 11 UTC)');
    assert.equal(resNext.body.stats.totalActiveDays, 1);

    // 4. Unticking task (completed_at set back to null) removes that date from Active Days and streak
    tasksData = [{ id: 'tk3', completed: false, completed_at: null }];
    const resUnticked = createMockRes();
    await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, resUnticked);
    assert.equal(resUnticked.statusCode, 200);
    assert.equal(resUnticked.body.stats.totalActiveDays, 0);
    assert.equal(resUnticked.body.stats.streak, 0);
  });
});
