import {
  getHabitCreatedDateStr,
  getHabitArchivedDateStr as getSharedHabitArchivedDateStr,
  isHabitScheduledOnDate as sharedIsHabitScheduledOnDate,
  calculateCappedPercent,
  computeDayHabitStats,
} from './habitEligibility.js';

export { sharedIsHabitScheduledOnDate as isHabitScheduledOnDate };

/**
 * Safely extracts the local YYYY-MM-DD start date for a habit from start_date, created_at, or aliases.
 */
export function getHabitStartDateStr(habit, options = {}) {
  return getHabitCreatedDateStr(habit, { defaultCreatedToday: true, ...options });
}

export function getHabitArchivedDateStr(habit, options = {}) {
  return getSharedHabitArchivedDateStr(habit, options);
}

/**
 * Returns precise cell status and metadata for a habit on a given date.
 */
export function getCellStatus(habit, dateStr, log, todayStr, options = {}) {
  const isFuture = dateStr > todayStr;
  const isToday = dateStr === todayStr;

  // 1. Days before the habit existed are NOT_CREATED (never missed, never scheduled, never displayed)
  const startDateStr = getHabitStartDateStr(habit, options);
  if (startDateStr && dateStr < startDateStr) {
    return {
      type: 'NOT_CREATED',
      symbol: '',
      label: 'Not Created',
      scheduled: false,
      isDone: false,
      isPartial: false,
      isMissed: false,
      isNotScheduled: true,
      isFuture: false,
      quantityDone: 0,
      targetQuantity: habit?.target_quantity || 1,
      progressPct: 0,
    };
  }

  // 1b. Archived habits remain eligible only on days BEFORE archived_at; archived day onward is hidden
  const archivedDateStr = getHabitArchivedDateStr(habit, options);
  if (archivedDateStr && dateStr >= archivedDateStr) {
    return {
      type: 'ARCHIVED',
      symbol: '',
      label: 'Deleted',
      scheduled: false,
      isDone: false,
      isPartial: false,
      isMissed: false,
      isNotScheduled: true,
      isFuture: false,
      isArchived: true,
      quantityDone: 0,
      targetQuantity: habit?.target_quantity || 1,
      progressPct: 0,
    };
  }

  // 2. Future Dates
  if (isFuture) {
    const scheduled = sharedIsHabitScheduledOnDate(habit, dateStr);
    return {
      type: 'FUTURE',
      symbol: '',
      label: 'Future Date',
      scheduled,
      isDone: false,
      isPartial: false,
      isMissed: false,
      isNotScheduled: !scheduled,
      isFuture: true,
      quantityDone: 0,
      targetQuantity: habit?.target_quantity || 1,
      progressPct: 0,
    };
  }

  // 3. Paused Habits: paused only on today and future dates; past days keep historical eligibility
  const isPastDay = Boolean(todayStr) && dateStr < todayStr;
  const includePausedOnPastDays = options?.includePausedOnPastDays !== false;
  if (habit?.status === 'paused' && (!isPastDay || !includePausedOnPastDays)) {
    return {
      type: 'PAUSED',
      symbol: '⏸',
      label: 'Paused for Season',
      scheduled: false,
      isDone: false,
      isPartial: false,
      isMissed: false,
      isNotScheduled: true,
      isFuture: false,
      quantityDone: 0,
      targetQuantity: habit?.target_quantity || 1,
      progressPct: 0,
    };
  }

  const scheduled = sharedIsHabitScheduledOnDate(habit, dateStr);
  if (!scheduled) {
    return {
      type: 'NOT_SCHEDULED',
      symbol: '·',
      label: 'Not Scheduled',
      scheduled: false,
      isDone: false,
      isPartial: false,
      isMissed: false,
      isNotScheduled: true,
      isFuture: false,
      quantityDone: 0,
      targetQuantity: habit?.target_quantity || 1,
      progressPct: 0,
    };
  }

  const statusDone = log?.status === true;
  const isQuantity = habit?.tracking_type === 'quantity';
  const target = habit?.target_quantity || 1;
  const quantityDone = log?.quantity_completed || 0;

  if (isQuantity) {
    const isFullyDone = statusDone || quantityDone >= target;
    const progressPct = Math.min(100, Math.round((quantityDone / target) * 100));

    if (isFullyDone) {
      return {
        type: 'COMPLETED',
        symbol: '✓',
        label: 'Completed',
        scheduled: true,
        isDone: true,
        isPartial: false,
        isMissed: false,
        isNotScheduled: false,
        isFuture: false,
        quantityDone,
        targetQuantity: target,
        progressPct: 100,
      };
    }

    if (quantityDone > 0) {
      return {
        type: 'PARTIAL',
        symbol: '◐',
        label: `Partial (${progressPct}%)`,
        scheduled: true,
        isDone: false,
        isPartial: true,
        isMissed: false,
        isNotScheduled: false,
        isFuture: false,
        quantityDone,
        targetQuantity: target,
        progressPct,
      };
    }

    return {
      type: isToday ? 'PENDING' : 'INCOMPLETE',
      symbol: '○',
      label: isToday ? 'Pending Today' : 'Missed',
      scheduled: true,
      isDone: false,
      isPartial: false,
      isMissed: !isToday,
      isNotScheduled: false,
      isFuture: false,
      quantityDone: 0,
      targetQuantity: target,
      progressPct: 0,
    };
  }

  // Boolean Habit
  if (statusDone) {
    return {
      type: 'COMPLETED',
      symbol: '✓',
      label: 'Completed',
      scheduled: true,
      isDone: true,
      isPartial: false,
      isMissed: false,
      isNotScheduled: false,
      isFuture: false,
      quantityDone: 1,
      targetQuantity: 1,
      progressPct: 100,
    };
  }

  return {
    type: isToday ? 'PENDING' : 'INCOMPLETE',
    symbol: '○',
    label: isToday ? 'Pending Today' : 'Missed',
    scheduled: true,
    isDone: false,
    isPartial: false,
    isMissed: !isToday,
    isNotScheduled: false,
    isFuture: false,
    quantityDone: 0,
    targetQuantity: 1,
    progressPct: 0,
  };
}

