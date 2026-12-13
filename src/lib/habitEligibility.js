/**
 * Shared habit eligibility and day-level completion rules across API routes,
 * Calendar, Dashboard, Habits, Heatmap, Reports, and Seasons.
 *
 * Canonical rule:
 * - A habit is eligible ("possible") on day `d` from its created/start date
 *   through the day BEFORE its archived_at date (`createdDate <= d < archivedDate`),
 *   so an item archived on day `d` contributes neither a tick nor a slot on day `d`
 *   (or after), remaining invariant across page reloads and date rollovers.
 * - Paused days are not eligible (when `includePaused` is false).
 * - Weekly/monthly scheduling can be applied uniformly via `respectSchedule`.
 * - Completed counts on day `d` strictly use the exact same `eligibleHabitIds`
 *   set as `possible` and `isPerfectDay`, eliminating any count/cap mismatches.
 * - Percentages are capped at 100.
 */

const tzValidityCache = new Map();
const ymdFormatterCache = new Map();
const formattedDateStringCache = new Map();

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  if (tzValidityCache.has(tz)) return tzValidityCache.get(tz);
  let valid = false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    valid = true;
  } catch {
    valid = false;
  }
  if (tzValidityCache.size < 500) tzValidityCache.set(tz, valid);
  return valid;
}

function formatDateInCachedTimeZone(dt, timeZone) {
  let fmt = ymdFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (ymdFormatterCache.size < 200) ymdFormatterCache.set(timeZone, fmt);
  }
  return fmt.format(dt);
}

export function formatLocalDateYMD(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function toHabitDateYMD(value, timeZone = null) {
  if (!value) return null;

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

    const tzValid = Boolean(timeZone && isValidTimeZone(timeZone));
    const cacheKey = tzValid ? `${trimmed}::${timeZone}` : null;
    if (cacheKey && formattedDateStringCache.has(cacheKey)) {
      return formattedDateStringCache.get(cacheKey);
    }

    const normalized = trimmed.includes(' ') && !trimmed.includes('T')
      ? trimmed.replace(' ', 'T')
      : trimmed;
    const dt = new Date(normalized);
    if (!Number.isNaN(dt.getTime())) {
      if (tzValid) {
        try {
          const out = formatDateInCachedTimeZone(dt, timeZone);
          if (formattedDateStringCache.size >= 2000) formattedDateStringCache.clear();
          formattedDateStringCache.set(cacheKey, out);
          return out;
        } catch {
          return formatLocalDateYMD(dt);
        }
      }
      return formatLocalDateYMD(dt);
    }

    const prefixMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    return prefixMatch ? prefixMatch[1] : null;
  }

  if (value instanceof Date || typeof value === 'number') {
    const dt = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(dt.getTime())) return null;
    if (timeZone && isValidTimeZone(timeZone)) {
      try {
        return formatDateInCachedTimeZone(dt, timeZone);
      } catch {
        return formatLocalDateYMD(dt);
      }
    }
    return formatLocalDateYMD(dt);
  }

  return null;
}

export function getHabitCreatedDateStr(habit, options = {}) {
  if (!habit) return null;
  const timeZone = typeof options === 'string' ? options : (options?.timeZone ?? null);
  const defaultCreatedToday = Boolean(options?.defaultCreatedToday);
  const raw = habit.start_date || habit.startDate || habit.created_at || habit.createdAt || habit.creation_date;
  if (!raw) {
    return defaultCreatedToday ? toHabitDateYMD(new Date(), timeZone) : null;
  }
  const parsed = toHabitDateYMD(raw, timeZone);
  if (!parsed && defaultCreatedToday) {
    return toHabitDateYMD(new Date(), timeZone);
  }
  return parsed;
}

export function getHabitArchivedDateStr(habit, options = {}) {
  if (!habit?.archived_at) return null;
  const timeZone = typeof options === 'string' ? options : (options?.timeZone ?? null);
  return toHabitDateYMD(habit.archived_at, timeZone);
}

export function isHabitPaused(habit) {
  return Boolean(habit && habit.status === 'paused');
}

const SCHEDULE_WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SCHEDULE_WEEKDAY_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const SCHEDULE_WEEKDAY_OPTIONS = [
  { value: 'Mon', label: 'Monday' },
  { value: 'Tue', label: 'Tuesday' },
  { value: 'Wed', label: 'Wednesday' },
  { value: 'Thu', label: 'Thursday' },
  { value: 'Fri', label: 'Friday' },
  { value: 'Sat', label: 'Saturday' },
  { value: 'Sun', label: 'Sunday' },
];

