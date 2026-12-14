import crypto from 'crypto';
import webPush from 'web-push';
import supabase from './db-client.js';
import { applyCors } from './cors.js';
import { recordJobRun } from './job-runs.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { getDateInTimeZone, addDaysInTimeZone, isValidTimeZone } from './date-utils.js';
import { getEffectiveDaysBeforeDeadline } from '../../src/lib/goalReminderUtils.js';
import { isSafePushEgressEndpoint } from '../../src/lib/safeUrl.js';

const REMINDER_PAGE_SIZE = 500;
const USER_SUB_CHUNK_SIZE = 100;
const DEFAULT_CATCHUP_MINUTES = 15;
const MAX_CATCHUP_MINUTES = 60;

function safeCompare(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

if (process.env.VAPID_EMAIL && process.env.VITE_VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  try {
    webPush.setVapidDetails(
      process.env.VAPID_EMAIL,
      process.env.VITE_VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
  } catch (err) {
    console.warn('[Push] VAPID initialization warning:', err.message);
  }
}

function getCatchupWindowMinutes() {
  const parsed = Number(process.env.PUSH_CATCHUP_MINUTES);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.min(Math.floor(parsed), MAX_CATCHUP_MINUTES);
  }
  return DEFAULT_CATCHUP_MINUTES;
}

function parseClockMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const match = hhmm.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  return {
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    totalMinutes: hh * 60 + mm,
  };
}

function getUserNowContext(now, rawTz) {
  const userTz = isValidTimeZone(rawTz) ? rawTz : 'UTC';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: userTz,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const weekday = parts.find((p) => p.type === 'weekday')?.value || 'Sun';
    const hour = (parts.find((p) => p.type === 'hour')?.value || '00').replace('24', '00').padStart(2, '0');
    const minute = (parts.find((p) => p.type === 'minute')?.value || '00').padStart(2, '0');
    return {
      userTz,
      todayYMD: getDateInTimeZone(now, userTz),
      currentTime: `${hour}:${minute}`,
      nowMinutes: Number(hour) * 60 + Number(minute),
      dayName: weekday.slice(0, 3),
    };
  } catch {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hh = String(now.getUTCHours()).padStart(2, '0');
    const mm = String(now.getUTCMinutes()).padStart(2, '0');
    return {
      userTz: 'UTC',
      todayYMD: getDateInTimeZone(now, 'UTC'),
      currentTime: `${hh}:${mm}`,
      nowMinutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
      dayName: dayNames[now.getUTCDay()],
    };
  }
}

function getWeekdayShortInZone(ymd, timeZone) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1, 12, 0, 0));
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  try {
    const s = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(dt);
    return s.slice(0, 3);
  } catch {
    return dayNames[dt.getUTCDay()];
  }
}

function doesReminderMatchDay(reminder, fireDateYMD, userTz) {
  const isDeadlineMode = reminder.reminder_mode === 'deadline_proximity';
  if (isDeadlineMode) {
    if (reminder.remind_on_date) {
      return String(reminder.remind_on_date).trim() === fireDateYMD;
    }
    const targetDateStr =
      reminder.goals?.target_date ||
      reminder.learning_topics?.target_date ||
      reminder.learning_journeys?.target_date;
    if (!targetDateStr) return false;
    const days = getEffectiveDaysBeforeDeadline(reminder);
    const checkYMD = addDaysInTimeZone(fireDateYMD, days, userTz);
    return targetDateStr === checkYMD;
  }

  if (Array.isArray(reminder.days_of_week) && reminder.days_of_week.length > 0) {
    const dayName = getWeekdayShortInZone(fireDateYMD, userTz).toLowerCase();
    const normDays = reminder.days_of_week.map((d) => String(d).trim().toLowerCase());
    const isEvery = normDays.some((d) => d === 'everyday' || d === 'daily' || d === 'all');
    return isEvery || normDays.some((d) => d.startsWith(dayName));
  }

  return true;
}

