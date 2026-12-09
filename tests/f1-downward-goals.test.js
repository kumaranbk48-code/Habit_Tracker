import test from 'node:test';
import assert from 'node:assert/strict';
import { computeGoalProgress } from '../src/lib/completionProgress.js';
import { resolveGoalProgressUpdate, computeGoalPaceMetrics } from '../src/lib/goalProgressUtils.js';

test('F1: goals that go down (start > target) compute progress, reached status, and pace from start vs target', () => {
  // Partial progress on downward goal: 100 -> 70
  const downward80 = {
    id: 'g-down',
    goal_name: 'Cut weight',
    goal_type: 'Target',
    status: 'In Progress',
    start_value: 100,
    target_value: 70,
    current_value: 80,
    unit: 'kg',
  };
  const prog80 = computeGoalProgress(downward80, []);
  assert.equal(prog80.pct, 67, '(80 - 100) / (70 - 100) = 67%');
  assert.equal(prog80.isCompleted, false);

  const downward90 = { ...downward80, current_value: 90 };
  assert.equal(computeGoalProgress(downward90, []).pct, 33, '(90 - 100) / (70 - 100) = 33%');

  // Reaching 80 on 100 -> 70 MUST NOT complete the goal
  const stepTo80 = resolveGoalProgressUpdate({ goal: downward90, newValue: 80 });
  assert.equal(stepTo80.needsConfirm, false);
  assert.equal(stepTo80.nextStatus, 'In Progress');

  // Reaching or passing target (<= 70) completes at 100%
  const stepTo70 = resolveGoalProgressUpdate({ goal: downward80, newValue: 70 });
  assert.equal(stepTo70.needsConfirm, false);
  assert.equal(stepTo70.nextStatus, 'Completed');
  assert.equal(computeGoalProgress({ ...downward80, current_value: 70, status: 'Completed' }, []).pct, 100);

  // Exceeding downward below target clamps to 100%, above start clamps to 0%
  assert.equal(computeGoalProgress({ ...downward80, current_value: 60 }, []).pct, 100);
  assert.equal(computeGoalProgress({ ...downward80, current_value: 110 }, []).pct, 0);

  // Completed downward goal: going even lower (70 -> 68) stays Completed; regressing up above target (70 -> 75) asks confirm
  const completedDown = { ...downward80, current_value: 70, status: 'Completed' };
  const logLower = resolveGoalProgressUpdate({ goal: completedDown, newValue: 68 });
  assert.equal(logLower.needsConfirm, false);
  assert.equal(logLower.nextStatus, 'Completed');

  const logHigherUnconfirmed = resolveGoalProgressUpdate({ goal: completedDown, newValue: 75, confirmedReopen: false });
  assert.equal(logHigherUnconfirmed.needsConfirm, true);
  assert.equal(logHigherUnconfirmed.nextStatus, 'Completed');

  const logHigherConfirmed = resolveGoalProgressUpdate({ goal: completedDown, newValue: 75, confirmedReopen: true });
  assert.equal(logHigherConfirmed.needsConfirm, false);
  assert.equal(logHigherConfirmed.nextStatus, 'In Progress');

  // Normal upward goal (0 -> 100) stays unchanged
  const upward = { id: 'g-up', status: 'In Progress', start_value: 0, target_value: 100, current_value: 40 };
  assert.equal(computeGoalProgress(upward, []).pct, 40);
  assert.equal(resolveGoalProgressUpdate({ goal: upward, newValue: 99 }).nextStatus, 'In Progress');
  assert.equal(resolveGoalProgressUpdate({ goal: upward, newValue: 100 }).nextStatus, 'Completed');

  // Pace calculation uses absolute remaining distance and downward comparison
  const paceGoal = {
    start_value: 100,
    target_value: 70,
    current_value: 80,
    start_date: '2026-12-01',
    target_date: '2026-12-11', // 10-day span; on Dec 6 expected is 85, so 80 is AHEAD
  };
  const pace = computeGoalPaceMetrics(paceGoal, new Date(2026, 11, 6, 12, 0, 0));
  assert.equal(pace.remainingVal, 10);
  assert.equal(pace.isAhead, true);
  assert.equal(pace.dailyNeeded, '2.0'); // 10 remaining / 5 days = 2.0/day
});
