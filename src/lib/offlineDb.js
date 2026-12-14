/**
 * HabiZ Offline Storage & Synchronization Database (IndexedDB)
 *
 * Provides transactional local persistence for:
 * 1. Application data caching (habits, tracking, goals, learning hub, reminders, stats)
 *    keyed per authenticated userId to guarantee strict multi-tenant separation.
 * 2. Idempotent Offline Synchronization Queue (deduplicated actions, status tracking,
 *    and replay capabilities upon network recovery).
 */

import { Capacitor } from '@capacitor/core';
import { isNativeBackgroundSyncEnabled, mirrorPendingActionsSnapshot } from './backgroundSync.js';

const DB_NAME = 'habiz_offline_db';
const DB_VERSION = 1;

const STORES = {
  CACHED_DATA: 'cached_data',
  SYNC_QUEUE: 'sync_queue',
};

let dbPromise = null;

export function __resetOfflineDbForTests() {
  dbPromise = null;
}

function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'habiz-op-' + Date.now().toString(36) + '-' + Math.random().toString(36).substring(2, 9);
}

/**
 * Initializes and upgrades the IndexedDB database.
 * @returns {Promise<IDBDatabase>}
 */
export function openOfflineDb() {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }

  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = request.result;

      // 1. Cached Application Data Store
      if (!db.objectStoreNames.contains(STORES.CACHED_DATA)) {
        const cacheStore = db.createObjectStore(STORES.CACHED_DATA, { keyPath: 'cacheKey' });
        cacheStore.createIndex('userId', 'userId', { unique: false });
        cacheStore.createIndex('dataType', 'dataType', { unique: false });
      }

      // 2. Offline Action Synchronization Queue
      if (!db.objectStoreNames.contains(STORES.SYNC_QUEUE)) {
        const queueStore = db.createObjectStore(STORES.SYNC_QUEUE, { keyPath: 'id' });
        queueStore.createIndex('userId', 'userId', { unique: false });
        queueStore.createIndex('status', 'status', { unique: false });
        queueStore.createIndex('idempotencyKey', 'idempotencyKey', { unique: false });
        queueStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      console.warn('[OfflineDb] Failed to open IndexedDB:', request.error);
      resolve(null);
    };
  });

  return dbPromise;
}

/**
 * Builds a standardized key for caching user-specific data.
 */
function makeCacheKey(userId, dataType, extraKey = '') {
  const cleanUser = String(userId || 'anonymous').trim();
  const cleanType = String(dataType || 'default').trim();
  const cleanExtra = String(extraKey || '').trim();
  return cleanExtra ? `${cleanUser}:${cleanType}:${cleanExtra}` : `${cleanUser}:${cleanType}`;
}

const OFFLINE_CACHE_SCHEMA_VERSION = 1;
const MAX_CACHE_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_CACHED_ENTRIES_PER_USER = 80;

/**
 * Saves fresh, verified server data into IndexedDB for offline viewing.
 * Never touches sync_queue or overwrites known-good cache with unverified failure fallbacks.
 */
export async function saveCachedData(userId, dataType, data, extraKey = '', meta = {}) {
  if (!userId || data === null || data === undefined || meta?.verified === false) return false;
  const db = await openOfflineDb();
  if (!db) return false;

  const cleanUser = String(userId).trim();
  const cacheKey = makeCacheKey(cleanUser, dataType, extraKey);
  const nowMs = Date.now();
  const record = {
    cacheKey,
    userId: cleanUser,
    dataType: String(dataType),
    data,
    cachedAt: new Date(nowMs).toISOString(),
    schemaVersion: OFFLINE_CACHE_SCHEMA_VERSION,
    verified: true,
  };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.CACHED_DATA, 'readwrite');
      const store = tx.objectStore(STORES.CACHED_DATA);
      store.put(record);

      if (typeof store.index === 'function') {
        try {
          const userIdx = store.index('userId');
          const listReq = userIdx.getAll(cleanUser);
          listReq.onsuccess = () => {
            const entries = Array.isArray(listReq.result) ? listReq.result : [];
            const validEntries = [];
            for (const entry of entries) {
              const ts = Date.parse(entry?.cachedAt || '');
              const expired = !Number.isFinite(ts) || (nowMs - ts) > MAX_CACHE_AGE_MS;
              const wrongSchema = entry?.schemaVersion !== undefined && entry.schemaVersion !== OFFLINE_CACHE_SCHEMA_VERSION;
              if (expired || wrongSchema) {
                store.delete(entry.cacheKey);
              } else {
                validEntries.push({ cacheKey: entry.cacheKey, ts });
              }
            }
            if (validEntries.length > MAX_CACHED_ENTRIES_PER_USER) {
              validEntries.sort((a, b) => a.ts - b.ts);
              const excessCount = validEntries.length - MAX_CACHED_ENTRIES_PER_USER;
              for (let i = 0; i < excessCount; i += 1) {
                if (validEntries[i].cacheKey !== cacheKey) {
                  store.delete(validEntries[i].cacheKey);
                }
              }
            }
          };
        } catch {
          // Graceful fallback if test IndexedDB mock omits userId index
        }
      }

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Retrieves non-expired cached data for a verified owner.
 */
