/**
 * Pure progress and eligibility helpers for Habits list and completion banners.
 * Excludes paused and archived habits from today's denominators and perfect-day checks.
 */

export function isHabitPausedOrArchived(habit) {
  if (!habit) return false;
  return Boolean(habit.archived_at) || habit.status === 'paused';
}

export function getActiveHabits(habits = []) {
  return (habits || []).filter((h) => h && !h.archived_at && h.status !== 'paused');
}

export function getPausedHabits(habits = []) {
  return (habits || []).filter((h) => h && !h.archived_at && h.status === 'paused');
}

export function computeHabitProgressSummary(habits = [], tracking = []) {
  const nonArchived = (habits || []).filter((h) => h && !h.archived_at);
  const activeHabits = nonArchived.filter((h) => h.status !== 'paused');
  const pausedHabits = nonArchived.filter((h) => h.status === 'paused');

  const activeIds = new Set(activeHabits.map((h) => h.id));
  const completedIds = new Set();
  for (const row of tracking || []) {
    if (row && row.status === true && activeIds.has(row.habit_id)) {
      completedIds.add(row.habit_id);
    }
  }

  const activeCount = activeHabits.length;
  const completedCount = completedIds.size;
  const percent = activeCount > 0 ? Math.min(100, Math.round((completedCount / activeCount) * 100)) : 0;
  const isPerfectDay = activeCount > 0 && completedCount >= activeCount;
  const hasZeroActive = nonArchived.length > 0 && activeCount === 0;

  return {
    activeHabits,
    pausedHabits,
    activeCount,
    completedCount,
    percent,
    isPerfectDay,
    hasZeroActive,
  };
}
