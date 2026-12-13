/**
 * Exponential decay Habit Strength Calculation Algorithm
 * Evaluates historical consistency over the past N days.
 * 
 * Strength formula:
 * - Strength starts at 0.
 * - For each day from (today - N) to today:
 *   If completed: strength = (strength * decayFactor) + (100 * (1 - decayFactor))
 *   If missed:    strength = (strength * decayFactor)
 * 
 * Result is a bounded score between 0% and 100%.
 */

import { formatLocalYMD } from './goalReminderUtils.js';
import {
  getHabitCreatedDateStr,
  getHabitArchivedDateStr,
  matchesHabitScheduleOnDate,
} from './habitEligibility.js';

export function calculateHabitStrength(habitOrId, trackingLogs, days = 30, referenceDate = new Date()) {
  if (!habitOrId || !Array.isArray(trackingLogs)) return 0;

  const habit = typeof habitOrId === 'object' ? habitOrId : null;
  const habitId = habit ? habit.id : habitOrId;
  if (!habitId) return 0;

  const createdDate = habit ? getHabitCreatedDateStr(habit) : null;
  const archivedDate = habit ? getHabitArchivedDateStr(habit) : null;

  // Build a set of completion dates for this habit
  const completedDates = new Set(
    trackingLogs
      .filter(t => t.habit_id === habitId && t.status === true)
      .map(t => t.completion_date)
  );

  let strength = 0;
  let maxStrength = 0;
  let scheduledCount = 0;
  const decayFactor = 0.92; // Half-life of approx 8.3 days

  const now = referenceDate instanceof Date ? new Date(referenceDate.getTime()) : new Date();

  // Iterate from `days` ago up to today using local calendar dates, skipping non-due / non-existent days
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const dateStr = formatLocalYMD(d);

    if (habit) {
      if (createdDate && dateStr < createdDate) continue;
      if (archivedDate && dateStr >= archivedDate) continue;
      if (!matchesHabitScheduleOnDate(habit, dateStr)) continue;
    }

    scheduledCount += 1;
    maxStrength = maxStrength * decayFactor + (100 * (1 - decayFactor));

    const isCompleted = completedDates.has(dateStr);

    if (isCompleted) {
      strength = strength * decayFactor + (100 * (1 - decayFactor));
    } else {
      strength = strength * decayFactor;
    }
  }

  if (scheduledCount === 0 || maxStrength <= 0) return 0;
  const targetCeiling = 100 * (1 - Math.pow(decayFactor, days));
  const scaled = scheduledCount === days
    ? strength
    : (strength / maxStrength) * targetCeiling;

  return Math.min(100, Math.max(0, Math.round(scaled)));
}

/**
 * Calculates overall user habit strength score across all habits.
 */
export function calculateOverallHabitStrength(habits, trackingLogs, days = 30, referenceDate = new Date()) {
  if (!Array.isArray(habits) || habits.length === 0) return 0;

  const scores = habits.map(h => calculateHabitStrength(h, trackingLogs, days, referenceDate));
  const total = scores.reduce((acc, score) => acc + score, 0);
  return Math.round(total / habits.length);
}

/**
 * Get human readable rating & color for a strength score
 */
export function getStrengthBadge(score) {
  if (score >= 80) return { label: 'Mastered', color: 'text-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 dark:text-emerald-400 border-emerald-200' };
  if (score >= 60) return { label: 'Strong', color: 'text-[#2f5378] bg-[#e4ecf5] dark:bg-[#182a40] dark:text-[#8fb4d9] border-[#8fb4d9]/40' };
  if (score >= 35) return { label: 'Building', color: 'text-amber-600 bg-amber-50 dark:bg-amber-950/40 dark:text-amber-400 border-amber-200' };
  return { label: 'Forming', color: 'text-rose-600 bg-rose-50 dark:bg-rose-950/40 dark:text-rose-400 border-rose-200' };
}
