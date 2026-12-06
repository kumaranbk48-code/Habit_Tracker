import { enqueueOfflineAction, getCachedData, saveCachedData } from './offlineDb.js';
import { getOnlineStatus } from './networkStatus.js';
import { formatLocalYMD, getReminderActionMode } from './goalReminderUtils.js';
import { computeTopicProgress, computeJourneyProgress } from './completionProgress.js';

const ACKED_REMINDER_DATES_KEY = 'habiz_acked_reminder_dates';
const CATCHUP_SHOWN_DATES_KEY = 'habiz_deadline_catchup_dates';

const ackedReminderDatesMemory = new Set();
const catchupShownDatesMemory = new Set();

function safeStorage() {
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

function readDateKeySet(storageKey, memorySet, todayYMD, storage = safeStorage()) {
  const result = new Set();
  for (const entry of memorySet) {
    if (entry.endsWith(`:${todayYMD}`)) {
      result.add(entry);
    }
  }
  if (storage) {
    try {
      const raw = JSON.parse(storage.getItem(storageKey) || '[]');
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item?.key && item?.date === todayYMD) {
            result.add(item.key);
          }
        }
      }
    } catch {}
  }
  return result;
}

function writeDateKey(storageKey, memorySet, reminderId, dateYMD, storage = safeStorage()) {
  if (!reminderId || !dateYMD) return;
  const key = `${reminderId}:${dateYMD}`;
  memorySet.add(key);
  if (storage) {
    try {
      const raw = JSON.parse(storage.getItem(storageKey) || '[]');
      const list = Array.isArray(raw) ? raw.filter((e) => e && e.date === dateYMD && e.key !== key) : [];
      list.push({ key, date: dateYMD, ts: Date.now() });
      storage.setItem(storageKey, JSON.stringify(list.slice(-150)));
    } catch {}
  }
}

function deleteDateKey(storageKey, memorySet, reminderId, dateYMD, storage = safeStorage()) {
  if (!reminderId || !dateYMD) return;
  const key = `${reminderId}:${dateYMD}`;
  memorySet.delete(key);
  if (storage) {
    try {
      const raw = JSON.parse(storage.getItem(storageKey) || '[]');
      if (Array.isArray(raw)) {
        storage.setItem(storageKey, JSON.stringify(raw.filter((e) => e && e.key !== key)));
      }
    } catch {}
  }
}

export function acknowledgeReminderForDate(reminderId, dateYMD = formatLocalYMD(), storage = safeStorage()) {
  writeDateKey(ACKED_REMINDER_DATES_KEY, ackedReminderDatesMemory, reminderId, dateYMD, storage);
}

export function unacknowledgeReminderForDate(reminderId, dateYMD = formatLocalYMD(), storage = safeStorage()) {
  deleteDateKey(ACKED_REMINDER_DATES_KEY, ackedReminderDatesMemory, reminderId, dateYMD, storage);
}

export function getAckedReminderDates(dateYMD = formatLocalYMD(), storage = safeStorage()) {
  return readDateKeySet(ACKED_REMINDER_DATES_KEY, ackedReminderDatesMemory, dateYMD, storage);
}

export function isReminderAckedForDate(reminderId, dateYMD = formatLocalYMD(), storage = safeStorage()) {
  if (!reminderId || !dateYMD) return false;
  return getAckedReminderDates(dateYMD, storage).has(`${reminderId}:${dateYMD}`);
}

export function hasShownCatchUpToday(reminderId, dateYMD = formatLocalYMD(), storage = safeStorage()) {
  if (!reminderId || !dateYMD) return false;
  return readDateKeySet(CATCHUP_SHOWN_DATES_KEY, catchupShownDatesMemory, dateYMD, storage).has(`${reminderId}:${dateYMD}`);
}

export function markCatchUpShownToday(reminderId, dateYMD = formatLocalYMD(), storage = safeStorage()) {
  writeDateKey(CATCHUP_SHOWN_DATES_KEY, catchupShownDatesMemory, reminderId, dateYMD, storage);
}

function emitWindowEvent(name, detail) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(name, detail ? { detail } : undefined));
  }
}

export async function updateCachedMilestoneDone(userId, milestoneId, completed, goalId = null) {
  if (!userId || !milestoneId) return;
  try {
    const cachedMs = await getCachedData(userId, 'milestones');
    if (Array.isArray(cachedMs)) {
      const targetMs = cachedMs.find((m) => m.id === milestoneId);
      const resolvedGoalId = goalId || targetMs?.goal_id || null;
      const nextMs = cachedMs.map((m) => (m.id === milestoneId ? { ...m, completed: Boolean(completed) } : m));
      await saveCachedData(userId, 'milestones', nextMs);
      if (resolvedGoalId) {
        const goalMs = nextMs.filter((m) => m.goal_id === resolvedGoalId);
        if (goalMs.length > 0) {
          const doneCount = goalMs.filter((m) => m.completed).length;
          if (doneCount === goalMs.length) {
            await updateCachedGoalDone(userId, resolvedGoalId, 'Completed', { skipMilestoneCascade: true });
          } else {
            const cachedGoals = await getCachedData(userId, 'goals');
            const parentGoal = Array.isArray(cachedGoals) ? cachedGoals.find((g) => g.id === resolvedGoalId) : null;
            const fallbackStatus = doneCount > 0 ? 'In Progress' : (parentGoal?.status === 'On Hold' ? 'On Hold' : 'Pending');
            await updateCachedGoalDone(userId, resolvedGoalId, fallbackStatus, { skipMilestoneCascade: true });
          }
        }
      }
    }
  } catch {}
}

