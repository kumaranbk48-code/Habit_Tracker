import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import dashboardHandler, { invalidateDashboardCache } from '../api/_routes/dashboard.js';
import { computeGoalProgress } from '../src/lib/completionProgress.js';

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

function createDbMock(t, state, userId = 'u-goal') {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    let rangeWindow = null;
    const matches = (row) => eqFilters.every(([k, v]) => row[k] === v);

    const exec = async () => {
      let result = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) result = result.slice(rangeWindow[0], rangeWindow[1] + 1);
      return { data: result, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('FIX 7: dashboard & Goals overall goalProgress averages non-On-Hold goals using computeGoalProgress', async (t) => {
  const { computeOverallGoalProgress } = await import('../src/lib/completionProgress.js');

  const goalsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Goals.jsx'), 'utf8');
  assert.ok(goalsSrc.includes('computeOverallGoalProgress'), 'Goals.jsx must use shared computeOverallGoalProgress');

  // Direct helper checks + Dashboard API parity across all 5 cases
  const state = {
    habits: [],
    habit_tracking: [],
    goals: [],
    goal_milestones: [],
  };
  createDbMock(t, state, 'u-goal');

  const callDashboard = async () => {
    invalidateDashboardCache('u-goal');
    const res = createMockRes();
    await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' }, query: {} }, res);
    assert.equal(res.statusCode, 200);
    return res.body;
  };

  // 1. Goal A 100 -> 70 at 80 (67%) + Goal B Completed (100%) -> 84, not 50
  state.goals = [
    { id: 'gA', user_id: 'u-goal', status: 'In Progress', start_value: 100, target_value: 70, current_value: 80 },
    { id: 'gB', user_id: 'u-goal', status: 'Completed', start_value: 0, target_value: 10, current_value: 10 },
  ];
  state.goal_milestones = [];
  const d1 = await callDashboard();
  assert.equal(d1.goalProgress, 84);
  assert.equal(computeOverallGoalProgress(state.goals, state.goal_milestones), 84);
  assert.equal(d1.totalGoals, 2);
  assert.equal(d1.activeGoals, 1);
  assert.equal(d1.completedGoals, 1);

  // 2. Two In Progress goals at 67% and 0% -> 34, not 0
  state.goals = [
    { id: 'gA', user_id: 'u-goal', status: 'In Progress', start_value: 100, target_value: 70, current_value: 80 },
    { id: 'gC', user_id: 'u-goal', status: 'In Progress', start_value: 0, target_value: 100, current_value: 0 },
  ];
  const d2 = await callDashboard();
  assert.equal(d2.goalProgress, 34);
  assert.equal(computeOverallGoalProgress(state.goals, state.goal_milestones), 34);

  // 3. An On Hold goal at 10% is excluded from the average
  state.goals.push({ id: 'gHold', user_id: 'u-goal', status: 'On Hold', start_value: 0, target_value: 100, current_value: 10 });
  const d3 = await callDashboard();
  assert.equal(d3.goalProgress, 34, 'On Hold goal must not dilute the average');
  assert.equal(d3.totalGoals, 3);
  assert.equal(d3.activeGoals, 2);

  // 4. No goals -> 0; All goals On Hold -> 0
  state.goals = [];
  const dEmpty = await callDashboard();
  assert.equal(dEmpty.goalProgress, 0);

  state.goals = [
    { id: 'gHold1', user_id: 'u-goal', status: 'On Hold', start_value: 0, target_value: 100, current_value: 50 },
  ];
  const dAllHold = await callDashboard();
  assert.equal(dAllHold.goalProgress, 0);

  // 5. A goal with a milestone uses the exact same percentage its card shows
  state.goals = [
    { id: 'gM', user_id: 'u-goal', status: 'In Progress', start_value: null, target_value: null, current_value: null },
  ];
  state.goal_milestones = [
    { id: 'm1', goal_id: 'gM', user_id: 'u-goal', completed: true },
    { id: 'm2', goal_id: 'gM', user_id: 'u-goal', completed: false },
    { id: 'm3', goal_id: 'gM', user_id: 'u-goal', completed: false },
  ];
  const cardPct = computeGoalProgress(state.goals[0], state.goal_milestones).pct;
  const dMilestone = await callDashboard();
  assert.equal(dMilestone.goalProgress, cardPct);
  assert.equal(dMilestone.goalProgress, 33);
});
