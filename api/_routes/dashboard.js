import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, getDateDaysAgoInTimeZone, addDaysInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import {
  getCachedDashboardPayload,
  setCachedDashboardPayload,
  invalidateDashboardCache,
} from './dashboard-cache.js';
import {
  toHabitDateYMD,
  getHabitCreatedDateStr,
  getHabitArchivedDateStr,
  isHabitWithinDateBounds,
  computeDayHabitStats,
  computeWeeklyCompletionSummary,
} from '../../src/lib/habitEligibility.js';
import { computeOverallGoalProgress } from '../../src/lib/completionProgress.js';

export { invalidateDashboardCache };

export function toHabitDateInTimeZone(value, timeZone = 'UTC') {
  return toHabitDateYMD(value, timeZone);
}

export function buildHabitWindows(habits = [], timeZone = 'UTC') {
  return (habits || [])
    .filter((h) => h && h.id !== undefined && h.id !== null)
    .map((h) => ({
      id: h.id,
      status: h.status || 'active',
      target_frequency: h.target_frequency || 'Daily',
      days_of_week: h.days_of_week || null,
      createdDate: getHabitCreatedDateStr(h, { timeZone }) || '0000-01-01',
      archivedDate: getHabitArchivedDateStr(h, { timeZone }),
    }));
}

function computePerfectDayCountFromIndex(validHabits, rowsByDate, timeZone = 'UTC', options = {}) {
  if (!validHabits?.length || !(rowsByDate instanceof Map) || rowsByDate.size === 0) {
    return 0;
  }
  const includePaused = options?.includePaused ?? false;
  const todayYMD = options?.todayYMD ?? getDateInTimeZone(new Date(), timeZone);
  let perfectDayCount = 0;
  for (const [date, rows] of rowsByDate.entries()) {
    const dayStats = computeDayHabitStats(validHabits, rows, date, {
      timeZone,
      includePaused,
      includePausedOnPastDays: false,
      todayYMD,
    });
    if (dayStats.isPerfectDay) {
      perfectDayCount += 1;
    }
  }
  return perfectDayCount;
}

