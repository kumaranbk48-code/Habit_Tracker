import {
  addCalendarDaysYMD,
  buildUpdatedScheduleHistory,
  getEffectiveMonthlyDay,
  getEffectiveWeeklyDays,
  getHabitCreatedDateStr,
  getPendingScheduleChange,
  resolveHabitScheduleForDate,
  validateHabitScheduleInput,
} from './habitEligibility.js';

const OLD_BLUE_HEXES = [
  '#3b82f6', '#2563eb', '#1d4ed8', '#60a5fa', '#93c5fd',
  '#1e40af', '#1e3a8a', '#0075ff', '#38bdf8', '#0284c7',
];

function isOldBlue(c) {
  return !c || OLD_BLUE_HEXES.includes(String(c).toLowerCase().trim());
}

/**
 * Builds initial modal form state + baseline metadata when opening Edit on a habit.
 * Never marks the schedule as changed on open, and preserves legacy unset/multi-day
 * records while displaying their effective legacy defaults (Monday / day 1).
 */
export function buildHabitEditFormState(habit, todayYMD) {
  const pending = getPendingScheduleChange(habit, todayYMD);
  const activeToday = resolveHabitScheduleForDate(habit, todayYMD);
  const displaySource = pending || activeToday;
  const freq = displaySource.target_frequency || habit?.target_frequency || 'Daily';

  const weeklyInfo = freq === 'Weekly'
    ? getEffectiveWeeklyDays(pending ? { ...habit, ...pending, schedule_history: null } : habit, pending ? null : todayYMD)
    : null;
  const monthlyInfo = freq === 'Monthly'
    ? getEffectiveMonthlyDay(pending ? { ...habit, ...pending, schedule_history: null } : habit, pending ? null : todayYMD)
    : null;

  const isLegacyMultiWeekly = Boolean(weeklyInfo?.days && weeklyInfo.days.length > 1);

  return {
    form: {
      habit_name: habit?.habit_name || '',
      category: habit?.category || 'Health',
      target_frequency: freq,
      scheduled_weekday: isLegacyMultiWeekly ? '' : (weeklyInfo ? weeklyInfo.day : ''),
      day_of_month: monthlyInfo ? String(monthlyInfo.day) : '',
      tracking_type: habit?.tracking_type || 'boolean',
      target_quantity: habit?.target_quantity ?? '',
      unit: habit?.unit || '',
      time_of_day: habit?.time_of_day || 'anytime',
      color: isOldBlue(habit?.color) ? '#3d7a75' : habit.color,
      timer_duration: habit?.timer_duration ?? '',
    },
    scheduleDirty: false,
    pendingSchedule: pending,
    isLegacyUnsetWeekly: Boolean(freq === 'Weekly' && weeklyInfo?.isLegacyDefault),
    isLegacyUnsetMonthly: Boolean(freq === 'Monthly' && monthlyInfo?.isLegacyDefault),
    legacyDaysPreview: isLegacyMultiWeekly ? weeklyInfo.days : null,
  };
}

/**
 * Prepares API request payload + optimistic local state patch for Habit create/edit.
 * When editing with `scheduleDirty === false`, omits all schedule fields from BOTH
 * `apiPayload` and `optimisticPatch` so metadata-only edits never rewrite or materialize
 * legacy defaults.
 */
export function buildHabitSubmitPayloads({ form, editingHabit = null, scheduleDirty = true, todayYMD, timeZone = null }) {
  const includeSchedule = !editingHabit || Boolean(scheduleDirty);
  let scheduleCheck = null;

  if (includeSchedule) {
    scheduleCheck = validateHabitScheduleInput(
      {
        target_frequency: form.target_frequency,
        scheduled_weekday: form.scheduled_weekday,
        day_of_month: form.day_of_month,
      },
      { requireExplicit: true }
    );
    if (!scheduleCheck.valid) {
      return { valid: false, error: scheduleCheck.error };
    }
  }

  const basePayload = {
    habit_name: String(form.habit_name || '').trim(),
    category: form.category,
    tracking_type: form.tracking_type,
    target_quantity: form.tracking_type === 'quantity' ? Number(form.target_quantity) : null,
    unit: form.tracking_type === 'quantity' ? String(form.unit || '').trim() : '',
    time_of_day: form.time_of_day,
    color: form.color,
    timer_duration: form.timer_duration || null,
  };

  if (!includeSchedule) {
    return {
      valid: true,
      scheduleIncluded: false,
      apiPayload: { ...basePayload },
      optimisticPatch: { ...basePayload },
    };
  }

  const schedulePayload = {
    target_frequency: scheduleCheck.target_frequency,
    days_of_week: scheduleCheck.days_of_week,
    day_of_month: scheduleCheck.day_of_month,
  };

  const apiPayload = {
    ...basePayload,
    ...schedulePayload,
  };

  let optimisticHistory = null;
  if (editingHabit && todayYMD) {
    const createdDate = getHabitCreatedDateStr(editingHabit, { timeZone }) || todayYMD;
    optimisticHistory = buildUpdatedScheduleHistory(
      editingHabit,
      scheduleCheck,
      createdDate,
      todayYMD,
      { effectiveFrom: addCalendarDaysYMD(todayYMD, 1) || todayYMD }
    );
  }

  const optimisticPatch = {
    ...apiPayload,
    ...(optimisticHistory ? { schedule_history: optimisticHistory } : {}),
  };

  return {
    valid: true,
    scheduleIncluded: true,
    scheduleCheck,
    apiPayload,
    optimisticPatch,
  };
}