export function normalizeHabitWeekday(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (/^[0-6]$/.test(trimmed)) {
    return SCHEDULE_WEEKDAY_SHORT[Number(trimmed)] || null;
  }
  const lower = trimmed.toLowerCase();
  const shortIdx = SCHEDULE_WEEKDAY_SHORT.findIndex((d) => d.toLowerCase() === lower);
  if (shortIdx >= 0) return SCHEDULE_WEEKDAY_SHORT[shortIdx];
  const fullIdx = SCHEDULE_WEEKDAY_FULL.findIndex((d) => d.toLowerCase() === lower);
  if (fullIdx >= 0) return SCHEDULE_WEEKDAY_SHORT[fullIdx];
  return null;
}

export function normalizeHabitDayOfMonth(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !/^\d{1,2}$/.test(raw.trim())) return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 31) return null;
  return num;
}

export function formatOrdinalDay(dayNum) {
  const n = Number(dayNum);
  if (!Number.isInteger(n) || n < 1 || n > 31) return '';
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

export function addCalendarDaysYMD(ymd, deltaDays = 0) {
  if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(String(ymd).trim())) return null;
  const [y, m, d] = String(ymd).trim().split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + (Number(deltaDays) || 0)));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function normalizeWeekdayList(daysOfWeekRaw, singleFallbackRaw = null) {
  if (Array.isArray(daysOfWeekRaw) && daysOfWeekRaw.length > 0) {
    const out = [];
    for (const raw of daysOfWeekRaw) {
      const norm = normalizeHabitWeekday(raw);
      if (norm && !out.includes(norm)) out.push(norm);
    }
    if (out.length > 0) return out;
  }
  const single = normalizeHabitWeekday(singleFallbackRaw);
  return single ? [single] : null;
}

function buildCanonicalSchedule(schedule = {}, fallbackFreq = null) {
  const hasExplicitRawFreq = schedule && Object.prototype.hasOwnProperty.call(schedule, 'raw_target_frequency');
  const freqSource = hasExplicitRawFreq
    ? schedule.raw_target_frequency
    : schedule?.target_frequency;
  const hasFreq = hasExplicitRawFreq || schedule?.target_frequency !== undefined
    ? Boolean(freqSource)
    : Boolean(fallbackFreq);
  const rawFreq = hasExplicitRawFreq || schedule?.target_frequency !== undefined
    ? (freqSource || null)
    : (fallbackFreq || null);
  const explicitDaysArray = normalizeWeekdayList(schedule?.days_of_week, null);
  const weeklyFallbackDays = normalizeWeekdayList(
    schedule?.days_of_week,
    schedule?.scheduled_weekday ?? schedule?.weekday ?? schedule?.day_of_week ?? null
  );
  const dom = normalizeHabitDayOfMonth(
    schedule?.day_of_month ?? schedule?.target_day ?? schedule?.monthly_day
  );

  if (!hasFreq && Array.isArray(explicitDaysArray) && explicitDaysArray.length > 0) {
    return {
      target_frequency: null,
      days_of_week: explicitDaysArray,
      day_of_month: null,
      unset_frequency_with_days: true,
      custom_days_override: true,
    };
  }

  const freq = rawFreq || 'Daily';
  if (freq === 'Daily') {
    const hasLegacyDays = Array.isArray(explicitDaysArray) && explicitDaysArray.length > 0;
    return {
      target_frequency: 'Daily',
      days_of_week: hasLegacyDays ? explicitDaysArray : null,
      day_of_month: null,
      unset_frequency_with_days: false,
      custom_days_override: hasLegacyDays,
    };
  }
  if (freq === 'Weekly') {
    return {
      target_frequency: 'Weekly',
      days_of_week: weeklyFallbackDays,
      day_of_month: null,
      unset_frequency_with_days: false,
      custom_days_override: false,
    };
  }
  if (freq === 'Monthly') {
    const hasLegacyDays = Array.isArray(explicitDaysArray) && explicitDaysArray.length > 0;
    return {
      target_frequency: 'Monthly',
      days_of_week: hasLegacyDays ? explicitDaysArray : null,
      day_of_month: dom,
      unset_frequency_with_days: false,
      custom_days_override: hasLegacyDays,
    };
  }
  return {
    target_frequency: freq,
    days_of_week: weeklyFallbackDays,
    day_of_month: dom,
    unset_frequency_with_days: false,
    custom_days_override: Array.isArray(explicitDaysArray) && explicitDaysArray.length > 0,
  };
}