export function computePerfectDayCount(habits = [], allTracking = [], timeZone = 'UTC', options = {}) {
  const validHabits = (habits || []).filter((h) => h && h.id !== undefined && h.id !== null);
  if (validHabits.length === 0 || !Array.isArray(allTracking) || allTracking.length === 0) {
    return 0;
  }

  const rowsByDate = new Map();
  for (const row of allTracking) {
    const date = row?.completion_date;
    if (!date) continue;
    let list = rowsByDate.get(date);
    if (!list) {
      list = [];
      rowsByDate.set(date, list);
    }
    list.push(row.status === undefined ? { ...row, status: true } : row);
  }

  return computePerfectDayCountFromIndex(validHabits, rowsByDate, timeZone, options);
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
    const bypassCache = String(req.headers?.['cache-control'] || '').toLowerCase().includes('no-cache');

    if (!bypassCache) {
      const cached = getCachedDashboardPayload({
        userId: user_id,
        timeZone,
        today,
        fromFn: supabase.from,
      });
      if (cached) {
        return res.status(200).json(cached);
      }
    }

    const fetchHabits = async () => {
      let { data: habitsData, error: habitsError } = await fetchAllSupabaseRows(() =>
        supabase.from('habits').select('id, status, created_at, archived_at, target_frequency, days_of_week').eq('user_id', user_id).order('id', { ascending: true })
      );
      if (habitsError && (habitsError.code === 'PGRST204' || habitsError.code === '42703' || String(habitsError.message || '').includes('archived_at'))) {
        const fallback = await fetchAllSupabaseRows(() =>
          supabase.from('habits').select('id, status, created_at, target_frequency, days_of_week').eq('user_id', user_id).order('id', { ascending: true })
        );
        habitsData = fallback.data;
        habitsError = fallback.error;
      }
      if (habitsError) throw habitsError;
      return habitsData || [];
    };

    // Fetch minimal projections for habits, tracking, goals, and milestones in parallel (single roundtrip)
    const [allHabits, rawTrackingRes, goalsRes, goalMilestonesRes] = await Promise.all([
      fetchHabits(),
      fetchAllSupabaseRows(() =>
        supabase.from('habit_tracking').select('completion_date, habit_id')
          .eq('user_id', user_id).eq('status', true)
          .order('completion_date', { ascending: false })
          .order('id', { ascending: true })
      ),
      fetchAllSupabaseRows(() =>
        supabase.from('goals').select('id, status, start_value, current_value, target_value').eq('user_id', user_id).order('id', { ascending: true })
      ),
      fetchAllSupabaseRows(() =>
        supabase.from('goal_milestones').select('id, goal_id, completed').eq('user_id', user_id).order('id', { ascending: true })
      ),
    ]);

    if (rawTrackingRes.error) throw rawTrackingRes.error;
    if (goalsRes.error) throw goalsRes.error;
    if (goalMilestonesRes.error) throw goalMilestonesRes.error;

    const allHabitsById = new Map(allHabits.map((h) => [h.id, h]));
    const dateSet = new Set();
    const rowsByDate = new Map();
    let totalAllTimeCompletions = 0;

    if (allHabitsById.size > 0) {
      for (const row of rawTrackingRes.data || []) {
        const habit = row ? allHabitsById.get(row.habit_id) : null;
        const date = row?.completion_date;
        if (!habit || !date) continue;
        if (!isHabitWithinDateBounds(habit, date, { timeZone })) continue;
        totalAllTimeCompletions += 1;
        dateSet.add(date);
        let list = rowsByDate.get(date);
        if (!list) {
          list = [];
          rowsByDate.set(date, list);
        }
        list.push({ habit_id: row.habit_id, completion_date: date, status: true });
      }
    }

    const todayStats = computeDayHabitStats(allHabits, rowsByDate.get(today) || [], today, {
      timeZone,
      includePaused: false,
      todayYMD: today,
    });
    const totalHabits = todayStats.possible;
    const completedToday = todayStats.completed;

    // ── Streak calculation ────────────────────────────────────────────────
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
    const perfectDayCount = computePerfectDayCountFromIndex(allHabits, rowsByDate, timeZone, { todayYMD: today });

    // ── Goals ─────────────────────────────────────────────────────────────
    const goals = goalsRes.data || [];
    const totalGoals     = goals.length;
    const activeGoals    = countActiveGoals(goals);
    const completedGoals = goals.filter(g => g.status === 'Completed').length;

    // ── Weekly chart data (using shared day eligibility rules & indexed rows) ─
    const last7 = [];
    for (let i = 6; i >= 0; i--) {
      const d = getDateDaysAgoInTimeZone(i, timeZone);
      const dayStats = computeDayHabitStats(allHabits, rowsByDate.get(d) || [], d, {
        timeZone,
        includePaused: false,
        todayYMD: today,
      });
      last7.push({ date: d, completed: dayStats.completed, total: dayStats.possible });
    }

    const weeklySummary = computeWeeklyCompletionSummary(allHabits, [], today, {
      timeZone,
      rowsByDate,
    });

    const payload = {
      totalHabits,
      completedToday,
      pendingToday: Math.max(0, totalHabits - completedToday),
      currentStreak,
      longestStreak,
      totalConsistencyDays: dateSet.size,
      completionPercentage: todayStats.percent,
      weeklyCompletionRate: weeklySummary.rate,
      weeklyCompleted: weeklySummary.done,
      weeklyPossible: weeklySummary.possible,
      weeklyDelta: weeklySummary.delta,
      totalGoals,
      activeGoals,
      completedGoals,
      goalProgress: computeOverallGoalProgress(goals, goalMilestonesRes.data || []),
      weeklyData: last7,
      // ── New in Round 2 (gamification) ─────────────────────────────────
      totalAllTimeCompletions,
      perfectDayCount,
    };

    setCachedDashboardPayload({
      userId: user_id,
      timeZone,
      today,
      payload,
      fromFn: supabase.from,
    });

    return res.status(200).json(payload);
  } catch (err) {
    console.error('[/api/dashboard] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
