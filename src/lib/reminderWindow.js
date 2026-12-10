/**
 * Pure reminder time-window helpers shared across Reminders UI and API routes.
 * Windows use local wall-clock hours:
 * - Morning:   05:00 - 11:59 (5 <= hh < 12)
 * - Afternoon: 12:00 - 16:59 (12 <= hh < 17)
 * - Evening:   17:00 - 04:59 (hh >= 17 || hh < 5)
 */

export function normalizeHHMM(timeStr) {
  if (!timeStr) return null;
  const cleaned = String(timeStr).replace(/[{}"'\s]/g, '').trim();
  const match = /^(\d{1,2}):(\d{1,2})(?:$|[^\d])/.exec(cleaned);
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function getTimeValue(val) {
  if (!val) return '';
  const raw = typeof val === 'object' && val !== null
    ? (val.value || val.time || val.target?.value || '')
    : val;
  return normalizeHHMM(raw) || '';
}

export function getRoutineWindow(timeStr) {
  const norm = normalizeHHMM(timeStr);
  if (!norm) return 'Morning';
  const hh = Number(norm.split(':')[0]);
  if (hh >= 5 && hh < 12) return 'Morning';
  if (hh >= 12 && hh < 17) return 'Afternoon';
  return 'Evening';
}

function parseAlertsList(rawAlerts) {
  if (Array.isArray(rawAlerts)) return rawAlerts;
  if (typeof rawAlerts === 'string') {
    const trimmed = rawAlerts.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
    return trimmed.replace(/[{}"']/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Returns the canonical primary HH:MM time for a reminder:
 * - For deadline_proximity mode, uses `reminder_time` when present (falling back to alerts)
 *   so stored stale alerts from a default never override the chosen deadline time.
 * - Otherwise picks the earliest valid HH:MM across `alerts[]`, falling back to `reminder_time`.
 */
export function getReminderPrimaryTime(reminder) {
  if (!reminder) return '08:00';
  const mainNorm = normalizeHHMM(reminder.reminder_time);
  if (reminder.reminder_mode === 'deadline_proximity' && mainNorm) {
    return mainNorm;
  }
  const normalizedAlerts = parseAlertsList(reminder.alerts)
    .map(normalizeHHMM)
    .filter(Boolean)
    .sort();
  if (normalizedAlerts.length > 0) {
    return normalizedAlerts[0];
  }
  return mainNorm || '08:00';
}

export function getReminderRoutineWindow(reminder) {
  return getRoutineWindow(getReminderPrimaryTime(reminder));
}