function toScheduleComparisonKey(normSchedule) {
  const s = buildCanonicalSchedule(normSchedule);
  if (s.unset_frequency_with_days) {
    const sorted = [...(s.days_of_week || [])].sort();
    return `unset:${sorted.join(',')}`;
  }
  if (s.custom_days_override && Array.isArray(s.days_of_week) && s.days_of_week.length > 0) {
    const sorted = [...s.days_of_week].sort();
    return `legacy:${s.target_frequency}:${sorted.join(',')}`;
  }
  if (s.target_frequency === 'Weekly') {
    const days = Array.isArray(s.days_of_week) && s.days_of_week.length > 0
      ? [...s.days_of_week].sort().join(',')
      : 'default:Mon';
    return `Weekly:${days}`;
  }
  if (s.target_frequency === 'Monthly') {
    const dom = s.day_of_month !== null && s.day_of_month !== undefined ? String(s.day_of_month) : 'default:1';
    return `Monthly:${dom}`;
  }
  return `${s.target_frequency || 'Daily'}`;
}

export function resolveHabitScheduleForDate(habit, dateStr = null) {
  if (!habit) {
    return {
      target_frequency: 'Daily',
      days_of_week: null,
      day_of_month: null,
      unset_frequency_with_days: false,
      custom_days_override: false,
    };
  }

  const base = buildCanonicalSchedule(habit, null);

  const rawHistory = Array.isArray(habit.schedule_history) ? habit.schedule_history : null;
  if (rawHistory && rawHistory.length > 0 && dateStr) {
    const validEntries = rawHistory
      .filter((entry) => entry && typeof entry.effective_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.effective_from))
      .slice()
      .sort((a, b) => a.effective_from.localeCompare(b.effective_from));

    if (validEntries.length > 0) {
      let chosen = validEntries[0];
      for (const entry of validEntries) {
        if (entry.effective_from <= dateStr) {
          chosen = entry;
        } else {
          break;
        }
      }
      const chosenHasFreqProp = Object.prototype.hasOwnProperty.call(chosen, 'target_frequency');
      const fallbackFreq = chosenHasFreqProp ? null : base.target_frequency;
      const resolved = buildCanonicalSchedule(chosen, fallbackFreq);
      return {
        target_frequency: resolved.target_frequency || 'Daily',
        raw_target_frequency: resolved.target_frequency,
        days_of_week: resolved.days_of_week,
        day_of_month: resolved.day_of_month,
        unset_frequency_with_days: resolved.unset_frequency_with_days,
        custom_days_override: resolved.custom_days_override,
      };
    }
  }

  return {
    target_frequency: base.target_frequency || 'Daily',
    raw_target_frequency: base.target_frequency,
    days_of_week: base.days_of_week,
    day_of_month: base.day_of_month,
    unset_frequency_with_days: base.unset_frequency_with_days,
    custom_days_override: base.custom_days_override,
  };
}

export function getEffectiveWeeklyDays(habit, dateStr = null) {
  const effective = resolveHabitScheduleForDate(habit, dateStr);
  if (Array.isArray(effective.days_of_week) && effective.days_of_week.length > 0) {
    return {
      days: effective.days_of_week,
      day: effective.days_of_week[0],
      isLegacyDefault: false,
    };
  }
  return { days: ['Mon'], day: 'Mon', isLegacyDefault: true };
}

export function getEffectiveWeeklyDay(habit, dateStr = null) {
  return getEffectiveWeeklyDays(habit, dateStr);
}

export function getEffectiveMonthlyDay(habit, dateStr = null) {
  const effective = resolveHabitScheduleForDate(habit, dateStr);
  if (effective.day_of_month !== null && effective.day_of_month !== undefined) {
    return { day: effective.day_of_month, isLegacyDefault: false };
  }
  return { day: 1, isLegacyDefault: true };
}

