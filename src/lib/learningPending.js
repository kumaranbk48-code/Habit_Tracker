export const TEMP_TOPIC_PREFIX = 'temp_topic_';
export const TEMP_TASK_PREFIX = 'temp_task_';

export const PENDING_TOPIC_ERROR = 'Topic is still saving to the server. Please wait a moment.';
export const PENDING_TASK_ERROR = 'Subtask is still saving to the server. Please wait a moment.';

/** Return true when an ID represents an unsaved client-side temporary learning entity. */
export function isTempLearningId(id) {
  return (
    typeof id === 'string' &&
    (id.startsWith(TEMP_TOPIC_PREFIX) || id.startsWith(TEMP_TASK_PREFIX))
  );
}

/** Generate a temporary client ID for an optimistic topic or task. */
export function createTempLearningId(prefix = TEMP_TOPIC_PREFIX) {
  const suffix =
    typeof globalThis?.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  return `${prefix}${suffix}`;
}

/** Return true when a topic object is still awaiting persisted server confirmation. */
export function isPendingLearningTopic(topic) {
  return Boolean(topic && (topic.isPending || isTempLearningId(topic.id)));
}

/** Return true when a task object is still awaiting persisted server confirmation. */
export function isPendingLearningTask(task) {
  return Boolean(task && (task.isPending || isTempLearningId(task.id)));
}

