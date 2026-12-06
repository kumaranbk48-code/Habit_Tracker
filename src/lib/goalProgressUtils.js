/**
 * Pure status transition rules for numeric / target goal progress updates (FIX 6).
 */

export function resolveGoalProgressUpdate({ goal, newValue, confirmedReopen = false }) {
  const numericNew = Number(newValue);
  const currentVal = Number(goal?.current_value) || 0;
  const rawTarget = goal?.target_value;
  const hasTarget = rawTarget !== null && rawTarget !== undefined && rawTarget !== '' && Number(rawTarget) > 0;
  const targetVal = hasTarget ? Number(rawTarget) : 0;

  if (goal?.status === 'Completed') {
    if (!hasTarget || numericNew >= targetVal || numericNew >= currentVal) {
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

  const reachedTarget = hasTarget && numericNew >= targetVal;
  return {
    needsConfirm: false,
    nextStatus: reachedTarget ? 'Completed' : 'In Progress',
  };
}
