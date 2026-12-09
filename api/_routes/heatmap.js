import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, getDateDaysAgoInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { isHabitEligibleOnDate } from '../../src/lib/habitEligibility.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  try {
    const timeZone = getUserTimeZone(req, user);
    const today = getDateInTimeZone(new Date(), timeZone);
    const fromDate = getDateDaysAgoInTimeZone(365, timeZone);

    let { data: habits, error: hErr } = await fetchAllSupabaseRows(() =>
      supabase.from('habits').select('id, status, created_at, archived_at, target_frequency, days_of_week').eq('user_id', user.id).order('id', { ascending: true })
    );
    if (hErr && (hErr.code === 'PGRST204' || hErr.code === '42703' || String(hErr.message || '').includes('archived_at'))) {
      const fallback = await fetchAllSupabaseRows(() =>
        supabase.from('habits').select('id, status, created_at, target_frequency, days_of_week').eq('user_id', user.id).order('id', { ascending: true })
      );
      habits = fallback.data;
      hErr = fallback.error;
    }

    if (hErr) {
      console.error('[/api/heatmap] habits error:', hErr);
      return res.status(500).json({ error: 'Failed to retrieve habits' });
    }

    const allHabits = habits || [];
    const totalHabits = allHabits.filter((h) =>
      isHabitEligibleOnDate(h, today, { timeZone, includePaused: true })
    ).length;
    // Keep all habitIds (including archived) so past completions stay rendered on the yearly heatmap
    const habitIds = allHabits.map((h) => h.id);

    if (!habitIds.length) {
      return res.status(200).json({ data: {}, totalHabits: 0 });
    }

    const { data: tracking, error: tErr } = await fetchAllSupabaseRows(() =>
      supabase
        .from('habit_tracking')
        .select('completion_date, habit_id, status')
        .eq('user_id', user.id)
        .eq('status', true)
        .in('habit_id', habitIds)
        .gte('completion_date', fromDate)
        .lte('completion_date', today)
        .order('completion_date', { ascending: true })
        .order('id', { ascending: true })
    );

    if (tErr) {
      console.error('[/api/heatmap] tracking error:', tErr);
      return res.status(500).json({ error: 'Failed to retrieve heatmap tracking' });
    }

    // Aggregate completions per date using per-day eligible habit count
    const dateHabitSets = new Map();
    const dateAnonymousCounts = new Map();
    for (const row of tracking || []) {
      const date = row.completion_date;
      if (!date) continue;
      if (row.habit_id !== undefined && row.habit_id !== null) {
        let set = dateHabitSets.get(date);
        if (!set) {
          set = new Set();
          dateHabitSets.set(date, set);
        }
        set.add(row.habit_id);
      } else {
        dateAnonymousCounts.set(date, (dateAnonymousCounts.get(date) || 0) + 1);
      }
    }

    const byDate = {};
    const allDates = new Set([...dateHabitSets.keys(), ...dateAnonymousCounts.keys()]);
    for (const date of allDates) {
      const completed = (dateHabitSets.get(date)?.size || 0) + (dateAnonymousCounts.get(date) || 0);
      const dayTotal = allHabits.filter((h) =>
        isHabitEligibleOnDate(h, date, { timeZone, includePaused: true })
      ).length;
      byDate[date] = { completed, total: dayTotal };
    }

    return res.status(200).json({ data: byDate, totalHabits });
  } catch (err) {
    console.error('[/api/heatmap] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