export function formatHabitScheduleLabel(habit, dateStr = null) {
  if (!habit) return '';
  const effective = resolveHabitScheduleForDate(habit, dateStr);
  const freq = effective.target_frequency || 'Daily';
  if (freq === 'Weekly' || effective.unset_frequency_with_days || effective.custom_days_override) {
    const { days, isLegacyDefault } = getEffectiveWeeklyDays(habit, dateStr);
    const joined = days.join(', ');
    if (effective.unset_frequency_with_days || effective.custom_days_override) {
      return `Every ${joined}`;
    }
    return isLegacyDefault ? `Every ${joined} (default)` : `Every ${joined}`;
  }
  if (freq === 'Daily') return 'Daily';
  if (freq === 'Monthly') {
    const { day, isLegacyDefault } = getEffectiveMonthlyDay(habit, dateStr);
    const ord = formatOrdinalDay(day);
    return isLegacyDefault ? `Monthly · ${ord} (default)` : `Monthly · ${ord}`;
  }
  return freq;
}

export function getPendingScheduleChange(habit, todayYMD) {
  if (!habit || !todayYMD || !Array.isArray(habit.schedule_history) || habit.schedule_history.length === 0) {
    return null;
  }
  const futureEntries = habit.schedule_history
    .filter((entry) => entry && typeof entry.effective_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.effective_from) && entry.effective_from > todayYMD)
    .slice()
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  if (futureEntries.length === 0) return null;

  const activeToday = resolveHabitScheduleForDate(habit, todayYMD);
  const nextPending = futureEntries[0];
  if (toScheduleComparisonKey(activeToday) === toScheduleComparisonKey(nextPending)) {
    return null;
  }
  return {
    ...nextPending,
    label: formatHabitScheduleLabel({
      ...nextPending,
      target_frequency: nextPending.target_frequency ?? 'Daily',
    }, null),
  };
}

export function validateHabitScheduleInput(input = {}, options = {}) {
  const { requireExplicit = true, allowLegacyMultiDay = false } = options || {};
  const freq = input?.target_frequency || 'Daily';

  if (freq === 'Daily') {
    return {
      valid: true,
      target_frequency: 'Daily',
      days_of_week: null,
      day_of_month: null,
    };
  }

  if (freq === 'Weekly') {
    const rawList = Array.isArray(input.days_of_week)
      ? input.days_of_week
      : (input.scheduled_weekday !== undefined && input.scheduled_weekday !== null && input.scheduled_weekday !== ''
        ? [input.scheduled_weekday]
        : (input.weekday !== undefined && input.weekday !== null && input.weekday !== ''
          ? [input.weekday]
          : (input.day_of_week !== undefined && input.day_of_week !== null && input.day_of_week !== ''
            ? [input.day_of_week]
            : (input.days_of_week ? [input.days_of_week] : []))));
    const normalizedDays = [];
    for (const item of rawList) {
      const norm = normalizeHabitWeekday(item);
      if (!norm) {
        return { valid: false, error: 'Please choose a valid weekday (Mon-Sun) for a Weekly habit.' };
      }
      if (!normalizedDays.includes(norm)) normalizedDays.push(norm);
    }
    if (normalizedDays.length === 0) {
      if (requireExplicit) {
        return { valid: false, error: 'Please choose a scheduled weekday for a Weekly habit.' };
      }
      return { valid: true, target_frequency: 'Weekly', days_of_week: ['Mon'], day_of_month: null };
    }
    if (!allowLegacyMultiDay && normalizedDays.length > 1) {
      return { valid: false, error: 'Please choose one scheduled weekday for a Weekly habit.' };
    }
    return {
      valid: true,
      target_frequency: 'Weekly',
      days_of_week: normalizedDays,
      day_of_month: null,
    };
  }

  if (freq === 'Monthly') {
    const rawDom = input.day_of_month ?? input.target_day ?? input.monthly_day;
    if (rawDom === undefined || rawDom === null || rawDom === '') {
      if (requireExplicit) {
        return { valid: false, error: 'Please select a day of the month (1-31) for a Monthly habit.' };
      }
      return { valid: true, target_frequency: 'Monthly', days_of_week: null, day_of_month: 1 };
    }
    const dom = normalizeHabitDayOfMonth(rawDom);
    if (dom === null) {
      return { valid: false, error: 'Monthly schedule day must be a whole number from 1 to 31.' };
    }
    return {
      valid: true,
      target_frequency: 'Monthly',
      days_of_week: null,
      day_of_month: dom,
    };
  }

  return { valid: false, error: 'target_frequency must be Daily, Weekly, or Monthly.' };
}

