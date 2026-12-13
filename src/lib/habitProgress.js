/**
 * Pure progress and eligibility helpers for Habits list and completion banners.
 * Uses the shared habitEligibility rules so archived-today habits remain in today's
 * denominator/done counts while live active cards omit archived habits.
 */

import {
  computeDayHabitStats,
  formatLocalDateYMD,
  isHabitPaused,
} from './habitEligibility.js';

export function isHabitPausedOrArchived(habit) {
  if (!habit) return false;
  return Boolean(habit.archived_at) || isHabitPaused(habit);
}

export function getActiveHabits(habits = []) {
  return (habits || []).filter((h) => h && !h.archived_at && !isHabitPaused(h));
}

export function getPausedHabits(habits = []) {
  return (habits || []).filter((h) => h && !h.archived_at && isHabitPaused(h));
}

export function computeHabitProgressSummary(habits = [], tracking = [], optionsOrToday = {}) {
  const options = typeof optionsOrToday === 'string'
    ? { today: optionsOrToday }
    : (optionsOrToday || {});

  const mergedById = new Map();
  const extraNoId = [];
  for (const h of [...(habits || []), ...(options.archivedHabits || [])]) {
    if (!h) continue;
    if (h.id !== undefined && h.id !== null) {
      mergedById.set(h.id, h);
    } else {
      extraNoId.push(h);
    }
  }
  const allHabits = [...mergedById.values(), ...extraNoId];

  const nonArchived = allHabits.filter((h) => !h.archived_at);
  const activeHabits = nonArchived.filter((h) => !isHabitPaused(h));
  const pausedHabits = nonArchived.filter((h) => isHabitPaused(h));

  const todayStr = options.today || formatLocalDateYMD();
  const todayYMD = options.todayYMD ?? todayStr;
  const dayStats = computeDayHabitStats(allHabits, tracking, todayStr, {
    timeZone: options.timeZone ?? null,
    matchRowsWithoutDate: true,
    includePaused: false,
    todayYMD,
  });

  const activeCount = activeHabits.length;
  const possibleCount = dayStats.possible;
  const completedCount = dayStats.completed;
  const percent = dayStats.percent;
  const isPerfectDay = dayStats.isPerfectDay;
  const hasZeroActive = nonArchived.length > 0 && possibleCount === 0;

  return {
    activeHabits,
    pausedHabits,
    activeCount,
    possibleCount,
    completedCount,
    percent,
    isPerfectDay,
    hasZeroActive,
  };
}

export function formatTodayCounts(completed, possible) {
  const c = Math.max(0, Number(completed) || 0);
  const p = Math.max(0, Number(possible) || 0);
  if (p <= 0) return { completed: 0, possible: 0, percent: 0 };
  const done = Math.min(c, p);
  return { completed: done, possible: p, percent: Math.round((done / p) * 100) };
}
