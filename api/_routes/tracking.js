import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { getMaxQuantityForUnit } from '../../src/lib/inputLimits.js';
import { isMissingHabitColumnError } from './habit-query.js';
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
      const { habit_id, date } = req.query;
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
      const {
        habit_id,
        completion_date,
        status,
        action,
        amount,
        note,
        mood,
        completion_source = 'manual',
        completion_ref_id = null
      } = req.body ?? {};
      if (!habit_id) return res.status(400).json({ error: 'habit_id is required' });
      if (!completion_date) return res.status(400).json({ error: 'completion_date is required' });

      // Security check: Never allow logging completion for future dates
      const timeZone = getUserTimeZone(req, user);
      const today = getDateInTimeZone(new Date(), timeZone);
      if (completion_date > today && (status === true || action === 'complete' || action === 'add' || action === 'set' || (req.body.quantity_completed !== undefined && req.body.quantity_completed > 0))) {
        return res.status(400).json({ error: 'Cannot mark habits as completed for future dates' });
      }

      // Verify habit belongs to this user
      const habitSelectVariants = [
        'tracking_type, target_quantity, unit, status, archived_at, target_frequency, days_of_week, day_of_month, schedule_history, created_at',
        'tracking_type, target_quantity, unit, status, archived_at, target_frequency, days_of_week, created_at',
        'tracking_type, target_quantity, unit, status, target_frequency, days_of_week, created_at',
      ];
      let habit = null;
      let habitErr = null;
      for (const cols of habitSelectVariants) {
        const resLookup = await supabase
          .from('habits')
          .select(cols)
          .eq('id', habit_id)
          .eq('user_id', user_id)
          .maybeSingle();
        habit = resLookup.data;
        habitErr = resLookup.error;
        if (!habitErr || !isMissingHabitColumnError(habitErr, ['archived_at', 'day_of_month', 'schedule_history'])) {
          break;
        }
      }

      if (habitErr || !habit) return res.status(404).json({ error: 'Habit not found or access denied' });
      if (habit.archived_at) {
        return res.status(400).json({ error: 'Habit has been deleted and cannot be completed.' });
      }
      if (habit.status === 'paused') {
        return res.status(400).json({ error: 'Habit is paused. Resume it before logging completions.' });
      }

      const { data: existing } = await supabase
        .from('habit_tracking')
        .select('id, quantity_completed, status, note, mood')
        .eq('habit_id', habit_id)
        .eq('completion_date', completion_date)
        .eq('user_id', user_id)
        .maybeSingle();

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

      // If habit is marked completed, automatically resolve pending re-pings for today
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

      // Save tracking record: update existing record if found, otherwise insert
      const recordPayload = {
        user_id,
        habit_id,
        completion_date,
        status: newStatus,
        quantity_completed: newQuantity,
        completion_source,
        ...(completion_ref_id && { completion_ref_id })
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

      // Graceful fallback if new columns don't exist yet in PostgreSQL schema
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
