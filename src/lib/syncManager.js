/**
 * HabiZ Background Offline Synchronization Manager
 *
 * Implements a single-flight, idempotent synchronization engine that replays
 * offline transactional operations when network connectivity is verified.
 */

import { Capacitor } from '@capacitor/core';
import {
  getPendingActions,
  updateActionStatus,
  deleteAction,
  getQueueStats,
  resetStuckActions,
  resetNetworkStuckActions,
  reconcileSyncedActions,
} from './offlineDb.js';
import { getOnlineStatus, verifyServerReachability } from './networkStatus.js';
import refreshSessionOnce from './refreshSessionOnce.js';
import supabase from './supabase.js';
import {
  reconcileBackgroundSync,
  acquireNativeReplayLease,
  releaseNativeReplayLease,
} from './backgroundSync.js';

export const MAX_RETRY_ATTEMPTS = 5;
export const FETCH_TIMEOUT_MS = 20000;
export const SYNC_STALE_LOCK_MS = 60000;

let isSyncRunning = false;
let syncStartedAt = 0;
let lastSyncTimestamp = null;
const syncListeners = new Set();

export function __resetSyncStateForTests() {
  isSyncRunning = false;
  syncStartedAt = 0;
  lastSyncTimestamp = null;
}

export function getIsSyncRunning() {
  return isSyncRunning;
}

async function fetchWithTimeout(url, options, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, controller ? { ...options, signal: controller.signal } : options);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function markRetryOrStuck(action, errorMessage, userId, errorCategory = 'server', updateStatusFn = updateActionStatus) {
  const nextRetries = (action.retries || 0) + 1;
  if (nextRetries >= MAX_RETRY_ATTEMPTS) {
    console.error(`[SyncManager] Action ${action.id} reached max retries (${MAX_RETRY_ATTEMPTS}); marking as stuck.`);
    await updateStatusFn(action.id, 'stuck', `${errorMessage} (max ${MAX_RETRY_ATTEMPTS} retries reached)`, {
      incrementRetry: true,
      errorCategory,
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('habittracker-sync-stuck', {
          detail: { actionId: action.id, userId, retries: nextRetries, error: errorMessage },
        })
      );
    }
    return 'stuck';
  }
  await updateStatusFn(action.id, 'pending', errorMessage, {
    incrementRetry: true,
    errorCategory,
  });
  return 'pending';
}

/**
 * Executes a single queued action against the backend API.
 */
