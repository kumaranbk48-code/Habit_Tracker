/**
 * Safe habit queries that tolerate unmigrated optional columns (`archived_at`,
 * `target_frequency`, `days_of_week`, `day_of_month`, `schedule_history`) for read paths
 * without letting arbitrary errors trigger fallbacks or misreporting missing columns.
 */
import { fetchAllSupabaseRows } from './paginate-query.js';

const KNOWN_OPTIONAL_HABIT_COLUMNS = [
  'archived_at',
  'target_frequency',
  'days_of_week',
  'day_of_month',
  'schedule_history',
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isRecognizedMissingColumnCode(error) {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  return code === 'PGRST204' || code === '42703';
}

/**
 * Extracts exact missing column names mentioned in a schema error (message/details/hint).
 * Restricted to recognized missing-schema error codes (`PGRST204`, `42703`) and NEVER
 * matches merely because the table name `habits` appears in the error text.
 */
export function getMissingHabitColumnNames(error, candidateColumns = KNOWN_OPTIONAL_HABIT_COLUMNS) {
  if (!isRecognizedMissingColumnCode(error)) return [];
  const text = [error.message, error.details, error.hint]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  if (!text) return [];

  const matched = [];
  for (const col of candidateColumns || []) {
    if (!col) continue;
    const pattern = new RegExp(`(?:^|[^a-zA-Z0-9_])${escapeRegExp(col)}(?:$|[^a-zA-Z0-9_])`);
    if (pattern.test(text)) {
      matched.push(col);
    }
  }
  return matched;
}

export function isMissingHabitColumnError(error, columnNames = []) {
  if (!isRecognizedMissingColumnCode(error)) return false;
  if (!columnNames || columnNames.length === 0) {
    return true;
  }
  return getMissingHabitColumnNames(error, columnNames).length > 0;
}

export async function fetchUserHabitsWithScheduleFallback(supabase, userId, options = {}) {
  const { includeName = false } = options || {};
  let columns = [
    'id',
    ...(includeName ? ['habit_name'] : []),
    'status',
    'created_at',
    'archived_at',
    'target_frequency',
    'days_of_week',
    'day_of_month',
    'schedule_history',
  ];

  const omittedColumns = new Set();
  const maxAttempts = KNOWN_OPTIONAL_HABIT_COLUMNS.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const colStr = columns.join(', ');
    const res = await fetchAllSupabaseRows(() =>
      supabase
        .from('habits')
        .select(colStr)
        .eq('user_id', userId)
        .order('id', { ascending: true })
    );

    if (!res.error) {
      return {
        ...res,
        omittedColumns: Array.from(omittedColumns),
      };
    }

    const missingNow = getMissingHabitColumnNames(
      res.error,
      columns.filter((c) => KNOWN_OPTIONAL_HABIT_COLUMNS.includes(c))
    );
    if (missingNow.length === 0) {
      return {
        ...res,
        omittedColumns: Array.from(omittedColumns),
      };
    }

    for (const col of missingNow) {
      omittedColumns.add(col);
    }
    const nextColumns = columns.filter((c) => !missingNow.includes(c));
    if (nextColumns.length === columns.length || nextColumns.length === 0) {
      return {
        ...res,
        omittedColumns: Array.from(omittedColumns),
      };
    }
    columns = nextColumns;
  }

  return {
    data: [],
    error: new Error('Exceeded schema fallback attempts while loading habits'),
    omittedColumns: Array.from(omittedColumns),
  };
}