export async function updateCachedGoalDone(userId, goalId, status = 'Completed', options = {}) {
  if (!userId || !goalId) return;
  try {
    const cachedGoals = await getCachedData(userId, 'goals');
    if (Array.isArray(cachedGoals)) {
      await saveCachedData(
        userId,
        'goals',
        cachedGoals.map((g) => {
          if (g.id !== goalId) return g;
          const next = { ...g, status };
          if (status === 'Completed' && g.target_value !== null && g.target_value !== undefined && Number(g.target_value) > 0) {
            next.current_value = g.target_value;
          } else if (options.previousCurrentValue !== undefined) {
            next.current_value = options.previousCurrentValue;
          }
          return next;
        })
      );
    }

    if (!options.skipMilestoneCascade) {
      const cachedMs = await getCachedData(userId, 'milestones');
      if (Array.isArray(cachedMs)) {
        if (status === 'Completed') {
          await saveCachedData(
            userId,
            'milestones',
            cachedMs.map((m) => (m.goal_id === goalId ? { ...m, completed: true } : m))
          );
        } else if (Array.isArray(options.untickMilestoneIds) && options.untickMilestoneIds.length > 0) {
          const untickSet = new Set(options.untickMilestoneIds);
          await saveCachedData(
            userId,
            'milestones',
            cachedMs.map((m) => (m.goal_id === goalId && untickSet.has(m.id) ? { ...m, completed: false } : m))
          );
        }
      }
    }
  } catch {}
}

function patchTopicWithTasks(topic, targetStatus, options = {}) {
  const { untickTaskIds = null, cascadedCompleted = null } = options;
  const tasks = Array.isArray(topic.tasks)
    ? topic.tasks.map((tk) => {
        if (cascadedCompleted === true) return { ...tk, completed: true };
        if (Array.isArray(untickTaskIds) && untickTaskIds.includes(tk.id)) return { ...tk, completed: false };
        return tk;
      })
    : topic.tasks;

  const tempTopic = { ...topic, status: targetStatus, ...(tasks ? { tasks } : {}) };
  const progress = Array.isArray(tasks) && tasks.length > 0
    ? computeTopicProgress(tempTopic)
    : {
        pct: targetStatus === 'Completed' ? 100 : (options.fallbackPct ?? 0),
        status: targetStatus,
      };

  return {
    ...tempTopic,
    status: progress.status,
    completion_progress: progress.pct,
  };
}

function recomputeCachedJourneyFields(journey) {
  if (!journey) return journey;
  if (!Array.isArray(journey.topics) || journey.topics.length === 0) return journey;
  const jProg = computeJourneyProgress(journey, journey.topics);
  return {
    ...journey,
    status: jProg.status,
    completion_progress: jProg.pct,
    topics_completed: jProg.done,
    topics_count: journey.topics.length,
  };
}

export async function updateCachedLearningTopicDone(userId, topicId, status = 'Completed', options = {}) {
  if (!userId || !topicId) return;
  try {
    const untickSet = Array.isArray(options.untickTaskIds) ? options.untickTaskIds : null;
    const isCompleting = status === 'Completed';
    let resolvedJourneyId = options.journeyId || null;

    const patchJourney = (j) => {
      if (!j || !Array.isArray(j.topics) || !j.topics.some((t) => t.id === topicId)) return j;
      resolvedJourneyId = resolvedJourneyId || j.id;
      const topics = j.topics.map((t) => {
        if (t.id !== topicId) return t;
        return patchTopicWithTasks(t, status, {
          cascadedCompleted: isCompleting ? true : null,
          untickTaskIds: untickSet,
        });
      });
      return recomputeCachedJourneyFields({ ...j, topics });
    };

    const cachedHub = await getCachedData(userId, 'learning_hub');
    if (cachedHub && Array.isArray(cachedHub.journeys)) {
      await saveCachedData(userId, 'learning_hub', {
        ...cachedHub,
        journeys: cachedHub.journeys.map(patchJourney),
        continueJourney: patchJourney(cachedHub.continueJourney),
      });
    }

    if (resolvedJourneyId) {
      const cachedDetail = await getCachedData(userId, 'learning_journey', resolvedJourneyId);
      if (cachedDetail && Array.isArray(cachedDetail.topics)) {
        const nextTopics = cachedDetail.topics.map((t) =>
          t.id === topicId
            ? patchTopicWithTasks(t, status, {
                cascadedCompleted: isCompleting ? true : null,
                untickTaskIds: untickSet,
              })
            : t
        );
        const jProg = computeJourneyProgress(cachedDetail.journey, nextTopics);
        await saveCachedData(userId, 'learning_journey', {
          ...cachedDetail,
          topics: nextTopics,
          journey: {
            ...cachedDetail.journey,
            status: jProg.status,
            completion_progress: jProg.pct,
          },
        }, resolvedJourneyId);
      }
    }
  } catch {}
}

