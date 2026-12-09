import { Capacitor, registerPlugin } from '@capacitor/core';

export const BackgroundSync = registerPlugin('BackgroundSync');

let testPluginOverride = null;
let testNativeOverride = null;
let reconcileInFlight = null;

/**
 * Test-only hook to override Capacitor native check and BackgroundSync plugin mock.
 */
export function __setBackgroundSyncTestOverrides({ plugin = null, isNative = null } = {}) {
  testPluginOverride = plugin;
  testNativeOverride = isNative;
}

export function __resetBackgroundSyncStateForTests() {
  testPluginOverride = null;
  testNativeOverride = null;
  reconcileInFlight = null;
}

export function isNativeBackgroundSyncEnabled(isNativeOverride) {
  if (typeof isNativeOverride === 'boolean') return isNativeOverride;
  if (typeof testNativeOverride === 'boolean') return testNativeOverride;
  return Boolean(
    typeof Capacitor !== 'undefined' &&
    typeof Capacitor.isNativePlatform === 'function' &&
    Capacitor.isNativePlatform()
  );
}

function getActivePlugin(pluginOverride) {
  return pluginOverride || testPluginOverride || BackgroundSync;
}

function safeLocalStorage(storageOverride) {
  if (storageOverride !== undefined) return storageOverride;
  if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
    return window.localStorage;
  }
  return null;
}

export function resolveApiBaseUrl(env = import.meta?.env, loc = typeof window !== 'undefined' ? window.location : null) {
  const configured = (env?.VITE_API_URL || env?.VITE_API_BASE_URL || '').trim().replace(/\/$/, '');
  if (configured) return configured;

  const origin = loc?.origin ? String(loc.origin).trim().replace(/\/$/, '') : '';
  if (origin && !/^https?:\/\/localhost(?::|$)/i.test(origin) && !/^capacitor:\/\//i.test(origin)) {
    return origin;
  }
  return '';
}

export function resolveSupabaseConfig(env = import.meta?.env) {
  return {
    supabaseUrl: String(env?.VITE_SUPABASE_URL || '').trim().replace(/\/$/, ''),
    supabaseAnonKey: String(env?.VITE_SUPABASE_ANON_KEY || '').trim(),
  };
}

/**
 * Patches the Supabase auth token JSON in localStorage when background sync rotated
 * the refresh token while the app was closed, preventing stale-token refresh errors.
 */
export function patchStoredSupabaseSession(refreshedTokens, storageOverride) {
  if (!refreshedTokens?.accessToken || !refreshedTokens?.refreshToken) return false;
  const storage = safeLocalStorage(storageOverride);
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') {
    return false;
  }

  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || !key.startsWith('sb-') || !key.endsWith('-auth-token')) continue;
      const raw = storage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') continue;
      if (refreshedTokens.userId && parsed.user?.id && parsed.user.id !== refreshedTokens.userId) {
        continue;
      }

      const updated = {
        ...parsed,
        access_token: refreshedTokens.accessToken,
        refresh_token: refreshedTokens.refreshToken,
        ...(Number(refreshedTokens.expiresAt) > 0 ? { expires_at: Number(refreshedTokens.expiresAt) } : {}),
      };
      storage.setItem(key, JSON.stringify(updated));
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Non-destructive peek of refreshed tokens saved by WorkManager before GoTrue initializes.
 */
export async function peekNativeRefreshedTokens({ isNativeOverride, plugin } = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride)) {
    return null;
  }
  try {
    const res = await getActivePlugin(plugin)?.peekRefreshedTokens?.();
    const rt = res?.refreshedTokens;
    if (rt?.accessToken && rt?.refreshToken) {
      return rt;
    }
  } catch {
    // Ignore when native plugin is unavailable
  }
  return null;
}

/**
 * Serializes and mirrors active pending actions for [userId] into app-private native storage.
 * Fire-and-forget safe: never throws or blocks the caller UI.
 */
