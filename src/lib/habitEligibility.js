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

export function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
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

    const normalized = trimmed.includes(' ') && !trimmed.includes('T')
      ? trimmed.replace(' ', 'T')
      : trimmed;
    const dt = new Date(normalized);
    if (!Number.isNaN(dt.getTime())) {
      if (timeZone && isValidTimeZone(timeZone)) {
        try {
          return new Intl.DateTimeFormat('en-CA', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(dt);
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
        return new Intl.DateTimeFormat('en-CA', {
          timeZone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(dt);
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
    activeSeasonHabitIds = null,
  } = options || {};

  if (!includePaused && isHabitPaused(habit)) {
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
  const [sy, sm, sd] = startDateStr.split('-').map(Number);
  const [ey, em, ed] = endDateStr.split('-').map(Number);
  const startMs = Date.UTC(sy, (sm || 1) - 1, sd || 1);
  const endMs = Date.UTC(ey, (em || 1) - 1, ed || 1);
  let count = 0;
  for (let ts = startMs; ts <= endMs; ts += 86400000) {
    const dt = new Date(ts);
    const dStr = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
    if (isHabitEligibleOnDate(habit, dStr, options)) {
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
    matchRowsWithoutDate = false,
    activeSeasonHabitIds = null,
  } = options || {};

  const eligibleHabits = (habits || []).filter((h) =>
    isHabitEligibleOnDate(h, dateStr, {
      timeZone,
      defaultCreatedToday,
      includePaused,
      activeSeasonHabitIds,
    })
  );
  const possible = eligibleHabits.length;

  const pausedHabitIds = new Set();
  if (!includePaused) {
    for (const h of habits || []) {
      if (isHabitPaused(h) && h.id !== undefined && h.id !== null) {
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
      if (!includePaused && pausedHabitIds.has(row.habit_id)) continue;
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

export function computeHeatmapCellStats(dayData, fallbackTotalHabits = 0) {
  const completed = Number(dayData?.completed) || 0;
  const hasDayTotal = dayData && dayData.total !== undefined && dayData.total !== null;
  const total = hasDayTotal ? (Number(dayData.total) || 0) : (Number(fallbackTotalHabits) || 0);
  const pct = calculateCappedPercent(completed, total);
  return { completed, total, pct };
}
