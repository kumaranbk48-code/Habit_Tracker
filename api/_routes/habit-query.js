import { fetchAllSupabaseRows } from './paginate-query.js';

/**
 * Checks whether a Supabase/PostgREST error is caused by a missing column
 * (e.g. migration SQL not yet applied).
 */
export function isMissingHabitColumnError(error, columnNames = []) {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  const msg = String(error.message || '');
  const isSchemaCode = code === 'PGRST204' || code === '42703';
  if (!columnNames || columnNames.length === 0) {
    return isSchemaCode;
  }
  const matchesCol = columnNames.some((col) => msg.includes(col));
  return isSchemaCode && (matchesCol || msg.includes('habits'));
}

/**
 * Fetches all user habits with graceful schema fallback so GET routes work
 * seamlessly even before new columns (archived_at, day_of_month, schedule_history) are migrated.
 */
export async function fetchUserHabitsWithScheduleFallback(supabase, userId, options = {}) {
  const { includeName = false } = options || {};
  const nameCol = includeName ? ', habit_name' : '';

  const queries = [
    `id, status, created_at, archived_at, target_frequency, days_of_week, day_of_month, schedule_history${nameCol}`,
    `id, status, created_at, archived_at, target_frequency, days_of_week${nameCol}`,
    `id, status, created_at, target_frequency, days_of_week${nameCol}`,
  ];

  let lastRes = { data: [], error: null };
  for (let i = 0; i < queries.length; i++) {
    const cols = queries[i];
    const res = await fetchAllSupabaseRows(() =>
      supabase.from('habits').select(cols).eq('user_id', userId).order('id', { ascending: true })
    );
    lastRes = res;
    if (!res.error) return res;
    if (!isMissingHabitColumnError(res.error, ['archived_at', 'day_of_month', 'schedule_history'])) {
      return res;
    }
  }

  return lastRes;
}