export function buildUpdatedScheduleHistory(existingHabit, nextSchedule, createdDateYMD, changeDateYMD, options = {}) {
  const existingHistory = Array.isArray(existingHabit?.schedule_history)
    ? existingHabit.schedule_history.filter((e) => e && typeof e.effective_from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.effective_from))
    : [];

  const effectiveFrom = options?.effectiveFrom || addCalendarDaysYMD(changeDateYMD, 1) || changeDateYMD;
  const currentForEffectiveDate = resolveHabitScheduleForDate(existingHabit, effectiveFrom);
  const currentToday = resolveHabitScheduleForDate(existingHabit, changeDateYMD);

  const toEntryPayload = (resolved) => {
    const s = buildCanonicalSchedule(resolved);
    if (s.unset_frequency_with_days) {
      return { target_frequency: null, days_of_week: s.days_of_week, day_of_month: null };
    }
    if (s.custom_days_override && Array.isArray(s.days_of_week) && s.days_of_week.length > 0) {
      return {
        target_frequency: s.target_frequency,
        days_of_week: s.days_of_week,
        day_of_month: s.target_frequency === 'Monthly' ? s.day_of_month : null,
      };
    }
    if (s.target_frequency === 'Daily') {
      return { target_frequency: 'Daily', days_of_week: null, day_of_month: null };
    }
    if (s.target_frequency === 'Weekly') {
      return { target_frequency: 'Weekly', days_of_week: s.days_of_week, day_of_month: null };
    }
    return { target_frequency: 'Monthly', days_of_week: null, day_of_month: s.day_of_month };
  };

  const nextNorm = toEntryPayload(nextSchedule);
  const todayNorm = toEntryPayload({
    ...currentToday,
    target_frequency: currentToday.raw_target_frequency !== undefined ? currentToday.raw_target_frequency : currentToday.target_frequency,
  });

  if (toScheduleComparisonKey(currentForEffectiveDate) === toScheduleComparisonKey(nextNorm)) {
    return existingHistory;
  }

  const pastAndTodayEntries = existingHistory
    .filter((e) => e.effective_from < effectiveFrom)
    .map((e) => ({ ...e }));

  if (pastAndTodayEntries.length === 0) {
    pastAndTodayEntries.push({
      effective_from: (createdDateYMD && createdDateYMD <= changeDateYMD) ? createdDateYMD : changeDateYMD,
      ...todayNorm,
    });
  }

  if (toScheduleComparisonKey(todayNorm) !== toScheduleComparisonKey(nextNorm)) {
    pastAndTodayEntries.push({
      effective_from: effectiveFrom,
      ...nextNorm,
    });
  }

  pastAndTodayEntries.sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  return pastAndTodayEntries;
}

export function matchesHabitScheduleOnDate(habit, dateStr) {
  if (!habit || !dateStr) return false;
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return false;
  const [y, m, dayOfMonth] = parts;
  const dt = new Date(Date.UTC(y, m - 1, dayOfMonth));
  const dayIndex = dt.getUTCDay();
  const dayNameShort = SCHEDULE_WEEKDAY_SHORT[dayIndex].toLowerCase();
  const dayNameFull = SCHEDULE_WEEKDAY_FULL[dayIndex].toLowerCase();

  const effective = resolveHabitScheduleForDate(habit, dateStr);
  const freq = effective.target_frequency || 'Daily';

  // Legacy rows with non-empty days_of_week (including Daily/Monthly or omitted frequency) honor days_of_week first
  if ((effective.custom_days_override || effective.unset_frequency_with_days) && Array.isArray(effective.days_of_week) && effective.days_of_week.length > 0) {
    const customDays = effective.days_of_week.map((day) => String(day).trim().toLowerCase());
    return (
      customDays.includes(dayNameShort) ||
      customDays.includes(dayNameFull) ||
      customDays.includes(String(dayIndex))
    );
  }

  if (freq === 'Daily') return true;

  if (freq === 'Weekly') {
    if (Array.isArray(effective.days_of_week) && effective.days_of_week.length > 0) {
      const customDays = effective.days_of_week.map((day) => String(day).trim().toLowerCase());
      return (
        customDays.includes(dayNameShort) ||
        customDays.includes(dayNameFull) ||
        customDays.includes(String(dayIndex))
      );
    }
    const rawWeekday = habit.scheduled_weekday ?? habit.weekday ?? habit.day_of_week;
    if (rawWeekday !== undefined && rawWeekday !== null && rawWeekday !== '') {
      const normalized = String(rawWeekday).trim().toLowerCase();
      return (
        normalized === dayNameShort ||
        normalized === dayNameFull ||
        normalized === String(dayIndex)
      );
    }
    // Default weekly schedule to Monday when no custom weekday is set
    return dayIndex === 1;
  }

  if (freq === 'Monthly') {
    const targetDay = effective.day_of_month;
    if (targetDay !== undefined && targetDay !== null && Number.isInteger(targetDay) && targetDay >= 1 && targetDay <= 31) {
      const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const effectiveTarget = Math.min(targetDay, lastDayOfMonth);
      return dayOfMonth === effectiveTarget;
    }
    // Default monthly schedule to the 1st of the month
    return dayOfMonth === 1;
  }

  return true;
}