/** Resolve any mapped temporary ID to its persisted server UUID (if already reconciled). */
export function resolvePersistedLearningId(id, tempIdMap = null) {
  if (!id || !tempIdMap) return id;
  let current = id;
  const visited = new Set();
  while (typeof current === 'string' && !visited.has(current)) {
    visited.add(current);
    const next = typeof tempIdMap.get === 'function' ? tempIdMap.get(current) : tempIdMap[current];
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

/** Return a block result when an action targets a topic that has not saved on the server yet. */
export function getTopicActionBlockReason(topicId, journeyTopics = [], tempIdMap = null) {
  const resolvedId = resolvePersistedLearningId(topicId, tempIdMap);
  if (!resolvedId || isTempLearningId(resolvedId)) {
    return { ok: false, pending: true, error: PENDING_TOPIC_ERROR };
  }
  const match = (journeyTopics || []).find(
    (t) => t && (t.id === resolvedId || t.id === topicId || t._tempId === topicId)
  );
  if (match && isPendingLearningTopic(match)) {
    return { ok: false, pending: true, error: PENDING_TOPIC_ERROR };
  }
  return null;
}

/** Return a block result when an action targets a subtask that has not saved on the server yet. */
export function getTaskActionBlockReason(taskId, journeyTopics = [], tempIdMap = null) {
  const resolvedId = resolvePersistedLearningId(taskId, tempIdMap);
  if (!resolvedId || isTempLearningId(resolvedId)) {
    return { ok: false, pending: true, error: PENDING_TASK_ERROR };
  }
  for (const topic of journeyTopics || []) {
    const task = (topic?.tasks || []).find(
      (tk) => tk && (tk.id === resolvedId || tk.id === taskId || tk._tempId === taskId)
    );
    if (task && isPendingLearningTask(task)) {
      return { ok: false, pending: true, error: PENDING_TASK_ERROR };
    }
  }
  return null;
}

/** Replace an optimistic pending topic in journey detail state with the server-saved topic. */
export function reconcileSavedTopicInDetail(detail, tempTopicId, savedTopic) {
  if (!detail || !savedTopic?.id) return detail;
  let matched = false;
  const nextTopics = (detail.topics || []).map((t) => {
    if (t.id !== tempTopicId && t._tempId !== tempTopicId && t.id !== savedTopic.id) return t;
    matched = true;
    return {
      ...t,
      ...savedTopic,
      id: savedTopic.id,
      _tempId: t._tempId || tempTopicId,
      isPending: false,
      tasks: Array.isArray(savedTopic.tasks) ? savedTopic.tasks : (t.tasks || []),
      resources: Array.isArray(savedTopic.resources) ? savedTopic.resources : (t.resources || []),
      notes: Array.isArray(savedTopic.notes) ? savedTopic.notes : (t.notes || []),
    };
  });
  if (!matched) {
    nextTopics.push({
      ...savedTopic,
      _tempId: tempTopicId,
      isPending: false,
      tasks: Array.isArray(savedTopic.tasks) ? savedTopic.tasks : [],
      resources: Array.isArray(savedTopic.resources) ? savedTopic.resources : [],
      notes: Array.isArray(savedTopic.notes) ? savedTopic.notes : [],
    });
  }
  const nextJourney = detail.journey
    ? {
        ...detail.journey,
        ...(savedTopic.journey_status !== undefined ? { status: savedTopic.journey_status } : {}),
        ...(savedTopic.journey_pct !== undefined ? { completion_progress: savedTopic.journey_pct } : {}),
      }
    : detail.journey;
  return { ...detail, journey: nextJourney, topics: nextTopics };
}

/** Reconcile the currently selected workspace topic when its add_topic POST resolves. */
export function reconcileSavedTopicSelection(selectedTopic, tempTopicId, savedTopic) {
  if (!selectedTopic || !savedTopic?.id) return selectedTopic;
  if (
    selectedTopic.id !== tempTopicId &&
    selectedTopic._tempId !== tempTopicId &&
    selectedTopic.id !== savedTopic.id
  ) {
    return selectedTopic;
  }
  return {
    ...selectedTopic,
    ...savedTopic,
    id: savedTopic.id,
    _tempId: selectedTopic._tempId || tempTopicId,
    isPending: false,
    tasks: Array.isArray(savedTopic.tasks) ? savedTopic.tasks : (selectedTopic.tasks || []),
    resources: Array.isArray(savedTopic.resources) ? savedTopic.resources : (selectedTopic.resources || []),
    notes: Array.isArray(savedTopic.notes) ? savedTopic.notes : (selectedTopic.notes || []),
  };
}

/** Preserve still-pending local topics if a background GET finishes before their POST resolves. */
export function mergeDetailWithPendingTopics(freshDetail, currentDetail) {
  if (!freshDetail) return freshDetail;
  const freshTopics = freshDetail.topics || [];
  const pendingLocals = (currentDetail?.topics || []).filter((t) => {
    if (!isPendingLearningTopic(t)) return false;
    return !freshTopics.some((f) => f.id === t.id || (t._tempId && f._tempId === t._tempId));
  });
  if (pendingLocals.length === 0) return freshDetail;
  return {
    ...freshDetail,
    topics: [...freshTopics, ...pendingLocals],
  };
}

/** Refresh selectedTopic against fresh server topics, mapping temporary topic IDs safely. */
export function reconcileSelectedTopicOnRefresh(prevSelectedTopic, freshTopics = [], tempIdMap = null) {
  if (!prevSelectedTopic) return null;
  const resolvedId = resolvePersistedLearningId(prevSelectedTopic.id, tempIdMap);
  const fresh = (freshTopics || []).find(
    (t) =>
      t.id === resolvedId ||
      t.id === prevSelectedTopic.id ||
      (prevSelectedTopic._tempId && t.id === resolvePersistedLearningId(prevSelectedTopic._tempId, tempIdMap))
  );
  if (!fresh) {
    return prevSelectedTopic;
  }
  return {
    ...fresh,
    isPending: false,
    tasks: fresh.tasks || [],
    resources: fresh.resources || [],
    notes: fresh.notes || [],
  };
}

function patchTaskListWithSaved(tasks = [], tempTaskId, savedTask) {
  let matched = false;
  const mapped = tasks.map((tk) => {
    if (tk.id !== tempTaskId && tk._tempId !== tempTaskId && tk.id !== savedTask.id) return tk;
    matched = true;
    return { ...tk, ...savedTask, id: savedTask.id, _tempId: tk._tempId || tempTaskId, isPending: false };
  });
  if (!matched) {
    mapped.push({ ...savedTask, _tempId: tempTaskId, isPending: false });
  }
  return mapped;
}

/** Replace an optimistic pending task inside topics array with the saved server task. */
export function reconcileSavedTaskInTopics(topics = [], resolvedTopicId, tempTaskId, savedTask) {
  if (!savedTask?.id) return topics;
  return topics.map((topic) =>
    topic.id === resolvedTopicId
      ? {
          ...topic,
          tasks: patchTaskListWithSaved(topic.tasks || [], tempTaskId, savedTask),
          ...(savedTask.topic_status !== undefined ? { status: savedTask.topic_status } : {}),
          ...(savedTask.topic_pct !== undefined ? { completion_progress: savedTask.topic_pct } : {}),
        }
      : topic
  );
}

/** Replace an optimistic pending task in selectedTopic with the saved server task. */
export function reconcileSavedTaskSelection(selectedTopic, resolvedTopicId, tempTaskId, savedTask) {
  if (!selectedTopic || selectedTopic.id !== resolvedTopicId || !savedTask?.id) return selectedTopic;
  return {
    ...selectedTopic,
    tasks: patchTaskListWithSaved(selectedTopic.tasks || [], tempTaskId, savedTask),
    ...(savedTask.topic_status !== undefined ? { status: savedTask.topic_status } : {}),
    ...(savedTask.topic_pct !== undefined ? { completion_progress: savedTask.topic_pct } : {}),
  };
}

/** Execute add_topic with pending marking, duplicate guard, res.ok verification, and navigation safety. */
export async function runAddTopicAction({
  journeyId,
  title,
  session,
  isOnline = true,
  tempIdMap = new Map(),
  inFlightKeys = new Set(),
  createTempId = () => createTempLearningId(TEMP_TOPIC_PREFIX),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  getCurrentJourneyId = () => journeyId,
  applyOptimisticTopic,
  reconcileSavedTopic,
  rollbackTempTopic,
} = {}) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'Topic title is required.', preservedTitle: '' };
  }
  if (!session?.access_token || !journeyId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.', preservedTitle: trimmed };
  }
  if (!isOnline) {
    return {
      ok: false,
      offline: true,
      error: "You're offline. Connect to add a topic.",
      preservedTitle: trimmed,
    };
  }

  const dedupeKey = `add_topic:${journeyId}:${trimmed}`;
  if (inFlightKeys.has(dedupeKey)) {
    return { ok: false, duplicate: true, error: 'Topic is already being saved.', preservedTitle: trimmed };
  }
  inFlightKeys.add(dedupeKey);

  const tempTopicId = createTempId();
  const tempTopic = {
    id: tempTopicId,
    _tempId: tempTopicId,
    journey_id: journeyId,
    phase_id: null,
    title: trimmed,
    description: '',
    priority: 'Medium',
    status: 'Not Started',
    completion_progress: 0,
    understanding_progress: 0,
    order_index: Date.now(),
    created_at: new Date().toISOString(),
    isPending: true,
    tasks: [],
    resources: [],
    notes: [],
  };
  applyOptimisticTopic?.(tempTopic);

  try {
    const res = await fetchImpl('/api/learning?action=add_topic', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ journey_id: journeyId, title: trimmed }),
    });

    if (getCurrentJourneyId && getCurrentJourneyId() !== journeyId) {
      return { ok: false, aborted: true, error: null, preservedTitle: trimmed };
    }

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      rollbackTempTopic?.(tempTopicId);
      return {
        ok: false,
        error: errJson?.error || 'Failed to add topic.',
        preservedTitle: trimmed,
      };
    }

    const savedTopic = await res.json().catch(() => null);
    if (!savedTopic?.id) {
      rollbackTempTopic?.(tempTopicId);
      return { ok: false, error: 'Invalid server response while saving topic.', preservedTitle: trimmed };
    }

    tempIdMap.set(tempTopicId, savedTopic.id);
    reconcileSavedTopic?.(tempTopicId, savedTopic);
    return { ok: true, topic: savedTopic, tempTopicId };
  } catch {
    if (getCurrentJourneyId && getCurrentJourneyId() !== journeyId) {
      return { ok: false, aborted: true, error: null, preservedTitle: trimmed };
    }
    rollbackTempTopic?.(tempTopicId);
    return {
      ok: false,
      error: 'Network error — failed to add topic.',
      preservedTitle: trimmed,
    };
  } finally {
    inFlightKeys.delete(dedupeKey);
  }
}

