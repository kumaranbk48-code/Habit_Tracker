/**
 * Shared completion percentage and status derivations for Goals, Learning Topics,
 * and Learning Journeys.
 *
 * Rules:
 * - Whenever children exist (milestones for goals, sub-tasks for topics, topics for journeys),
 *   percentage and effective completion strictly follow ticked / total children.
 * - Only when zero children exist does parent status === 'Completed' imply 100%.
 */

import { hasGoalNumericTarget, isGoalTargetReached } from './goalProgressUtils.js';

export function computeNumericGoalPct(goal) {
  if (!hasGoalNumericTarget(goal)) return 0;
  const startVal = Number(goal?.start_value) || 0;
  const targetVal = Number(goal?.target_value);
  const currentVal = Number(goal?.current_value) || 0;
  const totalDiff = targetVal - startVal;
  if (totalDiff === 0) {
    return currentVal >= targetVal ? 100 : 0;
  }
  return Math.min(100, Math.max(0, Math.round(((currentVal - startVal) / totalDiff) * 100)));
}

export function computeGoalProgress(goal, milestones = []) {
  const msList = Array.isArray(milestones) ? milestones : [];
  const hasQuantity = hasGoalNumericTarget(goal);
  const numericPct = hasQuantity ? computeNumericGoalPct(goal) : null;
  const numericReached = hasQuantity ? isGoalTargetReached(goal, goal?.current_value) : true;

  if (msList.length > 0) {
    const done = msList.filter((m) => Boolean(m?.completed)).length;
    const total = msList.length;
    const milestonesPct = Math.round((done / total) * 100);
    const milestonesReached = done === total;

    if (hasQuantity) {
      const isCompleted = goal?.status !== 'On Hold' && milestonesReached && numericReached;
      const pct = isCompleted
        ? 100
        : Math.min(99, numericPct ?? 0);
      const status = goal?.status === 'On Hold'
        ? 'On Hold'
        : isCompleted
          ? 'Completed'
          : (done > 0 || (numericPct ?? 0) > 0 || milestonesReached || numericReached || goal?.status === 'In Progress')
            ? 'In Progress'
            : 'Pending';
      return {
        pct,
        done,
        total,
        numericPct,
        milestonesPct,
        numericReached,
        milestonesReached,
        hasQuantity: true,
        hasChildren: true,
        isCompleted,
        status,
      };
    }

    const isCompleted = goal?.status !== 'On Hold' && milestonesReached;
    const status = goal?.status === 'On Hold'
      ? 'On Hold'
      : isCompleted
        ? 'Completed'
        : done > 0
          ? 'In Progress'
          : 'Pending';
    return {
      pct: milestonesPct,
      done,
      total,
      numericPct: null,
      milestonesPct,
      numericReached: true,
      milestonesReached,
      hasQuantity: false,
      hasChildren: true,
      isCompleted,
      status,
    };
  }

  const isCompleted = goal?.status === 'Completed';
  let pct = 0;
  if (isCompleted) {
    pct = 100;
  } else if (hasQuantity) {
    pct = numericPct;
  } else if (goal?.status === 'In Progress') {
    pct = 50;
  }

  return {
    pct,
    done: isCompleted ? 1 : 0,
    total: 0,
    numericPct,
    milestonesPct: null,
    numericReached,
    milestonesReached: true,
    hasQuantity,
    hasChildren: false,
    isCompleted,
    status: goal?.status || 'Pending',
  };
}

/**
 * Computes overall Goal Progress by averaging qualifying (non-'On Hold') goals
 * using each goal's card progress (`Completed` always contributes 100).
 */
export function computeOverallGoalProgress(goals = [], milestonesOrMap = []) {
  const qualifyingGoals = (goals || []).filter((g) => g && g.status !== 'On Hold');
  if (qualifyingGoals.length === 0) return 0;

  let byGoalMap = milestonesOrMap instanceof Map ? milestonesOrMap : null;
  if (!byGoalMap) {
    byGoalMap = new Map();
    if (Array.isArray(milestonesOrMap)) {
      for (const m of milestonesOrMap) {
        if (!m || m.goal_id === undefined || m.goal_id === null) continue;
        let list = byGoalMap.get(m.goal_id);
        if (!list) {
          list = [];
          byGoalMap.set(m.goal_id, list);
        }
        list.push(m);
      }
    } else if (milestonesOrMap && typeof milestonesOrMap === 'object') {
      for (const [gid, list] of Object.entries(milestonesOrMap)) {
        byGoalMap.set(gid, Array.isArray(list) ? list : []);
      }
    }
  }

  let totalPct = 0;
  for (const g of qualifyingGoals) {
    const gMilestones = g.id !== undefined && g.id !== null ? (byGoalMap.get(g.id) || []) : [];
    const gPct = g.status === 'Completed'
      ? 100
      : computeGoalProgress(g, gMilestones).pct;
    totalPct += Number.isFinite(gPct) ? gPct : 0;
  }

  return Math.round(totalPct / qualifyingGoals.length);
}