export function filterValidHabitTrackingRows(habits = [], trackingLogs = [], options = {}) {
  const { trueOnly = true } = options || {};
  const habitById = new Map();
  for (const h of habits || []) {
    if (h && h.id !== undefined && h.id !== null) {
      habitById.set(h.id, h);
    }
  }
  return (trackingLogs || []).filter((row) => {
    if (!row || row.habit_id === undefined || row.habit_id === null) return false;
    if (trueOnly && row.status !== true) return false;
    const dateStr = row.completion_date;
    if (!dateStr) return false;
    const habit = habitById.get(row.habit_id);
    if (!habit) return false;
    if (!isHabitWithinDateBounds(habit, dateStr, options)) return false;
    return matchesHabitScheduleOnDate(habit, dateStr);
  });
}

export function isHabitScheduledOnDate(habit, dateStr, options = {}) {
  const { defaultCreatedToday = true, timeZone = null } = options || {};
  if (!isHabitWithinDateBounds(habit, dateStr, { defaultCreatedToday, timeZone })) {
    return false;
  }
  return matchesHabitScheduleOnDate(habit, dateStr);
}

export function calculateCappedPercent(completed, possible) {
  const numDone = Number(completed) || 0;
  const numPossible = Number(possible) || 0;
  if (!Number.isFinite(numPossible) || numPossible <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((numDone / numPossible) * 100)));
}

export function isHabitWithinDateBounds(habit, dateStr, options = {}) {
  if (!habit || !dateStr || habit.is_archived === true) return false;
  const createdDate = getHabitCreatedDateStr(habit, options);
  if (createdDate && dateStr < createdDate) return false;
  const archivedDate = getHabitArchivedDateStr(habit, options);
  // Eligible from createdDate through the day BEFORE archived_at; archived day onward contributes neither tick nor slot
  if (archivedDate && dateStr >= archivedDate) return false;
  return true;
}

export function isHabitEligibleOnDate(habit, dateStr, options = {}) {
  if (!isHabitWithinDateBounds(habit, dateStr, options)) return false;

  const {
    includePaused = false,
    respectSchedule = true,
    activeSeasonHabitIds = null,
  } = options || {};

  if (!includePaused && isHabitPaused(habit)) {
    return false;
  }

  if (respectSchedule && !matchesHabitScheduleOnDate(habit, dateStr)) {
    return false;
  }

  if (activeSeasonHabitIds && !habit.archived_at) {
    const seasonSet = activeSeasonHabitIds instanceof Set
      ? activeSeasonHabitIds
      : new Set(activeSeasonHabitIds);
    if (seasonSet.size > 0 && !seasonSet.has(habit.id)) {
      return false;
    }
  }

  return true;
}