export async function updateCachedLearningJourneyDone(userId, journeyId, status = 'Completed', options = {}) {
  if (!userId || !journeyId) return;
  try {
    const isCompleting = status === 'Completed';
    const untickSet = Array.isArray(options.untickTaskIds) ? options.untickTaskIds : null;
    const prevTopicStatuses = options.previousTopicStatuses || {};

    const applyTopicsPatch = (topics) => {
      if (!Array.isArray(topics)) return topics;
      return topics.map((t) => {
        if (isCompleting) {
          return patchTopicWithTasks(t, 'Completed', { cascadedCompleted: true });
        }
        const restoredStatus = prevTopicStatuses[t.id] || 'In Progress';
        return patchTopicWithTasks(t, restoredStatus, { untickTaskIds: untickSet });
      });
    };

    const patchJourney = (j) => {
      if (!j || j.id !== journeyId) return j;
      if (Array.isArray(j.topics) && j.topics.length > 0) {
        const nextTopics = applyTopicsPatch(j.topics);
        const jProg = computeJourneyProgress({ ...j, status }, nextTopics);
        return {
          ...j,
          topics: nextTopics,
          status: isCompleting ? 'Completed' : (jProg.isCompleted ? 'Completed' : status),
          completion_progress: jProg.pct,
          topics_completed: jProg.done,
          topics_count: nextTopics.length,
        };
      }
      return {
        ...j,
        status,
        completion_progress: isCompleting ? 100 : (options.previousProgress ?? 0),
      };
    };

    const cachedHub = await getCachedData(userId, 'learning_hub');
    if (cachedHub && Array.isArray(cachedHub.journeys)) {
      await saveCachedData(userId, 'learning_hub', {
        ...cachedHub,
        journeys: cachedHub.journeys.map(patchJourney),
        continueJourney: patchJourney(cachedHub.continueJourney),
      });
    }

    const cachedDetail = await getCachedData(userId, 'learning_journey', journeyId);
    if (cachedDetail && Array.isArray(cachedDetail.topics)) {
      const nextTopics = applyTopicsPatch(cachedDetail.topics);
      const jProg = computeJourneyProgress({ ...cachedDetail.journey, status }, nextTopics);
      await saveCachedData(userId, 'learning_journey', {
        ...cachedDetail,
        topics: nextTopics,
        journey: {
          ...cachedDetail.journey,
          status: isCompleting ? 'Completed' : (jProg.isCompleted ? 'Completed' : status),
          completion_progress: jProg.pct,
        },
      }, journeyId);
    }
  } catch {}
}

export async function updateCachedTaskToggled(userId, taskId, completed, topicId = null, journeyId = null) {
  if (!userId || !taskId) return;
  try {
    let resolvedJourneyId = journeyId;
    const toggleInTopics = (topics) => {
      if (!Array.isArray(topics)) return topics;
      return topics.map((t) => {
        const hasTask = (topicId && t.id === topicId) || (Array.isArray(t.tasks) && t.tasks.some((tk) => tk.id === taskId));
        if (!hasTask) return t;
        const tasks = (t.tasks || []).map((tk) => (tk.id === taskId ? { ...tk, completed: Boolean(completed) } : tk));
        const prog = computeTopicProgress({ ...t, tasks });
        return {
          ...t,
          tasks,
          status: prog.status,
          completion_progress: prog.pct,
        };
      });
    };

    const patchHubJourney = (j) => {
      if (!j || !Array.isArray(j.topics)) return j;
      const hasMatch = j.topics.some((t) => (topicId && t.id === topicId) || (Array.isArray(t.tasks) && t.tasks.some((tk) => tk.id === taskId)));
      if (!hasMatch) return j;
      resolvedJourneyId = resolvedJourneyId || j.id;
      return recomputeCachedJourneyFields({ ...j, topics: toggleInTopics(j.topics) });
    };

    const cachedHub = await getCachedData(userId, 'learning_hub');
    if (cachedHub && Array.isArray(cachedHub.journeys)) {
      await saveCachedData(userId, 'learning_hub', {
        ...cachedHub,
        journeys: cachedHub.journeys.map(patchHubJourney),
        continueJourney: patchHubJourney(cachedHub.continueJourney),
      });
    }

    if (resolvedJourneyId) {
      const cachedDetail = await getCachedData(userId, 'learning_journey', resolvedJourneyId);
      if (cachedDetail && Array.isArray(cachedDetail.topics)) {
        const nextTopics = toggleInTopics(cachedDetail.topics);
        const jProg = computeJourneyProgress(cachedDetail.journey, nextTopics);
        await saveCachedData(userId, 'learning_journey', {
          ...cachedDetail,
          topics: nextTopics,
          journey: {
            ...cachedDetail.journey,
            status: jProg.status,
            completion_progress: jProg.pct,
          },
        }, resolvedJourneyId);
      }
    }
  } catch {}
}

/**
 * Maps explicit confirmation / prompt modes ('confirm_goal', 'confirm_journey') to
 * executable completion modes while leaving all other modes unchanged.
 */
export function normalizeReminderActionMode(mode, reminder, hasMilestones = false) {
  const resolved = mode || getReminderActionMode(reminder, hasMilestones);
  if (resolved === 'confirm_goal') return 'complete_goal';
  if (resolved === 'confirm_journey') return 'complete_journey';
  return resolved;
}

async function updateCachedReminderStatus(userId, reminderId, notification_status) {
  if (!reminderId) return;
  try {
    const cachedRems = await getCachedData(userId, 'reminders');
    if (Array.isArray(cachedRems)) {
      await saveCachedData(
        userId,
        'reminders',
        cachedRems.map((r) => (r.id === reminderId ? { ...r, notification_status } : r))
      );
    }
  } catch {}
}

/**
 * Executes the "Mark Done" or explicit confirm-card action for a non-habit reminder
 * (milestone, whole goal, topic, or journey) online or via native APK offline queue.
 * Never shows a completed toast unless the API call truly succeeded.
 */
