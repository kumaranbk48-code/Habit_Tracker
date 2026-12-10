import crypto from 'crypto';
import webPush from 'web-push';
import supabase from './db-client.js';
import { applyCors } from './cors.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { getDateInTimeZone, addDaysInTimeZone, isValidTimeZone } from './date-utils.js';
import { getEffectiveDaysBeforeDeadline } from '../../src/lib/goalReminderUtils.js';

const REMINDER_PAGE_SIZE = 500;
const USER_SUB_CHUNK_SIZE = 100;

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
      dayName: dayNames[now.getUTCDay()],
    };
  }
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

  // Strict cron secret verification (header-only, timing-safe comparison)
  const cronSecret = process.env.CRON_SECRET;
  const providedSecret = req.headers['x-cron-secret'];

  if (!cronSecret || !safeCompare(providedSecret, cronSecret)) {
    return res.status(401).json({ error: 'Unauthorized — invalid or missing cron secret' });
  }

  try {
    const now = new Date();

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

    // Page through active reminders instead of a fixed .limit(1000)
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
      console.error('[/api/push-send] reminders error:', remErr);
      return res.status(500).json({ error: 'Failed to retrieve active reminders' });
    }
    if (!reminders?.length) {
      return res.status(200).json({ sent: 0, message: 'No active reminders found' });
    }

    // Scope push subscriptions & milestone presence checks to active reminder users
    const activeUserIds = [...new Set(reminders.map((r) => r.user_id).filter(Boolean))];
    const subs = [];
    const goalsWithMilestones = new Set();
    const completedHabitDateKeys = new Set();

    const utcTodayYMD = getDateInTimeZone(now, 'UTC');
    const candidateDates = [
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
        console.error('[/api/push-send] push_subscriptions error:', subErr);
        return res.status(500).json({ error: 'Failed to retrieve push subscriptions' });
      }
      if (chunkSubs?.length) {
        subs.push(...chunkSubs);
      }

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
      } catch {
        // Ignore if goal_milestones query fails on legacy schema
      }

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
      } catch {
        // Non-fatal if habit_tracking check fails on legacy mocks
      }
    }

    if (!subs.length) {
      return res.status(200).json({ sent: 0, message: 'No push subscriptions registered' });
    }

    const subsByUser = {};
    for (const s of subs) {
      if (!subsByUser[s.user_id]) subsByUser[s.user_id] = [];
      subsByUser[s.user_id].push(s);
    }

    let sent = 0;
    const stale = [];

    for (const reminder of reminders) {
      const userSubs = subsByUser[reminder.user_id] || [];
      if (!userSubs.length) continue;

      // Skip already completed goals, milestones, learning topics, or learning journeys
      if (isPushReminderTargetCompleted(reminder)) continue;
      // Skip reminders for paused habits (rows stay preserved until resumed)
      if (isPushReminderHabitPaused(reminder)) continue;

      const subTz = userSubs[0]?.timezone || req.headers['x-timezone'] || 'UTC';
      const userNow = getUserNowContext(now, subTz);

      // Skip habit reminders when the habit is already completed today in user timezone
      const reminderTargetType = String(reminder.target_type || 'habit').toLowerCase();
      if (
        reminderTargetType === 'habit' &&
        reminder.habit_id &&
        completedHabitDateKeys.has(`${reminder.user_id}:${reminder.habit_id}:${userNow.todayYMD}`)
      ) {
        continue;
      }

      const isDeadlineMode = reminder.reminder_mode === 'deadline_proximity';

      // Check time match (either reminder_time or within alerts list)
      const alertsList = Array.isArray(reminder.alerts) && reminder.alerts.length > 0
        ? reminder.alerts
        : [reminder.reminder_time];

      const timeMatches = alertsList.some((t) => t && t.slice(0, 5) === userNow.currentTime);
      if (!timeMatches) continue;

      // Check day / deadline eligibility using user-local YMD (zero UTC off-by-one)
      if (isDeadlineMode) {
        if (reminder.remind_on_date) {
          if (String(reminder.remind_on_date).trim() !== userNow.todayYMD) continue;
        } else {
          const targetDateStr =
            reminder.goals?.target_date ||
            reminder.learning_topics?.target_date ||
            reminder.learning_journeys?.target_date;
          if (!targetDateStr) continue;
          const days = getEffectiveDaysBeforeDeadline(reminder);
          const checkYMD = addDaysInTimeZone(userNow.todayYMD, days, userNow.userTz);
          if (targetDateStr !== checkYMD) continue;
        }
      } else {
        if (Array.isArray(reminder.days_of_week) && reminder.days_of_week.length > 0) {
          const normDays = reminder.days_of_week.map((d) => String(d).trim().toLowerCase());
          const isEvery = normDays.some((d) => d === 'everyday' || d === 'daily' || d === 'all');
          if (!isEvery && !normDays.some((d) => d.startsWith(userNow.dayName.toLowerCase()))) continue;
        }
      }

      // Build Notification Content specifying Category, Exact Name, and Milestone/Topic if chosen
      const type = reminder.target_type || 'habit';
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
          sent++;
        } catch (err) {
          if (err.statusCode === 410 || err.statusCode === 404) {
            stale.push(sub.endpoint);
          } else {
            console.error('[push-send] webPush error:', err.message);
          }
        }
      }
    }

    if (stale.length) {
      await supabase.from('push_subscriptions').delete().in('endpoint', stale);
    }

    return res.status(200).json({ sent, staleCleaned: stale.length });
  } catch (err) {
    console.error('[/api/push-send] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
