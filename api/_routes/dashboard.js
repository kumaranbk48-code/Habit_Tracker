import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, getDateDaysAgoInTimeZone, addDaysInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';

export function toHabitDateInTimeZone(value, timeZone = 'UTC') {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return getDateInTimeZone(d, timeZone);
}

export function buildHabitWindows(habits = [], timeZone = 'UTC') {
  return (habits || [])
    .filter((h) => h && h.id !== undefined && h.id !== null)
    .map((h) => ({
      id: h.id,
      createdDate: toHabitDateInTimeZone(h.created_at, timeZone) || '0000-01-01',
      archivedDate: toHabitDateInTimeZone(h.archived_at, timeZone),
    }));
}

export function computePerfectDayCount(habits = [], allTracking = [], timeZone = 'UTC') {
  const habitWindows = buildHabitWindows(habits, timeZone);
  if (habitWindows.length === 0 || !Array.isArray(allTracking) || allTracking.length === 0) {
    return 0;
  }

  const trackingByDate = new Map();
  for (const row of allTracking) {
    const date = row?.completion_date;
    if (!date) continue;
    let bucket = trackingByDate.get(date);
    if (!bucket) {
      bucket = { habitIds: new Set(), anonymousCount: 0 };
      trackingByDate.set(date, bucket);
    }
    if (row.habit_id !== undefined && row.habit_id !== null) {
      bucket.habitIds.add(row.habit_id);
    } else {
      bucket.anonymousCount += 1;
    }
  }

  let perfectDayCount = 0;
  for (const [date, bucket] of trackingByDate.entries()) {
    const eligibleIds = new Set();
    for (const hw of habitWindows) {
      if (hw.createdDate <= date && (hw.archivedDate === null || hw.archivedDate > date)) {
        eligibleIds.add(hw.id);
      }
    }
    if (eligibleIds.size === 0) continue;

    let completedOnDate = bucket.anonymousCount;
    for (const hid of bucket.habitIds) {
      if (eligibleIds.has(hid)) completedOnDate += 1;
    }

    if (completedOnDate >= eligibleIds.size) {
      perfectDayCount += 1;
    }
  }

  return perfectDayCount;
}