export async function executeReminderDone({
  reminder,
  modeOverride = null,
  session,
  isNativePlatform = false,
  isOnline = typeof getOnlineStatus === 'function' ? getOnlineStatus() : true,
  hasMilestones = false,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  enqueueAction = enqueueOfflineAction,
  storage = safeStorage(),
  todayYMD = formatLocalYMD(),
} = {}) {
  if (!reminder) {
    return { ok: false, error: 'Missing reminder details.' };
  }

  const reminderId = reminder.id || reminder.reminderId || null;
  const goalId = reminder.goal_id || reminder.goalId || null;
  const milestoneId = reminder.milestone_id || reminder.milestoneId || null;
  const journeyId = reminder.journey_id || reminder.journeyId || null;
  const topicId = reminder.topic_id || reminder.topicId || null;

  const rawMode = modeOverride || getReminderActionMode(reminder, hasMilestones);
  const mode = normalizeReminderActionMode(rawMode, reminder, hasMilestones);
  const accessToken = session?.access_token;
  const userId = session?.user?.id;

  // Goal with milestones set to "Whole goal": acknowledge today only & open Goals page
  if (mode === 'ack_goal_day') {
    acknowledgeReminderForDate(reminderId, todayYMD, storage);
    emitWindowEvent('habittracker-reminders-updated');
    return {
      ok: true,
      mode,
      navigateTo: '/goals',
      toast: { message: 'Reminder acknowledged for today.', type: 'success' },
    };
  }

  const canAttemptOnline = Boolean(isOnline && accessToken && fetchImpl);

  // 1. Specific milestone tied to a goal reminder -> complete milestone & finish reminder
  if (mode === 'complete_milestone') {
    if (!milestoneId) return { ok: false, error: 'Milestone ID is missing.' };

    let networkFailed = !canAttemptOnline;
    if (canAttemptOnline) {
      try {
        const msRes = await fetchImpl('/api/milestones', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: milestoneId, completed: true }),
        });

        if (!msRes.ok) {
          const errJson = await msRes.json().catch(() => ({}));
          return {
            ok: false,
            error: errJson?.error || 'Failed to mark milestone done.',
          };
        }

        if (reminderId) {
          const remRes = await fetchImpl('/api/reminders', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({ id: reminderId, notification_status: 'Done' }),
          });
          if (!remRes.ok) {
            emitWindowEvent('habittracker-stats-updated', { source: 'reminder-milestone' });
            return {
              ok: false,
              partial: true,
              error: 'Milestone completed, but failed to update reminder status.',
            };
          }
        }

        if (userId) {
          await updateCachedMilestoneDone(userId, milestoneId, true, goalId);
          if (reminderId) {
            await updateCachedReminderStatus(userId, reminderId, 'Done');
          }
        }
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', { targetType: 'goal', entityId: milestoneId, goalId, reminderId, date: todayYMD });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-milestone' });
        emitWindowEvent('habittracker-reminders-updated');

        return {
          ok: true,
          mode,
          toast: { message: 'Milestone done', type: 'success', actionLabel: 'Undo' },
          undoData: {
            mode: 'complete_milestone',
            milestoneId,
            reminderId,
            previousReminderStatus: reminder.notification_status || 'Active',
            todayYMD,
          },
        };
      } catch {
        networkFailed = true;
      }
    }

    if (networkFailed && isNativePlatform && userId) {
      const queuedMs = await enqueueAction(userId, 'UPDATE_MILESTONE', {
        id: milestoneId,
        goal_id: goalId,
        completed: true,
      });
      if (queuedMs) {
        if (reminderId) {
          await enqueueAction(userId, 'UPDATE_REMINDER', {
            id: reminderId,
            notification_status: 'Done',
          });
          await updateCachedReminderStatus(userId, reminderId, 'Done');
        }
        await updateCachedMilestoneDone(userId, milestoneId, true, goalId);
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-milestone-offline' });
        emitWindowEvent('habittracker-reminders-updated');
        return {
          ok: true,
          queued: true,
          mode,
          toast: { message: 'Saved offline. Will sync when online.', type: 'success' },
        };
      }
    }

    return { ok: false, error: 'Failed to mark milestone done. Check your connection.' };
  }

  // 2. Learning topic reminder -> complete topic (and finish deadline reminder)
  if (mode === 'complete_topic') {
    if (!topicId) return { ok: false, error: 'Topic ID is missing.' };
    const isDeadline = reminder.reminder_mode === 'deadline_proximity' || reminder.reminderMode === 'deadline_proximity';

    let networkFailed = !canAttemptOnline;
    if (canAttemptOnline) {
      try {
        // Snapshot pre-cascade state from cache if available
        let preCascadedTaskIds = [];
        let preTopicStatus = reminder.learning_topics?.status || 'In Progress';
        if (userId) {
          try {
            const cachedHub = await getCachedData(userId, 'learning_hub');
            const hubTopic = cachedHub?.journeys?.flatMap((j) => j.topics || []).find((t) => t.id === topicId);
            if (hubTopic) {
              preTopicStatus = hubTopic.status || preTopicStatus;
              if (Array.isArray(hubTopic.tasks)) {
                preCascadedTaskIds = hubTopic.tasks.filter((tk) => !tk.completed).map((tk) => tk.id);
              }
            }
          } catch {}
        }

        const topicRes = await fetchImpl('/api/learning?action=update_topic', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: topicId, status: 'Completed' }),
        });

        if (!topicRes.ok) {
          const errJson = await topicRes.json().catch(() => ({}));
          return { ok: false, error: errJson?.error || 'Failed to mark topic completed.' };
        }
        const topicJson = await topicRes.json().catch(() => ({}));

        if (reminderId && isDeadline) {
          const remRes = await fetchImpl('/api/reminders', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({ id: reminderId, notification_status: 'Done' }),
          });
          if (!remRes.ok) {
            emitWindowEvent('habittracker-stats-updated', { source: 'reminder-topic' });
            return {
              ok: false,
              partial: true,
              error: 'Topic updated, but failed to finish reminder.',
            };
          }
        }

        const cascadedTaskIds = Array.isArray(topicJson?.cascaded_task_ids)
          ? topicJson.cascaded_task_ids
          : preCascadedTaskIds;
        const resolvedPrevStatus = topicJson?.previous_status || preTopicStatus || 'In Progress';
        const resolvedJourneyId = topicJson?.journey_id || journeyId;

        if (userId) {
          await updateCachedLearningTopicDone(userId, topicId, 'Completed', { journeyId: resolvedJourneyId });
          if (reminderId && isDeadline) {
            await updateCachedReminderStatus(userId, reminderId, 'Done');
          }
        }
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'learning_topic',
          entityId: topicId,
          journeyId: resolvedJourneyId,
          cascadedEntityIds: cascadedTaskIds,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-topic' });
        emitWindowEvent('habittracker-reminders-updated');

        return {
          ok: true,
          mode,
          toast: { message: 'Topic completed', type: 'success', actionLabel: 'Undo' },
          undoData: {
            mode: 'complete_topic',
            topicId,
            journeyId: resolvedJourneyId,
            previousTopicStatus: resolvedPrevStatus,
            cascadedTaskIds,
            reminderId,
            previousReminderStatus: reminder.notification_status || 'Active',
            isDeadline,
            todayYMD,
          },
        };
      } catch {
        networkFailed = true;
      }
    }

    if (networkFailed && isNativePlatform && userId) {
      const queuedTopic = await enqueueAction(userId, 'UPDATE_TOPIC', {
        id: topicId,
        status: 'Completed',
      });
      if (queuedTopic) {
        if (reminderId && isDeadline) {
          await enqueueAction(userId, 'UPDATE_REMINDER', {
            id: reminderId,
            notification_status: 'Done',
          });
          await updateCachedReminderStatus(userId, reminderId, 'Done');
        }
        if (userId) {
          await updateCachedLearningTopicDone(userId, topicId, 'Completed', { journeyId });
        }
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'learning_topic',
          entityId: topicId,
          journeyId,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-topic-offline' });
        emitWindowEvent('habittracker-reminders-updated');
        return {
          ok: true,
          queued: true,
          mode,
          toast: { message: 'Saved offline. Will sync when online.', type: 'success' },
        };
      }
    }

    return { ok: false, error: 'Failed to mark topic completed. Check your connection.' };
  }

  // 3. Whole Goal (with or without milestones, cascades to all milestones and quantity target_value)
  if (mode === 'complete_goal') {
    if (!goalId) return { ok: false, error: 'Goal ID is missing.' };

    let cachedPrevStatus = reminder.goals?.status || 'In Progress';
    let cachedPrevValue;
    let cachedUntickedMsIds = [];
    if (userId) {
      try {
        const [cachedGoals, cachedMs] = await Promise.all([
          getCachedData(userId, 'goals'),
          getCachedData(userId, 'milestones'),
        ]);
        const g = Array.isArray(cachedGoals) ? cachedGoals.find((item) => item.id === goalId) : null;
        if (g) {
          cachedPrevStatus = g.status || cachedPrevStatus;
          if (g.current_value !== undefined) cachedPrevValue = g.current_value;
        }
        if (Array.isArray(cachedMs)) {
          cachedUntickedMsIds = cachedMs
            .filter((m) => m.goal_id === goalId && !m.completed)
            .map((m) => m.id);
        }
      } catch {}
    }

    let networkFailed = !canAttemptOnline;
    if (canAttemptOnline) {
      try {
        const res = await fetchImpl('/api/goals', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: goalId, status: 'Completed' }),
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          return { ok: false, error: errJson?.error || 'Failed to complete goal.' };
        }
        const goalJson = await res.json().catch(() => ({}));

        const cascadedMilestoneIds = Array.isArray(goalJson?.cascaded_milestone_ids)
          ? goalJson.cascaded_milestone_ids
          : cachedUntickedMsIds;
        const previousStatus = goalJson?.previous_status || cachedPrevStatus || 'In Progress';
        const previousCurrentValue = goalJson?.previous_current_value !== undefined
          ? goalJson.previous_current_value
          : cachedPrevValue;

        if (userId) {
          await updateCachedGoalDone(userId, goalId, 'Completed');
        }
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'goal',
          entityId: goalId,
          cascadedEntityIds: cascadedMilestoneIds,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-goal' });
        emitWindowEvent('habittracker-reminders-updated');

        return {
          ok: true,
          mode,
          toast: { message: 'Goal completed!', type: 'success', actionLabel: 'Undo' },
          undoData: {
            mode: 'complete_goal',
            goalId,
            previousStatus,
            previousCurrentValue,
            cascadedMilestoneIds,
            reminderId,
            todayYMD,
          },
        };
      } catch {
        networkFailed = true;
      }
    }

    if (networkFailed && isNativePlatform && userId) {
      const queuedGoal = await enqueueAction(userId, 'UPDATE_GOAL', {
        id: goalId,
        status: 'Completed',
      });
      if (queuedGoal) {
        await updateCachedGoalDone(userId, goalId, 'Completed');
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'goal',
          entityId: goalId,
          cascadedEntityIds: cachedUntickedMsIds,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-goal-offline' });
        emitWindowEvent('habittracker-reminders-updated');
        return {
          ok: true,
          queued: true,
          mode,
          toast: { message: 'Saved offline. Will sync when online.', type: 'success' },
        };
      }
    }

    return { ok: false, error: 'Failed to complete goal. Check your connection.' };
  }

  // 4. Learning Journey whole confirmation (cascades to topics & sub-tasks)
  if (mode === 'complete_journey') {
    if (!journeyId) return { ok: false, error: 'Journey ID is missing.' };

    let preStatus = reminder.learning_journeys?.status || 'Active';
    let preCascadedTopicIds = [];
    let preTopicStatuses = {};
    let preCascadedTaskIds = [];
    if (userId) {
      try {
        const cachedHub = await getCachedData(userId, 'learning_hub');
        const hubJourney = cachedHub?.journeys?.find((j) => j.id === journeyId);
        if (hubJourney) {
          preStatus = hubJourney.status || preStatus;
          if (Array.isArray(hubJourney.topics)) {
            for (const t of hubJourney.topics) {
              if (t.status !== 'Completed') {
                preCascadedTopicIds.push(t.id);
                preTopicStatuses[t.id] = t.status || 'In Progress';
              }
              if (Array.isArray(t.tasks)) {
                for (const tk of t.tasks) {
                  if (!tk.completed) preCascadedTaskIds.push(tk.id);
                }
              }
            }
          }
        }
      } catch {}
    }

    let networkFailed = !canAttemptOnline;
    if (canAttemptOnline) {
      try {
        const res = await fetchImpl('/api/learning?action=update_journey', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: journeyId, status: 'Completed' }),
        });

        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          return { ok: false, error: errJson?.error || 'Failed to complete journey.' };
        }
        const jJson = await res.json().catch(() => ({}));

        const cascadedTopicIds = Array.isArray(jJson?.cascaded_topic_ids)
          ? jJson.cascaded_topic_ids
          : preCascadedTopicIds;
        const previousTopicStatuses = jJson?.previous_topic_statuses || preTopicStatuses;
        const cascadedTaskIds = Array.isArray(jJson?.cascaded_task_ids)
          ? jJson.cascaded_task_ids
          : preCascadedTaskIds;
        const previousStatus = jJson?.previous_status || preStatus || 'Active';

        if (userId) {
          await updateCachedLearningJourneyDone(userId, journeyId, 'Completed');
        }
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'learning_journey',
          entityId: journeyId,
          cascadedEntityIds: cascadedTopicIds,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-journey' });
        emitWindowEvent('habittracker-reminders-updated');

        return {
          ok: true,
          mode,
          toast: { message: 'Learning journey completed!', type: 'success', actionLabel: 'Undo' },
          undoData: {
            mode: 'complete_journey',
            journeyId,
            previousStatus,
            cascadedTopicIds,
            previousTopicStatuses,
            cascadedTaskIds,
            reminderId,
            todayYMD,
          },
        };
      } catch {
        networkFailed = true;
      }
    }

    if (networkFailed && isNativePlatform && userId) {
      const queuedJourney = await enqueueAction(userId, 'UPDATE_JOURNEY', {
        id: journeyId,
        status: 'Completed',
      });
      if (queuedJourney) {
        await updateCachedLearningJourneyDone(userId, journeyId, 'Completed');
        acknowledgeReminderForDate(reminderId, todayYMD, storage);
        emitWindowEvent('habittracker-entity-completed', {
          targetType: 'learning_journey',
          entityId: journeyId,
          cascadedEntityIds: preCascadedTopicIds,
          reminderId,
          date: todayYMD,
        });
        emitWindowEvent('habittracker-stats-updated', { source: 'reminder-journey-offline' });
        emitWindowEvent('habittracker-reminders-updated');
        return {
          ok: true,
          queued: true,
          mode,
          toast: { message: 'Saved offline. Will sync when online.', type: 'success' },
        };
      }
    }

    return { ok: false, error: 'Failed to complete learning journey. Check your connection.' };
  }

  return { ok: false, error: `Unsupported reminder action mode: ${String(mode)}` };
}

