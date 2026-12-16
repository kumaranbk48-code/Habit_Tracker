import {
  cancelNativeReminder,
  clearNativeHandledHabitDate,
  isNative as defaultIsNative,
  NativeAlarmScheduler,
} from './nativeNotifications.js';
import { unacknowledgeReminderForDate } from './goalReminderActions.js';
import { formatLocalYMD } from './goalReminderUtils.js';
import { getCachedData, saveCachedData } from './offlineDb.js';

function safeStorage() {
  if (typeof localStorage !== 'undefined') return localStorage;
  return null;
}

export function matchesDeletedEntity(reminder, { targetType, entityId, topicIds = [], milestoneIds = [] } = {}) {
  if (!reminder || !entityId) return false;
  const idStr = String(entityId);
  const type = String(targetType || '').toLowerCase();
  const topicSet = new Set((topicIds || []).map(String));
  const msSet = new Set((milestoneIds || []).map(String));

  if (type === 'habit') {
    return String(reminder.habit_id || reminder.habitId || '') === idStr;
  }
  if (type === 'milestone') {
    return String(reminder.milestone_id || reminder.milestoneId || '') === idStr;
  }
  if (type === 'goal') {
    if (String(reminder.goal_id || reminder.goalId || '') === idStr) return true;
    const msId = String(reminder.milestone_id || reminder.milestoneId || '');
    return Boolean(msId && msSet.has(msId));
  }
  if (type === 'learning_topic' || type === 'topic') {
    return String(reminder.topic_id || reminder.topicId || '') === idStr;
  }
  if (type === 'learning_journey' || type === 'learning' || type === 'journey') {
    if (String(reminder.journey_id || reminder.journeyId || '') === idStr) return true;
    const topId = String(reminder.topic_id || reminder.topicId || '');
    return Boolean(topId && topicSet.has(topId));
  }
  return false;
}

function clearStoredKeysForReminders(reminderIds, storage = safeStorage(), targetType = '', entityId = '') {
  if (String(targetType).toLowerCase() === 'habit' && entityId) {
    clearNativeHandledHabitDate(String(entityId), formatLocalYMD(), storage);
  }
  if (!storage || reminderIds.length === 0) return;

  const todayYMD = formatLocalYMD();
  for (const remId of reminderIds) {
    unacknowledgeReminderForDate(remId, todayYMD, storage);
  }

  const idSet = new Set(reminderIds.map(String));
  for (const key of ['habiz_acked_reminder_dates', 'habiz_deadline_catchup_dates']) {
    try {
      const raw = JSON.parse(storage.getItem(key) || '[]');
      if (Array.isArray(raw)) {
        const filtered = raw.filter((entry) => {
          const entryKey = String(entry?.key || '');
          const remPart = entryKey.split(':')[0];
          return !idSet.has(remPart);
        });
        storage.setItem(key, JSON.stringify(filtered));
      }
    } catch {}
  }

  try {
    const firedRaw = JSON.parse(storage.getItem('habiz_fired_reminder_keys_v1') || '{}');
    if (firedRaw && typeof firedRaw === 'object') {
      let modified = false;
      for (const k of Object.keys(firedRaw)) {
        const remPart = k.split('_')[0];
        if (idSet.has(remPart)) {
          delete firedRaw[k];
          modified = true;
        }
      }
      if (modified) {
        storage.setItem('habiz_fired_reminder_keys_v1', JSON.stringify(firedRaw));
      }
    }
  } catch {}
}

/**
 * Cancels native AlarmManager alarms, snoozes, cached reminders, and in-app keys for a deleted or paused entity
 * BEFORE sending the delete request so alarms stay silent even if the app is killed mid-delete.
 */
export async function cancelRemindersForEntity({
  targetType,
  entityId,
  topicIds = [],
  milestoneIds = [],
  reminders = null,
  session = null,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  getCachedDataImpl = getCachedData,
  saveCachedDataImpl = saveCachedData,
  cancelNativeReminderImpl = cancelNativeReminder,
  schedulerImpl = NativeAlarmScheduler,
  isNativeOverride = null,
  storage = safeStorage(),
  removeFromCache = true,
  emitDeletedEvent = true,
} = {}) {
  const nativeActive = isNativeOverride !== null ? Boolean(isNativeOverride) : defaultIsNative;
  const userId = session?.user?.id || null;
  const accessToken = session?.access_token || null;

  let cachedList = [];
  if (userId) {
    try {
      const cached = await getCachedDataImpl(userId, 'reminders');
      if (Array.isArray(cached)) cachedList = cached;
    } catch {}
  }

  let serverList = null;
  let usedCacheFallback = false;
  if (accessToken && fetchImpl) {
    try {
      const res = await fetchImpl('/api/reminders', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res?.ok) {
        const json = await res.json().catch(() => null);
        if (Array.isArray(json)) serverList = json;
      }
    } catch {
      usedCacheFallback = true;
    }
  }

  if (!serverList) {
    usedCacheFallback = true;
  }

  // Merge passed-in, server, and cached reminders cleanly without duplicates
  const combinedById = new Map();
  for (const sourceList of [reminders, cachedList, serverList]) {
    if (!Array.isArray(sourceList)) continue;
    for (const r of sourceList) {
      if (r?.id) combinedById.set(String(r.id), r);
    }
  }
  const allKnownReminders = Array.from(combinedById.values());

  const matchedReminders = allKnownReminders.filter((r) =>
    matchesDeletedEntity(r, { targetType, entityId, topicIds, milestoneIds })
  );
  const cancelledIds = matchedReminders.map((r) => String(r.id)).filter(Boolean);

  // Cancel native alarms & snoozes for the entity, child entities, and each matched reminder
  if (nativeActive) {
    for (const remId of cancelledIds) {
      await cancelNativeReminderImpl(remId, { accountId: userId }).catch(() => {});
      await schedulerImpl.cancelSnoozeForEntity?.({ entityId: '', reminderId: remId }).catch(() => {});
    }
    const entityIdsToKill = [entityId, ...(topicIds || []), ...(milestoneIds || [])]
      .filter(Boolean)
      .map(String);
    for (const eid of entityIdsToKill) {
      await schedulerImpl.cancelSnoozeForEntity?.({ entityId: eid, reminderId: '' }).catch(() => {});
    }
  }

  // Remove matched reminders from IndexedDB cache unless caller is only silencing (e.g. habit pause keeps reminder rows)
  if (removeFromCache && userId && Array.isArray(cachedList) && cancelledIds.length > 0) {
    try {
      const removeSet = new Set(cancelledIds);
      const remaining = cachedList.filter((r) => !removeSet.has(String(r?.id || '')));
      await saveCachedDataImpl(userId, 'reminders', remaining);
    } catch {}
  }

  clearStoredKeysForReminders(cancelledIds, storage, targetType, entityId);

  if (emitDeletedEvent && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(
      new CustomEvent('habittracker-entity-deleted', {
        detail: {
          targetType,
          entityId: String(entityId || ''),
          childIds: [...(topicIds || []), ...(milestoneIds || [])].map(String),
          reminderIds: cancelledIds,
        },
      })
    );
  }

  return {
    cancelledIds,
    removedCount: cancelledIds.length,
    usedCacheFallback,
  };
}