export function countHabitEligibleDaysInRange(habit, startDateStr, endDateStr, options = {}) {
  if (!habit || !startDateStr || !endDateStr || startDateStr > endDateStr) return 0;
  const { todayYMD = null, includePaused = false, includePausedOnPastDays = true } = options || {};
  const [sy, sm, sd] = startDateStr.split('-').map(Number);
  const [ey, em, ed] = endDateStr.split('-').map(Number);
  const startMs = Date.UTC(sy, (sm || 1) - 1, sd || 1);
  const endMs = Date.UTC(ey, (em || 1) - 1, ed || 1);
  let count = 0;
  for (let ts = startMs; ts <= endMs; ts += 86400000) {
    const dt = new Date(ts);
    const dStr = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    const isPastDay = Boolean(todayYMD) && dStr < todayYMD;
    const effectiveIncludePaused = Boolean(includePaused) || (isPastDay && includePausedOnPastDays);
    if (isHabitEligibleOnDate(habit, dStr, { ...options, includePaused: effectiveIncludePaused })) {
      count += 1;
    }
  }
  return count;
}

export function computeDayHabitStats(habits = [], trackingLogs = [], dateStr, options = {}) {
  const {
    timeZone = null,
    defaultCreatedToday = false,
    includePaused = false,
    includePausedOnPastDays = true,
    respectSchedule = true,
    matchRowsWithoutDate = false,
    activeSeasonHabitIds = null,
    todayYMD = null,
  } = options || {};

  const isPastDay = Boolean(todayYMD) && dateStr < todayYMD;
  const effectiveIncludePaused = includePaused || (isPastDay && includePausedOnPastDays);
  const eligibleHabits = (habits || []).filter((h) =>
    isHabitEligibleOnDate(h, dateStr, {
      timeZone,
      defaultCreatedToday,
      includePaused: effectiveIncludePaused,
      respectSchedule,
      activeSeasonHabitIds,
    })
  );
  const possible = eligibleHabits.length;

  const eligibleHabitIds = new Set();
  for (const h of eligibleHabits) {
    if (h.id !== undefined && h.id !== null) {
      eligibleHabitIds.add(h.id);
    }
  }

  const completedHabitIds = new Set();

  for (const row of trackingLogs || []) {
    if (!row || row.status !== true) continue;
    if (row.completion_date) {
      if (row.completion_date !== dateStr) continue;
    } else if (!matchRowsWithoutDate) {
      continue;
    }

    if (row.habit_id === undefined || row.habit_id === null) continue;
    // Use the exact same eligibleHabitIds set for numerator, denominator, rate, and perfect-day
    if (!eligibleHabitIds.has(row.habit_id)) continue;
    completedHabitIds.add(row.habit_id);
  }

  const completed = completedHabitIds.size;
  const eligibleCompleted = completed;
  const percent = calculateCappedPercent(completed, possible);
  const isPerfectDay = possible > 0 && completed >= possible;

  return {
    eligibleHabits,
    possible,
    completed,
    eligibleCompleted,
    completedHabitIds,
    percent,
    isPerfectDay,
  };
}

export function getHeatmapLevel(completed, total) {
  const numDone = Number(completed) || 0;
  const numTotal = Number(total) || 0;
  if (numDone <= 0) return 0;
  if (numTotal <= 0) return 4;
  const ratio = Math.min(1, numDone / numTotal);
  if (ratio >= 0.76) return 4;
  if (ratio >= 0.51) return 3;
  if (ratio >= 0.26) return 2;
  return 1;
}

export function computeHeatmapCellStats(dayData, fallbackTotalHabits = 0) {
  const completed = Number(dayData?.completed) || 0;
  const hasDayTotal = dayData && dayData.total !== undefined && dayData.total !== null;
  const total = hasDayTotal ? (Number(dayData.total) || 0) : (Number(fallbackTotalHabits) || 0);
  const pct = total > 0
    ? calculateCappedPercent(completed, total)
    : (completed > 0 ? 100 : 0);
  return { completed, total, pct };
}

