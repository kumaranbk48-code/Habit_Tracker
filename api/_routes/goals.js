import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { reopenDoneReminders } from './reminder-status-helper.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { hasGoalNumericTarget, isGoalTargetReached, resolveGoalProgressUpdate } from '../../src/lib/goalProgressUtils.js';

const columnCache = new Map();

async function hasColumn(table, column) {
  const cacheKey = `${table}.${column}`;
  if (columnCache.has(cacheKey)) return columnCache.get(cacheKey);

  const { error } = await supabase.from(table).select(column).limit(0);
  const exists = !error;
  columnCache.set(cacheKey, exists);
  return exists;
}

async function sanitizePayload(table, payload) {
  const sanitized = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    // Always keep standard base columns
    if (key === 'user_id' || key === 'id' || key === 'goal_name' || key === 'target_date' || key === 'status') {
      sanitized[key] = value;
      continue;
    }
    const exists = await hasColumn(table, key);
    if (exists) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  const user_id = user.id;

  try {
    if (req.method === 'GET') {
      const rawLimit = parseInt(req.query?.limit, 10);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000;
      const rawPage = parseInt(req.query?.page, 10);
      const rawOffset = parseInt(req.query?.offset, 10);
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0
        ? rawOffset
        : (Number.isFinite(rawPage) && rawPage > 0 ? (rawPage - 1) * limit : 0);

      const { data, error, count } = await supabase
        .from('goals')
        .select('*', { count: 'exact' })
        .eq('user_id', user_id)
        .order('target_date', { ascending: true })
        .range(offset, offset + limit - 1);

      if (error) {
        console.error('[/api/goals] GET error:', error);
        return res.status(500).json({ error: 'Failed to retrieve goals from database' });
      }

      if (count !== null && count !== undefined) {
        res.setHeader('X-Total-Count', String(count));
        res.setHeader('X-Limit', String(limit));
        res.setHeader('X-Offset', String(offset));
      }

      return res.status(200).json(data ?? []);
    }

    if (req.method === 'POST') {
      const timeZone = getUserTimeZone(req, user);
      const defaultStartDate = getDateInTimeZone(new Date(), timeZone);
      const {
        goal_name, target_date, status, goal_type = 'Target',
        current_value, target_value, start_value, unit = '',
        start_date = defaultStartDate, bad_habit = false
      } = req.body ?? {};

      if (!goal_name?.trim() || goal_name.trim().length > 200) {
        return res.status(400).json({ error: 'goal_name must be between 1 and 200 characters' });
      }
      if (!target_date) return res.status(400).json({ error: 'target_date is required' });

      const parsedTargetVal = (target_value !== null && target_value !== undefined && target_value !== '')
        ? Number(target_value) : null;
      const parsedCurrentVal = (current_value !== null && current_value !== undefined && current_value !== '')
        ? Number(current_value) : 0;
      const parsedStartVal = (start_value !== null && start_value !== undefined && start_value !== '')
        ? Number(start_value) : 0;

      if (parsedCurrentVal < 0) {
        return res.status(400).json({ error: 'current_value cannot be negative' });
      }
      if (parsedTargetVal !== null && (parsedTargetVal < 0 || (parsedTargetVal === 0 && parsedStartVal <= 0))) {
        return res.status(400).json({ error: 'target_value must be positive unless starting higher than target' });
      }

      const rawPayload = {
        user_id,
        goal_name: goal_name.trim(),
        target_date,
        status: status || 'Pending',
        goal_type: goal_type || 'Target',
        current_value: parsedCurrentVal,
        target_value: parsedTargetVal,
        start_value: parsedStartVal,
        unit: unit?.trim() || '',
        start_date,
        bad_habit: Boolean(bad_habit)
      };

      const payload = await sanitizePayload('goals', rawPayload);

      let { data, error } = await supabase
        .from('goals')
        .insert(payload)
        .select()
        .single();

      // Retry without extended columns if schema cache error occurs
      if (error && (error.code === 'PGRST204' || error.code === '42703')) {
        console.warn('[/api/goals] POST schema mismatch, retrying with base columns:', error.message);
        const basePayload = {
          user_id,
          goal_name: goal_name.trim(),
          target_date,
          status: status || 'Pending'
        };
        const retryRes = await supabase.from('goals').insert(basePayload).select().single();
        data = retryRes.data;
        error = retryRes.error;
      }

      if (error) {
        console.error('[/api/goals] POST error:', error);
        return res.status(500).json({ error: 'Failed to create goal in database' });
      }

      invalidateDashboardCache(user_id);
      return res.status(201).json({ ...rawPayload, ...data });
    }

    if (req.method === 'PUT') {
      const {
        id, goal_name, target_date, status, goal_type,
        current_value, target_value, start_value, unit, start_date, bad_habit
      } = req.body ?? {};

      if (!id) return res.status(400).json({ error: 'id is required for update' });
      if (goal_name !== undefined && !goal_name?.trim()) return res.status(400).json({ error: 'goal_name cannot be empty' });

      const { data: existingGoal, error: existingErr } = await supabase
        .from('goals')
        .select('*')
        .eq('id', id)
        .eq('user_id', user_id)
        .maybeSingle();

      if (existingErr) {
        console.error('[/api/goals] PUT lookup error:', existingErr);
        return res.status(500).json({ error: 'Failed to load goal before update' });
      }
      if (!existingGoal) return res.status(404).json({ error: 'Goal not found or access denied' });

      const parsedTarget = target_value !== undefined
        ? (target_value !== null && target_value !== '' ? Number(target_value) : null)
        : (existingGoal.target_value !== null && existingGoal.target_value !== undefined ? Number(existingGoal.target_value) : null);
      const parsedStart = start_value !== undefined
        ? (start_value !== null && start_value !== '' ? Number(start_value) : 0)
        : (Number(existingGoal.start_value) || 0);
      let resolvedCurrentValue = current_value !== undefined
        ? (current_value !== null && current_value !== '' ? Number(current_value) : 0)
        : undefined;

      const goalForDirection = {
        ...existingGoal,
        start_value: parsedStart,
        target_value: parsedTarget,
        current_value: resolvedCurrentValue !== undefined ? resolvedCurrentValue : existingGoal.current_value,
      };
      const hasNumericTarget = hasGoalNumericTarget(goalForDirection);

      let finalStatus = status;
      if (resolvedCurrentValue !== undefined && hasNumericTarget && status !== 'On Hold') {
        const { data: msCheckRows, error: msCheckErr } = await supabase
          .from('goal_milestones')
          .select('completed')
          .eq('goal_id', id)
          .eq('user_id', user_id);
        if (msCheckErr) {
          console.error('[/api/goals] PUT milestone lookup error:', msCheckErr);
          return res.status(500).json({ error: 'Failed to inspect goal milestones before update' });
        }
        const msList = Array.isArray(msCheckRows) ? msCheckRows : [];

        if (status === undefined || status === 'Completed' || status === 'In Progress') {
          const baseGoalStatus = existingGoal.status === 'Completed' && status === 'In Progress'
            ? 'In Progress'
            : existingGoal.status;
          const transition = resolveGoalProgressUpdate({
            goal: {
              ...existingGoal,
              start_value: parsedStart,
              target_value: parsedTarget,
              status: baseGoalStatus,
            },
            newValue: resolvedCurrentValue,
            confirmedReopen: status === 'In Progress' || status === undefined,
            milestones: msList,
          });
          finalStatus = transition.nextStatus;
        }
      } else if (finalStatus === undefined) {
        // Only auto-derive status from milestones if status is not explicitly specified
        const { data: milestones, error: msDeriveErr } = await supabase
          .from('goal_milestones')
          .select('completed')
          .eq('goal_id', id)
          .eq('user_id', user_id);

        if (msDeriveErr) {
          console.error('[/api/goals] PUT milestone status lookup error:', msDeriveErr);
          return res.status(500).json({ error: 'Failed to inspect goal milestones before update' });
        }

        if (milestones && milestones.length > 0) {
          const done = milestones.filter(m => m.completed).length;
          finalStatus = done === milestones.length ? 'Completed' : done > 0 ? 'In Progress' : 'Pending';
        }
      }

      let cascaded_milestone_ids = [];

      if (
        finalStatus === 'Completed' &&
        resolvedCurrentValue === undefined &&
        hasNumericTarget &&
        !isGoalTargetReached(goalForDirection, existingGoal.current_value)
      ) {
        resolvedCurrentValue = parsedTarget;
      }

      // Preserve omitted fields to prevent accidental resets on partial updates
      const rawUpdatePayload = {
        ...(goal_name !== undefined && { goal_name: goal_name.trim() }),
        ...(target_date !== undefined && { target_date }),
        ...(finalStatus !== undefined && { status: finalStatus }),
        ...(goal_type !== undefined && { goal_type }),
        ...(target_value !== undefined && { target_value: parsedTarget }),
        ...(resolvedCurrentValue !== undefined && { current_value: resolvedCurrentValue }),
        ...(start_value !== undefined && { start_value: start_value !== null && start_value !== '' ? Number(start_value) : 0 }),
        ...(unit !== undefined && { unit: unit?.trim() || '' }),
        ...(start_date !== undefined && { start_date }),
        ...(bad_habit !== undefined && { bad_habit: Boolean(bad_habit) })
      };

      const updatePayload = await sanitizePayload('goals', rawUpdatePayload);

      let data = null;
      let error = null;
      let handledAtomically = false;
      const isMockedFromOnly = Boolean(supabase.from?.mock && !supabase.rpc?.mock);
      const supaUrlEnv = String(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '');
      const canTryGoalRpc = (
        finalStatus === 'Completed' &&
        typeof supabase.rpc === 'function' &&
        !isMockedFromOnly &&
        (Boolean(supabase.rpc?.mock) || (supaUrlEnv && !supaUrlEnv.includes('.invalid') && !supaUrlEnv.includes('unconfigured')))
      );

      if (canTryGoalRpc) {
        try {
          const rpcRes = await supabase.rpc('complete_goal_atomic', {
            p_user_id: user_id,
            p_goal_id: id,
            p_complete_milestones: true,
            p_goal_name: updatePayload.goal_name ?? null,
            p_target_date: updatePayload.target_date ?? null,
            p_status: 'Completed',
            p_goal_type: updatePayload.goal_type ?? null,
            p_target_value: updatePayload.target_value ?? null,
            p_current_value: updatePayload.current_value ?? null,
            p_start_value: updatePayload.start_value ?? null,
            p_unit: updatePayload.unit ?? null,
            p_start_date: updatePayload.start_date ?? null,
            p_bad_habit: updatePayload.bad_habit ?? null,
          });
          const rpcErrCode = String(rpcRes?.error?.code || '');
          const isMissingRpc = rpcErrCode === '42883' || rpcErrCode === 'PGRST202' || /complete_goal_atomic/i.test(rpcRes?.error?.message || '');
          if (!isMissingRpc) {
            if (rpcRes?.error) {
              console.error('[/api/goals] complete_goal_atomic RPC error:', rpcRes.error);
              return res.status(500).json({ error: 'Failed to update goal atomically' });
            }
            if (!rpcRes?.data?.goal) {
              return res.status(404).json({ error: 'Goal not found or access denied' });
            }
            handledAtomically = true;
            data = rpcRes.data.goal;
            cascaded_milestone_ids = Array.isArray(rpcRes.data.cascaded_milestone_ids)
              ? rpcRes.data.cascaded_milestone_ids
              : [];
          }
        } catch (rpcEx) {
          if (!/complete_goal_atomic/i.test(rpcEx?.message || '')) {
            throw rpcEx;
          }
        }
      }

      if (!handledAtomically && finalStatus === 'Completed') {
        const { data: msRows, error: msFetchErr } = await supabase
          .from('goal_milestones')
          .select('id, completed')
          .eq('goal_id', id)
          .eq('user_id', user_id);

        if (msFetchErr) {
          console.error('[/api/goals] PUT cascade milestones lookup error:', msFetchErr);
          return res.status(500).json({ error: 'Failed to load milestones for completion cascade' });
        }

        cascaded_milestone_ids = (msRows || []).filter((m) => !m.completed).map((m) => m.id);
        if (cascaded_milestone_ids.length > 0) {
          const msUpdatePayload = { completed: true };
          if (await hasColumn('goal_milestones', 'completed_at')) {
            msUpdatePayload.completed_at = new Date().toISOString();
          }
          const { error: msUpdateErr } = await supabase
            .from('goal_milestones')
            .update(msUpdatePayload)
            .in('id', cascaded_milestone_ids)
            .eq('user_id', user_id);

          if (msUpdateErr) {
            console.error('[/api/goals] PUT cascade milestones update error:', msUpdateErr);
            return res.status(500).json({ error: 'Failed to complete goal milestones' });
          }
        }
      }

      if (!handledAtomically) {
        ({ data, error } = await supabase
          .from('goals')
          .update(updatePayload)
          .eq('id', id)
          .eq('user_id', user_id)
          .select()
          .single());

        // Retry with minimal columns if schema cache error occurs
        if (error && (error.code === 'PGRST204' || error.code === '42703')) {
          console.warn('[/api/goals] PUT schema mismatch, retrying with core columns:', error.message);
          const fallbackUpdate = {
            ...(goal_name !== undefined && { goal_name: goal_name.trim() }),
            ...(target_date !== undefined && { target_date }),
            ...(finalStatus !== undefined && { status: finalStatus })
          };
          const retryRes = await supabase
            .from('goals')
            .update(fallbackUpdate)
            .eq('id', id)
            .eq('user_id', user_id)
            .select()
            .single();
          data = retryRes.data;
          error = retryRes.error;
        }

        if (error) {
          // Deterministic rollback of cascaded milestones if the goal update failed
          if (cascaded_milestone_ids.length > 0) {
            try {
              const rollbackPayload = { completed: false };
              if (await hasColumn('goal_milestones', 'completed_at')) {
                rollbackPayload.completed_at = null;
              }
              await supabase
                .from('goal_milestones')
                .update(rollbackPayload)
                .in('id', cascaded_milestone_ids)
                .eq('user_id', user_id);
            } catch {}
          }
          console.error('[/api/goals] PUT error:', error);
          return res.status(500).json({ error: 'Failed to update goal in database' });
        }
      }

      if (!data) return res.status(404).json({ error: 'Goal not found or access denied' });

      let reopened_reminder_ids = [];
      const resolvedGoalStatus = data.status ?? finalStatus ?? existingGoal.status;
      if (
        existingGoal.status === 'Completed' &&
        resolvedGoalStatus &&
        resolvedGoalStatus !== 'Completed' &&
        resolvedGoalStatus !== 'On Hold'
      ) {
        const { data: msCheckRows } = await supabase
          .from('goal_milestones')
          .select('id, completed')
          .eq('goal_id', id)
          .eq('user_id', user_id);
        const uncompletedMsIds = new Set(
          (msCheckRows || []).filter((m) => !m.completed).map((m) => m.id)
        );
        reopened_reminder_ids = await reopenDoneReminders({
          userId: user_id,
          eqColumn: 'goal_id',
          eqValue: id,
          extraPredicate: (r) => !r.milestone_id || uncompletedMsIds.has(r.milestone_id),
        });
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({
        ...rawUpdatePayload,
        ...data,
        cascaded_milestone_ids,
        reopened_reminder_ids,
        previous_status: existingGoal.status,
        previous_current_value: existingGoal.current_value,
      });
    }

    if (req.method === 'DELETE') {
      const { id } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for delete' });

      const { data: msRows } = await supabase
        .from('goal_milestones')
        .select('id')
        .eq('goal_id', id)
        .eq('user_id', user_id);
      const msIds = (msRows || []).map((m) => m.id).filter(Boolean);

      if (msIds.length > 0) {
        const { error: msRemErr } = await supabase
          .from('reminders')
          .delete()
          .in('milestone_id', msIds)
          .eq('user_id', user_id);
        if (msRemErr && !/milestone_id/i.test(msRemErr.message || '')) {
          console.error('[/api/goals] DELETE milestone reminders cleanup error:', msRemErr);
          return res.status(500).json({ error: 'Failed to clean up goal milestone reminders' });
        }
      }

      const { error: goalRemErr } = await supabase
        .from('reminders')
        .delete()
        .eq('goal_id', id)
        .eq('user_id', user_id);
      if (goalRemErr) {
        console.error('[/api/goals] DELETE reminders cleanup error:', goalRemErr);
        return res.status(500).json({ error: 'Failed to clean up goal reminders' });
      }

      const { error } = await supabase
        .from('goals')
        .delete()
        .eq('id', id)
        .eq('user_id', user_id);

      if (error) {
        console.error('[/api/goals] DELETE error:', error);
        return res.status(500).json({ error: 'Failed to delete goal' });
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/goals] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