export function computeTopicProgress(topic) {
  const tasks = Array.isArray(topic?.tasks) ? topic.tasks : null;
  if (tasks && tasks.length > 0) {
    const done = tasks.filter((t) => Boolean(t?.completed)).length;
    const total = tasks.length;
    const pct = Math.round((done / total) * 100);
    const isCompleted = done === total;
    const status = isCompleted
      ? 'Completed'
      : done > 0 || topic?.status === 'Completed' || topic?.status === 'In Progress'
        ? 'In Progress'
        : (topic?.status || 'Not Started');
    return { pct, done, total, hasChildren: true, isCompleted, status };
  }

  const rawComp = topic?.completion_progress ?? topic?.completion_percentage;
  const numericComp = rawComp !== undefined && rawComp !== null ? Number(rawComp) : null;
  const isCompleted = topic?.status === 'Completed' || numericComp === 100;
  const pct = isCompleted ? 100 : (Number.isFinite(numericComp) ? Math.max(0, Math.min(100, numericComp)) : 0);

  return {
    pct,
    done: isCompleted ? 1 : 0,
    total: 0,
    hasChildren: false,
    isCompleted,
    status: isCompleted ? 'Completed' : (topic?.status || 'Not Started'),
  };
}

export function computeJourneyProgress(journey, topics = null) {
  const resolvedTopics = Array.isArray(topics)
    ? topics
    : Array.isArray(journey?.topics)
      ? journey.topics
      : null;

  const hasDetailedTopicData = Array.isArray(resolvedTopics) && resolvedTopics.some(
    (t) => Array.isArray(t?.tasks)
      || t?.completion_progress !== undefined
      || t?.completion_percentage !== undefined
  );
  const rawServerComp = journey?.completion_progress ?? journey?.completion_percentage;
  const hasServerComp = rawServerComp !== undefined && rawServerComp !== null && rawServerComp !== '';

  if (resolvedTopics && resolvedTopics.length > 0 && (topics !== null || hasDetailedTopicData || !hasServerComp)) {
    const topicProgressList = resolvedTopics.map(computeTopicProgress);
    const pct = Math.round(
      topicProgressList.reduce((sum, item) => sum + item.pct, 0) / resolvedTopics.length
    );
    const done = topicProgressList.filter((item) => item.isCompleted).length;
    const isCompleted = done === resolvedTopics.length;
    const status = isCompleted
      ? 'Completed'
      : journey?.status === 'Completed'
        ? 'Active'
        : (journey?.status || 'Active');
    return {
      pct,
      done,
      total: resolvedTopics.length,
      hasChildren: true,
      isCompleted,
      status,
    };
  }

  const topicsCount = Number(journey?.topics_count) || (Array.isArray(resolvedTopics) ? resolvedTopics.length : 0);
  const numericComp = hasServerComp ? Number(rawServerComp) : 0;

  if (topicsCount > 0) {
    const pct = Number.isFinite(numericComp) ? Math.max(0, Math.min(100, numericComp)) : 0;
    const doneCount = Number(journey?.topics_completed) || (
      Array.isArray(resolvedTopics)
        ? resolvedTopics.filter((t) => t?.status === 'Completed').length
        : 0
    );
    const isCompleted = journey?.status === 'Completed' && pct === 100;
    return {
      pct,
      done: doneCount,
      total: topicsCount,
      hasChildren: true,
      isCompleted,
      status: isCompleted ? 'Completed' : (journey?.status === 'Completed' ? 'Active' : (journey?.status || 'Active')),
    };
  }

  const isCompleted = journey?.status === 'Completed';
  return {
    pct: isCompleted ? 100 : (Number.isFinite(numericComp) ? Math.max(0, Math.min(100, numericComp)) : 0),
    done: Number(journey?.topics_completed) || 0,
    total: 0,
    hasChildren: false,
    isCompleted,
    status: journey?.status || 'Active',
  };
}
