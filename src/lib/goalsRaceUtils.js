import { computeGoalProgress } from './completionProgress.js';

/**
 * Determines which portions of an in-flight GET /api/goals + /api/milestones response
 * are still current (i.e. no newer local/server mutation occurred since the fetch started).
 */
export function resolveFetchApplicationMask({
  startGoalsSeq,
  currentGoalsSeq,
  startMilestonesSeq,
  currentMilestonesSeq,
}) {
  return {
    canApplyGoals: currentGoalsSeq === startGoalsSeq,
    canApplyMilestones: currentMilestonesSeq === startMilestonesSeq,
  };
}

/**
 * Merges a confirmed Goal PUT response onto the latest row list without clobbering
 * concurrent numeric/milestone changes on the same or sibling rows.
 */
export function mergeUpdatedGoalRow(goals = [], id, savedGoal = null, appliedValue = null, milestones = [], options = {}) {
  const { fallbackStatus = 'In Progress', msChangedConcurrently = false } = options;
  return (Array.isArray(goals) ? goals : []).map((g) => {
    if (g.id !== id) return g;
    const candidate = {
      ...g,
      ...(savedGoal || {}),
      current_value: appliedValue !== null && appliedValue !== undefined ? Number(appliedValue) : g.current_value,
    };
    const msForGoal = (Array.isArray(milestones) ? milestones : []).filter((m) => m.goal_id === id);
    const resolvedStatus = msChangedConcurrently && msForGoal.length > 0 && candidate.status !== 'On Hold'
      ? computeGoalProgress(candidate, msForGoal).status
      : (savedGoal?.status || fallbackStatus);
    return { ...candidate, status: resolvedStatus };
  });
}
