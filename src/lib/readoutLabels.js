/** Format Profile Daily Mindfulness active-day readout using unique active days (not current streak). */
export function formatProfileDaysActiveLabel(dashStats) {
  const count = Math.max(0, Math.floor(Number(dashStats?.totalConsistencyDays) || 0));
  return `${count} ${count === 1 ? 'Day Active' : 'Days Active'}`;
}

/** Format category mastery badge streak using category-specific time units (days/weeks/months). */
export function formatCategoryStreakLabel(category, streakVal) {
  const count = Math.max(0, Math.floor(Number(streakVal) || 0));
  if (count <= 0) return '';
  if (category === 'Weekly') {
    return `${count} ${count === 1 ? 'week' : 'weeks'} streak`;
  }
  if (category === 'Monthly') {
    return `${count} ${count === 1 ? 'month' : 'months'} streak`;
  }
  return `${count}d streak`;
}
