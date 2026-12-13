import test from 'node:test';
import assert from 'node:assert/strict';
import { computeGoalProgress } from '../src/lib/completionProgress.js';

test('FIX 6: numeric goal with milestones displays numericPct capped at 99 until completed', () => {
  // 1. start 100, target 70, current 80, milestones 0/1 -> pct 67, isCompleted false, In Progress
  const g1 = {
    id: 'g1',
    status: 'In Progress',
    start_value: 100,
    target_value: 70,
    current_value: 80,
  };
  const ms0 = [{ id: 'm1', goal_id: 'g1', completed: false }];
  const r1 = computeGoalProgress(g1, ms0);
  assert.equal(r1.numericPct, 67);
  assert.equal(r1.pct, 67, 'Progress bar pct must show 67 (not 0) while milestone is unticked');
  assert.equal(r1.isCompleted, false);
  assert.equal(r1.status, 'In Progress');

  // 2. Same goal reaching target (current 70) with milestone ticked -> pct 100, Completed
  const ms1 = [{ id: 'm1', goal_id: 'g1', completed: true }];
  const r2 = computeGoalProgress({ ...g1, current_value: 70 }, ms1);
  assert.equal(r2.pct, 100);
  assert.equal(r2.isCompleted, true);
  assert.equal(r2.status, 'Completed');

  // 3. start 0, target 10, current 10, milestones 1/2 -> pct 99, not completed
  const g3 = {
    id: 'g3',
    status: 'In Progress',
    start_value: 0,
    target_value: 10,
    current_value: 10,
  };
  const msHalf = [
    { id: 'm1', goal_id: 'g3', completed: true },
    { id: 'm2', goal_id: 'g3', completed: false },
  ];
  const r3 = computeGoalProgress(g3, msHalf);
  assert.equal(r3.pct, 99, 'Numeric target reached with unticked milestones caps bar at 99');
  assert.equal(r3.isCompleted, false);
  assert.equal(r3.status, 'In Progress');

  // 4. Goal with no numeric target and 1 of 2 milestones -> pct 50, unchanged
  const g4 = {
    id: 'g4',
    status: 'In Progress',
    start_value: null,
    target_value: null,
    current_value: null,
  };
  const r4 = computeGoalProgress(g4, msHalf);
  assert.equal(r4.pct, 50);
  assert.equal(r4.isCompleted, false);
});