function findDueOccurrence(reminder, userNow, catchupMinutes) {
  const alertsList = Array.isArray(reminder.alerts) && reminder.alerts.length > 0
    ? reminder.alerts
    : [reminder.reminder_time];

  const parsedAlerts = alertsList
    .map((raw) => parseClockMinutes(typeof raw === 'string' ? raw.slice(0, 5) : ''))
    .filter(Boolean)
    .sort((a, b) => b.totalMinutes - a.totalMinutes);

  if (parsedAlerts.length === 0) return null;

  // Check today's scheduled occurrences within [0, catchupMinutes]
  if (doesReminderMatchDay(reminder, userNow.todayYMD, userNow.userTz)) {
    for (const slot of parsedAlerts) {
      const lag = userNow.nowMinutes - slot.totalMinutes;
      if (lag >= 0 && lag <= catchupMinutes) {
        return { fireDate: userNow.todayYMD, fireMinute: slot.hhmm, lagMinutes: lag };
      }
    }
  }

  // Check late-night yesterday occurrences across midnight boundary
  if (userNow.nowMinutes < catchupMinutes) {
    const prevYMD = addDaysInTimeZone(userNow.todayYMD, -1, userNow.userTz);
    if (doesReminderMatchDay(reminder, prevYMD, userNow.userTz)) {
      for (const slot of parsedAlerts) {
        const lag = (userNow.nowMinutes + 1440) - slot.totalMinutes;
        if (lag >= 0 && lag <= catchupMinutes) {
          return { fireDate: prevYMD, fireMinute: slot.hhmm, lagMinutes: lag };
        }
      }
    }
  }

  return null;
}

function buildOccurrenceKey(reminderId, fireDate, fireMinute, sub) {
  const subKey = sub?.id
    ? String(sub.id)
    : crypto.createHash('sha256').update(String(sub?.endpoint || '')).digest('hex').slice(0, 16);
  return `${reminderId}:${fireDate}:${fireMinute}:${subKey}`;
}

export function isPushReminderTargetCompleted(reminder) {
  const type = reminder?.target_type || 'habit';
  if (type === 'goal') {
    if (reminder.milestone_id && reminder.goal_milestones?.completed === true) return true;
    if (reminder.goals?.status === 'Completed') return true;
  } else if (type === 'learning_topic') {
    if (reminder.learning_topics?.status === 'Completed') return true;
    if (reminder.learning_journeys?.status === 'Completed') return true;
  } else if (type === 'learning_journey') {
    if (reminder.topic_id && reminder.learning_topics?.status === 'Completed') return true;
    if (reminder.learning_journeys?.status === 'Completed') return true;
  }
  return false;
}

