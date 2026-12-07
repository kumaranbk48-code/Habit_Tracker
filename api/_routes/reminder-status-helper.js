import supabase from './db-client.js';

/**
 * Transitions any reminders with notification_status === 'Done' matching the given
 * user-scoped column filter back to 'Active'.
 * Returns the array of reopened reminder IDs.
 */
export async function reopenDoneReminders({
  userId,
  eqColumn,
  eqValue,
  extraPredicate = null,
}) {
  if (!userId || !eqColumn || !eqValue) return [];

  const { data: rows, error: fetchErr } = await supabase
    .from('reminders')
    .select('*')
    .eq(eqColumn, eqValue)
    .eq('user_id', userId);

  if (fetchErr) {
    // Gracefully skip on legacy schemas missing optional columns (e.g. milestone_id)
    if (
      fetchErr.code === 'PGRST204' ||
      fetchErr.code === '42703' ||
      /column.*does not exist/i.test(fetchErr.message || '')
    ) {
      return [];
    }
    throw fetchErr;
  }

  const matchedIds = (Array.isArray(rows) ? rows : [])
    .filter((row) => {
      const status = String(row?.notification_status || '').trim().toLowerCase();
      if (status !== 'done') return false;
      return typeof extraPredicate === 'function' ? Boolean(extraPredicate(row)) : true;
    })
    .map((row) => row.id)
    .filter(Boolean);

  if (matchedIds.length === 0) return [];

  const { error: updErr } = await supabase
    .from('reminders')
    .update({ notification_status: 'Active' })
    .in('id', matchedIds)
    .eq('user_id', userId);

  if (updErr) throw updErr;

  return matchedIds;
}
