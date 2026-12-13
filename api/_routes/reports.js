import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone, addDaysInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import {
  computeDayHabitStats,
  calculateCappedPercent,
  countHabitEligibleDaysInRange,
  getHabitCreatedDateStr,
  isHabitWithinDateBounds,
  matchesHabitScheduleOnDate,
} from '../../src/lib/habitEligibility.js';

export function computeEffectiveReportWindow({ type, fromDate, toDate, today }) {
  let effectiveFrom = fromDate;
  let effectiveTo = toDate;

  if (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo) {
    const temp = effectiveFrom;
    effectiveFrom = effectiveTo;
    effectiveTo = temp;
  }

  // FIX 8 + F3: Current month and custom ranges include only days up to and including today; past months keep full month
  if ((type === 'monthly' || type === 'custom') && today && effectiveFrom) {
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

    const habitsInPeriod = (habits || []).filter((h) => {
      const createdDate = getHabitCreatedDateStr(h, { timeZone });
      return !createdDate || !toDate || createdDate <= toDate;
    });

    const habitStats = {};
    for (const h of habitsInPeriod) {
      habitStats[h.id] = {
        id: h.id,
        name: h.habit_name,
        category: h.category,
        status: h.status || 'active',
        archived_at: h.archived_at || null,
        count: 0,
        _habit: h,
      };
    }
    for (const t of tracking) {
      const entry = habitStats[t.habit_id];
      if (!entry) continue;
      if (!isHabitWithinDateBounds(entry._habit, t.completion_date, { timeZone })) continue;
      if (!matchesHabitScheduleOnDate(entry._habit, t.completion_date)) continue;
      entry.count++;
    }

    const unarchivedHabits = habitsInPeriod.filter(h => !h.archived_at);

    // Keep non-archived habits created on or before period end + archived habits active/completed in this period
    const habitStatsList = Object.values(habitStats)
      .filter(h => !h.archived_at || h.count > 0)
      .map(({ _habit, ...rest }) => {
        const eligibleDays = daysCount > 0
          ? countHabitEligibleDaysInRange(_habit, fromDate, toDate, {
              timeZone,
              includePaused: true,
              respectSchedule: true,
            })
          : 0;
        return {
          ...rest,
          eligibleDays,
          rate: calculateCappedPercent(rest.count, eligibleDays),
        };
      })
      .sort((a, b) => {
        const diff = (Number(b.count) || 0) - (Number(a.count) || 0);
        if (diff !== 0) return diff;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    const habitBreakdown = habitStatsList.filter((h) => (Number(h.count) || 0) > 0);

    // Build daily breakdown timeline using shared per-day eligibility helper
    const rowsByDate = new Map();
    for (const t of tracking) {
      if (!t?.completion_date) continue;
      let list = rowsByDate.get(t.completion_date);
      if (!list) {
        list = [];
        rowsByDate.set(t.completion_date, list);
      }
      list.push(t);
    }

    const dailyBreakdown = [];
    let totalPossible = 0;
    let totalValidCompletions = 0;
    for (let i = 0; i < daysCount; i++) {
      const dStr = addDaysInTimeZone(fromDate, i, timeZone);
      if (dStr > toDate) break;
      const dayStats = computeDayHabitStats(habits || [], rowsByDate.get(dStr) || [], dStr, {
        timeZone,
        includePaused: false,
        todayYMD: today,
      });
      const count = dayStats.completed;
      const effectiveDayTotal = dayStats.possible;
      totalPossible += effectiveDayTotal;
      totalValidCompletions += count;
      const rate = calculateCappedPercent(count, effectiveDayTotal);
      const [yr, mo, da] = dStr.split('-').map(Number);
      const curDateUtc = new Date(Date.UTC(yr, mo - 1, da));
      const dayName = curDateUtc.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      const dayLabel = curDateUtc.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
      dailyBreakdown.push({
        date: dStr,
        name: type === 'monthly' ? `${da}` : dayName,
        label: dayLabel,
        completed: count,
        possible: effectiveDayTotal,
        rate,
      });
    }

    const { data: goals, error: goalsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('goals').select('*').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (goalsErr) throw goalsErr;

    const completionRate = calculateCappedPercent(totalValidCompletions, totalPossible);

    return res.status(200).json({
      type,
      fromDate,
      toDate,
      daysCount,
      habits: unarchivedHabits,
      habitStats: habitStatsList,
      habitBreakdown,
      dailyBreakdown,
      goals: goals || [],
      totalCompletions: totalValidCompletions,
      totalPossible,
      completionRate,
    });
  } catch (err) {
    console.error('[/api/reports] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error generating report' });
  }
}