/** Execute add_task after confirming topic persistence, blocking temp IDs and restoring on failure. */
export async function runAddTaskAction({
  journeyId,
  topicId,
  title,
  session,
  isOnline = true,
  journeyTopics = [],
  tempIdMap = new Map(),
  inFlightKeys = new Set(),
  createTempId = () => createTempLearningId(TEMP_TASK_PREFIX),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  getCurrentJourneyId = () => journeyId,
  applyOptimisticTask,
  reconcileSavedTask,
  rollbackTempTask,
} = {}) {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'Task title is required.', preservedTitle: '' };
  }

  const resolvedTopicId = resolvePersistedLearningId(topicId, tempIdMap);
  const blockReason = getTopicActionBlockReason(topicId, journeyTopics, tempIdMap);
  if (blockReason) {
    return { ...blockReason, preservedTitle: trimmed };
  }
  if (!session?.access_token || !journeyId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.', preservedTitle: trimmed };
  }
  if (!isOnline) {
    return {
      ok: false,
      offline: true,
      error: "You're offline. Connect to add a subtask.",
      preservedTitle: trimmed,
    };
  }

  const dedupeKey = `add_task:${resolvedTopicId}:${trimmed}`;
  if (inFlightKeys.has(dedupeKey)) {
    return { ok: false, duplicate: true, error: 'Subtask is already being saved.', preservedTitle: trimmed };
  }
  inFlightKeys.add(dedupeKey);

  const tempTaskId = createTempId();
  const tempTask = {
    id: tempTaskId,
    _tempId: tempTaskId,
    topic_id: resolvedTopicId,
    journey_id: journeyId,
    title: trimmed,
    completed: false,
    isPending: true,
  };
  applyOptimisticTask?.(resolvedTopicId, tempTask);

  try {
    const res = await fetchImpl('/api/learning?action=add_task', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ topic_id: resolvedTopicId, journey_id: journeyId, title: trimmed }),
    });

    if (getCurrentJourneyId && getCurrentJourneyId() !== journeyId) {
      return { ok: false, aborted: true, error: null, preservedTitle: trimmed };
    }

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      rollbackTempTask?.(resolvedTopicId, tempTaskId);
      return {
        ok: false,
        error: errJson?.error || 'Failed to add subtask.',
        preservedTitle: trimmed,
      };
    }

    const savedTask = await res.json().catch(() => null);
    if (!savedTask?.id) {
      rollbackTempTask?.(resolvedTopicId, tempTaskId);
      return { ok: false, error: 'Invalid server response while saving subtask.', preservedTitle: trimmed };
    }

    tempIdMap.set(tempTaskId, savedTask.id);
    reconcileSavedTask?.(resolvedTopicId, tempTaskId, savedTask);
    return { ok: true, task: savedTask, tempTaskId, resolvedTopicId };
  } catch {
    if (getCurrentJourneyId && getCurrentJourneyId() !== journeyId) {
      return { ok: false, aborted: true, error: null, preservedTitle: trimmed };
    }
    rollbackTempTask?.(resolvedTopicId, tempTaskId);
    return {
      ok: false,
      error: 'Network error — failed to add subtask.',
      preservedTitle: trimmed,
    };
  } finally {
    inFlightKeys.delete(dedupeKey);
  }
}

