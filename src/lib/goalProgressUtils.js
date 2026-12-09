/**
 * Pure status transition, direction, and pace rules for numeric / target goals.
 */

export function hasGoalNumericTarget(goal) {
  const rawTarget = goal?.target_value;
  if (rawTarget === null || rawTarget === undefined || rawTarget === '') return false;
  const targetVal = Number(rawTarget);
  if (!Number.isFinite(targetVal)) return false;
  const startVal = Number(goal?.start_value) || 0;
  return targetVal > 0 || startVal > targetVal;
}

export function isDownwardGoal(goal) {
  if (!hasGoalNumericTarget(goal)) return false;
  const startVal = Number(goal?.start_value) || 0;
  const targetVal = Number(goal?.target_value);
  return targetVal < startVal;
}

export function isGoalTargetReached(goal, value = goal?.current_value) {
  if (!hasGoalNumericTarget(goal)) return false;
  const numericVal = Number(value);
  if (!Number.isFinite(numericVal)) return false;
  const targetVal = Number(goal?.target_value);
  return isDownwardGoal(goal) ? numericVal <= targetVal : numericVal >= targetVal;
}

export function resolveGoalProgressUpdate({ goal, newValue, confirmedReopen = false, milestones = [] }) {
  const numericNew = Number(newValue);
  const currentVal = Number(goal?.current_value) || 0;
  const hasTarget = hasGoalNumericTarget(goal);
  const targetVal = hasTarget ? Number(goal?.target_value) : 0;
  const downward = isDownwardGoal(goal);
  const hasMilestones = Array.isArray(milestones) && milestones.length > 0;
  const allMilestonesDone = !hasMilestones || milestones.every((m) => Boolean(m?.completed));

  if (goal?.status === 'Completed') {
    const stayedCompleted = (!hasTarget || (downward
      ? (numericNew <= targetVal || numericNew <= currentVal)
      : (numericNew >= targetVal || numericNew >= currentVal))) && allMilestonesDone;
    if (stayedCompleted) {
      return {
        needsConfirm: false,
        nextStatus: 'Completed',
      };
    }

    if (!confirmedReopen) {
      return {
        needsConfirm: true,
        nextStatus: 'Completed',
      };
    }

    return {
      needsConfirm: false,
      nextStatus: 'In Progress',
    };
  }

  const reachedTarget = hasTarget && isGoalTargetReached(goal, numericNew);
  return {
    needsConfirm: false,
    nextStatus: reachedTarget && allMilestonesDone ? 'Completed' : 'In Progress',
  };
}

export function computeGoalPaceMetrics(goal, today = new Date()) {
  const hasQuantity = hasGoalNumericTarget(goal);
  const currentVal = Number(goal?.current_value) || 0;
  const targetVal = hasQuantity ? Number(goal.target_value) : 0;
  const startVal = Number(goal?.start_value) || 0;
  const downward = hasQuantity && targetVal < startVal;

  const startDate = goal?.start_date ? new Date(goal.start_date) : new Date(today);
  const targetDate = goal?.target_date ? new Date(goal.target_date) : new Date(today);

  const totalTime = Math.max(1, targetDate.getTime() - startDate.getTime());
  const elapsedTime = Math.max(0, today.getTime() - startDate.getTime());
  const progressRatio = Math.min(1, Math.max(0, elapsedTime / totalTime));

  const totalDiff = hasQuantity ? targetVal - startVal : 0;
  const expectedPaceVal = hasQuantity ? startVal + (totalDiff * progressRatio) : 0;

  const isAhead = hasQuantity && (downward ? currentVal <= expectedPaceVal : currentVal >= expectedPaceVal);
  const daysLeft = Math.max(0, Math.ceil((targetDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)));
  const remainingVal = hasQuantity
    ? (downward ? Math.max(0, currentVal - targetVal) : Math.max(0, targetVal - currentVal))
    : 0;
  const dailyNeeded = (hasQuantity && daysLeft > 0) ? (Math.abs(remainingVal) / daysLeft).toFixed(1) : 0;

  return {
    hasQuantity,
    isDownward: downward,
    currentVal,
    targetVal: hasQuantity ? targetVal : null,
    startVal,
    expectedPaceVal,
    isAhead,
    daysLeft,
    remainingVal,
    dailyNeeded,
  };
}