export function isPushReminderHabitPaused(reminder) {
  if (!reminder) return false;
  const type = String(reminder.target_type || 'habit').toLowerCase();
  const targetsHabit = type === 'habit' || Boolean(reminder.habit_id);
  if (!targetsHabit) return false;
  if (reminder.habits?.archived_at) return true;
  return String(reminder.habits?.status || '').toLowerCase() === 'paused';
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const cronSecret = process.env.CRON_SECRET;
  const providedSecret = req.headers['x-cron-secret'];

  if (!cronSecret || !safeCompare(providedSecret, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized — invalid or missing cron secret' });
  }

  const startedAt = new Date().toISOString();
  const isDryRun = req.query?.dryRun === '1' || req.headers?.['x-dry-run'] === '1';

  try {
    const now = new Date();
    const catchupMinutes = getCatchupWindowMinutes();

    const buildReminderQuery = (withExtended = true) => () =>
      supabase
        .from('reminders')
        .select(withExtended
          ? `
            *,
            habits(id, habit_name, status, archived_at),
            goals(id, goal_name, target_date, status),
            goal_milestones:milestone_id(id, title, completed, goal_id),
            learning_journeys:journey_id(id, title, target_date, status),
            learning_topics:topic_id(id, title, target_date, status)
          `
          : `
            *,
            habits(id, habit_name, status),
            goals(id, goal_name, target_date, status),
            learning_journeys:journey_id(id, title, target_date, status),
            learning_topics:topic_id(id, title, target_date, status)
          `
        )
        .eq('notification_status', 'Active')
        .order('id', { ascending: true });

    let { data: reminders, error: remErr } = await fetchAllSupabaseRows(
      buildReminderQuery(true),
      REMINDER_PAGE_SIZE
    );

    if (remErr && (remErr.code === 'PGRST204' || remErr.code === '42703' || remErr.code === 'PGRST200')) {
      const fallback = await fetchAllSupabaseRows(buildReminderQuery(false), REMINDER_PAGE_SIZE);
      reminders = fallback.data;
      remErr = fallback.error;
    }

    if (remErr) {
      console.error('[/api/push-send] reminders error');
      await recordJobRun({ jobName: 'push-send', status: 'error', startedAt, finishedAt: new Date().toISOString(), errorSummary: 'RemindersFetchFailed' });
      return res.status(500).json({ error: 'Failed to retrieve active reminders' });
    }
    if (!reminders?.length) {
      await recordJobRun({ jobName: 'push-send', status: isDryRun ? 'dry_run' : 'success', startedAt, finishedAt: new Date().toISOString() });
      return res.status(200).json({ sent: 0, skippedDuplicates: 0, failed: 0, staleCleaned: 0, message: 'No active reminders found' });
    }

    const activeUserIds = [...new Set(reminders.map((r) => r.user_id).filter(Boolean))];
    const subs = [];
    const goalsWithMilestones = new Set();
    const completedHabitDateKeys = new Set();
    const dispatchedKeySet = new Set();

    const utcTodayYMD = getDateInTimeZone(now, 'UTC');
    const candidateDates = [
      addDaysInTimeZone(utcTodayYMD, -2, 'UTC'),
      addDaysInTimeZone(utcTodayYMD, -1, 'UTC'),
      utcTodayYMD,
      addDaysInTimeZone(utcTodayYMD, 1, 'UTC'),
    ];

    for (let i = 0; i < activeUserIds.length; i += USER_SUB_CHUNK_SIZE) {
      const userIdChunk = activeUserIds.slice(i, i + USER_SUB_CHUNK_SIZE);
      const { data: chunkSubs, error: subErr } = await supabase
        .from('push_subscriptions')
        .select('*')
        .in('user_id', userIdChunk);

      if (subErr) {
        console.error('[/api/push-send] push_subscriptions error');
        await recordJobRun({ jobName: 'push-send', status: 'error', startedAt, finishedAt: new Date().toISOString(), errorSummary: 'SubscriptionsFetchFailed' });
        return res.status(500).json({ error: 'Failed to retrieve push subscriptions' });
      }
      if (chunkSubs?.length) subs.push(...chunkSubs);

      try {
        const { data: msChunk } = await supabase
          .from('goal_milestones')
          .select('goal_id')
          .in('user_id', userIdChunk);
        if (Array.isArray(msChunk)) {
          for (const m of msChunk) {
            if (m?.goal_id) goalsWithMilestones.add(m.goal_id);
          }
        }
      } catch {}

      try {
        const { data: trackingChunk } = await supabase
          .from('habit_tracking')
          .select('user_id, habit_id, completion_date')
          .eq('status', true)
          .in('user_id', userIdChunk)
          .in('completion_date', candidateDates);
        if (Array.isArray(trackingChunk)) {
          for (const row of trackingChunk) {
            if (row?.user_id && row?.habit_id && row?.completion_date) {
              completedHabitDateKeys.add(`${row.user_id}:${row.habit_id}:${row.completion_date}`);
            }
          }
        }
      } catch {}

      try {
        const dispatchQ = supabase
          .from('push_dispatch_log')
          .select('occurrence_key, status')
          .in('user_id', userIdChunk)
          .in('fire_date', candidateDates);
        const { data: dispatchChunk } = await dispatchQ;
        if (Array.isArray(dispatchChunk)) {
          for (const d of dispatchChunk) {
            if (d?.occurrence_key && d.status === 'sent') {
              dispatchedKeySet.add(d.occurrence_key);
            }
          }
        }
      } catch {}
    }

    if (!subs.length) {
      await recordJobRun({ jobName: 'push-send', status: isDryRun ? 'dry_run' : 'success', startedAt, finishedAt: new Date().toISOString(), processedCount: reminders.length });
      return res.status(200).json({ sent: 0, skippedDuplicates: 0, failed: 0, staleCleaned: 0, message: 'No push subscriptions registered' });
    }

    const subsByUser = {};
    for (const s of subs) {
      if (!subsByUser[s.user_id]) subsByUser[s.user_id] = [];
      subsByUser[s.user_id].push(s);
    }

    let sent = 0;
    let failed = 0;
    let skippedDuplicates = 0;
    let maxLagSeconds = 0;
    const staleItems = [];

    for (const reminder of reminders) {
      const userSubs = subsByUser[reminder.user_id] || [];
      if (!userSubs.length) continue;
      if (isPushReminderTargetCompleted(reminder)) continue;
      if (isPushReminderHabitPaused(reminder)) continue;

      const subTz = userSubs[0]?.timezone || req.headers['x-timezone'] || 'UTC';
      const userNow = getUserNowContext(now, subTz);

      const due = findDueOccurrence(reminder, userNow, catchupMinutes);
      if (!due) continue;

      const reminderTargetType = String(reminder.target_type || 'habit').toLowerCase();
      if (
        reminderTargetType === 'habit' &&
        reminder.habit_id &&
        completedHabitDateKeys.has(`${reminder.user_id}:${reminder.habit_id}:${due.fireDate}`)
      ) {
        continue;
      }

      if (due.lagMinutes * 60 > maxLagSeconds) {
        maxLagSeconds = due.lagMinutes * 60;
      }

      const type = reminder.target_type || 'habit';
      const isDeadlineMode = reminder.reminder_mode === 'deadline_proximity';
      let title = '🔔 HabiZ Reminder';
      let body = reminder.custom_text || 'You have an active reminder.';
      let url = '/';
      const hasMilestones = Boolean(reminder.goal_id && goalsWithMilestones.has(reminder.goal_id));

      if (type === 'habit') {
        const habitName = reminder.habits?.habit_name || 'Habit';
        title = `🔥 Habit: ${habitName}`;
        body = reminder.custom_text
          ? `${reminder.custom_text} • Habit: ${habitName}`
          : `Time to complete your habit "${habitName}"! Keep your streak going.`;
        if (reminder.is_alarm) {
          title = `🚨 ALARM: ${habitName}`;
          body = reminder.custom_text || `Streak at stake: Don't break your chain on "${habitName}"!`;
        }
        url = '/habits';
      } else if (type === 'goal') {
        const goalName = reminder.goals?.goal_name || 'Goal';
        const milestoneTitle = reminder.goal_milestones?.title || '';
        if (reminder.milestone_id && milestoneTitle) {
          title = `🎯 Goal: "${goalName}" - Milestone: "${milestoneTitle}"`;
          body = reminder.custom_text || `Time to finish Milestone "${milestoneTitle}" for Goal "${goalName}".`;
        } else if (isDeadlineMode) {
          const days = getEffectiveDaysBeforeDeadline(reminder);
          title = `🎯 Goal Deadline: ${goalName}`;
          body = reminder.custom_text || (reminder.remind_on_date
            ? `Goal deadline reminder for "${goalName}".`
            : days === 0
            ? `🚨 Today is the target deadline for Goal: "${goalName}"!`
            : days === 1
            ? `🚨 Tomorrow is the final day for Goal: "${goalName}"!`
            : `⏳ Only ${days} days remaining for Goal: "${goalName}"!`);
        } else {
          title = `🎯 Goal: ${goalName}`;
          body = reminder.custom_text
            ? `${reminder.custom_text} • Goal: ${goalName}`
            : `Time to log progress for Goal: "${goalName}"!`;
        }
        url = '/goals';
      } else if (type === 'learning_journey' || type === 'learning_topic') {
        const topicName = reminder.learning_topics?.title || '';
        const journeyName = reminder.learning_journeys?.title || 'Study Session';
        const displayName = topicName ? `${journeyName} - ${topicName}` : journeyName;
        title = `📚 Learning Hub: ${displayName}`;
        if (isDeadlineMode) {
          body = reminder.custom_text || `Target deadline reminder for "${topicName || journeyName}"!`;
        } else {
          body = reminder.custom_text
            ? `${reminder.custom_text} • ${displayName}`
            : `Time for your Learning Hub session on "${topicName || journeyName}"!`;
        }
        url = reminder.journey_id ? `/learning/journey/${reminder.journey_id}` : '/learning';
      }

      const isAlarmEvent =
        Boolean(reminder.is_alarm || reminder.reminder_mode === 'alarm') &&
        ['habit', 'goal', 'learning_journey', 'learning_topic'].includes(type);
      const entityIdForTag = reminder.habit_id || reminder.goal_id || reminder.topic_id || reminder.journey_id || reminder.id;
      const alarmTitle = isAlarmEvent && type !== 'habit' && !String(title).startsWith('🚨 ALARM:')
        ? `🚨 ALARM: ${reminder.goals?.goal_name || reminder.learning_topics?.title || reminder.learning_journeys?.title || title}`
        : title;

      for (const sub of userSubs) {
        const endpoint = sub?.subscription?.endpoint || sub?.endpoint || '';
        const allowTestDomains = (
          process.env.NODE_ENV === 'test' ||
          Boolean(webPush?.sendNotification?.mock)
        );
        if (!isSafePushEgressEndpoint(endpoint, { allowTestDomains })) {
          failed += 1;
          continue;
        }

        const occKey = buildOccurrenceKey(reminder.id, due.fireDate, due.fireMinute, sub);
        if (dispatchedKeySet.has(occKey)) {
          skippedDuplicates += 1;
          continue;
        }

        if (isDryRun) continue;

        // Atomic occurrence claim when push_dispatch_log insert is available
        let claimedLogRow = false;
        const logTable = supabase.from('push_dispatch_log');
        if (typeof logTable?.insert === 'function') {
          try {
            const { error: claimErr } = await logTable.insert({
              occurrence_key: occKey,
              reminder_id: reminder.id,
              user_id: reminder.user_id,
              fire_date: due.fireDate,
              fire_minute: due.fireMinute,
              status: 'sending',
              sent_count: 0,
            });
            if (claimErr) {
              if (claimErr.code === '23505') {
                skippedDuplicates += 1;
                dispatchedKeySet.add(occKey);
                continue;
              }
            } else {
              claimedLogRow = true;
            }
          } catch {}
        }

        const payload = JSON.stringify({
          title: alarmTitle,
          body,
          tag: isAlarmEvent ? `alarm-${type}-${entityIdForTag}` : `reminder-${reminder.id}`,
          url,
          reminderId: reminder.id,
          habitId: reminder.habit_id || null,
          goalId: reminder.goal_id || null,
          milestoneId: reminder.milestone_id || null,
          journeyId: reminder.journey_id || null,
          topicId: reminder.topic_id || null,
          hasMilestones,
          reminderMode: reminder.reminder_mode || 'scheduled',
          targetType: type,
          itemName: reminder.goals?.goal_name || reminder.learning_topics?.title || reminder.learning_journeys?.title || reminder.habits?.habit_name || '',
          milestoneTitle: reminder.goal_milestones?.title || '',
          isAlarm: isAlarmEvent,
        });

        try {
          await webPush.sendNotification(sub.subscription, payload);
          sent += 1;
          dispatchedKeySet.add(occKey);
          if (claimedLogRow && typeof logTable?.update === 'function') {
            try {
              await supabase
                .from('push_dispatch_log')
                .update({ status: 'sent', sent_count: 1 })
                .eq('occurrence_key', occKey);
            } catch {}
          }
        } catch (err) {
          failed += 1;
          const isPermanentGone = err?.statusCode === 410 || err?.statusCode === 404;
          if (isPermanentGone) {
            staleItems.push({ endpoint: sub.endpoint, user_id: reminder.user_id });
          }
          if (claimedLogRow) {
            try {
              if (isPermanentGone && typeof logTable?.update === 'function') {
                await supabase
                  .from('push_dispatch_log')
                  .update({ status: 'stale_endpoint', error_summary: `HTTP ${err.statusCode}` })
                  .eq('occurrence_key', occKey);
              } else if (typeof logTable?.delete === 'function') {
                // Allow retry within bounded catch-up window on transient 5xx/network failure
                await supabase
                  .from('push_dispatch_log')
                  .delete()
                  .eq('occurrence_key', occKey);
              }
            } catch {}
          }
        }
      }
    }

    let staleCleaned = 0;
    if (staleItems.length > 0 && !isDryRun) {
      const uniqueEndpoints = [...new Set(staleItems.map((s) => s.endpoint).filter(Boolean))];
      const { error: staleDelErr } = await supabase
        .from('push_subscriptions')
        .delete()
        .in('endpoint', uniqueEndpoints);
      if (staleDelErr) {
        console.error('[/api/push-send] Stale subscription cleanup failed');
      } else {
        staleCleaned = uniqueEndpoints.length;
      }
    }

    await recordJobRun({
      jobName: 'push-send',
      status: failed > 0 ? 'partial_failure' : (isDryRun ? 'dry_run' : 'success'),
      startedAt,
      finishedAt: new Date().toISOString(),
      processedCount: reminders.length,
      sentCount: sent,
      failedCount: failed,
      skippedCount: skippedDuplicates,
      lagSeconds: maxLagSeconds,
    });

    return res.status(200).json({ sent, failed, skippedDuplicates, staleCleaned });
  } catch (err) {
    console.error('[/api/push-send] unexpected error:', err?.name || 'Error');
    await recordJobRun({
      jobName: 'push-send',
      status: 'error',
      startedAt,
      finishedAt: new Date().toISOString(),
      errorSummary: err?.name || 'PushSendError',
    });
    return res.status(500).json({ error: 'Internal server error' });
  }
}
