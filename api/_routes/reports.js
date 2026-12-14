import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { isValidCalendarYMD } from './gateway-utils.js';
import { getUserTimeZone, getDateInTimeZone, addDaysInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import {
  computeDayHabitStats,
  calculateCappedPercent,
  getHabitCreatedDateStr,
  isHabitWithinDateBounds,
  matchesHabitScheduleOnDate,
  toHabitDateYMD,
} from '../../src/lib/habitEligibility.js';

export function computeEffectiveReportWindow({ fromDate, toDate, today }) {
  let effectiveFrom = fromDate;
  let effectiveTo = toDate;

  if (effectiveFrom && effectiveTo && effectiveFrom > effectiveTo) {
    const temp = effectiveFrom;
    effectiveFrom = effectiveTo;
    effectiveTo = temp;
  }

  const requestedFrom = effectiveFrom;
  const requestedTo = effectiveTo;

  // Never include future days in measured results, and never return a reversed range (fromDate > toDate)
  if (today && effectiveFrom && effectiveFrom > today) {
    return {
      requestedFrom,
      requestedTo,
      fromDate: requestedFrom,
      toDate: requestedTo,
      measuredFrom: null,
      measuredTo: null,
      daysCount: 0,
      isFutureRange: true,
    };
  }
  if (today && effectiveTo && effectiveTo > today) {
    effectiveTo = today;
  }

  const fromDateObj = new Date(effectiveFrom + 'T00:00:00');
  const toDateObj = new Date(effectiveTo + 'T00:00:00');
  const diffMs = toDateObj - fromDateObj;
  const daysCount = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)) + 1);
  return {
    requestedFrom,
    requestedTo,
    fromDate: effectiveFrom,
    toDate: effectiveTo,
    measuredFrom: effectiveFrom,
    measuredTo: effectiveTo,
    daysCount,
    isFutureRange: false,
  };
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
  if (queryFrom !== undefined && !isValidCalendarYMD(queryFrom)) {
    return res.status(400).json({ error: 'fromDate must be a valid YYYY-MM-DD calendar date' });
  }
  if (queryTo !== undefined && !isValidCalendarYMD(queryTo)) {
    return res.status(400).json({ error: 'toDate must be a valid YYYY-MM-DD calendar date' });
  }
  if (queryFrom && queryTo) {
    const startMs = Date.parse(`${queryFrom}T00:00:00Z`);
    const endMs = Date.parse(`${queryTo}T00:00:00Z`);
    const requestedSpanDays = Math.abs(Math.round((endMs - startMs) / 86400000)) + 1;
    if (requestedSpanDays > 366) {
      return res.status(400).json({ error: 'Report date range cannot exceed 366 days' });
    }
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
    toDate = windowInfo.toDate || windowInfo.requestedTo || today;
    const daysCount = windowInfo.daysCount;
    const isFutureRange = Boolean(windowInfo.isFutureRange || daysCount <= 0);

    if (isFutureRange) {
      return res.status(200).json({
        type,
        fromDate,
        toDate,
        requestedFrom: windowInfo.requestedFrom,
        requestedTo: windowInfo.requestedTo,
        measuredFrom: null,
        measuredTo: null,
        daysCount: 0,
        isFutureRange: true,
        habits: [],
        habitStats: [],
        habitBreakdown: [],
        dailyBreakdown: [],
        goals: [],
        totalCompletions: 0,
        totalPossible: 0,
        completionRate: 0,
      });
    }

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
        eligibleDays: 0,
      };
    }

    const unarchivedHabits = habitsInPeriod.filter(h => !h.archived_at);

    // Index valid completion logs by date
    const rowsByDate = new Map();
    for (const t of tracking) {
      if (!t?.completion_date) continue;
      const entryHabit = (habits || []).find((h) => h.id === t.habit_id);
      if (!entryHabit) continue;
      if (!isHabitWithinDateBounds(entryHabit, t.completion_date, { timeZone })) continue;
      if (!matchesHabitScheduleOnDate(entryHabit, t.completion_date)) continue;
      let list = rowsByDate.get(t.completion_date);
      if (!list) {
        list = [];
        rowsByDate.set(t.completion_date, list);
      }
      list.push(t);
    }

    // Drive BOTH dailyBreakdown/totals AND per-habit counts/eligibleDays from one single pass of computeDayHabitStats
    const dailyBreakdown = [];
    let totalPossible = 0;
    let totalValidCompletions = 0;
    for (let i = 0; i < daysCount; i++) {
      const dStr = addDaysInTimeZone(fromDate, i, timeZone);
      if (dStr > toDate) break;
      const dayStats = computeDayHabitStats(habits || [], rowsByDate.get(dStr) || [], dStr, {
        timeZone,
        includePaused: false,
        respectSchedule: true,
        todayYMD: today,
      });
      const count = dayStats.completed;
      const effectiveDayTotal = dayStats.possible;
      totalPossible += effectiveDayTotal;
      totalValidCompletions += count;

      for (const h of dayStats.eligibleHabits) {
        const entry = habitStats[h.id];
        if (!entry) continue;
        entry.eligibleDays += 1;
        if (dayStats.completedHabitIds.has(h.id)) {
          entry.count += 1;
        }
      }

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

    const habitStatsList = Object.values(habitStats)
      .filter((h) => !h.archived_at || h.eligibleDays > 0 || h.count > 0)
      .map((rest) => ({
        ...rest,
        rate: calculateCappedPercent(rest.count, rest.eligibleDays),
      }))
      .sort((a, b) => {
        const diff = (Number(b.count) || 0) - (Number(a.count) || 0);
        if (diff !== 0) return diff;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    const habitBreakdown = habitStatsList.filter((h) => (Number(h.count) || 0) > 0);

    const { data: goals, error: goalsErr } = await fetchAllSupabaseRows(() =>
      supabase.from('goals').select('*').eq('user_id', user_id).order('id', { ascending: true })
    );
    if (goalsErr) throw goalsErr;

    // Exclude goals created AFTER the report window ended (don't back-project future goals into historical reports)
    const goalsInPeriod = (goals || []).filter((g) => {
      if (!g) return false;
      const createdDate = g.created_at
        ? toHabitDateYMD(g.created_at, timeZone)
        : (g.start_date ? toHabitDateYMD(g.start_date, timeZone) : null);
      if (createdDate && toDate && createdDate > toDate) return false;
      return true;
    });

    const completionRate = calculateCappedPercent(totalValidCompletions, totalPossible);

    return res.status(200).json({
      type,
      fromDate,
      toDate,
      requestedFrom: windowInfo.requestedFrom,
      requestedTo: windowInfo.requestedTo,
      measuredFrom: windowInfo.measuredFrom,
      measuredTo: windowInfo.measuredTo,
      daysCount,
      isFutureRange: false,
      habits: unarchivedHabits,
      habitStats: habitStatsList,
      habitBreakdown,
      dailyBreakdown,
      goals: goalsInPeriod,
      totalCompletions: totalValidCompletions,
      totalPossible,
      completionRate,
    });
  } catch (err) {
    console.error('[/api/reports] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error generating report' });
  }
}
