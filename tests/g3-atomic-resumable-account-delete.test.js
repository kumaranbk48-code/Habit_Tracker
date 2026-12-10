import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import accountHandler from '../api/_routes/account.js';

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

test('G3: account DELETE continues on 5th-table failure without deleting auth user, and second call finishes cleanly', async (t) => {
  const freshSignIn = new Date(Date.now() - 60 * 1000).toISOString();
  let authDeletedCount = 0;
  let fifthTableShouldFail = true;

  const userDataByTable = {
    learning_practice_logs: [{ user_id: 'u1', id: 'lpl-1' }],
    learning_notes: [{ user_id: 'u1', id: 'ln-1' }],
    learning_resources: [{ user_id: 'u1', id: 'lr-1' }],
    learning_tasks: [{ user_id: 'u1', id: 'lt-1' }],
    learning_topics: [{ user_id: 'u1', id: 'top-1' }],
    learning_phases: [{ user_id: 'u1', id: 'ph-1' }],
    learning_journeys: [{ user_id: 'u1', id: 'j-1' }],
    reminder_events: [{ user_id: 'u1', id: 're-1' }],
    reminders: [{ user_id: 'u1', id: 'r-1' }],
    habit_tracking: [{ user_id: 'u1', id: 'ht-1' }],
    season_habits: [{ user_id: 'u1', id: 'sh-1' }],
    seasons: [{ user_id: 'u1', id: 's-1' }],
    goal_milestones: [{ user_id: 'u1', id: 'gm-1' }],
    goals: [{ user_id: 'u1', id: 'g-1' }],
    habits: [{ user_id: 'u1', id: 'h-1' }],
    push_subscriptions: [{ user_id: 'u1', id: 'ps-1' }],
    user_achievements: [{ user_id: 'u1', id: 'ua-1' }],
    profiles: [{ id: 'u1' }],
  };

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: 'u1', email: 'u1@test.com', last_sign_in_at: freshSignIn } },
    error: null,
  }));

  t.mock.method(supabase.auth.admin, 'deleteUser', async (uid) => {
    assert.equal(uid, 'u1');
    authDeletedCount += 1;
    return { error: null };
  });

  t.mock.method(supabase, 'from', (table) => ({
    delete() {
      return {
        async eq(col, val) {
          if (table === 'learning_topics' && fifthTableShouldFail) {
            return { error: { message: 'simulated transient failure on 5th table' } };
          }
          userDataByTable[table] = (userDataByTable[table] || []).filter((r) => r[col] !== val);
          return { error: null };
        },
      };
    },
  }));

  // 1st attempt: 5th table (learning_topics) fails -> continues clearing remaining tables, reports failedTables, does NOT delete auth user
  const res1 = createMockRes();
  await accountHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok' },
  }, res1);

  assert.equal(res1.statusCode, 500);
  assert.deepEqual(res1.body.failedTables, ['learning_topics']);
  assert.equal(authDeletedCount, 0, 'Auth user must NOT be deleted while any table failed');
  assert.equal(userDataByTable.learning_topics.length, 1, 'Failed 5th table still retains row until retry');
  assert.equal(userDataByTable.habits.length, 0, 'Tables after the 5th must still be cleared instead of aborting midway');
  assert.equal(userDataByTable.profiles.length, 0);

  // 2nd attempt: transient failure resolved -> re-run clears remaining table and deletes auth user cleanly
  fifthTableShouldFail = false;
  const res2 = createMockRes();
  await accountHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok' },
  }, res2);

  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.success, true);
  assert.equal(userDataByTable.learning_topics.length, 0);
  assert.equal(authDeletedCount, 1, 'Auth user must be deleted once all tables succeed');
});

