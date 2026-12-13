/**
 * Shared habit eligibility and day-level completion rules across API routes,
 * Calendar, Dashboard, Habits, Heatmap, Reports, and Seasons.
 *
 * Canonical rule (Decision F19):
 * - A habit is eligible ("possible") on day `d` from its created/start date
 *   through its archived_at date INCLUSIVE, and never after (`d > archivedDate`).
 * - Paused days are not eligible (when `includePaused` is false).
 * - Weekly/monthly scheduling can be applied uniformly via `respectSchedule`.
 * - Any completion of a habit on day `d` counts as done for that day, even if
 *   the habit is now archived/deleted (unless paused when paused exclusions apply).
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

export function matchesHabitScheduleOnDate(habit, dateStr) {
  if (!habit || !dateStr) return false;
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return false;
  const [y, m, dayOfMonth] = parts;
  const dt = new Date(Date.UTC(y, m - 1, dayOfMonth));
  const dayIndex = dt.getUTCDay();
  const dayNameShort = SCHEDULE_WEEKDAY_SHORT[dayIndex].toLowerCase();
  const dayNameFull = SCHEDULE_WEEKDAY_FULL[dayIndex].toLowerCase();

  if (Array.isArray(habit.days_of_week) && habit.days_of_week.length > 0) {
    const customDays = habit.days_of_week.map((day) => String(day).trim().toLowerCase());
    return (
      customDays.includes(dayNameShort) ||
      customDays.includes(dayNameFull) ||
      customDays.includes(String(dayIndex))
    );
  }

  const freq = habit.target_frequency || 'Daily';
  if (freq === 'Daily') return true;

  if (freq === 'Weekly') {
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
    const rawMonthDay = habit.day_of_month ?? habit.target_day ?? habit.monthly_day;
    if (rawMonthDay !== undefined && rawMonthDay !== null && rawMonthDay !== '') {
      const targetDay = Number(rawMonthDay);
      if (Number.isFinite(targetDay) && targetDay >= 1 && targetDay <= 31) {
        const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const effectiveTarget = Math.min(targetDay, lastDayOfMonth);
        return dayOfMonth === effectiveTarget;
      }
    }
    // Default monthly schedule to the 1st of the month
    return dayOfMonth === 1;
  }

  return true;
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
  // Inclusive through archived_at date; disappears from totals starting the day after (dateStr > archivedDate)
  if (archivedDate && dateStr > archivedDate) return false;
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
  const { timeZone = null, todayYMD = null, includePaused = false, includePausedOnPastDays = true } = options || {};
  const archivedDate = todayYMD ? getHabitArchivedDateStr(habit, { timeZone }) : null;
  const [sy, sm, sd] = startDateStr.split('-').map(Number);
  const [ey, em, ed] = endDateStr.split('-').map(Number);
  const startMs = Date.UTC(sy, (sm || 1) - 1, sd || 1);
  const endMs = Date.UTC(ey, (em || 1) - 1, ed || 1);
  let count = 0;
  for (let ts = startMs; ts <= endMs; ts += 86400000) {
    const dt = new Date(ts);
    const dStr = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    if (todayYMD && dStr === todayYMD && archivedDate === todayYMD) {
      continue;
    }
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
  const isEvaluatingToday = Boolean(todayYMD) && dateStr === todayYMD;
  const eligibleHabits = (habits || []).filter((h) => {
    if (!isHabitEligibleOnDate(h, dateStr, {
      timeZone,
      defaultCreatedToday,
      includePaused: effectiveIncludePaused,
      respectSchedule,
      activeSeasonHabitIds,
    })) {
      return false;
    }
    if (isEvaluatingToday && getHabitArchivedDateStr(h, { timeZone }) === todayYMD) {
      return false;
    }
    return true;
  });
  const possible = eligibleHabits.length;

  const eligibleHabitIds = new Set();
  for (const h of eligibleHabits) {
    if (h.id !== undefined && h.id !== null) {
      eligibleHabitIds.add(h.id);
    }
  }

  const habitById = new Map();
  const pausedHabitIds = new Set();
  for (const h of habits || []) {
    if (h && h.id !== undefined && h.id !== null) {
      habitById.set(h.id, h);
      if (!effectiveIncludePaused && isHabitPaused(h)) {
        pausedHabitIds.add(h.id);
      }
    }
  }

  const completedHabitIds = new Set();
  let anonymousCompleted = 0;

  for (const row of trackingLogs || []) {
    if (!row || row.status !== true) continue;
    if (row.completion_date) {
      if (row.completion_date !== dateStr) continue;
    } else if (!matchRowsWithoutDate) {
      continue;
    }

    if (row.habit_id !== undefined && row.habit_id !== null) {
      if (!effectiveIncludePaused && pausedHabitIds.has(row.habit_id)) continue;
      const habit = habitById.get(row.habit_id);
      const isArchivedHabit = Boolean(habit?.archived_at);
      if (!eligibleHabitIds.has(row.habit_id) && !isArchivedHabit) {
        continue;
      }
      completedHabitIds.add(row.habit_id);
    } else {
      anonymousCompleted += 1;
    }
  }

  const completed = completedHabitIds.size + anonymousCompleted;
  let eligibleCompleted = anonymousCompleted;
  for (const h of eligibleHabits) {
    if (completedHabitIds.has(h.id)) {
      eligibleCompleted += 1;
    }
  }

  const percent = calculateCappedPercent(completed, possible);
  const isPerfectDay = possible > 0 && eligibleCompleted >= possible;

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
