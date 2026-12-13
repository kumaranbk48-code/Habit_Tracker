import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, getDateDaysAgoInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { computeDayHabitStats } from '../../src/lib/habitEligibility.js';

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
    const totalHabits = computeDayHabitStats(allHabits, [], today, {
      timeZone,
      includePaused: false,
      todayYMD: today,
    }).possible;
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

    // Aggregate completions per date using per-day eligible habit count (excluding paused habits)
    const rowsByDate = new Map();
    for (const row of tracking || []) {
      const date = row.completion_date;
      if (!date) continue;
      let list = rowsByDate.get(date);
      if (!list) {
        list = [];
        rowsByDate.set(date, list);
      }
      list.push(row);
    }

    const byDate = {};
    for (const [date, rows] of rowsByDate.entries()) {
      const dayStats = computeDayHabitStats(allHabits, rows, date, {
        timeZone,
        includePaused: false,
        todayYMD: today,
      });
      if (dayStats.completed > 0) {
        byDate[date] = { completed: dayStats.completed, total: dayStats.possible };
      }
    }

    return res.status(200).json({ data: byDate, totalHabits });
  } catch (err) {
    console.error('[/api/heatmap] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
