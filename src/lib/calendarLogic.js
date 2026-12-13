import {
  getHabitCreatedDateStr,
  getHabitArchivedDateStr as getSharedHabitArchivedDateStr,
  isHabitScheduledOnDate as sharedIsHabitScheduledOnDate,
  calculateCappedPercent,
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

  // 3. Paused Habits
  if (habit?.status === 'paused') {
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
  const trackingMap = new Map();

  trackingLogs.forEach(t => {
    trackingMap.set(`${t.habit_id}_${t.completion_date}`, t);
  });

  let totalScheduledOpportunities = 0;
  let completedScheduledOpportunities = 0;

  const habitPerformance = habits.map(habit => {
    let scheduledDays = 0;
    let completedDays = 0;

    for (let day = 1; day <= daysInMonth; day++) {
      const mm = String(viewMonth + 1).padStart(2, '0');
      const dd = String(day).padStart(2, '0');
      const dateStr = `${viewYear}-${mm}-${dd}`;

      // Only count days up to today for historical accuracy
      if (dateStr > todayStr) continue;

      const startDate = getHabitStartDateStr(habit, options);
      if (startDate && dateStr < startDate) {
        continue;
      }

      if (sharedIsHabitScheduledOnDate(habit, dateStr)) {
        const log = trackingMap.get(`${habit.id}_${dateStr}`);
        const status = getCellStatus(habit, dateStr, log, todayStr, options);
        if (status.type === 'PAUSED' || status.type === 'NOT_CREATED' || status.type === 'ARCHIVED') {
          // Feature 3, Uncreated, & Archive Dates: Excluded from completion-rate math
          continue;
        }
        scheduledDays++;
        totalScheduledOpportunities++;

        if (status.isDone) {
          completedDays++;
          completedScheduledOpportunities++;
        }
      }
    }

    const rate = calculateCappedPercent(completedDays, scheduledDays);
    return { habit, scheduledDays, completedDays, rate };
  });

  const completionRate = calculateCappedPercent(completedScheduledOpportunities, totalScheduledOpportunities);

  // Best performing habit (with at least 1 scheduled day)
  const sortedHabits = [...habitPerformance]
    .filter(h => h.scheduledDays > 0)
    .sort((a, b) => b.rate - a.rate);

  const bestHabit = sortedHabits.length > 0 ? sortedHabits[0] : null;

  // Daily summary map
  const dailySummaryMap = {};
  for (let day = 1; day <= daysInMonth; day++) {
    const mm = String(viewMonth + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const dateStr = `${viewYear}-${mm}-${dd}`;

    let dayScheduled = 0;
    let dayCompleted = 0;

    habits.forEach(habit => {
      const startDate = getHabitStartDateStr(habit, options);
      if (startDate && dateStr < startDate) {
        return;
      }

      if (sharedIsHabitScheduledOnDate(habit, dateStr)) {
        const log = trackingMap.get(`${habit.id}_${dateStr}`);
        const status = getCellStatus(habit, dateStr, log, todayStr, options);
        if (status.type !== 'PAUSED' && status.type !== 'NOT_CREATED' && status.type !== 'ARCHIVED') {
          dayScheduled++;
          if (status.isDone) dayCompleted++;
        }
      }
    });

    const rate = calculateCappedPercent(dayCompleted, dayScheduled);
    dailySummaryMap[dateStr] = {
      scheduled: dayScheduled,
      completed: dayCompleted,
      rate,
      isAllDone: dayScheduled > 0 && dayCompleted === dayScheduled,
    };
  }

  return {
    totalActiveHabits: habits.length,
    totalScheduledOpportunities,
    completedScheduledOpportunities,
    completionRate,
    bestHabit,
    dailySummaryMap,
  };
}
