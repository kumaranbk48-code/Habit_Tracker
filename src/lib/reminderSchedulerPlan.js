/**
 * Pure planning helpers for web reminder scheduling, dependency pruning, and idle backoff.
 */
export const ACTIVE_POLL_INTERVAL_MS = 30_000;
export const IDLE_BACKOFF_SCHEDULE_MS = [60_000, 120_000, 300_000];

export function filterActiveRemindersList(reminders = []) {
  if (!Array.isArray(reminders)) return [];
  return reminders.filter((r) => (r?.notification_status || 'active').toLowerCase() === 'active');
}

/**
 * Determines which auxiliary API fetches the web scheduler needs for the current
 * active reminder list. When zero active reminders exist, all five auxiliary reads
 * are skipped cleanly.
 */
export function planWebReminderDependencies(activeReminders = []) {
  const list = Array.isArray(activeReminders) ? activeReminders : [];
  if (list.length === 0) {
    return {
      hasActiveReminders: false,
      fetchTracking: false,
      fetchRepingStatus: false,
      fetchDashboardStats: false,
      fetchGoals: false,
      fetchMilestones: false,
    };
  }

  let fetchHabitDeps = false;
  let fetchGoalDeps = false;

  for (const r of list) {
    const type = String(r?.target_type || 'habit').toLowerCase();
    if (type === 'habit') {
      fetchHabitDeps = true;
    } else if (type === 'goal') {
      fetchGoalDeps = true;
    }
  }

  return {
    hasActiveReminders: true,
    fetchTracking: fetchHabitDeps,
    fetchRepingStatus: fetchHabitDeps,
    fetchDashboardStats: fetchHabitDeps,
    fetchGoals: fetchGoalDeps,
    fetchMilestones: fetchGoalDeps,
  };
}

/**
 * Computes the next poll delay. Native apps preserve the 30s cadence; web tabs
 * back off idle polling when no active reminders exist (while still refreshing
 * immediately on change events or returning to the foreground).
 */
export function getReminderPollIntervalMs({
  isNative = false,
  hasActiveReminders = false,
  idlePollCount = 0,
} = {}) {
  if (isNative || hasActiveReminders) {
    return ACTIVE_POLL_INTERVAL_MS;
  }
  const idx = Math.min(Math.max(0, Number(idlePollCount) || 0), IDLE_BACKOFF_SCHEDULE_MS.length - 1);
  return IDLE_BACKOFF_SCHEDULE_MS[idx];
}