/**
 * Calculates monthly habit analytics considering ONLY scheduled opportunities.
 */
export function calculateMonthlyAnalytics(habits = [], trackingLogs = [], viewYear, viewMonth, todayStr, options = {}) {
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const timeZone = options?.timeZone ?? null;
  const defaultCreatedToday = options?.defaultCreatedToday ?? false;

  const rowsByDate = new Map();
  for (const t of trackingLogs || []) {
    if (!t || t.status !== true || !t.completion_date) continue;
    let list = rowsByDate.get(t.completion_date);
    if (!list) {
      list = [];
      rowsByDate.set(t.completion_date, list);
    }
    list.push(t);
  }

  let totalScheduledOpportunities = 0;
  let completedScheduledOpportunities = 0;
  const perHabitMap = new Map();
  for (const h of habits || []) {
    if (h && h.id !== undefined && h.id !== null) {
      perHabitMap.set(h.id, { habit: h, scheduledDays: 0, completedDays: 0 });
    }
  }

  const dailySummaryMap = {};
  for (let day = 1; day <= daysInMonth; day++) {
    const mm = String(viewMonth + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${viewYear}-${mm}-${dd}`;
    const isFuture = Boolean(todayStr) && dateStr > todayStr;

    const dayStats = computeDayHabitStats(
      habits || [],
      isFuture ? [] : (rowsByDate.get(dateStr) || []),
      dateStr,
      {
        timeZone,
        defaultCreatedToday,
        includePaused: false,
        respectSchedule: true,
        todayYMD: todayStr,
      }
    );

    dailySummaryMap[dateStr] = {
      scheduled: dayStats.possible,
      completed: isFuture ? 0 : dayStats.completed,
      rate: isFuture ? 0 : dayStats.percent,
      isAllDone: !isFuture && dayStats.isPerfectDay,
    };

    if (!isFuture) {
      totalScheduledOpportunities += dayStats.possible;
      completedScheduledOpportunities += dayStats.completed;
      for (const h of dayStats.eligibleHabits) {
        const entry = perHabitMap.get(h.id);
        if (!entry) continue;
        entry.scheduledDays += 1;
        if (dayStats.completedHabitIds.has(h.id)) {
          entry.completedDays += 1;
        }
      }
    }
  }

  const habitPerformance = Array.from(perHabitMap.values()).map((entry) => ({
    ...entry,
    rate: calculateCappedPercent(entry.completedDays, entry.scheduledDays),
  }));

  const completionRate = calculateCappedPercent(completedScheduledOpportunities, totalScheduledOpportunities);

  // Best performing habit (with at least 1 scheduled day)
  const sortedHabits = [...habitPerformance]
    .filter(h => h.scheduledDays > 0)
    .sort((a, b) => b.rate - a.rate);

  const bestHabit = sortedHabits.length > 0 ? sortedHabits[0] : null;

  return {
    totalActiveHabits: (habits || []).length,
    totalScheduledOpportunities,
    completedScheduledOpportunities,
    completionRate,
    bestHabit,
    dailySummaryMap,
  };
}
