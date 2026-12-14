import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { isValidCalendarYMD } from './gateway-utils.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { getMaxQuantityForUnit } from '../../src/lib/inputLimits.js';
import { getMissingHabitColumnNames } from './habit-query.js';
import { matchesHabitScheduleOnDate, formatHabitScheduleLabel } from '../../src/lib/habitEligibility.js';

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  const user_id = user.id;

  try {
    if (req.method === 'GET') {
      const { habit_id, date, fromDate, toDate } = req.query;
      if (date !== undefined && !isValidCalendarYMD(date)) {
        return res.status(400).json({ error: 'date must be a valid YYYY-MM-DD calendar date' });
      }
      if (fromDate !== undefined && !isValidCalendarYMD(fromDate)) {
        return res.status(400).json({ error: 'fromDate must be a valid YYYY-MM-DD calendar date' });
      }
      if (toDate !== undefined && !isValidCalendarYMD(toDate)) {
        return res.status(400).json({ error: 'toDate must be a valid YYYY-MM-DD calendar date' });
      }
      const rawLimit = parseInt(req.query?.limit, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000;
      const rawPage = parseInt(req.query?.page, 10);
      const rawOffset = parseInt(req.query?.offset, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0
        ? rawOffset
        : (Number.isFinite(rawPage) && rawPage > 0 ? (rawPage - 1) * limit : 0);

      let query = supabase.from('habit_tracking').select('*', { count: 'exact' }).eq('user_id', user_id);
      if (habit_id) query = query.eq('habit_id', habit_id);
      if (date) query = query.eq('completion_date', date);
      if (fromDate && typeof query.gte === 'function') query = query.gte('completion_date', fromDate);
      if (toDate && typeof query.lte === 'function') query = query.lte('completion_date', toDate);
      const { data, error, count } = await query
        .order('completion_date', { ascending: false })
        .order('id', { ascending: true })
        .range(offset, offset + limit - 1);

      if (error) {
        console.error('[/api/tracking] GET error:', error);
        return res.status(500).json({ error: 'Failed to retrieve tracking data' });
      }

      if (count !== null && count !== undefined) {
        res.setHeader('X-Total-Count', String(count));
        res.setHeader('X-Limit', String(limit));
        res.setHeader('X-Offset', String(offset));
      }

      return res.status(200).json(data ?? []);
    }

    if (req.method === 'POST') {
      const body = req.body ?? {};
      const {
        habit_id,
        completion_date,
        status,
        action,
        amount,
        note,
        mood,
        completion_source = 'manual',
        completion_ref_id = null,
        undo_timer = false,
        tracking_id = undefined,
        expected_row_version = undefined,
      } = body;
      const isConditionalUndo = Boolean(
        undo_timer === true ||
        Object.prototype.hasOwnProperty.call(body, 'expected_row_version') ||
        tracking_id !== undefined
      );
      if (!habit_id) return res.status(400).json({ error: 'habit_id is required' });
      if (!completion_date) return res.status(400).json({ error: 'completion_date is required' });

      // Security check: Never allow logging completion for future dates
      const timeZone = getUserTimeZone(req, user);
      const today = getDateInTimeZone(new Date(), timeZone);
      if (completion_date > today && (status === true || action === 'complete' || action === 'add' || action === 'set' || (req.body.quantity_completed !== undefined && req.body.quantity_completed > 0))) {
        return res.status(400).json({ error: 'Cannot mark habits as completed for future dates' });
      }

      // Verify habit belongs to this user with strict missing-column fallback (reads never crash,
      // but omitted schedule columns cannot be treated as known defaults when logging a check-in).
      const optionalHabitCols = ['archived_at', 'target_frequency', 'days_of_week', 'day_of_month', 'schedule_history'];
      let habitSelectCols = [
        'tracking_type',
        'target_quantity',
        'unit',
        'status',
        ...optionalHabitCols,
        'created_at',
      ];
      const omittedHabitColumns = new Set();
      let habit = null;
      let habitErr = null;
      for (let attempt = 0; attempt <= optionalHabitCols.length; attempt += 1) {
        const resLookup = await supabase
          .from('habits')
          .select(habitSelectCols.join(', '))
          .eq('id', habit_id)
          .eq('user_id', user_id)
          .maybeSingle();
        habit = resLookup.data;
        habitErr = resLookup.error;
        if (!habitErr) break;
        const missingNow = getMissingHabitColumnNames(
          habitErr,
          habitSelectCols.filter((c) => optionalHabitCols.includes(c))
        );
        if (missingNow.length === 0) break;
        for (const col of missingNow) {
          omittedHabitColumns.add(col);
        }
        habitSelectCols = habitSelectCols.filter((c) => !missingNow.includes(c));
      }

      if (habitErr || !habit) return res.status(404).json({ error: 'Habit not found or access denied' });
      if (habit.archived_at) {
        return res.status(400).json({ error: 'Habit has been deleted and cannot be completed.' });
      }
      if (habit.status === 'paused') {
        return res.status(400).json({ error: 'Habit is paused. Resume it before logging completions.' });
      }

      let rowVersionColumnMissing = false;
      let existing = null;
      const existingWithVersion = await supabase
        .from('habit_tracking')
        .select('id, quantity_completed, status, note, mood, row_version')
        .eq('habit_id', habit_id)
        .eq('completion_date', completion_date)
        .eq('user_id', user_id)
        .maybeSingle();

      if (existingWithVersion.error && getMissingHabitColumnNames(existingWithVersion.error, ['row_version']).length > 0) {
        rowVersionColumnMissing = true;
        if (isConditionalUndo) {
          return res.status(503).json({
            error: 'Tracking row version column (row_version) is missing. Please run supabase/habit_tracking_row_version.sql before using timer Undo.',
          });
        }
        const existingFallback = await supabase
          .from('habit_tracking')
          .select('id, quantity_completed, status, note, mood')
          .eq('habit_id', habit_id)
          .eq('completion_date', completion_date)
          .eq('user_id', user_id)
          .maybeSingle();
        if (existingFallback.error) {
          console.error('[/api/tracking] Existing row lookup error:', existingFallback.error);
          return res.status(500).json({ error: 'Failed to inspect tracking record' });
        }
        existing = existingFallback.data;
      } else if (existingWithVersion.error) {
        console.error('[/api/tracking] Existing row lookup error:', existingWithVersion.error);
        return res.status(500).json({ error: 'Failed to inspect tracking record' });
      } else {
        existing = existingWithVersion.data;
      }

      const rawSetVal = action === 'set' && amount !== undefined ? amount : req.body.quantity_completed;
      const setNumericVal = rawSetVal !== undefined && rawSetVal !== null && rawSetVal !== '' ? Number(rawSetVal) : null;
      const isLoweringOrResettingQuantity = (
        habit.tracking_type === 'quantity' &&
        setNumericVal !== null &&
        Number.isFinite(setNumericVal) &&
        (setNumericVal === 0 || (existing && setNumericVal <= (Number(existing.quantity_completed) || 0) && status === false))
      );
      const isRemovalOrUndo = (
        action === 'reset' ||
        status === false ||
        isLoweringOrResettingQuantity
      );

      if (!isRemovalOrUndo) {
        const freqKnown = !omittedHabitColumns.has('target_frequency');
        const freq = habit.target_frequency || null;
        const missingNeededScheduleCols = [];
        if (!freqKnown) {
          missingNeededScheduleCols.push('target_frequency');
        } else {
          if ((!freq || freq === 'Weekly') && omittedHabitColumns.has('days_of_week')) {
            missingNeededScheduleCols.push('days_of_week');
          }
          if (freq === 'Monthly' && omittedHabitColumns.has('day_of_month')) {
            missingNeededScheduleCols.push('day_of_month');
          }
          if (completion_date < today && omittedHabitColumns.has('schedule_history')) {
            missingNeededScheduleCols.push('schedule_history');
          }
        }
        if (missingNeededScheduleCols.length > 0) {
          return res.status(503).json({
            error: `Habit schedule column (${missingNeededScheduleCols.join(', ')}) is not deployed yet, so schedule eligibility cannot be verified. Please run supabase/habit_schedule_columns.sql in Supabase.`,
          });
        }
      }

      if (!isRemovalOrUndo && !matchesHabitScheduleOnDate(habit, completion_date)) {
        const freqName = String(habit.target_frequency || 'habit').toLowerCase();
        return res.status(400).json({
          error: `This ${freqName} habit is not scheduled on ${completion_date} (${formatHabitScheduleLabel(habit, completion_date)}).`,
        });
      }

      let newStatus = status !== undefined ? Boolean(status) : true;
      let newQuantity = existing?.quantity_completed || 0;

      if (habit.tracking_type === 'quantity') {
        const target = Number(habit.target_quantity) || 1;
        const maxQty = getMaxQuantityForUnit(habit.unit || '');
        if (action === 'reset') {
          newQuantity = 0;
          newStatus = false;
        } else if (action === 'set' || req.body.quantity_completed !== undefined) {
          const val = Number(rawSetVal);
          if (!Number.isFinite(val)) {
            newQuantity = target;
          } else {
            if (val > maxQty) {
              return res.status(400).json({ error: `Quantity cannot exceed ${maxQty}${habit.unit ? ' ' + habit.unit : ''}` });
            }
            newQuantity = Math.max(0, val);
          }
          newStatus = status !== undefined ? Boolean(status) : (newQuantity >= target);
        } else if (status === false) {
          newQuantity = 0;
          newStatus = false;
        } else if (action === 'complete' || (status === true && (amount === undefined || amount === null) && !action && req.body.quantity_completed === undefined)) {
          // Explicit "mark complete" action (from Alarm Takeover Modal, Calendar, etc.)
          newQuantity = target;
          newStatus = true;
        } else {
          // Increment or add
          const inc = Number(amount);
          if (Number.isFinite(inc)) {
            if (inc > maxQty || newQuantity + inc > maxQty) {
              return res.status(400).json({ error: `Quantity cannot exceed ${maxQty}${habit.unit ? ' ' + habit.unit : ''}` });
            }
            newQuantity = Math.max(0, newQuantity + inc);
          } else if (status === true) {
            newQuantity = target;
          }
          newStatus = newQuantity >= target;
        }
      }

      // Handle conditional Focus Timer Undo atomically BEFORE any nonconditional write or reminder update
      if (isConditionalUndo) {
        if (rowVersionColumnMissing) {
          return res.status(503).json({
            error: 'Tracking row version column (row_version) is missing. Please run supabase/habit_tracking_row_version.sql before using timer Undo.',
          });
        }
        if (existing && (existing.row_version === undefined || existing.row_version === null)) {
          return res.status(503).json({
            error: 'Tracking row version column (row_version) is missing or uninitialized. Please run supabase/habit_tracking_row_version.sql.',
          });
        }
        if (expected_row_version === undefined || expected_row_version === null) {
          return res.status(503).json({
            error: 'Timer Undo requires an expected_row_version. Please run supabase/habit_tracking_row_version.sql and retry.',
          });
        }
        if (!tracking_id) {
          return res.status(409).json({
            error: 'Cannot verify tracking row identity for timer Undo.',
            code: 'VERSION_CONFLICT',
            currentRecord: existing || null,
          });
        }
        const expectedVersionNum = Number(expected_row_version);
        if (!Number.isInteger(expectedVersionNum) || expectedVersionNum < 1) {
          return res.status(400).json({ error: 'expected_row_version must be a positive integer.' });
        }

        const conditionalPayload = {
          status: newStatus,
          quantity_completed: newQuantity,
          row_version: expectedVersionNum + 1,
        };

        const { data: updatedRow, error: undoErr } = await supabase
          .from('habit_tracking')
          .update(conditionalPayload)
          .eq('id', tracking_id)
          .eq('user_id', user_id)
          .eq('habit_id', habit_id)
          .eq('completion_date', completion_date)
          .eq('row_version', expectedVersionNum)
          .select()
          .maybeSingle();

        if (undoErr) {
          if (getMissingHabitColumnNames(undoErr, ['row_version']).length > 0) {
            return res.status(503).json({
              error: 'Tracking row version column (row_version) is missing. Please run supabase/habit_tracking_row_version.sql.',
            });
          }
          console.error('[/api/tracking] Conditional Undo error:', undoErr);
          return res.status(500).json({ error: 'Failed to undo timer completion' });
        }

        if (!updatedRow) {
          const { data: latestRow } = await supabase
            .from('habit_tracking')
            .select('id, habit_id, completion_date, status, quantity_completed, row_version')
            .eq('habit_id', habit_id)
            .eq('completion_date', completion_date)
            .eq('user_id', user_id)
            .maybeSingle();
          return res.status(409).json({
            error: 'This check-in was modified elsewhere after the timer completed. Keeping latest saved value.',
            code: 'VERSION_CONFLICT',
            currentRecord: latestRow || null,
          });
        }

        if (updatedRow.status === true) {
          try {
            await supabase
              .from('reminder_events')
              .update({ event_type: 'completed', next_reping_at: null })
              .eq('user_id', user_id)
              .eq('habit_id', habit_id)
              .eq('event_date', completion_date);
          } catch (repingCleanErr) {
            console.warn('[/api/tracking] Error updating reminder_events:', repingCleanErr);
          }
        }

        invalidateDashboardCache(user_id);
        return res.status(200).json(updatedRow);
      }

      // Save tracking record: update existing record if found, otherwise insert
      const nextRowVersion = existing?.id ? ((Number(existing.row_version) || 0) + 1) : 1;
      const recordPayload = {
        user_id,
        habit_id,
        completion_date,
        status: newStatus,
        quantity_completed: newQuantity,
        completion_source,
        ...(completion_ref_id && { completion_ref_id }),
        ...(!rowVersionColumnMissing && { row_version: nextRowVersion }),
      };
      if (note !== undefined) recordPayload.note = note;
      if (mood !== undefined) recordPayload.mood = mood;

      let data, error;

      const attemptSave = async (payloadToUse) => {
        if (existing?.id) {
          return await supabase
            .from('habit_tracking')
            .update(payloadToUse)
            .eq('id', existing.id)
            .select()
            .single();
        } else {
          const insertRes = await supabase
            .from('habit_tracking')
            .insert(payloadToUse)
            .select()
            .single();

          if (insertRes.error && (insertRes.error.code === '23505' || insertRes.error.message?.includes('duplicate'))) {
            return await supabase
              .from('habit_tracking')
              .update(payloadToUse)
              .eq('habit_id', habit_id)
              .eq('completion_date', completion_date)
              .eq('user_id', user_id)
              .select()
              .single();
          }
          return insertRes;
        }
      };

      const result = await attemptSave(recordPayload);
      data = result.data;
      error = result.error;

      // Graceful fallback if new columns don't exist yet in PostgreSQL schema (never reached by conditional Undo)
      if (error && (error.code === 'PGRST204' || error.code === '42703')) {
        const fallbackPayload = {
          user_id,
          habit_id,
          completion_date,
          status: newStatus,
          quantity_completed: newQuantity
        };
        if (note !== undefined) fallbackPayload.note = note;
        if (mood !== undefined) fallbackPayload.mood = mood;

        const retry = await attemptSave(fallbackPayload);
        data = retry.data;
        error = retry.error;
      }

      if (error) {
        console.error('[/api/tracking] Save error:', error);
        return res.status(500).json({ error: 'Failed to save tracking record' });
      }

      // If habit is marked completed, automatically resolve pending re-pings for today AFTER save succeeds
      if (newStatus === true) {
        try {
          await supabase
            .from('reminder_events')
            .update({ event_type: 'completed', next_reping_at: null })
            .eq('user_id', user_id)
            .eq('habit_id', habit_id)
            .eq('event_date', completion_date);
        } catch (repingCleanErr) {
          console.warn('[/api/tracking] Error updating reminder_events:', repingCleanErr);
        }
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json(data);
    }

    if (req.method === 'DELETE') {
      const { id } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for delete' });

      const { error } = await supabase
        .from('habit_tracking')
        .delete()
        .eq('id', id)
        .eq('user_id', user_id);

      if (error) {
        console.error('[/api/tracking] DELETE error:', error);
        return res.status(500).json({ error: 'Failed to delete tracking record' });
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/tracking] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