export function computeSeasonDayState(season, todayYMD = formatLocalDateYMD()) {
  if (!season?.start_date || !season?.end_date) {
    return {
      totalDays: 1,
      dayNumber: 0,
      progressPct: 0,
      hasStarted: false,
      daysUntilStart: 0,
      dayLabel: '',
      isEndedByDate: false,
    };
  }
  const parseUTC = (ymd) => {
    const [y, m, d] = String(ymd).split('-').map(Number);
    return Date.UTC(y || 1970, (m || 1) - 1, d || 1);
  };
  const startMs = parseUTC(season.start_date);
  const endMs = parseUTC(season.end_date);
  const nowMs = parseUTC(todayYMD);
  const totalDays = Math.max(1, Math.round((endMs - startMs) / 86400000) + 1);
  const hasStarted = todayYMD >= season.start_date;
  const daysUntilStart = hasStarted ? 0 : Math.max(1, Math.round((startMs - nowMs) / 86400000));
  const dayNumber = hasStarted
    ? Math.max(1, Math.min(totalDays, Math.round((nowMs - startMs) / 86400000) + 1))
    : 0;
  const progressPct = hasStarted
    ? Math.min(100, Math.round((dayNumber / totalDays) * 100))
    : 0;
  const dayLabel = hasStarted
    ? `Day ${dayNumber} / ${totalDays}`
    : `Starts in ${daysUntilStart} ${daysUntilStart === 1 ? 'day' : 'days'}`;
  const isEndedByDate = todayYMD > season.end_date;

  return {
    totalDays,
    dayNumber,
    progressPct,
    hasStarted,
    daysUntilStart,
    dayLabel,
    isEndedByDate,
  };
}

function parseYMDParts(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return { y: y || 1970, m: m || 1, d: d || 1 };
}

function addDaysYMD(ymd, deltaDays) {
  const { y, m, d } = parseYMDParts(ymd);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function computeSeasonEndDate(startYMD, durationDays) {
  const days = Math.max(1, Math.floor(Number(durationDays) || 1));
  return addDaysYMD(startYMD || formatLocalDateYMD(), days - 1);
}

export function computeWeeklyCompletionSummary(
  habits = [],
  trackingLogs = [],
  todayYMD = formatLocalDateYMD(),
  options = {}
) {
  const { timeZone = null, activeSeasonHabitIds = null, rowsByDate: providedRowsByDate = null } = options || {};
  const { y, m, d } = parseYMDParts(todayYMD);
  const todayUtc = new Date(Date.UTC(y, m - 1, d));
  const dayOfWeek = todayUtc.getUTCDay(); // 0 = Sunday .. 6 = Saturday

  const weekStart = addDaysYMD(todayYMD, -dayOfWeek);
  const prevWeekStart = addDaysYMD(weekStart, -7);

  let rowsByDate = providedRowsByDate;
  if (!(rowsByDate instanceof Map)) {
    rowsByDate = new Map();
    for (const row of trackingLogs || []) {
      const cd = row?.completion_date;
      if (!cd || row.status !== true) continue;
      if (cd < prevWeekStart || cd > todayYMD) continue;
      let list = rowsByDate.get(cd);
      if (!list) {
        list = [];
        rowsByDate.set(cd, list);
      }
      list.push(row);
    }
  }

  let done = 0;
  let possible = 0;
  for (let i = 0; i <= dayOfWeek; i++) {
    const dateStr = addDaysYMD(weekStart, i);
    const dayStats = computeDayHabitStats(habits, rowsByDate.get(dateStr) || [], dateStr, {
      timeZone,
      includePaused: false,
      activeSeasonHabitIds,
      todayYMD,
    });
    done += dayStats.completed;
    possible += dayStats.possible;
  }

  const rate = possible > 0
    ? calculateCappedPercent(done, possible)
    : (done > 0 ? 100 : 0);

  let prevDone = 0;
  let prevPossible = 0;
  // Compare equal elapsed days (dayOfWeek + 1) against the previous week instead of a full 7-day window
  for (let i = 0; i <= dayOfWeek; i++) {
    const dateStr = addDaysYMD(prevWeekStart, i);
    const dayStats = computeDayHabitStats(habits, rowsByDate.get(dateStr) || [], dateStr, {
      timeZone,
      includePaused: false,
      activeSeasonHabitIds,
      todayYMD,
    });
    prevDone += dayStats.completed;
    prevPossible += dayStats.possible;
  }

  const previousRate = prevPossible > 0
    ? calculateCappedPercent(prevDone, prevPossible)
    : (prevDone > 0 ? 100 : null);
  const delta = previousRate !== null ? rate - previousRate : null;

  return {
    done,
    possible,
    rate,
    previousRate,
    delta,
    weekStart,
    endDate: todayYMD,
  };
}

export function formatWeeklyDeltaLabel(delta) {
  if (delta === null || delta === undefined || delta === 0 || !Number.isFinite(Number(delta))) {
    return '';
  }
  const num = Number(delta);
  return num > 0 ? `↑ ${num} pts` : `↓ ${Math.abs(num)} pts`;
}
