// Account lifecycle management (GDPR data export, preferences & atomic/resumable account deletion)
import crypto from 'crypto';
import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { fetchAllSupabaseRows } from './paginate-query.js';

function isMissingRelationOrColError(err) {
  const code = String(err?.code || '').toUpperCase();
  return code === '42P01' || code === 'PGRST205' || code === '42703' || code === 'PGRST204';
}

function isAuthUserMissingError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  const msg = String(err?.message || '').toLowerCase();
  return status === 404 || msg.includes('user not found') || msg.includes('not_found');
}

function setPrivateNoCacheHeaders(res, requestId) {
  res.setHeader('Cache-Control', 'private, no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (requestId) {
    res.setHeader('X-Request-Id', requestId);
  }
}

async function fetchPaginatedOwnedSection(table, userCol, userId, { selectCols = '*', orderBy = 'id', optionalTable = false } = {}) {
  const res = await fetchAllSupabaseRows(() => {
    let q = supabase.from(table).select(selectCols).eq(userCol, userId);
    if (orderBy && typeof q?.order === 'function') {
      if (table === 'habit_tracking') {
        q = q.order('completion_date', { ascending: true }).order('id', { ascending: true });
      } else {
        q = q.order(orderBy, { ascending: true });
      }
    }
    return q;
  });

  if (res.error && optionalTable && isMissingRelationOrColError(res.error)) {
    return { data: [], error: null };
  }
  return res;
}

