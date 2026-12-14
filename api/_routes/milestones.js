import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { reopenDoneReminders } from './reminder-status-helper.js';
import { computeGoalProgress } from '../../src/lib/completionProgress.js';

// Recomputes a goal's status and % from its milestones AND numeric target (when set).
// A goal with both numeric target and milestones completes only when both are satisfied.
async function recomputeGoalStatus(goal_id, user_id, options = {}) {
  const [{ data: goal }, { data: milestones, error: fetchErr }] = await Promise.all([
    supabase
      .from('goals')
      .select('id, status, start_value, current_value, target_value')
      .eq('id', goal_id)
      .eq('user_id', user_id)
      .maybeSingle(),
    supabase
      .from('goal_milestones')
      .select('completed')
      .eq('goal_id', goal_id)
      .eq('user_id', user_id),
  ]);

  if (fetchErr) throw fetchErr;

  if (!milestones || milestones.length === 0) {
    const progress = computeGoalProgress(goal, []);
    const fallbackStatus = progress.status || 'Pending';
    return {
      goal_status: fallbackStatus,
      goal_pct: progress.pct,
      numeric_pct: progress.numericPct,
      milestones_done: 0,
      milestones_total: 0,
    };
  }

  const progress = computeGoalProgress(goal, milestones);
  const status = options?.preserveInProgress && progress.status === 'Pending'
    ? 'In Progress'
    : progress.status;

  const { error: updateErr } = await supabase
    .from('goals')
    .update({ status })
    .eq('id', goal_id)
    .eq('user_id', user_id);

  if (updateErr) throw updateErr;

  return {
    goal_status: status,
    goal_pct: progress.pct,
    numeric_pct: progress.numericPct,
    milestones_done: progress.done,
    milestones_total: progress.total,
  };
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
      const { goal_id } = req.query;
      let query = supabase.from('goal_milestones').select('*').eq('user_id', user_id);
      if (goal_id) query = query.eq('goal_id', goal_id);
      const { data, error } = await query.order('order_index', { ascending: true });
      if (error) throw error;
      return res.status(200).json(data ?? []);
    }

    if (req.method === 'POST') {
      const { goal_id, title, reopen_confirmed } = req.body ?? {};
      if (!goal_id) return res.status(400).json({ error: 'goal_id is required' });
      if (!title?.trim() || title.trim().length > 200) {
        return res.status(400).json({ error: 'title must be between 1 and 200 characters' });
      }

      // Verify the goal belongs to this user before attaching a milestone
      const { data: goal, error: goalLookupErr } = await supabase
        .from('goals').select('id, status').eq('id', goal_id).eq('user_id', user_id).maybeSingle();
      if (goalLookupErr) throw goalLookupErr;
      if (!goal) return res.status(404).json({ error: 'Goal not found or access denied' });

      const wasCompletedGoal = goal.status === 'Completed';
      if (wasCompletedGoal && !reopen_confirmed) {
        return res.status(409).json({
          error: 'Adding a milestone to a completed goal requires confirmation to reopen it.',
          requires_confirm: true,
        });
      }

      const { data: existing } = await supabase
        .from('goal_milestones').select('order_index')
        .eq('goal_id', goal_id).eq('user_id', user_id)
        .order('order_index', { ascending: false }).limit(1);
      const nextOrder = (existing?.[0]?.order_index ?? -1) + 1;

      const { data, error } = await supabase
        .from('goal_milestones')
        .insert({ user_id, goal_id, title: title.trim(), order_index: nextOrder })
        .select()
        .single();
      if (error) throw error;

      let goalSummary;
      try {
        goalSummary = await recomputeGoalStatus(goal_id, user_id, {
          preserveInProgress: wasCompletedGoal,
        });
      } catch (recomputeErr) {
        try {
          await supabase.from('goal_milestones').delete().eq('id', data.id).eq('user_id', user_id);
        } catch {}
        throw recomputeErr;
      }
      let reopened_reminder_ids = [];
      if (goalSummary.goal_status !== 'Completed') {
        reopened_reminder_ids = await reopenDoneReminders({
          userId: user_id,
          eqColumn: 'goal_id',
          eqValue: goal_id,
          extraPredicate: (r) => !r.milestone_id,
        });
      }
      invalidateDashboardCache(user_id);
      return res.status(201).json({ ...data, ...goalSummary, reopened_reminder_ids });
    }

    if (req.method === 'PUT') {
      const { id, title, completed } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for update' });

      const updateFields = {};
      if (typeof title === 'string') {
        if (!title.trim() || title.trim().length > 200) {
          return res.status(400).json({ error: 'title must be between 1 and 200 characters' });
        }
        updateFields.title = title.trim();
      }
      if (typeof completed === 'boolean') updateFields.completed = completed;
      if (Object.keys(updateFields).length === 0) {
        return res.status(400).json({ error: 'Nothing to update — provide title and/or completed' });
      }

      const priorQuery = supabase.from('goal_milestones').select('id, goal_id, title, completed');
      const priorRes = (typeof priorQuery?.eq === 'function' && typeof priorQuery?.maybeSingle === 'function')
        ? await priorQuery.eq('id', id).eq('user_id', user_id).maybeSingle()
        : null;
      if (priorRes?.error) throw priorRes.error;
      if (priorRes && !priorRes.data) {
        return res.status(404).json({ error: 'Milestone not found or access denied' });
      }

      const { data, error } = await supabase
        .from('goal_milestones')
        .update(updateFields)
        .eq('id', id)
        .eq('user_id', user_id)
        .select()
        .single();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Milestone not found or access denied' });

      let goalSummary;
      try {
        goalSummary = await recomputeGoalStatus(data.goal_id, user_id);
      } catch (recomputeErr) {
        if (priorRes?.data) {
          try {
            await supabase
              .from('goal_milestones')
              .update({ title: priorRes.data.title, completed: priorRes.data.completed })
              .eq('id', id)
              .eq('user_id', user_id);
          } catch {}
        }
        throw recomputeErr;
      }

      let reopened_reminder_ids = [];
      if (completed === false) {
        const msReopened = await reopenDoneReminders({
          userId: user_id,
          eqColumn: 'milestone_id',
          eqValue: id,
        });
        const goalReopened = goalSummary.goal_status !== 'Completed'
          ? await reopenDoneReminders({
              userId: user_id,
              eqColumn: 'goal_id',
              eqValue: data.goal_id,
              extraPredicate: (r) => !r.milestone_id,
            })
          : [];
        reopened_reminder_ids = [...new Set([...msReopened, ...goalReopened])];
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({ ...data, ...goalSummary, reopened_reminder_ids });
    }

    if (req.method === 'DELETE') {
      const { id } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for delete' });

      const { data: existing, error: existingErr } = await supabase
        .from('goal_milestones').select('goal_id').eq('id', id).eq('user_id', user_id).maybeSingle();
      if (existingErr) throw existingErr;
      if (!existing) return res.status(404).json({ error: 'Milestone not found or access denied' });

      const { error: remDelErr } = await supabase
        .from('reminders')
        .delete()
        .eq('milestone_id', id)
        .eq('user_id', user_id);
      if (remDelErr && !/milestone_id.*does not exist|column.*milestone_id/i.test(remDelErr.message || '')) {
        throw remDelErr;
      }

      const { error } = await supabase.from('goal_milestones').delete().eq('id', id).eq('user_id', user_id);
      if (error) throw error;

      const goalSummary = await recomputeGoalStatus(existing.goal_id, user_id);
      invalidateDashboardCache(user_id);
      return res.status(200).json({ ok: true, ...goalSummary });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/milestones] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
