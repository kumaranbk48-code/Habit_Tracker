import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, addDaysInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';

export function computeEffectiveReportWindow({ type, fromDate, toDate, today }) {
  let effectiveFrom = fromDate;
  let effectiveTo = toDate;

  if (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo) {
    const temp = effectiveFrom;
    effectiveFrom = effectiveTo;
    effectiveTo = temp;
  }

  // FIX 8: Current month denominator includes only days up to and including today; past months keep full month
  if (type === 'monthly' && today && effectiveFrom) {
    if (effectiveFrom > today) {
      return { fromDate: effectiveFrom, toDate: null, daysCount: 0 };
    }
    if (effectiveTo && effectiveTo > today) {
      effectiveTo = today;
    }
  }

  const fromDateObj = new Date(effectiveFrom + 'T00:00:00');
  const toDateObj = new Date(effectiveTo + 'T00:00:00');
  const diffMs = toDateObj - fromDateObj;
  const daysCount = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)) + 1);
  return { fromDate: effectiveFrom, toDate: effectiveTo, daysCount };
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  const user_id = user.id;

  const { type = 'weekly', fromDate: queryFrom, toDate: queryTo } = req.query || {};
  const validTypes = ['daily', 'weekly', 'monthly', 'custom'];
  if (type && !validTypes.includes(type)) {
    return res.status(400).json({ error: `type must be one of: ${validTypes.join(', ')}` });
  }

  try {
    const timeZone = getUserTimeZone(req, user);
    const today = getDateInTimeZone(new Date(), timeZone);
    const [y, m, d] = today.split('-').map(Number);
    const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDayOfMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const monthEnd = `${y}-${String(m).padStart(2, '0')}-${String(lastDayOfMonth).padStart(2, '0')}`;

    const nowLocal = new Date(Date.UTC(y, m - 1, d));
    const dayOfWeek = nowLocal.getUTCDay(); // 0 is Sunday
    const weekStartObj = new Date(Date.UTC(y, m - 1, d - dayOfWeek));
    const weekStart = getDateInTimeZone(weekStartObj, timeZone);
    const weekEndObj = new Date(Date.UTC(y, m - 1, d - dayOfWeek + 6));
    const weekEnd = getDateInTimeZone(weekEndObj, timeZone);

    let fromDate = today;
    let toDate = today;

    if (queryFrom && queryTo) {
      fromDate = queryFrom;
      toDate = queryTo;
    } else if (type === 'weekly') {
      fromDate = weekStart;
      toDate = weekEnd;
    } else if (type === 'monthly') {
      fromDate = monthStart;
      toDate = monthEnd;
    }

    const windowInfo = computeEffectiveReportWindow({ type, fromDate, toDate, today });
    fromDate = windowInfo.fromDate;
    toDate = windowInfo.toDate || today;
    const daysCount = windowInfo.daysCount;

    const { data: habits, error: habitsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('habits').select('*').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (habitsErr) throw habitsErr;
    const habitIds = habits?.map(h => h.id) || [];

    let tracking = [];
    if (habitIds.length > 0 && daysCount > 0) {
      const { data, error } = await fetchAllSupabaseRows(() =>
        supabase
          .from('habit_tracking').select('*')
          .eq('user_id', user_id)
          .eq('status', true)
          .in('habit_id', habitIds)
          .gte('completion_date', fromDate)
          .lte('completion_date', toDate)
          .order('completion_date', { ascending: true })
          .order('id', { ascending: true })
      );
      if (error) throw error;
      tracking = data || [];
    }

    const toHabitDate = (val) => {
      if (!val) return null;
      if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) return val.trim();
      const dt = new Date(val);
      return Number.isNaN(dt.getTime()) ? null : getDateInTimeZone(dt, timeZone);
    };

    const habitStats = {};
    for (const h of habits || []) {
      habitStats[h.id] = {
        id: h.id,
        name: h.habit_name,
        category: h.category,
        status: h.status || 'active',
        archived_at: h.archived_at || null,
        count: 0,
      };
    }
    for (const t of tracking) {
      if (habitStats[t.habit_id]) habitStats[t.habit_id].count++;
    }

    const unarchivedHabits = (habits || []).filter(h => !h.archived_at);
    const activeHabits = unarchivedHabits.filter(h => h.status !== 'paused');
    const activeHabitsCount = activeHabits.length > 0 ? activeHabits.length : unarchivedHabits.length;

    const habitWindows = (habits || [])
      .filter(h => h.status !== 'paused')
      .map(h => ({
        createdDate: toHabitDate(h.created_at) || '0000-01-01',
        archivedDate: toHabitDate(h.archived_at),
      }));

    // Keep all non-archived habits plus any archived habits that had completions in this period
    const habitStatsList = Object.values(habitStats)
      .filter(h => !h.archived_at || h.count > 0)
      .map(h => ({
        ...h,
        rate: daysCount > 0 ? Math.min(100, Math.round((h.count / daysCount) * 100)) : 0,
      }));

    // Build daily breakdown timeline
    const dailyMap = {};
    for (const t of tracking) {
      dailyMap[t.completion_date] = (dailyMap[t.completion_date] || 0) + 1;
    }

    const dailyBreakdown = [];
    let totalPossible = 0;
    for (let i = 0; i < daysCount; i++) {
      const dStr = addDaysInTimeZone(fromDate, i, timeZone);
      if (dStr > toDate) break;
      const count = dailyMap[dStr] || 0;
      const dayEligibleCount = habitWindows.length > 0
        ? habitWindows.filter((hw) => hw.createdDate <= dStr && (!hw.archivedDate || hw.archivedDate > dStr)).length
        : activeHabitsCount;
      const effectiveDayTotal = dayEligibleCount > 0 ? dayEligibleCount : activeHabitsCount;
      totalPossible += effectiveDayTotal;
      const rate = effectiveDayTotal > 0 ? Math.min(100, Math.round((count / effectiveDayTotal) * 100)) : 0;
      const [yr, mo, da] = dStr.split('-').map(Number);
      const curDateUtc = new Date(Date.UTC(yr, mo - 1, da));
      const dayName = curDateUtc.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      const dayLabel = curDateUtc.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
      dailyBreakdown.push({
        date: dStr,
        name: type === 'monthly' ? `${da}` : dayName,
        label: dayLabel,
        completed: count,
        rate,
      });
    }

    const { data: goals, error: goalsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('goals').select('*').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (goalsErr) throw goalsErr;

    const completionRate = totalPossible > 0
      ? Math.round((tracking.length / totalPossible) * 100)
      : 0;

    return res.status(200).json({
      type,
      fromDate,
      toDate,
      daysCount,
      habits: unarchivedHabits,
      habitStats: habitStatsList,
      dailyBreakdown,
      goals: goals || [],
      totalCompletions: tracking.length,
      totalPossible,
      completionRate,
    });
  } catch (err) {
    console.error('[/api/reports] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error generating report' });
  }
}