export async function undoReminderDone({
  undoData,
  session,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  storage = safeStorage(),
} = {}) {
  const accessToken = session?.access_token;
  const userId = session?.user?.id;
  if (!undoData || !accessToken || !fetchImpl) {
    return { ok: false, error: 'Cannot undo while signed out or offline.' };
  }

  try {
    if (undoData.mode === 'complete_milestone') {
      const msRes = await fetchImpl('/api/milestones', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ id: undoData.milestoneId, completed: false }),
      });
      if (!msRes.ok) {
        return { ok: false, error: 'Failed to undo milestone completion.' };
      }

      if (undoData.reminderId) {
        const remRes = await fetchImpl('/api/reminders', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            id: undoData.reminderId,
            notification_status: undoData.previousReminderStatus || 'Active',
          }),
        });
        if (!remRes.ok) {
          return { ok: false, error: 'Milestone reverted, but failed to reactivate reminder.' };
        }
        unacknowledgeReminderForDate(undoData.reminderId, undoData.todayYMD || formatLocalYMD(), storage);
      }

      if (userId) {
        await updateCachedMilestoneDone(userId, undoData.milestoneId, false, undoData.goalId || null);
      }
      emitWindowEvent('habittracker-entity-uncompleted', {
        targetType: 'goal',
        entityId: undoData.milestoneId,
        goalId: undoData.goalId || null,
        date: undoData.todayYMD || formatLocalYMD(),
      });
      emitWindowEvent('habittracker-stats-updated', { source: 'reminder-milestone-undo' });
      emitWindowEvent('habittracker-reminders-updated');
      return { ok: true, toast: { message: 'Undo complete', type: 'success' } };
    }

    if (undoData.mode === 'complete_topic') {
      const targetPrevStatus = undoData.previousTopicStatus || 'In Progress';
      if (Array.isArray(undoData.cascadedTaskIds) && undoData.cascadedTaskIds.length > 0) {
        for (const taskId of undoData.cascadedTaskIds) {
          const tkRes = await fetchImpl('/api/learning?action=toggle_task', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({ id: taskId, completed: false }),
          });
          if (!tkRes.ok) {
            return { ok: false, error: 'Failed to restore sub-task states.' };
          }
        }
      }

      const topicRes = await fetchImpl('/api/learning?action=update_topic', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ id: undoData.topicId, status: targetPrevStatus }),
      });
      if (!topicRes.ok) {
        return { ok: false, error: 'Failed to undo topic completion.' };
      }

      if (undoData.reminderId && undoData.isDeadline) {
        const remRes = await fetchImpl('/api/reminders', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            id: undoData.reminderId,
            notification_status: undoData.previousReminderStatus || 'Active',
          }),
        });
        if (!remRes.ok) {
          return { ok: false, error: 'Topic reverted, but failed to reactivate reminder.' };
        }
      }

      if (userId) {
        await updateCachedLearningTopicDone(userId, undoData.topicId, targetPrevStatus, {
          journeyId: undoData.journeyId || null,
          untickTaskIds: undoData.cascadedTaskIds || [],
        });
      }
      if (undoData.reminderId) {
        unacknowledgeReminderForDate(undoData.reminderId, undoData.todayYMD || formatLocalYMD(), storage);
      }
      emitWindowEvent('habittracker-entity-uncompleted', {
        targetType: 'learning_topic',
        entityId: undoData.topicId,
        journeyId: undoData.journeyId || null,
        restoredEntityIds: undoData.cascadedTaskIds || [],
        date: undoData.todayYMD || formatLocalYMD(),
      });
      emitWindowEvent('habittracker-stats-updated', { source: 'reminder-topic-undo' });
      emitWindowEvent('habittracker-reminders-updated');
      return { ok: true, toast: { message: 'Undo complete', type: 'success' } };
    }

    if (undoData.mode === 'complete_goal') {
      const targetPrevStatus = undoData.previousStatus || 'In Progress';
      const cascadedMsIds = Array.isArray(undoData.cascadedMilestoneIds) ? undoData.cascadedMilestoneIds : [];
      for (const msId of cascadedMsIds) {
        const msRes = await fetchImpl('/api/milestones', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: msId, completed: false }),
        });
        if (!msRes.ok) {
          return { ok: false, error: 'Failed to restore goal milestone states.' };
        }
      }

      const goalPayload = { id: undoData.goalId, status: targetPrevStatus };
      if (undoData.previousCurrentValue !== undefined) {
        goalPayload.current_value = undoData.previousCurrentValue;
      }
      const goalRes = await fetchImpl('/api/goals', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(goalPayload),
      });
      if (!goalRes.ok) {
        return { ok: false, error: 'Failed to undo goal completion.' };
      }

      if (userId) {
        await updateCachedGoalDone(userId, undoData.goalId, targetPrevStatus, {
          previousCurrentValue: undoData.previousCurrentValue,
          untickMilestoneIds: cascadedMsIds,
        });
      }
      if (undoData.reminderId) {
        unacknowledgeReminderForDate(undoData.reminderId, undoData.todayYMD || formatLocalYMD(), storage);
      }
      emitWindowEvent('habittracker-entity-uncompleted', {
        targetType: 'goal',
        entityId: undoData.goalId,
        restoredEntityIds: cascadedMsIds,
        date: undoData.todayYMD || formatLocalYMD(),
      });
      emitWindowEvent('habittracker-stats-updated', { source: 'reminder-goal-undo' });
      emitWindowEvent('habittracker-reminders-updated');
      return { ok: true, toast: { message: 'Undo complete', type: 'success' } };
    }

    if (undoData.mode === 'complete_journey') {
      const targetPrevStatus = undoData.previousStatus || 'Active';
      const cascadedTaskIds = Array.isArray(undoData.cascadedTaskIds) ? undoData.cascadedTaskIds : [];
      const cascadedTopicIds = Array.isArray(undoData.cascadedTopicIds) ? undoData.cascadedTopicIds : [];
      const prevTopicStatuses = undoData.previousTopicStatuses || {};

      for (const taskId of cascadedTaskIds) {
        const tkRes = await fetchImpl('/api/learning?action=toggle_task', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: taskId, completed: false }),
        });
        if (!tkRes.ok) {
          return { ok: false, error: 'Failed to restore sub-task states.' };
        }
      }

      for (const tId of cascadedTopicIds) {
        const prevTStatus = prevTopicStatuses[tId] || 'In Progress';
        const tRes = await fetchImpl('/api/learning?action=update_topic', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ id: tId, status: prevTStatus }),
        });
        if (!tRes.ok) {
          return { ok: false, error: 'Failed to restore topic states.' };
        }
      }

      const jRes = await fetchImpl('/api/learning?action=update_journey', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ id: undoData.journeyId, status: targetPrevStatus }),
      });
      if (!jRes.ok) {
        return { ok: false, error: 'Failed to undo journey completion.' };
      }

      if (userId) {
        await updateCachedLearningJourneyDone(userId, undoData.journeyId, targetPrevStatus, {
          previousTopicStatuses: prevTopicStatuses,
          untickTaskIds: cascadedTaskIds,
        });
      }
      if (undoData.reminderId) {
        unacknowledgeReminderForDate(undoData.reminderId, undoData.todayYMD || formatLocalYMD(), storage);
      }
      emitWindowEvent('habittracker-entity-uncompleted', {
        targetType: 'learning_journey',
        entityId: undoData.journeyId,
        restoredEntityIds: [...cascadedTopicIds, ...cascadedTaskIds],
        date: undoData.todayYMD || formatLocalYMD(),
      });
      emitWindowEvent('habittracker-stats-updated', { source: 'reminder-journey-undo' });
      emitWindowEvent('habittracker-reminders-updated');
      return { ok: true, toast: { message: 'Undo complete', type: 'success' } };
    }
  } catch {
    return { ok: false, error: 'Network error while undoing action.' };
  }

  return { ok: false, error: 'Nothing to undo.' };
}

