import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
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

function createDbMock(t, state, userId = 'u1') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;
    let limitCount = null;

    const matches = (row) => {
      for (const [k, v] of eqFilters) {
        if (row[k] !== v) return false;
      }
      for (const [k, vals] of inFilters) {
        if (!vals.includes(row[k])) return false;
      }
      return true;
    };

    const exec = async () => {
      const rows = state[table] || [];
      if (updatePayload) {
        const updated = [];
        for (const r of rows) {
          if (matches(r)) {
            Object.assign(r, updatePayload);
            updated.push({ ...r });
          }
        }
        return { data: wantSingle || wantMaybeSingle ? (updated[0] || null) : updated, error: null };
      }
      let matched = rows.filter(matches).map((r) => ({ ...r }));
      if (limitCount !== null) matched = matched.slice(0, limitCount);
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] || null, error: null };
      }
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      order() { return chain; },
      limit(n) { limitCount = n; return chain; },
      update(payload) { updatePayload = payload; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };

    return chain;
  });
}

test('G5: PUT /api/goals recomputes status from start/current/target so old client sending status Completed on 100->70 at current 80 returns In Progress', async (t) => {
  const state = {
    goals: [
      {
        id: 'g-down',
        user_id: 'u1',
        goal_name: 'Lose Weight',
        goal_type: 'Target',
        status: 'In Progress',
        start_value: 100,
        current_value: 90,
        target_value: 70,
        unit: 'kg',
      },
      {
        id: 'g-up',
        user_id: 'u1',
        goal_name: 'Read Books',
        goal_type: 'Target',
        status: 'In Progress',
        start_value: 0,
        current_value: 5,
        target_value: 10,
        unit: 'books',
      },
    ],
    goal_milestones: [],
    reminders: [],
  };

  createDbMock(t, state, 'u1');

  // 1. Old client / UPDATE_GOAL replay sends current_value: 80 with stale status: 'Completed' on 100 -> 70
  const resOldClient = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g-down', current_value: 80, status: 'Completed' },
  }, resOldClient);

  assert.equal(resOldClient.statusCode, 200);
  assert.equal(resOldClient.body.status, 'In Progress', 'Server must reject false Completed status at 80 on 100->70');
  assert.equal(resOldClient.body.current_value, 80);
  assert.equal(state.goals[0].status, 'In Progress');

  // 2. Reaching 70 on 100->70 completes even if client sent status: 'In Progress'
  const resReachDown = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g-down', current_value: 70, status: 'In Progress' },
  }, resReachDown);
  assert.equal(resReachDown.statusCode, 200);
  assert.equal(resReachDown.body.status, 'Completed');
  assert.equal(state.goals[0].status, 'Completed');

  // 3. Upward goal at 8 < 10 cannot be falsely Completed via current_value update
  const resBadUp = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g-up', current_value: 8, status: 'Completed' },
  }, resBadUp);
  assert.equal(resBadUp.statusCode, 200);
  assert.equal(resBadUp.body.status, 'In Progress');

  // 4. Explicit Mark Complete (no current_value sent) still sets current_value = target_value (70) and Completed
  state.goals[0].status = 'In Progress';
  state.goals[0].current_value = 80;
  const resExplicitDone = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g-down', status: 'Completed' },
  }, resExplicitDone);
  assert.equal(resExplicitDone.statusCode, 200);
  assert.equal(resExplicitDone.body.status, 'Completed');
  assert.equal(resExplicitDone.body.current_value, 70);
});
