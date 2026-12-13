import { saveCachedData } from './offlineDb.js';
import { getOnlineStatus } from './networkStatus.js';
import { isTempLearningId, PENDING_TOPIC_ERROR } from './learningPending.js';

export const OFFLINE_NOTES_MESSAGE = "You're offline. Notes can be changed when you're back online";

export async function addLearningNote({
  journeyId,
  topicId,
  content,
  session,
  isOnline = typeof getOnlineStatus === 'function' ? getOnlineStatus() : true,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  saveCachedDataImpl = saveCachedData,
  currentDetail = null,
} = {}) {
  if (!session?.access_token || !journeyId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.' };
  }
  if (isTempLearningId(topicId)) {
    return { ok: false, pending: true, error: PENDING_TOPIC_ERROR };
  }
  if (!isOnline) {
    return { ok: false, offline: true, error: OFFLINE_NOTES_MESSAGE };
  }

  try {
    const res = await fetchImpl('/api/learning?action=add_note', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ journey_id: journeyId, topic_id: topicId, content }),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return { ok: false, error: errJson?.error || 'Failed to save note.' };
    }

    const savedNote = await res.json();
    const userId = session?.user?.id;
    let nextDetail = currentDetail;
    if (currentDetail) {
      nextDetail = {
        ...currentDetail,
        topics: (currentDetail.topics || []).map((t) =>
          t.id === topicId ? { ...t, notes: [savedNote, ...(t.notes || [])] } : t
        ),
      };
      if (userId) {
        await saveCachedDataImpl(userId, 'learning_journey', nextDetail, journeyId);
      }
    }
    return { ok: true, note: savedNote, nextDetail };
  } catch {
    return { ok: false, error: 'Network error — failed to save note.' };
  }
}

export async function editLearningNote({
  journeyId,
  noteId,
  content,
  session,
  isOnline = typeof getOnlineStatus === 'function' ? getOnlineStatus() : true,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  saveCachedDataImpl = saveCachedData,
  currentDetail = null,
} = {}) {
  if (!session?.access_token || !journeyId || !noteId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.' };
  }
  if (!isOnline) {
    return { ok: false, offline: true, error: OFFLINE_NOTES_MESSAGE };
  }

  try {
    const res = await fetchImpl('/api/learning?action=update_note', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ id: noteId, content }),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return { ok: false, error: errJson?.error || 'Failed to update note.' };
    }

    const updatedNote = await res.json();
    const userId = session?.user?.id;
    let nextDetail = currentDetail;
    if (currentDetail) {
      nextDetail = {
        ...currentDetail,
        topics: (currentDetail.topics || []).map((t) => ({
          ...t,
          notes: (t.notes || []).map((n) => (n.id === noteId ? { ...n, ...updatedNote } : n)),
        })),
      };
      if (userId) {
        await saveCachedDataImpl(userId, 'learning_journey', nextDetail, journeyId);
      }
    }
    return { ok: true, note: updatedNote, nextDetail };
  } catch {
    return { ok: false, error: 'Network error — failed to update note.' };
  }
}

export async function deleteLearningNote({
  journeyId,
  noteId,
  session,
  isOnline = typeof getOnlineStatus === 'function' ? getOnlineStatus() : true,
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  saveCachedDataImpl = saveCachedData,
  currentDetail = null,
} = {}) {
  if (!session?.access_token || !noteId || !fetchImpl) {
    return { ok: false, error: 'Not signed in.' };
  }
  if (!isOnline) {
    return { ok: false, offline: true, error: OFFLINE_NOTES_MESSAGE };
  }

  try {
    const res = await fetchImpl('/api/learning', {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ id: noteId, type: 'note' }),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      return { ok: false, error: errJson?.error || 'Failed to delete note.' };
    }

    const userId = session?.user?.id;
    let nextDetail = currentDetail;
    if (currentDetail) {
      nextDetail = {
        ...currentDetail,
        topics: (currentDetail.topics || []).map((t) => ({
          ...t,
          notes: (t.notes || []).filter((n) => n.id !== noteId),
        })),
      };
      if (userId && journeyId) {
        await saveCachedDataImpl(userId, 'learning_journey', nextDetail, journeyId);
      }
    }
    return { ok: true, nextDetail };
  } catch {
    return { ok: false, error: 'Network error — failed to delete note.' };
  }
}