export function formatCascadeConfirmMessage(mode, summary = {}) {
  const m = String(mode || '');
  if (m === 'confirm_goal' || m === 'complete_goal') {
    const count = Number(summary?.unfinishedMilestones) || 0;
    if (count > 0) {
      return `This will also tick ${count} unfinished ${count === 1 ? 'milestone' : 'milestones'}. Continue?`;
    }
    return null;
  }
  if (m === 'confirm_journey' || m === 'complete_journey') {
    const topics = Number(summary?.unfinishedTopics) || 0;
    const tasks = Number(summary?.unfinishedTasks) || 0;
    if (topics > 0 || tasks > 0) {
      return `This will also complete ${topics} ${topics === 1 ? 'topic' : 'topics'} and ${tasks} sub-${tasks === 1 ? 'task' : 'tasks'}. Continue?`;
    }
    return null;
  }
  return null;
}

export async function fetchUnfinishedChildrenSummary({
  reminder,
  session,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  getCachedDataImpl = getCachedData,
} = {}) {
  const result = { unfinishedMilestones: 0, unfinishedTopics: 0, unfinishedTasks: 0 };
  if (!reminder) return result;

  const userId = session?.user?.id;
  const token = session?.access_token;
  const type = String(reminder.target_type || '').toLowerCase();
  const goalId = reminder.goal_id || reminder.goalId || null;
  const milestoneId = reminder.milestone_id || reminder.milestoneId || null;
  const journeyId = reminder.journey_id || reminder.journeyId || null;
  const topicId = reminder.topic_id || reminder.topicId || null;

  if (type === 'goal' && goalId && !milestoneId) {
    if (typeof reminder.unfinished_milestones_count === 'number') {
      result.unfinishedMilestones = Math.max(0, reminder.unfinished_milestones_count);
      return result;
    }
    if (userId) {
      try {
        const cachedMs = await getCachedDataImpl(userId, 'milestones');
        if (Array.isArray(cachedMs)) {
          result.unfinishedMilestones = cachedMs.filter((m) => m.goal_id === goalId && !m.completed).length;
        }
      } catch {}
    }
    if (token && fetchImpl) {
      try {
        const res = await fetchImpl('/api/milestones', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const allMs = await res.json().catch(() => []);
          if (Array.isArray(allMs)) {
            result.unfinishedMilestones = allMs.filter((m) => m.goal_id === goalId && !m.completed).length;
          }
        }
      } catch {}
    }
    return result;
  }

  if ((type === 'learning_journey' || type === 'learning') && journeyId && !topicId) {
    if (typeof reminder.unfinished_topics_count === 'number' || typeof reminder.unfinished_tasks_count === 'number') {
      result.unfinishedTopics = Math.max(0, Number(reminder.unfinished_topics_count) || 0);
      result.unfinishedTasks = Math.max(0, Number(reminder.unfinished_tasks_count) || 0);
      return result;
    }
    if (userId) {
      try {
        const cachedDetail = await getCachedDataImpl(userId, 'learning_journey', journeyId);
        const topics = cachedDetail?.topics;
        if (Array.isArray(topics)) {
          result.unfinishedTopics = topics.filter((t) => t.status !== 'Completed').length;
          result.unfinishedTasks = topics.flatMap((t) => t.tasks || []).filter((tk) => !tk.completed).length;
        } else {
          const cachedHub = await getCachedDataImpl(userId, 'learning_hub');
          const j = cachedHub?.journeys?.find((item) => item.id === journeyId);
          if (j && Array.isArray(j.topics)) {
            result.unfinishedTopics = j.topics.filter((t) => t.status !== 'Completed').length;
            result.unfinishedTasks = j.topics.flatMap((t) => t.tasks || []).filter((tk) => !tk.completed).length;
          }
        }
      } catch {}
    }
    if (token && fetchImpl) {
      try {
        const res = await fetchImpl(`/api/learning?action=journey_detail&id=${journeyId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const detail = await res.json().catch(() => null);
          const topics = detail?.topics;
          if (Array.isArray(topics)) {
            result.unfinishedTopics = topics.filter((t) => t.status !== 'Completed').length;
            result.unfinishedTasks = topics.flatMap((t) => t.tasks || []).filter((tk) => !tk.completed).length;
          }
        }
      } catch {}
    }
  }

  return result;
}