export async function getCachedData(userId, dataType, extraKey = '', options = {}) {
  if (!userId) return null;
  const db = await openOfflineDb();
  if (!db) return null;

  const cleanUser = String(userId).trim();
  const cacheKey = makeCacheKey(cleanUser, dataType, extraKey);

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.CACHED_DATA, 'readonly');
      const store = tx.objectStore(STORES.CACHED_DATA);
      const req = store.get(cacheKey);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec || (rec.userId && rec.userId !== cleanUser)) {
          resolve(null);
          return;
        }
        if (rec.schemaVersion !== undefined && rec.schemaVersion !== OFFLINE_CACHE_SCHEMA_VERSION) {
          resolve(null);
          return;
        }
        const ts = Date.parse(rec.cachedAt || '');
        if (Number.isFinite(ts) && (Date.now() - ts) > MAX_CACHE_AGE_MS) {
          try {
            const cleanupTx = db.transaction(STORES.CACHED_DATA, 'readwrite');
            cleanupTx.objectStore(STORES.CACHED_DATA).delete(cacheKey);
          } catch {}
          resolve(null);
          return;
        }
        if (options?.includeMeta) {
          resolve({
            data: rec.data,
            cachedAt: rec.cachedAt || null,
            isStale: Number.isFinite(ts) ? (Date.now() - ts) > 24 * 60 * 60 * 1000 : false,
          });
          return;
        }
        resolve(rec.data);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Computes an idempotency key to coalesce duplicate operations while offline.
 */
function computeIdempotencyKey(userId, actionType, payload) {
  const u = String(userId || '');
  const t = String(actionType || '');
  if (t === 'TRACK_HABIT') {
    return `${u}:TRACK_HABIT:${payload.habit_id}:${payload.completion_date || payload.date}`;
  }
  if (t === 'UPDATE_GOAL') {
    return `${u}:UPDATE_GOAL:${payload.id || payload.goal_id}`;
  }
  if (t === 'UPDATE_MILESTONE') {
    return `${u}:UPDATE_MILESTONE:${payload.id || payload.milestone_id}`;
  }
  if (t === 'UPDATE_TOPIC') {
    return `${u}:UPDATE_TOPIC:${payload.id || payload.topic_id}`;
  }
  if (t === 'UPDATE_JOURNEY') {
    return `${u}:UPDATE_JOURNEY:${payload.id || payload.journey_id}`;
  }
  if (t === 'TOGGLE_TASK') {
    const taskKey = payload.id || payload.task_id || `${payload.journey_id}:${payload.step_index}:${payload.task_index}`;
    return `${u}:TOGGLE_TASK:${taskKey}`;
  }
  if (t.startsWith('DELETE_')) {
    return `${u}:${t}:${payload.id || payload.entityId || JSON.stringify(payload)}`;
  }
  return `${u}:${t}:${JSON.stringify(payload)}`;
}

/**
 * Enqueues an offline user operation.
 * If an identical pending operation exists (e.g. user toggling the same habit),
 * it coalesces into the latest payload to avoid duplicate/conflicting records.
 */