export function countActiveGoals(goals = []) {
  return (goals || []).filter((g) => g && g.status !== 'Completed' && g.status !== 'On Hold').length;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });
  const user_id = user.id;

  try {
    const timeZone = getUserTimeZone(req, user);
    const today = getDateInTimeZone(new Date(), timeZone);

    let { data: habits, error: habitsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('habits').select('id, created_at, archived_at').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (habitsErr && (habitsErr.code === 'PGRST204' || habitsErr.code === '42703' || String(habitsErr.message || '').includes('archived_at'))) {
      const fallback = await fetchAllSupabaseRows(() =>
        supabase.from('habits').select('id, created_at').eq('user_id', user_id).order('id', { ascending: true })
      );
      habits = fallback.data;
      habitsErr = fallback.error;
    }
    if (habitsErr) throw habitsErr;

    const allHabits      = habits || [];
    const activeHabits   = allHabits.filter((h) => !h.archived_at);
    const totalHabits    = activeHabits.length;
    const activeHabitIds = activeHabits.map((h) => h.id);
    const allHabitIds    = allHabits.map((h) => h.id);

    let completedToday = 0;
    let allTracking    = [];

    if (allHabitIds.length > 0) {
      const todayPromise = activeHabitIds.length > 0
        ? fetchAllSupabaseRows(() =>
            supabase.from('habit_tracking').select('id')
              .eq('user_id', user_id).eq('completion_date', today).eq('status', true).in('habit_id', activeHabitIds)
              .order('id', { ascending: true })
          )
        : Promise.resolve({ data: [], error: null });

      const allPromise = fetchAllSupabaseRows(() =>
        supabase.from('habit_tracking').select('completion_date, habit_id')
          .eq('user_id', user_id).eq('status', true).in('habit_id', allHabitIds)
          .order('completion_date', { ascending: false })
          .order('id', { ascending: true })
      );

      const [todayRes, allRes] = await Promise.all([todayPromise, allPromise]);
      if (todayRes.error) throw todayRes.error;
      if (allRes.error) throw allRes.error;
      completedToday = todayRes.data?.length || 0;
      allTracking    = allRes.data || [];
    }

    // ── Total all-time completions (for XP) ──────────────────────────────
    const totalAllTimeCompletions = allTracking.length;

    // ── Streak calculation ────────────────────────────────────────────────
    const dateSet = new Set(allTracking.map(t => t.completion_date));
    let currentStreak = 0;
    for (let i = 0; i < 365; i++) {
      const d = getDateDaysAgoInTimeZone(i, timeZone);
      if (dateSet.has(d)) {
        currentStreak++;
      } else {
        if (i === 0) continue; // don't penalise if today not done yet
        break;
      }
    }

    let longestStreak = 0;
    let temp = 0;
    let prev = null;
    const sorted = Array.from(dateSet).sort();
    for (const d of sorted) {
      if (prev) {
        temp = addDaysInTimeZone(prev, 1, timeZone) === d ? temp + 1 : 1;
      } else { temp = 1; }
      if (temp > longestStreak) longestStreak = temp;
      prev = d;
    }

    // ── Perfect days count (for XP bonus) ────────────────────────────────
    // Judge each historical day against habits that existed on that date (created <= d & not archived <= d)
    const perfectDayCount = computePerfectDayCount(allHabits, allTracking, timeZone);

    // ── Goals ─────────────────────────────────────────────────────────────
    const { data: goals, error: goalsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('goals').select('status').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (goalsErr) throw goalsErr;
    const totalGoals     = goals?.length || 0;
    const activeGoals    = countActiveGoals(goals);
    const completedGoals = goals?.filter(g => g.status === 'Completed').length || 0;

    // ── Weekly chart data (paginated) ───────────────────────────────────
    const fromDate = getDateDaysAgoInTimeZone(6, timeZone);
    let weeklyMap  = {};
    if (allHabitIds.length > 0) {
      const { data: weekData, error: weekErr } = await fetchAllSupabaseRows(() =>
        supabase
          .from('habit_tracking').select('completion_date')
          .eq('user_id', user_id).eq('status', true)
          .in('habit_id', allHabitIds)
          .gte('completion_date', fromDate).lte('completion_date', today)
          .order('completion_date', { ascending: true })
          .order('id', { ascending: true })
      );
      if (weekErr) throw weekErr;
      for (const row of weekData || []) {
        weeklyMap[row.completion_date] = (weeklyMap[row.completion_date] || 0) + 1;
      }
    }
    const habitWindows = buildHabitWindows(allHabits, timeZone);
    const last7 = [];
    for (let i = 6; i >= 0; i--) {
      const d = getDateDaysAgoInTimeZone(i, timeZone);
      const dayTotal = d === today
        ? totalHabits
        : habitWindows.filter((hw) => hw.createdDate <= d && (hw.archivedDate === null || hw.archivedDate > d)).length;
      last7.push({ date: d, completed: weeklyMap[d] || 0, total: dayTotal });
    }

    return res.status(200).json({
      totalHabits,
      completedToday,
      pendingToday: totalHabits - completedToday,
      currentStreak,
      longestStreak,
      totalConsistencyDays: dateSet.size,
      completionPercentage: totalHabits > 0 ? Math.round((completedToday / totalHabits) * 100) : 0,
      totalGoals,
      activeGoals,
      completedGoals,
      goalProgress: totalGoals > 0 ? Math.round((completedGoals / totalGoals) * 100) : 0,
      weeklyData: last7,
      // ── New in Round 2 (gamification) ─────────────────────────────────
      totalAllTimeCompletions,
      perfectDayCount,
    });
  } catch (err) {
    console.error('[/api/dashboard] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