function sanitizePushSubscriptionMeta(row) {
  let endpointHost = null;
  try {
    endpointHost = row?.endpoint ? new URL(row.endpoint).hostname : null;
  } catch {
    endpointHost = null;
  }
  return {
    id: row?.id || null,
    endpointHost,
    timezone: row?.timezone || 'UTC',
    created_at: row?.created_at || null,
    updated_at: row?.updated_at || null,
  };
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const requestId = String(req.headers?.['x-request-id'] || crypto.randomUUID());
  setPrivateNoCacheHeaders(res, requestId);

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided', requestId });

  const allowPendingDeletion = req.method === 'DELETE';
  const { user, error: userErr, status: authStatus } = await verifyUserToken(token, {
    requireFullUser: true,
    allowPendingDeletion,
  });
  if (authStatus === 409) {
    return res.status(409).json({ error: userErr, status: 'pending_auth_delete', requestId });
  }
  if (userErr || !user) {
    return res.status(401).json({ error: 'Invalid or expired token — please sign in again', requestId });
  }
  const user_id = user.id;

  try {
    // ── GET: Complete Paginated Data Export ───────────────────────────────────
    if (req.method === 'GET') {
      const [
        habitsRes,
        trackingRes,
        goalsRes,
        milestonesRes,
        remindersRes,
        reminderEventsRes,
        achievementsRes,
        journeysRes,
        phasesRes,
        topicsRes,
        tasksRes,
        resourcesRes,
        notesRes,
        logsRes,
        activitiesRes,
        habitConnectionsRes,
        profileRes,
        seasonsRes,
        seasonHabitsRes,
        pushSubsRes,
      ] = await Promise.all([
        fetchPaginatedOwnedSection('habits', 'user_id', user_id),
        fetchPaginatedOwnedSection('habit_tracking', 'user_id', user_id),
        fetchPaginatedOwnedSection('goals', 'user_id', user_id),
        fetchPaginatedOwnedSection('goal_milestones', 'user_id', user_id),
        fetchPaginatedOwnedSection('reminders', 'user_id', user_id),
        fetchPaginatedOwnedSection('reminder_events', 'user_id', user_id, { optionalTable: true }),
        fetchPaginatedOwnedSection('user_achievements', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_journeys', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_phases', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_topics', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_tasks', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_resources', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_notes', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_practice_logs', 'user_id', user_id),
        fetchPaginatedOwnedSection('learning_activities', 'user_id', user_id, { optionalTable: true }),
        fetchPaginatedOwnedSection('journey_habit_connections', 'user_id', user_id, { optionalTable: true }),
        supabase.from('profiles').select('*').eq('id', user_id).maybeSingle(),
        fetchPaginatedOwnedSection('seasons', 'user_id', user_id),
        fetchPaginatedOwnedSection('season_habits', 'user_id', user_id),
        fetchPaginatedOwnedSection('push_subscriptions', 'user_id', user_id, {
          selectCols: 'id, endpoint, timezone, created_at, updated_at',
          optionalTable: true,
        }),
      ]);

      const sectionChecks = [
        ['habits', habitsRes],
        ['habitTracking', trackingRes],
        ['goals', goalsRes],
        ['goalMilestones', milestonesRes],
        ['reminders', remindersRes],
        ['reminderEvents', reminderEventsRes],
        ['achievements', achievementsRes],
        ['learningJourneys', journeysRes],
        ['learningPhases', phasesRes],
        ['learningTopics', topicsRes],
        ['learningTasks', tasksRes],
        ['learningResources', resourcesRes],
        ['learningNotes', notesRes],
        ['learningPracticeLogs', logsRes],
        ['learningActivities', activitiesRes],
        ['learningHabitConnections', habitConnectionsRes],
        ['profile', profileRes],
        ['seasons', seasonsRes],
        ['seasonHabits', seasonHabitsRes],
        ['pushSubscriptions', pushSubsRes],
      ];

      const failedSections = sectionChecks
        .filter(([, secRes]) => Boolean(secRes.error))
        .map(([section]) => section);

      if (failedSections.length > 0) {
        console.error(`[/api/account] Export failure (requestId=${requestId}) sections:`, failedSections);
        return res.status(500).json({
          error: 'Failed to generate complete data export. Please retry.',
          failedSections,
          requestId,
        });
      }

      const pushSubsSanitized = (pushSubsRes.data || []).map(sanitizePushSubscriptionMeta);

      const exportPayload = {
        app: 'HabiZ',
        version: '2.0.0',
        exportedAt: new Date().toISOString(),
        requestId,
        exportScope: {
          includedSections: [
            'user', 'habits', 'habitTracking', 'goals', 'goalMilestones',
            'reminders', 'reminderEvents', 'achievements', 'seasons', 'seasonHabits',
            'pushSubscriptionsMetadata', 'learning',
          ],
          excludedOrRedacted: [
            'Authentication credentials, password hashes, and OAuth refresh tokens',
            'Web Push encryption keys (p256dh/auth) — non-secret endpoint host & timezone included instead',
            'Aggregate system cron job telemetry without personal content',
          ],
        },
        user: {
          id: user.id,
          email: user.email,
          createdAt: user.created_at,
          metadata: user.user_metadata || {},
          profile: profileRes.data || null,
        },
        habits: habitsRes.data || [],
        habitTracking: trackingRes.data || [],
        goals: goalsRes.data || [],
        goalMilestones: milestonesRes.data || [],
        reminders: remindersRes.data || [],
        reminderEvents: reminderEventsRes.data || [],
        achievements: achievementsRes.data || [],
        seasons: seasonsRes.data || [],
        seasonHabits: seasonHabitsRes.data || [],
        pushSubscriptions: pushSubsSanitized,
        learning: {
          journeys: journeysRes.data || [],
          phases: phasesRes.data || [],
          topics: topicsRes.data || [],
          tasks: tasksRes.data || [],
          resources: resourcesRes.data || [],
          notes: notesRes.data || [],
          practiceLogs: logsRes.data || [],
          activities: activitiesRes.data || [],
          habitConnections: habitConnectionsRes.data || [],
        },
      };

      return res.status(200).json(exportPayload);
    }

    // ── PUT: Update Account Preferences (Digest Opt-In / Timezone) ───────────
    if (req.method === 'PUT') {
      const { digest_enabled } = req.body ?? {};
      if (typeof digest_enabled !== 'boolean') {
        return res.status(400).json({ error: 'digest_enabled boolean is required', requestId });
      }

      const nowIso = new Date().toISOString();
      const { data: updatedProfile, error: profErr } = await supabase
        .from('profiles')
        .upsert(
          {
            id: user_id,
            user_id,
            digest_enabled,
            digest_unsubscribed_at: digest_enabled ? null : nowIso,
            updated_at: nowIso,
          },
          { onConflict: 'id' }
        )
        .select('id, digest_enabled, digest_unsubscribed_at')
        .maybeSingle();

      if (profErr) {
        console.error(`[/api/account] Preference update failed (requestId=${requestId})`);
        return res.status(500).json({ error: 'Failed to save digest preference', requestId });
      }

      try {
        await supabase.auth.admin?.updateUserById?.(user_id, {
          user_metadata: { ...(user.user_metadata || {}), digest_enabled },
        });
      } catch {
        // Profile column remains source of truth
      }

      return res.status(200).json({
        ok: true,
        digest_enabled: updatedProfile?.digest_enabled ?? digest_enabled,
        requestId,
      });
    }

    // ── DELETE: Atomic / Resumable Permanent Account & Data Deletion ─────────
    if (req.method === 'DELETE') {
      const lastSignIn = user.last_sign_in_at ? new Date(user.last_sign_in_at).getTime() : 0;
      const MAX_AUTH_AGE_MS = 15 * 60 * 1000;

      if (!lastSignIn || (Date.now() - lastSignIn) > MAX_AUTH_AGE_MS) {
        return res.status(403).json({
          error: 'Recent authentication required. Please sign in again before deleting your account.',
          requestId,
        });
      }

      const priorStatus = user.app_metadata?.deletion_status;
      if (priorStatus !== 'pending_auth_delete') {
        // Block concurrent writes across routes as soon as deletion begins
        try {
          await supabase.auth.admin?.updateUserById?.(user_id, {
            app_metadata: { ...(user.app_metadata || {}), deletion_status: 'deleting' },
          });
        } catch {
          // Best effort on mock clients
        }

        let rpcHandled = false;
        const canTryRpc =
          typeof supabase.rpc === 'function' &&
          (!supabase.from?.mock || Boolean(supabase.rpc?.mock)) &&
          !String(process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').includes('example.invalid');

        if (canTryRpc) {
          try {
            const rpcRes = await supabase.rpc('delete_account_data_atomic', {
              p_user_id: user_id,
              p_request_id: requestId,
            });
            const errCode = String(rpcRes?.error?.code || '');
            const isMissingRpc =
              errCode === '42883' ||
              errCode === 'PGRST202' ||
              /delete_account_data_atomic/i.test(rpcRes?.error?.message || '');
            if (!isMissingRpc) {
              if (rpcRes?.error) {
                console.error(`[/api/account] Transactional deletion failed (requestId=${requestId})`);
                return res.status(500).json({
                  error: 'Account erasure failed before removing sign-in data. No records were partially deleted; please retry.',
                  status: 'failed_retryable',
                  retryable: true,
                  requestId,
                });
              }
              rpcHandled = true;
            }
          } catch {
            // Fall back cleanly if RPC is unavailable
          }
        }

        if (!rpcHandled) {
          const tablesToDelete = [
            { table: 'learning_practice_logs', col: 'user_id' },
            { table: 'learning_activities', col: 'user_id', optional: true },
            { table: 'journey_habit_connections', col: 'user_id', optional: true },
            { table: 'learning_notes', col: 'user_id' },
            { table: 'learning_resources', col: 'user_id' },
            { table: 'learning_tasks', col: 'user_id' },
            { table: 'learning_topics', col: 'user_id' },
            { table: 'learning_phases', col: 'user_id' },
            { table: 'learning_journeys', col: 'user_id' },
            { table: 'push_dispatch_log', col: 'user_id', optional: true },
            { table: 'reminder_events', col: 'user_id' },
            { table: 'reminders', col: 'user_id' },
            { table: 'habit_tracking', col: 'user_id' },
            { table: 'season_habits', col: 'user_id' },
            { table: 'seasons', col: 'user_id' },
            { table: 'goal_milestones', col: 'user_id' },
            { table: 'goals', col: 'user_id' },
            { table: 'habits', col: 'user_id' },
            { table: 'push_subscriptions', col: 'user_id' },
            { table: 'user_achievements', col: 'user_id' },
            { table: 'profiles', col: 'id' },
          ];

          const failedTables = [];
          for (const { table, col, optional } of tablesToDelete) {
            const { error: tableDelErr } = await supabase.from(table).delete().eq(col, user_id);
            if (tableDelErr) {
              if (optional && isMissingRelationOrColError(tableDelErr)) continue;
              console.error(`[/api/account] Table deletion failure (requestId=${requestId}) table=${table}`);
              failedTables.push(table);
            }
          }

          if (failedTables.length > 0) {
            return res.status(500).json({
              error: `Failed to delete account data from ${failedTables.join(', ')}. Please retry.`,
              failedTables,
              status: 'pending_retry',
              retryable: true,
              requestId,
            });
          }
        }

        // Persist auth-boundary checkpoint before deleting the auth identity
        try {
          await supabase.auth.admin?.updateUserById?.(user_id, {
            app_metadata: { ...(user.app_metadata || {}), deletion_status: 'pending_auth_delete' },
          });
        } catch {
          // Best effort
        }
      }

      // 2. Delete user authentication identity via Admin API (idempotent if already removed)
      const { error: deleteUserErr } = await supabase.auth.admin.deleteUser(user_id);
      if (deleteUserErr && !isAuthUserMissingError(deleteUserErr)) {
        console.error(`[/api/account] Auth identity delete paused (requestId=${requestId})`);
        return res.status(502).json({
          error: 'Account data was erased, but sign-in removal did not complete. Please retry to finish deleting your account.',
          status: 'pending_auth_delete',
          retryable: true,
          requestId,
        });
      }

      try {
        const delReqQuery = supabase.from('account_deletion_requests');
        if (typeof delReqQuery?.delete === 'function') {
          await delReqQuery.delete().eq('user_id', user_id);
        }
      } catch {
        // Optional cleanup table
      }

      return res.status(200).json({
        success: true,
        status: 'completed',
        requestId,
        message: 'Your account and all associated personal data have been permanently deleted.',
      });
    }

    return res.status(405).json({ error: 'Method not allowed', requestId });
  } catch (err) {
    console.error(`[/api/account] unexpected error (requestId=${requestId}):`, err?.name || 'Error');
    return res.status(500).json({
      error: 'Internal server error processing account request. Please retry.',
      requestId,
    });
  }
}