async function processAction(action, accessToken, opts = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${accessToken}`,
    'X-Client-Idempotency-Key': action.idempotencyKey || action.id,
  };

  const { actionType, payload } = action;

  if (actionType === 'TRACK_HABIT') {
    const body = {
      habit_id: payload.habit_id,
      completion_date: payload.completion_date || payload.date,
      status: payload.status,
    };
    if (payload.quantity_completed !== undefined) {
      body.action = 'set';
      body.amount = payload.quantity_completed;
      body.quantity_completed = payload.quantity_completed;
    } else if (payload.action) {
      body.action = payload.action;
      if (payload.amount !== undefined) body.amount = payload.amount;
    }
    return await fetchWithTimeout('/api/tracking', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, opts);
  }

  if (actionType === 'UPDATE_GOAL') {
    return await fetchWithTimeout('/api/goals', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        id: payload.id || payload.goal_id,
        ...(payload.current_value !== undefined ? { current_value: payload.current_value } : {}),
        status: payload.status,
      }),
    }, opts);
  }

  if (actionType === 'UPDATE_MILESTONE') {
    return await fetchWithTimeout('/api/milestones', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        id: payload.id || payload.milestone_id,
        completed: Boolean(payload.completed),
      }),
    }, opts);
  }

  if (actionType === 'UPDATE_TOPIC') {
    return await fetchWithTimeout('/api/learning?action=update_topic', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        id: payload.id || payload.topic_id,
        status: payload.status || 'Completed',
      }),
    }, opts);
  }

  if (actionType === 'UPDATE_JOURNEY') {
    return await fetchWithTimeout('/api/learning?action=update_journey', {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        id: payload.id || payload.journey_id,
        status: payload.status || 'Completed',
      }),
    }, opts);
  }

  if (actionType === 'UPDATE_REMINDER') {
    return await fetchWithTimeout('/api/reminders', {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    }, opts);
  }

  if (actionType === 'CREATE_REMINDER') {
    return await fetchWithTimeout('/api/reminders', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    }, opts);
  }

  if (actionType === 'TOGGLE_TASK') {
    return await fetchWithTimeout('/api/learning?action=toggle_task', {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    }, opts);
  }

  if (actionType === 'DELETE_HABIT') {
    return await fetchWithTimeout('/api/habits', {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ id: payload.id }),
    }, opts);
  }

  if (actionType === 'DELETE_GOAL') {
    return await fetchWithTimeout('/api/goals', {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ id: payload.id }),
    }, opts);
  }

  if (actionType === 'DELETE_MILESTONE') {
    return await fetchWithTimeout('/api/milestones', {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ id: payload.id }),
    }, opts);
  }

  if (actionType === 'DELETE_JOURNEY') {
    return await fetchWithTimeout('/api/learning', {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ id: payload.id, type: 'journey' }),
    }, opts);
  }

  if (actionType === 'DELETE_TOPIC') {
    return await fetchWithTimeout('/api/learning', {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ id: payload.id, type: 'topic' }),
    }, opts);
  }

  // Unknown action fallback
  return new Response(JSON.stringify({ error: `Unknown action type: ${actionType}` }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Triggers synchronization of all pending actions for the active session.
 * @param {string} userId
 * @param {string} accessToken
 * @param {object} [deps] - optional overrides for unit testing
 * @returns {Promise<{ success: boolean, syncedCount: number, errorCount: number }>}
 */
export async function syncOfflineQueue(userId, accessToken, deps = {}) {
  const getPendingActionsFn = deps.getPendingActions || getPendingActions;
  const getQueueStatsFn = deps.getQueueStats || getQueueStats;
  const updateActionStatusFn = deps.updateActionStatus || updateActionStatus;
  const deleteActionFn = deps.deleteAction || deleteAction;
  const getOnlineStatusFn = deps.getOnlineStatus || getOnlineStatus;
  const verifyServerReachabilityFn = deps.verifyServerReachability || verifyServerReachability;
  const refreshSessionOnceFn = deps.refreshSessionOnce || refreshSessionOnce;
  const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  const timeoutMs = deps.timeoutMs ?? FETCH_TIMEOUT_MS;
  const staleLockMs = deps.staleLockMs ?? SYNC_STALE_LOCK_MS;
  const includeFailed = deps.includeFailed ?? true;
  const acquireReplayLeaseFn = deps.acquireReplayLease || acquireNativeReplayLease;
  const renewReplayLeaseFn = deps.renewReplayLease || acquireReplayLeaseFn;
  const releaseReplayLeaseFn = deps.releaseReplayLease || releaseNativeReplayLease;
  const reconcileBackgroundSyncFn =
    deps.reconcileBackgroundSync ||
    (() =>
      reconcileBackgroundSync({
        supabaseClient: supabase,
        reconcileQueueFn: deps.reconcileSyncedActions || reconcileSyncedActions,
      }));

  if (!userId || !accessToken) {
    return { success: false, syncedCount: 0, errorCount: 0 };
  }

  // Ensure network is genuinely reachable before attempting sync
  if (!getOnlineStatusFn()) {
    const reachable = await verifyServerReachabilityFn(6000);
    if (!reachable) {
      console.log('[SyncManager] Cannot sync: offline.');
      return { success: false, syncedCount: 0, errorCount: 0 };
    }
  }

  if (isSyncRunning) {
    if (syncStartedAt > 0 && (Date.now() - syncStartedAt) > staleLockMs) {
      console.warn('[SyncManager] Stale sync lock detected (>60s); resetting lock and continuing.');
      isSyncRunning = false;
      syncStartedAt = 0;
    } else {
      console.log('[SyncManager] Sync already in flight. Skipping duplicate trigger.');
      return { success: true, syncedCount: 0, errorCount: 0 };
    }
  }

  // Acquire lock FIRST before reading the queue so concurrent calls never duplicate uploads
  isSyncRunning = true;
  syncStartedAt = Date.now();

  let syncedCount = 0;
  let errorCount = 0;
  let currentToken = accessToken;
  let leaseAcquired = false;

  try {
    const leaseGranted = await acquireReplayLeaseFn();
    if (!leaseGranted) {
      console.log('[SyncManager] Native worker holds replay lease; skipping foreground cycle.');
      return { success: true, syncedCount: 0, errorCount: 0, skippedForLease: true };
    }
    leaseAcquired = true;

    const reconcileRes = await reconcileBackgroundSyncFn().catch(() => null);
    if (reconcileRes?.adoptedAccessToken) {
      currentToken = reconcileRes.adoptedAccessToken;
    }

    const pendingActions = await getPendingActionsFn(userId, { includeFailed });
    if (!pendingActions || pendingActions.length === 0) {
      isSyncRunning = false;
      syncStartedAt = 0;
      await notifySyncListeners(userId, { lastCycleSyncedCount: 0 }, getQueueStatsFn);
      return { success: true, syncedCount: 0, errorCount: 0 };
    }

    await notifySyncListeners(userId, {}, getQueueStatsFn);

    console.log(`[SyncManager] Replaying ${pendingActions.length} pending offline actions...`);

    for (const action of pendingActions) {
      await updateActionStatusFn(action.id, 'syncing');

      try {
        let response = await processAction(action, currentToken, { fetchImpl, timeoutMs });

        // 401 Unauthorized: token expired -> attempt session refresh and retry once
        if (response.status === 401) {
          console.warn('[SyncManager] Received 401. Attempting session refresh...');
          const { session: refreshedSession, error: refreshError } = await refreshSessionOnceFn();
          if (refreshedSession?.access_token) {
            currentToken = refreshedSession.access_token;
            response = await processAction(action, currentToken, { fetchImpl, timeoutMs });

            // If retry after refresh still returns 401, keep pending (never mark failed, do not consume retries)
            if (response.status === 401) {
              console.warn('[SyncManager] Action still 401 after token refresh. Keeping pending.');
              await updateActionStatusFn(action.id, 'pending', 'Auth unauthorized after refresh', {
                incrementRetry: false,
                errorCategory: 'auth',
              });
              errorCount++;
              break;
            }
          } else {
            console.warn('[SyncManager] Session refresh failed:', refreshError);
            await updateActionStatusFn(action.id, 'pending', 'Session expired, waiting for login', {
              incrementRetry: false,
              errorCategory: 'auth',
            });
            errorCount++;
            break;
          }
        }

        if (response.ok) {
          // 2xx Success: server accepted the transaction
          await deleteActionFn(action.id);
          syncedCount++;

          // Emit domain events for UI components to refresh
          if (typeof window !== 'undefined') {
            if (action.actionType === 'TRACK_HABIT') {
              window.dispatchEvent(
                new CustomEvent('habittracker-stats-updated', { detail: { source: 'offline-sync' } })
              );
              if (action.payload.status) {
                window.dispatchEvent(
                  new CustomEvent('habittracker-entity-completed', {
                    detail: {
                      targetType: 'habit',
                      entityId: action.payload.habit_id,
                      date: action.payload.completion_date,
                    },
                  })
                );
              }
            } else if (
              action.actionType === 'UPDATE_GOAL' ||
              action.actionType === 'UPDATE_MILESTONE' ||
              action.actionType === 'UPDATE_TOPIC' ||
              action.actionType === 'UPDATE_JOURNEY' ||
              action.actionType === 'UPDATE_REMINDER' ||
              action.actionType === 'TOGGLE_TASK'
            ) {
              const targetType =
                action.actionType === 'UPDATE_GOAL' || action.actionType === 'UPDATE_MILESTONE'
                  ? 'goal'
                  : action.actionType === 'UPDATE_TOPIC'
                    ? 'learning_topic'
                    : action.actionType === 'UPDATE_JOURNEY'
                      ? 'learning_journey'
                      : null;
              const entityId = action.payload?.id || action.payload?.goal_id || action.payload?.milestone_id || action.payload?.topic_id || action.payload?.journey_id;
              const isDone = action.payload?.status === 'Completed' || action.payload?.completed === true;
              const isUndone = (action.payload?.status && action.payload.status !== 'Completed') || action.payload?.completed === false;
              if (targetType && entityId && isDone) {
                window.dispatchEvent(
                  new CustomEvent('habittracker-entity-completed', {
                    detail: { targetType, entityId, goalId: action.payload?.goal_id || null, source: 'offline-sync-goal' },
                  })
                );
              } else if (targetType && entityId && isUndone) {
                window.dispatchEvent(
                  new CustomEvent('habittracker-entity-uncompleted', {
                    detail: { targetType, entityId, goalId: action.payload?.goal_id || null, source: 'offline-sync-goal' },
                  })
                );
              }
              window.dispatchEvent(
                new CustomEvent('habittracker-stats-updated', { detail: { source: 'offline-sync-goal' } })
              );
              window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
            } else if (action.actionType?.startsWith('DELETE_')) {
              window.dispatchEvent(
                new CustomEvent('habittracker-stats-updated', { detail: { source: 'offline-sync-delete' } })
              );
              window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
            }
          }
        } else if (response.status === 429 || response.status === 408) {
          // 429 Rate limited or 408 Request Timeout: retry with backoff/cap before marking stuck
          console.warn(`[SyncManager] Transient rate limit or timeout (${response.status}). Retrying later.`);
          await markRetryOrStuck(action, `HTTP ${response.status}`, userId, 'server', updateActionStatusFn);
          errorCount++;
          break; // Stop further requests to avoid hammering or waiting
        } else if (response.status >= 400 && response.status < 500) {
          // 4xx Client/Validation Error (e.g. 400, 404, 409, 422): permanent failure (do not retry)
          const errData = await response.json().catch(() => ({}));
          const errMsg = errData.error || `Server rejected with ${response.status}`;
          console.warn(`[SyncManager] Action ${action.id} failed validation:`, errMsg);
          await updateActionStatusFn(action.id, 'failed', errMsg, {
            incrementRetry: false,
            errorCategory: 'validation',
          });
          errorCount++;
        } else {
          // 5xx Server Error: retry with cap before marking stuck
          console.warn(`[SyncManager] Server error ${response.status}. Retrying later.`);
          await markRetryOrStuck(action, `HTTP ${response.status}`, userId, 'server', updateActionStatusFn);
          errorCount++;
          break; // Stop further requests if server is unhealthy
        }
      } catch (networkErr) {
        if (networkErr?.name === 'AbortError') {
          console.warn('[SyncManager] Fetch timed out during action sync; marking retryable.');
          await markRetryOrStuck(action, 'Request timed out', userId, 'network', updateActionStatusFn);
        } else {
          // Network dropped mid-sync: preserve work WITHOUT consuming server-error retries
          console.warn('[SyncManager] Network dropped during action sync:', networkErr);
          await updateActionStatusFn(action.id, 'pending', 'Network disconnected', {
            incrementRetry: false,
            errorCategory: 'network',
          });
        }
        errorCount++;
        break;
      }

      // Renew JS replay lease after each item so worker waits while large foreground syncs run
      await renewReplayLeaseFn().catch(() => {});
    }

    lastSyncTimestamp = new Date();
  } catch (err) {
    console.warn('[SyncManager] Sync cycle aborted unexpectedly:', err);
    errorCount++;
  } finally {
    if (leaseAcquired) {
      await releaseReplayLeaseFn().catch(() => {});
    }
    isSyncRunning = false;
    syncStartedAt = 0;
    await notifySyncListeners(userId, { lastCycleSyncedCount: syncedCount }, getQueueStatsFn);
  }

  return { success: errorCount === 0, syncedCount, errorCount };
}

export async function retryStuckSyncQueue(userId, accessToken) {
  if (!userId || !accessToken) {
    return { success: false, syncedCount: 0, errorCount: 0 };
  }
  await resetStuckActions(userId);
  return await syncOfflineQueue(userId, accessToken);
}

async function notifySyncListeners(userId, extraDetail = {}, getQueueStatsFn = getQueueStats) {
  let stats = { pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 };
  try {
    stats = (await getQueueStatsFn(userId)) || stats;
  } catch (e) {
    console.warn('[SyncManager] Failed reading queue stats for notification:', e);
  }
  const currentIsSyncing = Boolean(isSyncRunning);
  const detail = {
    isSyncing: currentIsSyncing,
    pendingCount: stats.pending,
    syncingCount: stats.syncing,
    failedCount: stats.failed,
    stuckCount: stats.stuck || 0,
    totalQueued: stats.total,
    lastSyncTimestamp,
    lastCycleSyncedCount: extraDetail.lastCycleSyncedCount ?? 0,
    ...extraDetail,
  };

  for (const listener of syncListeners) {
    try {
      listener(detail);
    } catch (e) {
      console.warn('[SyncManager] Listener error:', e);
    }
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('habiz-sync-status', { detail }));
  }
}

/**
 * Subscribes to synchronization lifecycle updates.
 */
export function subscribeSyncStatus(userId, callback) {
  syncListeners.add(callback);
  notifySyncListeners(userId);
  return () => syncListeners.delete(callback);
}

/**
 * Single Sync Owner: orchestrates automated queue sync across reconnect,
 * app resume, SW triggers, and best-effort 30s foreground intervals.
 */
async function attemptAutoSync() {
  try {
    if (!Capacitor.isNativePlatform()) return;
    await reconcileBackgroundSync({
      supabaseClient: supabase,
      reconcileQueueFn: reconcileSyncedActions,
    });
    const stored = Object.keys(localStorage).find((k) => k.startsWith('sb-') && k.endsWith('-auth-token'));
    if (stored) {
      const sessionData = JSON.parse(localStorage.getItem(stored) || '{}');
      if (sessionData?.access_token && sessionData?.user?.id) {
        await resetNetworkStuckActions(sessionData.user.id).catch(() => {});
        await syncOfflineQueue(sessionData.user.id, sessionData.access_token, { includeFailed: false });
      }
    }
  } catch {}
}

export function registerAutoSyncTriggers() {
  if (typeof window === 'undefined') return false;
  if (!Capacitor.isNativePlatform()) return false;

  window.addEventListener('habiz-connectivity-status', (e) => {
    if (e.detail?.isOnline) {
      attemptAutoSync();
    }
  });

  window.addEventListener('online', () => {
    attemptAutoSync();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && getOnlineStatus()) {
      attemptAutoSync();
    }
  });

  // Best-effort 30s foreground interval (not guaranteed Android background sync)
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible' && getOnlineStatus()) {
      attemptAutoSync();
    }
  }, 30000);

  // Listen to service worker TRIGGER_BACKGROUND_SYNC message
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'TRIGGER_BACKGROUND_SYNC') {
        attemptAutoSync();
      }
    });
  }

  return true;
}

if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
  registerAutoSyncTriggers();
}