export async function enqueueOfflineAction(userId, actionType, payload) {
  // APK-only offline: Web browser offline writes are blocked
  if (typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function') {
    if (!Capacitor.isNativePlatform()) {
      return null;
    }
  }
  if (!userId || !actionType || !payload) return null;
  const db = await openOfflineDb();
  if (!db) return null;

  const idempotencyKey = computeIdempotencyKey(userId, actionType, payload);
  const now = new Date().toISOString();

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('idempotencyKey');
      const req = index.getAll(idempotencyKey);

      req.onsuccess = () => {
        const matches = req.result || [];
        const existingPending = matches.find((m) => m.status === 'pending');

        if (existingPending) {
          // Coalesce into existing pending action
          existingPending.payload = { ...existingPending.payload, ...payload };
          existingPending.updatedAt = now;
          store.put(existingPending);
          tx.oncomplete = () => {
            dispatchQueueEvent();
            Promise.resolve().then(() => syncNativeQueueMirror(userId, db));
            resolve(existingPending.id);
          };
        } else {
          // Insert new operation
          const newAction = {
            id: generateUUID(),
            userId: String(userId),
            actionType,
            payload,
            idempotencyKey,
            status: 'pending',
            retries: 0,
            lastError: null,
            createdAt: now,
            updatedAt: now,
          };
          store.put(newAction);
          tx.oncomplete = () => {
            dispatchQueueEvent();
            Promise.resolve().then(() => syncNativeQueueMirror(userId, db));
            resolve(newAction.id);
          };
        }
      };

      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/**
 * Retrieves all pending actions for a user, sorted oldest first.
 */
export async function getPendingActions(userId, options = {}) {
  if (!userId) return [];
  const db = await openOfflineDb();
  if (!db) return [];
  const includeFailed = options?.includeFailed !== false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readonly');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('userId');
      const req = index.getAll(String(userId));

      req.onsuccess = () => {
        const items = (req.result || [])
          .filter((item) => item.status === 'pending' || (includeFailed && item.status === 'failed'))
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        resolve(items);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/**
 * Updates status of a queue action ('syncing', 'completed', 'failed', 'pending', 'stuck').
 * Error classification: only server retries increment item.retries when options.incrementRetry is true.
 */
export async function updateActionStatus(id, status, error = null, options = {}) {
  if (!id) return;
  const db = await openOfflineDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const req = store.get(id);
      let updatedUserId = null;

      req.onsuccess = () => {
        const item = req.result;
        if (!item) return resolve(false);

        updatedUserId = item.userId;
        item.status = status;
        item.updatedAt = new Date().toISOString();
        if (error) {
          item.lastError = String(error);
          if (options.errorCategory) {
            item.errorCategory = options.errorCategory;
          }
          if (options.incrementRetry === true) {
            item.retries = (item.retries || 0) + 1;
          }
        }
        store.put(item);
        tx.oncomplete = () => {
          dispatchQueueEvent();
          if (updatedUserId) {
            Promise.resolve().then(() => syncNativeQueueMirror(updatedUserId, db));
          }
          resolve(true);
        };
      };
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Permanently removes a confirmed synchronized action from the queue.
 */
export async function deleteAction(id) {
  if (!id) return;
  const db = await openOfflineDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      let deletedUserId = null;
      if (typeof store.get === 'function') {
        const getReq = store.get(id);
        getReq.onsuccess = () => {
          deletedUserId = getReq.result?.userId || null;
          store.delete(id);
        };
        getReq.onerror = () => {
          store.delete(id);
        };
      } else {
        store.delete(id);
      }
      tx.oncomplete = () => {
        dispatchQueueEvent();
        if (deletedUserId) {
          Promise.resolve().then(() => syncNativeQueueMirror(deletedUserId, db));
        }
        resolve(true);
      };
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Restores ONLY network-related stuck actions back to 'pending'.
 * Server validation failures or permanent errors remain untouched.
 */
export async function resetNetworkStuckActions(userId) {
  if (!userId) return 0;
  const db = await openOfflineDb();
  if (!db) return 0;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('userId');
      const req = index.getAll(String(userId));
      let resetCount = 0;

      req.onsuccess = () => {
        const items = req.result || [];
        const now = new Date().toISOString();
        for (const item of items) {
          const isNetwork =
            item.errorCategory === 'network' ||
            (item.lastError && (
              item.lastError.includes('Network') ||
              item.lastError.includes('Failed to fetch') ||
              item.lastError.includes('disconnected') ||
              item.lastError.includes('offline')
            ));
          if (item.status === 'stuck' && isNetwork) {
            item.status = 'pending';
            item.updatedAt = now;
            store.put(item);
            resetCount++;
          }
        }
        tx.oncomplete = () => {
          if (resetCount > 0) {
            dispatchQueueEvent();
            Promise.resolve().then(() => syncNativeQueueMirror(userId, db));
          }
          resolve(resetCount);
        };
      };
      req.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

/**
 * Resets all 'stuck' queue actions back to 'pending' (retries = 0) so the user can retry manually.
 */
export async function resetStuckActions(userId) {
  if (!userId) return 0;
  const db = await openOfflineDb();
  if (!db) return 0;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('userId');
      const req = index.getAll(String(userId));
      let resetCount = 0;

      req.onsuccess = () => {
        const items = req.result || [];
        const now = new Date().toISOString();
        for (const item of items) {
          if (item.status === 'stuck') {
            item.status = 'pending';
            item.retries = 0;
            item.updatedAt = now;
            store.put(item);
            resetCount++;
          }
        }
        tx.oncomplete = () => {
          if (resetCount > 0) {
            dispatchQueueEvent();
            Promise.resolve().then(() => syncNativeQueueMirror(userId, db));
          }
          resolve(resetCount);
        };
      };
      req.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

/**
 * Returns queue counts for active user.
 */
export async function getQueueStats(userId) {
  if (!userId) return { pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 };
  const db = await openOfflineDb();
  if (!db) return { pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readonly');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('userId');
      const req = index.getAll(String(userId));

      req.onsuccess = () => {
        const items = req.result || [];
        let pending = 0;
        let syncing = 0;
        let failed = 0;
        let stuck = 0;
        for (const item of items) {
          if (item.status === 'pending') pending++;
          else if (item.status === 'syncing') syncing++;
          else if (item.status === 'failed') failed++;
          else if (item.status === 'stuck') stuck++;
        }
        resolve({ pending, syncing, failed, stuck, total: pending + syncing + failed + stuck });
      };
      req.onerror = () => resolve({ pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 });
    } catch {
      resolve({ pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 });
    }
  });
}

/**
 * Purges ALL cached data and queue records for a specific user upon logout.
 * Ensures zero data bleeding across user accounts on shared devices.
 */
export async function clearUserCache(userId, { preserveQueue = false } = {}) {
  if (!userId) return;
  const db = await openOfflineDb();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const stores = preserveQueue ? [STORES.CACHED_DATA] : [STORES.CACHED_DATA, STORES.SYNC_QUEUE];
      const tx = db.transaction(stores, 'readwrite');
      const cacheStore = tx.objectStore(STORES.CACHED_DATA);

      const cacheIndex = cacheStore.index('userId');
      const cacheReq = cacheIndex.openCursor(IDBKeyRange.only(String(userId)));
      cacheReq.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          cacheStore.delete(cursor.primaryKey);
          cursor.continue();
        }
      };

      if (!preserveQueue) {
        const queueStore = tx.objectStore(STORES.SYNC_QUEUE);
        const queueIndex = queueStore.index('userId');
        const queueReq = queueIndex.openCursor(IDBKeyRange.only(String(userId)));
        queueReq.onsuccess = (e) => {
          const cursor = e.target.result;
          if (cursor) {
            queueStore.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
      }

      tx.oncomplete = () => {
        dispatchQueueEvent();
        if (!preserveQueue) {
          Promise.resolve().then(() => mirrorPendingActionsSnapshot(userId, []));
        }
        resolve(true);
      };
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function dispatchQueueEvent() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('habiz-offline-queue-changed'));
  }
}

async function readPendingOnlyFromDb(db, userId) {
  if (!db || !userId) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readonly');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const index = store.index('userId');
      const req = index.getAll(String(userId));
      req.onsuccess = () => {
        const items = (req.result || [])
          .filter((item) => item && item.status === 'pending')
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        resolve(items);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

/**
 * Fire-and-forget sync of pending actions for [userId] into Android native storage.
 * Returns false immediately off native.
 */
export async function syncNativeQueueMirror(userId, dbOverride = null, options = {}) {
  if (!userId || !isNativeBackgroundSyncEnabled(options.isNativeOverride)) {
    return false;
  }
  try {
    const db = dbOverride || (await openOfflineDb());
    if (!db) return false;
    const pending = await readPendingOnlyFromDb(db, userId);
    return await mirrorPendingActionsSnapshot(userId, pending, options);
  } catch {
    return false;
  }
}

/**
 * Reconciles IndexedDB sync_queue entries against results drained from Android WorkManager.
 * Deletes only uploaded keys/IDs and marks permanently rejected 4xx items as failed.
 */
export async function reconcileSyncedActions({
  userId = null,
  uploadedKeys = [],
  uploadedItems = [],
  failedActions = [],
} = {}) {
  const uploadedKeySet = new Set(
    [
      ...(Array.isArray(uploadedKeys) ? uploadedKeys : []),
      ...(Array.isArray(uploadedItems) ? uploadedItems.map((i) => i?.idempotencyKey) : []),
    ]
      .filter(Boolean)
      .map(String)
  );
  const uploadedIdSet = new Set(
    (Array.isArray(uploadedItems) ? uploadedItems : [])
      .map((i) => i?.actionId)
      .filter(Boolean)
      .map(String)
  );
  const failedByKey = new Map();
  const failedById = new Map();
  for (const f of Array.isArray(failedActions) ? failedActions : []) {
    if (f?.idempotencyKey) failedByKey.set(String(f.idempotencyKey), f);
    if (f?.actionId) failedById.set(String(f.actionId), f);
  }

  if (uploadedKeySet.size === 0 && uploadedIdSet.size === 0 && failedByKey.size === 0 && failedById.size === 0) {
    return { uploadedRemoved: 0, failedMarked: 0, removedKeys: [] };
  }

  const db = await openOfflineDb();
  if (!db) {
    return { uploadedRemoved: 0, failedMarked: 0, removedKeys: [] };
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORES.SYNC_QUEUE, 'readwrite');
      const store = tx.objectStore(STORES.SYNC_QUEUE);
      const req = userId ? store.index('userId').getAll(String(userId)) : store.getAll();
      let uploadedRemoved = 0;
      let failedMarked = 0;
      const removedKeys = [];
      const touchedUserIds = new Set();

      req.onsuccess = () => {
        const items = req.result || [];
        const now = new Date().toISOString();
        for (const item of items) {
          if (!item) continue;
          const itemKey = String(item.idempotencyKey || item.id);
          const itemId = String(item.id);
          if (uploadedKeySet.has(itemKey) || uploadedIdSet.has(itemId)) {
            store.delete(item.id);
            uploadedRemoved++;
            removedKeys.push(itemKey);
            if (item.userId) touchedUserIds.add(String(item.userId));
            continue;
          }
          const failInfo = failedByKey.get(itemKey) || failedById.get(itemId);
          if (failInfo) {
            item.status = 'failed';
            item.lastError = String(failInfo.error || `Server rejected with ${failInfo.status || 400}`);
            item.errorCategory = 'validation';
            item.updatedAt = now;
            store.put(item);
            failedMarked++;
            if (item.userId) touchedUserIds.add(String(item.userId));
          }
        }
        tx.oncomplete = () => {
          if (uploadedRemoved > 0 || failedMarked > 0) {
            dispatchQueueEvent();
          }
          for (const uid of touchedUserIds) {
            Promise.resolve().then(() => syncNativeQueueMirror(uid, db));
          }
          resolve({ uploadedRemoved, failedMarked, removedKeys });
        };
      };
      req.onerror = () => resolve({ uploadedRemoved: 0, failedMarked: 0, removedKeys: [] });
    } catch {
      resolve({ uploadedRemoved: 0, failedMarked: 0, removedKeys: [] });
    }
  });
}