export async function mirrorPendingActionsSnapshot(userId, actions, { isNativeOverride, plugin } = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride) || !userId) {
    return false;
  }
  try {
    const cleanUserId = String(userId);
    const serialized = (Array.isArray(actions) ? actions : [])
      .filter((item) => item && item.status === 'pending' && String(item.userId || cleanUserId) === cleanUserId)
      .map((item) => ({
        id: String(item.id),
        userId: String(item.userId || cleanUserId),
        actionType: String(item.actionType),
        payload: item.payload && typeof item.payload === 'object' ? item.payload : {},
        idempotencyKey: String(item.idempotencyKey || item.id),
        createdAt: String(item.createdAt || ''),
        updatedAt: String(item.updatedAt || item.createdAt || ''),
      }));

    await getActivePlugin(plugin)?.setPendingActions?.({
      userId: cleanUserId,
      actions: serialized,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirrors current authenticated session + backend/Supabase URLs into app-private native storage.
 */
export async function mirrorSyncConfig(session, options = {}) {
  if (!isNativeBackgroundSyncEnabled(options.isNativeOverride)) {
    return false;
  }
  const userId = session?.user?.id;
  const accessToken = session?.access_token;
  if (!userId || !accessToken) {
    return false;
  }

  try {
    const apiBaseUrl = options.apiBaseUrl ?? resolveApiBaseUrl();
    if (!apiBaseUrl) {
      return false;
    }
    const supa = {
      supabaseUrl: options.supabaseUrl ?? resolveSupabaseConfig().supabaseUrl,
      supabaseAnonKey: options.supabaseAnonKey ?? resolveSupabaseConfig().supabaseAnonKey,
    };

    await getActivePlugin(options.plugin)?.setSyncConfig?.({
      userId: String(userId),
      accessToken: String(accessToken),
      refreshToken: String(session.refresh_token || ''),
      expiresAt: Number(session.expires_at || 0),
      apiBaseUrl,
      supabaseUrl: supa.supabaseUrl,
      supabaseAnonKey: supa.supabaseAnonKey,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears mirrored auth session (and optionally pending queue) from native storage on sign-out.
 */
export async function clearMirroredSyncConfig({ clearQueue = false, isNativeOverride, plugin } = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride)) {
    return false;
  }
  try {
    await getActivePlugin(plugin)?.clearSyncConfig?.({ clearQueue: Boolean(clearQueue) });
    return true;
  } catch {
    return false;
  }
}

export async function acquireNativeReplayLease({ isNativeOverride, plugin } = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride)) {
    return true;
  }
  try {
    const activePlugin = getActivePlugin(plugin);
    if (typeof activePlugin?.acquireReplayLease !== 'function') {
      return true;
    }
    const res = await activePlugin.acquireReplayLease();
    if (res && typeof res.granted === 'boolean') {
      return res.granted;
    }
    return true;
  } catch {
    return true;
  }
}

export async function releaseNativeReplayLease({ isNativeOverride, plugin } = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride)) {
    return false;
  }
  try {
    const activePlugin = getActivePlugin(plugin);
    if (typeof activePlugin?.releaseReplayLease !== 'function') {
      return false;
    }
    await activePlugin.releaseReplayLease();
    return true;
  } catch {
    return false;
  }
}

async function runReconciliation({
  supabaseClient = null,
  reconcileQueueFn = null,
  isNativeOverride,
  plugin,
  storage,
  windowObj = typeof window !== 'undefined' ? window : null,
} = {}) {
  if (!isNativeBackgroundSyncEnabled(isNativeOverride)) {
    return {
      reconciled: false,
      uploadedCount: 0,
      failedCount: 0,
      adoptedTokens: false,
    };
  }

  let drained = null;
  try {
    drained = await getActivePlugin(plugin)?.drainSyncResults?.();
  } catch {
    return {
      reconciled: false,
      uploadedCount: 0,
      failedCount: 0,
      adoptedTokens: false,
    };
  }

  const uploadedKeys = Array.isArray(drained?.uploadedKeys) ? drained.uploadedKeys : [];
  const uploadedItems = Array.isArray(drained?.uploadedItems) ? drained.uploadedItems : [];
  const failedActions = Array.isArray(drained?.failedActions) ? drained.failedActions : [];
  const refreshedTokens = drained?.refreshedTokens || null;

  let adoptedTokens = false;
  if (refreshedTokens?.accessToken && refreshedTokens?.refreshToken) {
    patchStoredSupabaseSession(refreshedTokens, storage);
    if (supabaseClient?.auth && typeof supabaseClient.auth.setSession === 'function') {
      try {
        await supabaseClient.auth.setSession({
          access_token: refreshedTokens.accessToken,
          refresh_token: refreshedTokens.refreshToken,
        });
        adoptedTokens = true;
      } catch {
        // Offline launch: localStorage still retains the rotated tokens for next refresh
      }
    }
  }

  let queueStats = { uploadedRemoved: 0, failedMarked: 0, removedKeys: [] };
  if ((uploadedKeys.length > 0 || uploadedItems.length > 0 || failedActions.length > 0) && typeof reconcileQueueFn === 'function') {
    try {
      queueStats = (await reconcileQueueFn({
        userId: refreshedTokens?.userId || null,
        uploadedKeys,
        uploadedItems,
        failedActions,
      })) || queueStats;

      if (Array.isArray(queueStats.removedKeys) && queueStats.removedKeys.length > 0) {
        try {
          await getActivePlugin(plugin)?.removeRecentlyUploadedKeys?.({ keys: queueStats.removedKeys });
        } catch {
          // Ignore non-fatal recent-key cleanup errors
        }
      }
    } catch {
      // Never block app startup on IndexedDB reconciliation failure
    }
  }

  if (windowObj && (uploadedKeys.length > 0 || failedActions.length > 0 || queueStats.uploadedRemoved > 0 || queueStats.failedMarked > 0)) {
    try {
      windowObj.dispatchEvent(new CustomEvent('habiz-offline-queue-changed'));
      if (uploadedKeys.length > 0 || queueStats.uploadedRemoved > 0) {
        windowObj.dispatchEvent(
          new CustomEvent('habittracker-stats-updated', {
            detail: { source: 'offline-background-sync', uploadedCount: uploadedKeys.length },
          })
        );
        windowObj.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      }
    } catch {
      // Safe fallback in non-DOM test environments
    }
  }

  return {
    reconciled: true,
    uploadedCount: uploadedKeys.length,
    failedCount: failedActions.length,
    adoptedTokens,
    adoptedAccessToken: adoptedTokens && refreshedTokens?.accessToken ? refreshedTokens.accessToken : null,
    queueStats,
  };
}

/**
 * Drains WorkManager results, adopts refreshed Supabase tokens before API calls,
 * reconciles IndexedDB sync_queue entries, and dispatches UI refresh events.
 * Single-flight guarded so startup and resume callers share one drain cycle cleanly.
 */
export async function reconcileBackgroundSync(options = {}) {
  if (!isNativeBackgroundSyncEnabled(options.isNativeOverride)) {
    return {
      reconciled: false,
      uploadedCount: 0,
      failedCount: 0,
      adoptedTokens: false,
    };
  }
  if (reconcileInFlight) {
    return reconcileInFlight;
  }
  reconcileInFlight = runReconciliation(options).finally(() => {
    reconcileInFlight = null;
  });
  return reconcileInFlight;
}

export async function awaitReconciliationIfInFlight() {
  if (reconcileInFlight) {
    try {
      await reconcileInFlight;
    } catch {
      // Ignore errors
    }
  }
}
