import { normalizeHHMM } from './reminderWindow.js';

export const DUPLICATE_REMINDER_MESSAGE = 'You already have this reminder';
export const NO_DAYS_SELECTED_MESSAGE = 'Please select at least one repeat day.';

const CANONICAL_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_LOOKUP = {
  '0': 'Sun',
  sun: 'Sun',
  sunday: 'Sun',
  '1': 'Mon',
  mon: 'Mon',
  monday: 'Mon',
  '2': 'Tue',
  tue: 'Tue',
  tuesday: 'Tue',
  '3': 'Wed',
  wed: 'Wed',
  wednesday: 'Wed',
  '4': 'Thu',
  thu: 'Thu',
  thursday: 'Thu',
  '5': 'Fri',
  fri: 'Fri',
  friday: 'Fri',
  '6': 'Sat',
  sat: 'Sat',
  saturday: 'Sat',
};

function parseList(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return trimmed.replace(/[{}"']/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

export function normalizeReminderDays(daysOfWeek) {
  const rawList = parseList(daysOfWeek);
  const mapped = rawList
    .map((item) => DAY_LOOKUP[String(item || '').trim().toLowerCase()])
    .filter(Boolean);
  const unique = Array.from(new Set(mapped));
  if (unique.length === 0) return [];
  return CANONICAL_DAYS.filter((d) => unique.includes(d));
}

export function validateReminderDays(daysOfWeek, reminderMode = 'scheduled') {
  if (reminderMode === 'deadline_proximity') {
    return { valid: true, days: [] };
  }
  const normalized = normalizeReminderDays(daysOfWeek);
  if (normalized.length === 0) {
    return { valid: false, error: NO_DAYS_SELECTED_MESSAGE, days: [] };
  }
  return { valid: true, days: normalized };
}

export function normalizeReminderTimes(reminder) {
  const targetType = reminder?.target_type || 'habit';
  const mode = reminder?.reminder_mode || (targetType === 'goal' ? 'deadline_proximity' : 'scheduled');
  const mainNorm = normalizeHHMM(reminder?.reminder_time) || '08:00';
  if (mode === 'deadline_proximity') {
    return [mainNorm];
  }
  const alertsNorm = parseList(reminder?.alerts)
    .map(normalizeHHMM)
    .filter(Boolean);
  const combined = alertsNorm.length > 0 ? alertsNorm : [mainNorm];
  return Array.from(new Set(combined)).sort();
}

export function getReminderTargetKey(reminder) {
  const type = reminder?.target_type || 'habit';
  if (type === 'habit') {
    return `habit:${reminder?.habit_id || ''}`;
  }
  if (type === 'goal') {
    return `goal:${reminder?.goal_id || ''}:ms:${reminder?.milestone_id || ''}`;
  }
  if (type === 'learning_journey') {
    return `journey:${reminder?.journey_id || ''}`;
  }
  if (type === 'learning_topic') {
    return `topic:${reminder?.journey_id || ''}:${reminder?.topic_id || ''}`;
  }
  return `${type}:${reminder?.id || ''}`;
}

export function getReminderDedupeKey(reminder) {
  const type = reminder?.target_type || 'habit';
  const mode = reminder?.reminder_mode || (type === 'goal' ? 'deadline_proximity' : 'scheduled');
  const targetKey = getReminderTargetKey(reminder);
  const timesKey = normalizeReminderTimes(reminder).join(',');
  if (mode === 'deadline_proximity') {
    const customDate = reminder?.remind_on_date ? String(reminder.remind_on_date).trim() : '';
    const daysBefore = customDate ? 0 : (Number(reminder?.days_before_deadline) || 0);
    return `${targetKey}|mode:${mode}|times:${timesKey}|date:${customDate}|before:${daysBefore}`;
  }
  const daysKey = normalizeReminderDays(reminder?.days_of_week).join(',');
  return `${targetKey}|mode:${mode}|times:${timesKey}|days:${daysKey}`;
}

export function isReminderActiveForDedupe(reminder) {
  if (!reminder) return false;
  if (reminder?.habits?.archived_at) return false;
  const status = String(reminder.notification_status || 'Active').trim().toLowerCase();
  return status === 'active';
}

export function findDuplicateReminder(candidate, existingReminders = [], excludeId = null) {
  if (!candidate || !isReminderActiveForDedupe(candidate)) return null;
  const candidateKey = getReminderDedupeKey(candidate);
  for (const existing of existingReminders || []) {
    if (!existing || (excludeId !== null && excludeId !== undefined && existing.id === excludeId)) {
      continue;
    }
    if (!isReminderActiveForDedupe(existing)) continue;
    if (getReminderDedupeKey(existing) === candidateKey) {
      return existing;
    }
  }
  return null;
}

export function dedupeRemindersForDisplay(remindersList = []) {
  const seen = new Set();
  const result = [];
  for (const rem of remindersList || []) {
    if (!rem) continue;
    const statusBucket = String(rem.notification_status || 'Active').trim().toLowerCase();
    const key = `${statusBucket}|${getReminderDedupeKey(rem)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(rem);
  }
  return result;
}
