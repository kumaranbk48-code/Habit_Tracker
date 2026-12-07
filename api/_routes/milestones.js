import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { reopenDoneReminders } from './reminder-status-helper.js';

// Recomputes a goal's status and % from its milestones. When milestones exist,
// % and status strictly follow ticked / total milestones; a zero-milestone goal
// keeps its manual status.
async function recomputeGoalStatus(goal_id, user_id) {
  const { data: milestones, error: fetchErr } = await supabase
    .from('goal_milestones')
    .select('completed')
    .eq('goal_id', goal_id)
    .eq('user_id', user_id);

  if (fetchErr) throw fetchErr;

  if (!milestones || milestones.length === 0) {
    const { data: goal } = await supabase
      .from('goals')
      .select('status')
      .eq('id', goal_id)
      .eq('user_id', user_id)
      .maybeSingle();
    const fallbackStatus = goal?.status || 'Pending';
    return {
      goal_status: fallbackStatus,
      goal_pct: fallbackStatus === 'Completed' ? 100 : fallbackStatus === 'In Progress' ? 50 : 0,
      milestones_done: 0,
      milestones_total: 0,
    };
  }

  const total = milestones.length;
  const done = milestones.filter(m => m.completed).length;
  const status = done === total ? 'Completed' : done > 0 ? 'In Progress' : 'Pending';
  const pct = Math.round((done / total) * 100);

  const { error: updateErr } = await supabase
    .from('goals')
    .update({ status })
    .eq('id', goal_id)
    .eq('user_id', user_id);

  if (updateErr) throw updateErr;

  return {
    goal_status: status,
    goal_pct: pct,
    milestones_done: done,
    milestones_total: total,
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
      const { goal_id, title } = req.body ?? {};
      if (!goal_id) return res.status(400).json({ error: 'goal_id is required' });
      if (!title?.trim() || title.trim().length > 200) {
        return res.status(400).json({ error: 'title must be between 1 and 200 characters' });
      }

      // Verify the goal belongs to this user before attaching a milestone
      const { data: goal } = await supabase
        .from('goals').select('id').eq('id', goal_id).eq('user_id', user_id).maybeSingle();
      if (!goal) return res.status(404).json({ error: 'Goal not found or access denied' });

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

      const goalSummary = await recomputeGoalStatus(goal_id, user_id);
      let reopened_reminder_ids = [];
      if (goalSummary.goal_status !== 'Completed') {
        reopened_reminder_ids = await reopenDoneReminders({
          userId: user_id,
          eqColumn: 'goal_id',
          eqValue: goal_id,
          extraPredicate: (r) => !r.milestone_id,
        });
      }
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

      const { data, error } = await supabase
        .from('goal_milestones')
        .update(updateFields)
        .eq('id', id)
        .eq('user_id', user_id)
        .select()
        .single();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Milestone not found or access denied' });

      const goalSummary = await recomputeGoalStatus(data.goal_id, user_id);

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

      return res.status(200).json({ ...data, ...goalSummary, reopened_reminder_ids });
    }

    if (req.method === 'DELETE') {
      const { id } = req.body ?? {};
      if (!id) return res.status(400).json({ error: 'id is required for delete' });

      const { data: existing } = await supabase
        .from('goal_milestones').select('goal_id').eq('id', id).eq('user_id', user_id).maybeSingle();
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
      return res.status(200).json({ ok: true, ...goalSummary });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/milestones] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
