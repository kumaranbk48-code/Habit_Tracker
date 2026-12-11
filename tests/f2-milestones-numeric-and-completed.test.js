import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import milestonesHandler from '../api/_routes/milestones.js';
import { computeGoalProgress } from '../src/lib/completionProgress.js';
import { resolveGoalProgressUpdate } from '../src/lib/goalProgressUtils.js';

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

function createDbMock(t, state, userId = 'u1') {
  let seq = 1;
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
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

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
      if (insertPayload) {
        const items = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = items.map((item) => ({
          id: item.id || `${table}-${seq++}`,
          completed: false,
          created_at: new Date().toISOString(),
          ...item,
        }));
        rows.push(...inserted);
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }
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
      const matched = rows.filter(matches).map((r) => ({ ...r }));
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
      limit() { return chain; },
      insert(payload) { insertPayload = payload; return chain; },
      update(payload) { updatePayload = payload; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };

    return chain;
  });
}

test('F2: goal with BOTH numeric target and milestones shows both metrics and completes only when BOTH are satisfied', async (t) => {
  const goal = {
    id: 'g-mix',
    user_id: 'u1',
    goal_name: 'Save & Launch',
    goal_type: 'Target',
    status: 'In Progress',
    start_value: 0,
    current_value: 50,
    target_value: 100,
    unit: '$',
  };
  const milestones = [
    { id: 'm1', goal_id: 'g-mix', user_id: 'u1', title: 'Step 1', completed: true },
    { id: 'm2', goal_id: 'g-mix', user_id: 'u1', title: 'Step 2', completed: true },
  ];

  // 1. All milestones done (2/2 = 100%) but numeric is 50/100 (50%): MUST NOT be Completed yet!
  const progMsDoneOnly = computeGoalProgress(goal, milestones);
  assert.equal(progMsDoneOnly.numericPct, 50);
  assert.equal(progMsDoneOnly.done, 2);
  assert.equal(progMsDoneOnly.total, 2);
  assert.equal(progMsDoneOnly.milestonesPct, 100);
  assert.equal(progMsDoneOnly.isCompleted, false);
  assert.equal(progMsDoneOnly.status, 'In Progress');
  assert.ok(progMsDoneOnly.pct < 100);

  // 2. Numeric target reached (100/100 = 100%) while a milestone is undone (1/2): MUST NOT be Completed!
  const numericDoneGoal = { ...goal, current_value: 100 };
  const halfMilestones = [
    { id: 'm1', goal_id: 'g-mix', user_id: 'u1', title: 'Step 1', completed: true },
    { id: 'm2', goal_id: 'g-mix', user_id: 'u1', title: 'Step 2', completed: false },
  ];
  const progNumDoneOnly = computeGoalProgress(numericDoneGoal, halfMilestones);
  assert.equal(progNumDoneOnly.numericPct, 100);
  assert.equal(progNumDoneOnly.done, 1);
  assert.equal(progNumDoneOnly.total, 2);
  assert.equal(progNumDoneOnly.isCompleted, false);
  assert.equal(progNumDoneOnly.status, 'In Progress');

  const updateReachNumWithUntickedMs = resolveGoalProgressUpdate({
    goal,
    newValue: 100,
    milestones: halfMilestones,
  });
  assert.equal(updateReachNumWithUntickedMs.nextStatus, 'In Progress');

  // 3. Server recomputeGoalStatus on milestones respects numeric target too
  const state = {
    goals: [{ ...goal }],
    goal_milestones: [
      { id: 'm1', goal_id: 'g-mix', user_id: 'u1', title: 'Step 1', completed: true },
      { id: 'm2', goal_id: 'g-mix', user_id: 'u1', title: 'Step 2', completed: false },
    ],
    reminders: [],
  };
  createDbMock(t, state, 'u1');

  const resMsTick = createMockRes();
  await milestonesHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'm2', completed: true },
  }, resMsTick);
  assert.equal(resMsTick.statusCode, 200);
  assert.equal(resMsTick.body.goal_status, 'In Progress', 'Must stay In Progress when numeric target (50/100) is not reached');
  assert.equal(state.goals[0].status, 'In Progress');

  // Once numeric target is also 100, ticking last milestone completes the goal
  state.goals[0].current_value = 100;
  state.goal_milestones[1].completed = false;
  const resBothDone = createMockRes();
  await milestonesHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'm2', completed: true },
  }, resBothDone);
  assert.equal(resBothDone.statusCode, 200);
  assert.equal(resBothDone.body.goal_status, 'Completed');
  assert.equal(resBothDone.body.goal_pct, 100);

  // GoalCard displays both numeric % and milestone x/y
  const cardCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'GoalCard.jsx'), 'utf8');
  assert.ok(cardCode.includes('goalProgress.numericPct'), 'GoalCard must display numericPct alongside milestones');
});

test('F2: adding a milestone to a Completed goal does NOT flip it to Pending without confirmation', async (t) => {
  const state = {
    goals: [{
      id: 'g-done',
      user_id: 'u1',
      goal_name: 'Completed Goal',
      goal_type: 'Target',
      status: 'Completed',
      start_value: 0,
      current_value: 10,
      target_value: 10,
    }],
    goal_milestones: [],
    reminders: [],
  };
  createDbMock(t, state, 'u1');

  // Unconfirmed POST on Completed goal must NOT add milestone or flip status to Pending
  const unconfirmedRes = createMockRes();
  await milestonesHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { goal_id: 'g-done', title: 'Extra Step' },
  }, unconfirmedRes);
  assert.equal(unconfirmedRes.statusCode, 409);
  assert.equal(unconfirmedRes.body.requires_confirm, true);
  assert.equal(state.goal_milestones.length, 0);
  assert.equal(state.goals[0].status, 'Completed');

  // Confirmed POST reopens as In Progress (not Pending) and adds milestone
  const confirmedRes = createMockRes();
  await milestonesHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { goal_id: 'g-done', title: 'Extra Step', reopen_confirmed: true },
  }, confirmedRes);
  assert.equal(confirmedRes.statusCode, 201);
  assert.equal(state.goal_milestones.length, 1);
  assert.equal(state.goals[0].status, 'In Progress');

  const goalsPageCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Goals.jsx'), 'utf8');
  assert.ok(goalsPageCode.includes('add_milestone_completed'), 'Goals.jsx must confirm before adding milestone to Completed goal');
});
