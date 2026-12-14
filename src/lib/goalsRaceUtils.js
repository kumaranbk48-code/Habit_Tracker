import { computeGoalProgress } from './completionProgress.js';

/**
 * Tracks per-row in-flight mutation counts and monotonic row epochs so an older
 * or concurrent GET response cannot overwrite a row that has an in-flight PUT or
 * started before a newer mutation on that same row, even when collection seq matches.
 */

export function incrementPendingRow(pendingMap, id) {
  if (!pendingMap || !id) return;
  pendingMap.set(id, (pendingMap.get(id) || 0) + 1);
}

export function decrementPendingRow(pendingMap, id) {
  if (!pendingMap || !id) return;
  const current = pendingMap.get(id) || 0;
  if (current <= 1) {
    pendingMap.delete(id);
  } else {
    pendingMap.set(id, current - 1);
  }
}

export function bumpRowEpoch(rowEpochMap, id) {
  if (!rowEpochMap || !id) return;
  rowEpochMap[id] = (rowEpochMap[id] || 0) + 1;
}

export function captureRowEpochSnapshot(rowEpochMap) {
  return { ...(rowEpochMap || {}) };
}

export function isRowFetchStale(rowId, pendingMap, startRowEpochs = {}, currentRowEpochs = {}) {
  if (!rowId) return false;
  if (pendingMap?.has(rowId)) return true;
  return (currentRowEpochs[rowId] || 0) !== (startRowEpochs[rowId] || 0);
}

export function hasAnyPendingOrMutatedRows({
  fetchedRows = [],
  currentRows = [],
  pendingMap,
  startRowEpochs = {},
  currentRowEpochs = {},
}) {
  if (pendingMap && pendingMap.size > 0) {
    for (const id of pendingMap.keys()) {
      if (
        (Array.isArray(fetchedRows) && fetchedRows.some((r) => r?.id === id)) ||
        (Array.isArray(currentRows) && currentRows.some((r) => r?.id === id))
      ) {
        return true;
      }
    }
  }
  const seenIds = new Set();
  for (const r of Array.isArray(fetchedRows) ? fetchedRows : []) {
    if (r?.id) seenIds.add(r.id);
  }
  for (const r of Array.isArray(currentRows) ? currentRows : []) {
    if (r?.id) seenIds.add(r.id);
  }
  for (const id of seenIds) {
    if ((currentRowEpochs[id] || 0) !== (startRowEpochs[id] || 0)) {
      return true;
    }
  }
  return false;
}

/**
 * Determines which portions of an in-flight GET /api/goals + /api/milestones response
 * are still eligible to apply, checking owner, fetchId, collection epoch, per-row pending sets,
 * and per-row mutation epochs.
 */
export function resolveFetchApplicationMask({
  startGoalsSeq,
  currentGoalsSeq,
  startMilestonesSeq,
  currentMilestonesSeq,
  startFetchId = null,
  currentFetchId = null,
  startOwnerId = null,
  currentOwnerId = null,
  fetchedGoals = null,
  currentGoals = null,
  pendingGoalIds = null,
  startGoalRowEpochs = null,
  currentGoalRowEpochs = null,
  fetchedMilestones = null,
  currentMilestones = null,
  pendingMilestoneIds = null,
  startMilestoneRowEpochs = null,
  currentMilestoneRowEpochs = null,
}) {
  if (startFetchId !== null && currentFetchId !== null && currentFetchId !== startFetchId) {
    return { canApplyGoals: false, canApplyMilestones: false };
  }
  if (startOwnerId !== null && currentOwnerId !== startOwnerId) {
    return { canApplyGoals: false, canApplyMilestones: false };
  }

  const goalsBlockedByRow =
    (pendingGoalIds && pendingGoalIds.size > 0 && !fetchedGoals && !currentGoals) ||
    hasAnyPendingOrMutatedRows({
      fetchedRows: fetchedGoals || [],
      currentRows: currentGoals || [],
      pendingMap: pendingGoalIds,
      startRowEpochs: startGoalRowEpochs || {},
      currentRowEpochs: currentGoalRowEpochs || {},
    });

  const milestonesBlockedByRow =
    (pendingMilestoneIds && pendingMilestoneIds.size > 0 && !fetchedMilestones && !currentMilestones) ||
    hasAnyPendingOrMutatedRows({
      fetchedRows: fetchedMilestones || [],
      currentRows: currentMilestones || [],
      pendingMap: pendingMilestoneIds,
      startRowEpochs: startMilestoneRowEpochs || {},
      currentRowEpochs: currentMilestoneRowEpochs || {},
    });

  return {
    canApplyGoals: currentGoalsSeq === startGoalsSeq && !goalsBlockedByRow,
    canApplyMilestones: currentMilestonesSeq === startMilestonesSeq && !milestonesBlockedByRow,
  };
}

/**
 * Reconciles fetched rows with current local rows, refusing to overwrite any row that
 * is currently pending mutation or started before a mutation on that same row.
 */
export function mergeFetchedRowsSafely({
  fetchedRows = [],
  currentRows = [],
  pendingMap,
  startRowEpochs = {},
  currentRowEpochs = {},
}) {
  const safeFetched = Array.isArray(fetchedRows) ? fetchedRows : [];
  const safeCurrent = Array.isArray(currentRows) ? currentRows : [];
  const currentById = new Map(safeCurrent.map((r) => [r?.id, r]));
  const result = [];
  const includedIds = new Set();

  for (const row of safeFetched) {
    const id = row?.id;
    if (!id) continue;
    includedIds.add(id);
    if (isRowFetchStale(id, pendingMap, startRowEpochs, currentRowEpochs)) {
      if (currentById.has(id)) {
        result.push(currentById.get(id));
      }
    } else {
      result.push(row);
    }
  }

  // Keep any locally added or pending rows not yet returned by the stale GET
  for (const cur of safeCurrent) {
    if (!cur?.id || includedIds.has(cur.id)) continue;
    if (
      String(cur.id).startsWith('temp_') ||
      isRowFetchStale(cur.id, pendingMap, startRowEpochs, currentRowEpochs)
    ) {
      result.push(cur);
    }
  }

  return result;
}

export function canCommitCachedOfflineFallback({
  fetchId,
  currentFetchId,
  startOwnerId,
  currentOwnerId,
  startGoalsSeq,
  currentGoalsSeq,
  startMilestonesSeq,
  currentMilestonesSeq,
  pendingGoalIds,
  pendingMilestoneIds,
  startGoalRowEpochs = {},
  currentGoalRowEpochs = {},
  startMilestoneRowEpochs = {},
  currentMilestoneRowEpochs = {},
}) {
  if (currentFetchId !== fetchId) return false;
  if (currentOwnerId !== startOwnerId) return false;
  if (currentGoalsSeq !== startGoalsSeq || currentMilestonesSeq !== startMilestonesSeq) return false;
  if (pendingGoalIds && pendingGoalIds.size > 0) return false;
  if (pendingMilestoneIds && pendingMilestoneIds.size > 0) return false;
  for (const id of new Set([...Object.keys(startGoalRowEpochs), ...Object.keys(currentGoalRowEpochs)])) {
    if ((currentGoalRowEpochs[id] || 0) !== (startGoalRowEpochs[id] || 0)) return false;
  }
  for (const id of new Set([...Object.keys(startMilestoneRowEpochs), ...Object.keys(currentMilestoneRowEpochs)])) {
    if ((currentMilestoneRowEpochs[id] || 0) !== (startMilestoneRowEpochs[id] || 0)) return false;
  }
  return true;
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