/** Execute add_resource against a persisted topic ID, preserving inputs on failure. */
export async function runAddResourceAction({
  journeyId,
  topicId,
  title,
  url,
  resourceType = 'Website',
  session,
  isOnline = true,
  journeyTopics = [],
  tempIdMap = new Map(),
  inFlightKeys = new Set(),
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  getCurrentJourneyId = () => journeyId,
  applySavedResource,
} = {}) {
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  const trimmedUrl = typeof url === 'string' ? url.trim() : '';
  if (!trimmedTitle || !trimmedUrl) {
    return {
      ok: false,
      error: 'Resource title and URL are required.',
      preservedTitle: trimmedTitle,
      preservedUrl: trimmedUrl,
    };
  }

  const resolvedTopicId = resolvePersistedLearningId(topicId, tempIdMap);
  const blockReason = getTopicActionBlockReason(topicId, journeyTopics, tempIdMap);
  if (blockReason) {
    return { ...blockReason, preservedTitle: trimmedTitle, preservedUrl: trimmedUrl };
  }
  if (!session?.access_token || !journeyId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.', preservedTitle: trimmedTitle, preservedUrl: trimmedUrl };
  }
  if (!isOnline) {
    return {
      ok: false,
      offline: true,
      error: "You're offline. Connect to add a resource.",
      preservedTitle: trimmedTitle,
      preservedUrl: trimmedUrl,
    };
  }

  const dedupeKey = `add_resource:${resolvedTopicId}:${trimmedTitle}:${trimmedUrl}`;
  if (inFlightKeys.has(dedupeKey)) {
    return {
      ok: false,
      duplicate: true,
      error: 'Resource is already being saved.',
      preservedTitle: trimmedTitle,
      preservedUrl: trimmedUrl,
    };
  }
  inFlightKeys.add(dedupeKey);

  try {
    const res = await fetchImpl('/api/learning?action=add_resource', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({
        journey_id: journeyId,
        topic_id: resolvedTopicId,
        title: trimmedTitle,
        url: trimmedUrl,
        resource_type: resourceType,
      }),
    });

    if (getCurrentJourneyId && getCurrentJourneyId() !== journeyId) {
      return { ok: false, aborted: true, error: null, preservedTitle: trimmedTitle, preservedUrl: trimmedUrl };
    }

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return {
        ok: false,
        error: errJson?.error || 'Failed to add resource.',
        preservedTitle: trimmedTitle,
        preservedUrl: trimmedUrl,
      };
    }

    const savedResource = await res.json().catch(() => null);
    if (!savedResource?.id) {
      return {
        ok: false,
        error: 'Invalid server response while saving resource.',
        preservedTitle: trimmedTitle,
        preservedUrl: trimmedUrl,
      };
    }

    applySavedResource?.(resolvedTopicId, savedResource);
    return { ok: true, resource: savedResource, resolvedTopicId };
  } catch {
    return {
      ok: false,
      error: 'Network error — failed to add resource.',
      preservedTitle: trimmedTitle,
      preservedUrl: trimmedUrl,
    };
  } finally {
    inFlightKeys.delete(dedupeKey);
  }
}
