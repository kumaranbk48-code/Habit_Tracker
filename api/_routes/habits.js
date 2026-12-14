import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { getMissingHabitColumnNames, isMissingHabitColumnError } from './habit-query.js';
import { validateHabitName, validateQuantityAmount } from '../../src/lib/inputLimits.js';
import {
  addCalendarDaysYMD,
  validateHabitScheduleInput,
  buildUpdatedScheduleHistory,
  getHabitCreatedDateStr,
  toHabitDateYMD,
} from '../../src/lib/habitEligibility.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  const user_id = user.id;

  const isOldBlue = (c) => !c || ['#3b82f6', '#2563eb', '#1d4ed8', '#60a5fa', '#93c5fd', '#1e40af', '#1e3a8a', '#0075ff', '#38bdf8', '#0284c7'].includes(String(c).toLowerCase().trim());

  try {
    if (req.method === 'GET') {
      const rawLimit = parseInt(req.query?.limit, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000;
      const rawPage = parseInt(req.query?.page, 10);
      const rawOffset = parseInt(req.query?.offset, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0
        ? rawOffset
        : (Number.isFinite(rawPage) && rawPage > 0 ? (rawPage - 1) * limit : 0);

      const includeArchived = req.query?.includeArchived === 'true' || req.query?.includeArchived === '1';

      let query = supabase
        .from('habits')
        .select('*', { count: 'exact' })
        .eq('user_id', user_id);
      if (!includeArchived && typeof query.is === 'function') {
        query = query.is('archived_at', null);
      }
      query = query.order('created_at', { ascending: false }).range(offset, offset + limit - 1);

      let { data, error, count } = await query;

      if (!includeArchived && error && isMissingHabitColumnError(error, ['archived_at'])) {
        const fallback = await supabase
          .from('habits')
          .select('*', { count: 'exact' })
          .eq('user_id', user_id)
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);
        data = fallback.data;
        error = fallback.error;
        count = fallback.count;
      }

      if (error) {
        console.error('[/api/habits] GET error:', error);
        return res.status(500).json({ error: 'Failed to retrieve habits' });
      }

      const visibleRows = includeArchived ? (data ?? []) : (data ?? []).filter((h) => !h.archived_at);

      if (count !== null && count !== undefined) {
        res.setHeader('X-Total-Count', String(includeArchived ? count : visibleRows.length));
        res.setHeader('X-Limit', String(limit));
        res.setHeader('X-Offset', String(offset));
      }

      const sanitized = visibleRows.map(h => ({
        ...h,
        color: isOldBlue(h.color) ? '#3d7a75' : h.color,
      }));
      return res.status(200).json(sanitized);
    }

    if (req.method === 'POST') {
      const body = req.body ?? {};
      const { habit_name, category, target_frequency, tracking_type, target_quantity, unit, time_of_day, color, icon, is_archived, timer_duration, days_of_week, scheduled_weekday, weekday, day_of_week, day_of_month, target_day, monthly_day } = body;

      const nameCheck = validateHabitName(habit_name);
      if (!nameCheck.valid) {
        return res.status(400).json({ error: nameCheck.error });
      }
      if (timer_duration !== undefined && timer_duration !== null && timer_duration !== '' && (Number(timer_duration) < 0 || !Number.isFinite(Number(timer_duration)))) {
        return res.status(400).json({ error: 'timer_duration must be positive' });
      }

      const hasOwn = (k) => Object.prototype.hasOwnProperty.call(body, k);
      const hasExplicitWeeklyField = hasOwn('days_of_week') || hasOwn('scheduled_weekday') || hasOwn('weekday') || hasOwn('day_of_week');
      const hasExplicitMonthlyField = hasOwn('day_of_month') || hasOwn('target_day') || hasOwn('monthly_day');
      const requireExplicit = (
        (target_frequency === 'Weekly' && hasExplicitWeeklyField) ||
        (target_frequency === 'Monthly' && hasExplicitMonthlyField) ||
        (target_frequency !== 'Weekly' && target_frequency !== 'Monthly')
      );

      const scheduleCheck = validateHabitScheduleInput(
        { target_frequency, days_of_week, scheduled_weekday, weekday, day_of_week, day_of_month, target_day, monthly_day },
        { requireExplicit }
      );
      if (!scheduleCheck.valid) {
        return res.status(400).json({ error: scheduleCheck.error });
      }

      const type = tracking_type === 'quantity' ? 'quantity' : 'boolean';
      let tq = null, unitClean = null;
      if (type === 'quantity') {
        tq = Number(target_quantity);
        if (!Number.isFinite(tq) || tq <= 0) {
          return res.status(400).json({ error: 'target_quantity must be a positive number for quantity habits' });
        }
        if (!unit?.trim()) {
          return res.status(400).json({ error: 'unit is required for quantity habits (e.g. liters, pages)' });
        }
        unitClean = unit.trim();
        const qtyCheck = validateQuantityAmount(tq, unitClean);
        if (!qtyCheck.valid) {
          return res.status(400).json({ error: qtyCheck.error });
        }
      }

      const timeZone = getUserTimeZone(req, user);
      const createdAt = req.body?.created_at || new Date().toISOString();
      const createdDate = toHabitDateYMD(createdAt, timeZone) || getDateInTimeZone(new Date(), timeZone);

      const insertObj = {
        user_id,
        habit_name: habit_name.trim(),
        category: category || 'Health',
        target_frequency: scheduleCheck.target_frequency,
        ...(scheduleCheck.days_of_week !== null && { days_of_week: scheduleCheck.days_of_week }),
        ...(scheduleCheck.day_of_month !== null && { day_of_month: scheduleCheck.day_of_month }),
        schedule_history: [{
          effective_from: createdDate,
          target_frequency: scheduleCheck.target_frequency,
          days_of_week: scheduleCheck.days_of_week,
          day_of_month: scheduleCheck.day_of_month,
        }],
        tracking_type: type,
        target_quantity: tq,
        unit: unitClean,
      };

      if (time_of_day !== undefined) insertObj.time_of_day = time_of_day;
      if (color !== undefined) insertObj.color = isOldBlue(color) ? '#3d7a75' : color;
      if (icon !== undefined) insertObj.icon = icon;
      if (is_archived !== undefined) insertObj.is_archived = is_archived;
      if (timer_duration !== undefined) insertObj.timer_duration = timer_duration ? Number(timer_duration) : null;
      if (req.body?.status !== undefined) insertObj.status = req.body.status;
      if (req.body?.season_id !== undefined && req.body.season_id !== null && req.body.season_id !== '') {
        const seasonLookup = supabase.from('seasons').select('id');
        if (typeof seasonLookup?.eq === 'function' && typeof seasonLookup?.maybeSingle === 'function') {
          const { data: ownedSeason, error: seasonErr } = await seasonLookup
            .eq('id', req.body.season_id)
            .eq('user_id', user_id)
            .maybeSingle();
          if (seasonErr) return res.status(500).json({ error: 'Failed to verify season ownership' });
          if (!ownedSeason) return res.status(404).json({ error: 'Season not found or access denied' });
        }
        insertObj.season_id = req.body.season_id;
      } else if (req.body?.season_id !== undefined) {
        insertObj.season_id = null;
      }
      insertObj.created_at = createdAt;

      let { data, error } = await supabase
        .from('habits')
        .insert(insertObj)
        .select()
        .single();

      // Daily habits have no custom Weekly/Monthly schedule data; tolerate pre-migration optional columns only for Daily.
      if (error && scheduleCheck.target_frequency === 'Daily') {
        let retryPayload = { ...insertObj };
        for (let attempt = 0; attempt < 3 && error; attempt += 1) {
          const missingOptional = getMissingHabitColumnNames(error, ['schedule_history', 'day_of_month', 'days_of_week']);
          if (missingOptional.length === 0) break;
          for (const col of missingOptional) {
            delete retryPayload[col];
          }
          const retry = await supabase.from('habits').insert(retryPayload).select().single();
          data = retry.data;
          error = retry.error;
        }
      }

      if (error && isMissingHabitColumnError(error, ['schedule_history', 'day_of_month', 'days_of_week', 'target_frequency'])) {
        const missingCols = getMissingHabitColumnNames(error, ['schedule_history', 'day_of_month', 'days_of_week', 'target_frequency']);
        return res.status(503).json({
          error: `Habit schedule column (${missingCols.join(', ')}) is not deployed yet. Please run supabase/habit_schedule_columns.sql in Supabase.`,
        });
      }

      if (error) {
        console.error('[/api/habits] POST error:', error);
        return res.status(500).json({ error: 'Failed to create habit' });
      }

      invalidateDashboardCache(user_id);
      const sanitizedResult = data ? { days_of_week: null, day_of_month: null, ...data, color: isOldBlue(data.color) ? '#3d7a75' : data.color } : data;
      return res.status(201).json(sanitizedResult);
    }

    if (req.method === 'PUT') {
      const body = req.body ?? {};
      const { id, habit_name, category, target_frequency, tracking_type, target_quantity, unit, time_of_day, color, icon, is_archived, timer_duration, status, season_id, days_of_week, scheduled_weekday, weekday, day_of_week, day_of_month, target_day, monthly_day } = body;
      if (!id) return res.status(400).json({ error: 'id is required for update' });

      const { data: existingHabit, error: existingErr } = await supabase
        .from('habits')
        .select('*')
        .eq('id', id)
        .eq('user_id', user_id)
        .maybeSingle();

      if (existingErr) {
        console.error('[/api/habits] PUT lookup error:', existingErr);
        return res.status(500).json({ error: 'Failed to verify habit' });
      }
      if (!existingHabit) return res.status(404).json({ error: 'Habit not found or access denied' });
      if (existingHabit.archived_at) {
        return res.status(400).json({ error: 'Deleted habit cannot be edited or resumed.' });
      }

      if (habit_name !== undefined) {
        const nameCheck = validateHabitName(habit_name);
        if (!nameCheck.valid) {
          return res.status(400).json({ error: nameCheck.error });
        }
      }
      if (target_quantity !== undefined && target_quantity !== null && target_quantity !== '' && Number(target_quantity) < 0) {
        return res.status(400).json({ error: 'target_quantity cannot be negative' });
      }

      const hasOwn = (k) => Object.prototype.hasOwnProperty.call(body, k);
      const freqKeyPresent = hasOwn('target_frequency') && target_frequency !== undefined;
      const hasAnyWeeklyDayKey = hasOwn('days_of_week') || hasOwn('scheduled_weekday') || hasOwn('weekday') || hasOwn('day_of_week');
      const hasAnyMonthlyDayKey = hasOwn('day_of_month') || hasOwn('target_day') || hasOwn('monthly_day');
      const hasAnyDayKey = hasAnyWeeklyDayKey || hasAnyMonthlyDayKey;

      const frequencyChanged = freqKeyPresent && target_frequency !== existingHabit.target_frequency;
      // Unchanged frequency with omitted day keys leaves the saved schedule intact (no legacy default overwrite).
      const shouldValidateSchedule = hasAnyDayKey || frequencyChanged;
      const effectiveFreq = freqKeyPresent ? target_frequency : (existingHabit.target_frequency || 'Daily');

      const scheduleCheck = shouldValidateSchedule
        ? validateHabitScheduleInput(
            {
              target_frequency: effectiveFreq,
              ...(hasOwn('days_of_week') && { days_of_week }),
              ...(hasOwn('scheduled_weekday') && { scheduled_weekday }),
              ...(hasOwn('weekday') && { weekday }),
              ...(hasOwn('day_of_week') && { day_of_week }),
              ...(hasOwn('day_of_month') && { day_of_month }),
              ...(hasOwn('target_day') && { target_day }),
              ...(hasOwn('monthly_day') && { monthly_day }),
            },
            {
              requireExplicit: hasAnyDayKey,
            }
          )
        : null;

      if (scheduleCheck && !scheduleCheck.valid) {
        return res.status(400).json({ error: scheduleCheck.error });
      }

      if (season_id !== undefined && season_id !== null && season_id !== '') {
        const seasonLookup = supabase.from('seasons').select('id');
        if (typeof seasonLookup?.eq === 'function' && typeof seasonLookup?.maybeSingle === 'function') {
          const { data: ownedSeason, error: seasonErr } = await seasonLookup
            .eq('id', season_id)
            .eq('user_id', user_id)
            .maybeSingle();
          if (seasonErr) return res.status(500).json({ error: 'Failed to verify season ownership' });
          if (!ownedSeason) return res.status(404).json({ error: 'Season not found or access denied' });
        }
      }
      const type = tracking_type === 'quantity' ? 'quantity' : 'boolean';
      let tq = null, unitClean = null;
      if (tracking_type !== undefined) {
        if (type === 'quantity') {
          tq = Number(target_quantity);
          if (!Number.isFinite(tq) || tq <= 0) {
            return res.status(400).json({ error: 'target_quantity must be a positive number for quantity habits' });
          }
          if (!unit?.trim()) {
            return res.status(400).json({ error: 'unit is required for quantity habits (e.g. liters, pages)' });
          }
          unitClean = unit.trim();
          const qtyCheck = validateQuantityAmount(tq, unitClean);
          if (!qtyCheck.valid) {
            return res.status(400).json({ error: qtyCheck.error });
          }
        }
      } else if (target_quantity !== undefined && target_quantity !== null && target_quantity !== '') {
        const effUnit = unit !== undefined ? unit : (existingHabit.unit || '');
        const qtyCheck = validateQuantityAmount(target_quantity, effUnit);
        if (!qtyCheck.valid) {
          return res.status(400).json({ error: qtyCheck.error });
        }
      }

      const timeZone = getUserTimeZone(req, user);
      const today = getDateInTimeZone(new Date(), timeZone);
      const effectiveFrom = addCalendarDaysYMD(today, 1) || today;
      const createdDate = getHabitCreatedDateStr(existingHabit, { timeZone }) || today;
      const nextHistory = scheduleCheck
        ? buildUpdatedScheduleHistory(existingHabit, scheduleCheck, createdDate, today, { effectiveFrom })
        : null;
      const includeDayOfMonthCol = Boolean(
        scheduleCheck && (scheduleCheck.day_of_month !== null || (existingHabit.day_of_month !== undefined && existingHabit.day_of_month !== null))
      );
      const includeDaysOfWeekCol = Boolean(
        scheduleCheck && (scheduleCheck.days_of_week !== null || (existingHabit.days_of_week !== undefined && existingHabit.days_of_week !== null))
      );

      const updateObj = {
        ...(habit_name !== undefined && { habit_name: habit_name.trim() }),
        ...(category !== undefined && { category }),
        ...(scheduleCheck && {
          target_frequency: scheduleCheck.target_frequency,
          ...(includeDaysOfWeekCol && { days_of_week: scheduleCheck.days_of_week }),
          ...(includeDayOfMonthCol && { day_of_month: scheduleCheck.day_of_month }),
          ...(nextHistory && nextHistory.length > 0 && { schedule_history: nextHistory }),
        }),
        ...(tracking_type !== undefined && { tracking_type: type, target_quantity: tq, unit: unitClean }),
        ...(time_of_day !== undefined && { time_of_day }),
        ...(color !== undefined && { color: isOldBlue(color) ? '#3d7a75' : color }),
        ...(icon !== undefined && { icon }),
        ...(is_archived !== undefined && { is_archived }),
        ...(timer_duration !== undefined && { timer_duration: timer_duration ? Number(timer_duration) : null }),
        ...(status !== undefined && { status }),
        ...(season_id !== undefined && { season_id }),
      };

      const { data, error } = await supabase
        .from('habits')
        .update(updateObj)
        .eq('id', id)
        .eq('user_id', user_id)
        .select()
        .single();

      if (error && scheduleCheck && isMissingHabitColumnError(error, ['schedule_history', 'day_of_month', 'days_of_week', 'target_frequency'])) {
        const missingCols = getMissingHabitColumnNames(error, ['schedule_history', 'day_of_month', 'days_of_week', 'target_frequency']);
        return res.status(503).json({
          error: `Habit schedule column (${missingCols.join(', ')}) is not deployed yet. Please run supabase/habit_schedule_columns.sql in Supabase.`,
        });
      }

      if (error) {
        console.error('[/api/habits] PUT error:', error);
        return res.status(500).json({ error: 'Failed to update habit' });
      }

      if (!data) return res.status(404).json({ error: 'Habit not found or access denied' });
      invalidateDashboardCache(user_id);
      const sanitizedResult = { ...data, color: isOldBlue(data.color) ? '#3d7a75' : data.color };
      return res.status(200).json(sanitizedResult);
    }

    if (req.method === 'DELETE') {
      const { id } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for delete' });

      const { error: remErr } = await supabase
        .from('reminders')
        .delete()
        .eq('habit_id', id)
        .eq('user_id', user_id);

      if (remErr) {
        console.error('[/api/habits] DELETE reminders cleanup error:', remErr);
        return res.status(500).json({ error: 'Failed to clean up habit reminders' });
      }

      const archivedAt = new Date().toISOString();
      const { data: archivedRow, error } = await supabase
        .from('habits')
        .update({ archived_at: archivedAt })
        .eq('id', id)
        .eq('user_id', user_id)
        .select()
        .maybeSingle();

      if (error) {
        console.error('[/api/habits] DELETE archive error:', error);
        return res.status(500).json({ error: 'Failed to archive habit' });
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({ ok: true, archived_at: archivedRow?.archived_at || archivedAt });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/habits] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
