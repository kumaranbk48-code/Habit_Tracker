export const DEFAULT_SHARED_TTL_MS = 2000;
export const STATS_EVENT_DEDUPE_MS = 2000;

const inFlightRequests = new Map();
const responseCache = new Map();
const cacheEpochs = new Map();

function resolveUserScope(userId, accessToken) {
  if (userId) return String(userId);
  if (typeof accessToken === 'string' && accessToken.length > 0) {
    return `tok:${accessToken.slice(-16)}`;
  }
  return 'anon';
}

function makeKey(url, userId, accessToken) {
  return `${resolveUserScope(userId, accessToken)}::GET::${url}`;
}

function urlFromKey(key) {
  const idx = key.indexOf('::GET::');
  return idx >= 0 ? key.slice(idx + 7) : key;
}

function getEpoch(key) {
  return cacheEpochs.get(key) || 0;
}

function bumpEpochs(urlPrefix = '') {
  if (!urlPrefix) {
    for (const k of cacheEpochs.keys()) {
      cacheEpochs.set(k, (cacheEpochs.get(k) || 0) + 1);
    }
    return;
  }
  for (const k of [...cacheEpochs.keys(), ...responseCache.keys(), ...inFlightRequests.keys()]) {
    if (urlFromKey(k).startsWith(urlPrefix)) {
      cacheEpochs.set(k, (cacheEpochs.get(k) || 0) + 1);
    }
  }
}

/**
 * Fetches JSON from a GET endpoint while deduplicating concurrent in-flight requests
 * and serving fresh cached payloads within `ttlMs` (default 2 seconds).
 * Network errors are re-thrown so callers retain their offline cache fallbacks.
 */
export async function fetchSharedJson(url, options = {}) {
  const {
    accessToken = '',
    userId = null,
    headers = {},
    ttlMs = DEFAULT_SHARED_TTL_MS,
    force = false,
    fetchImpl = null,
    nowFn = Date.now,
  } = options;

  const key = makeKey(url, userId, accessToken);

  if (!force) {
    const cached = responseCache.get(key);
    if (cached && nowFn() - cached.fetchedAt < ttlMs) {
      return {
        ok: true,
        status: cached.status,
        data: cached.data,
        errorData: null,
        headers: cached.headers,
        cached: true,
      };
    }

    const existingFlight = inFlightRequests.get(key);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const requestEpoch = getEpoch(key);
  const execFetch = fetchImpl || globalThis.fetch;
  const mergedHeaders = {
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    ...headers,
  };

  let requestPromise;
  requestPromise = (async () => {
    const res = await execFetch(url, { headers: mergedHeaders });
    if (!res) {
      return { ok: false, status: 0, data: null, errorData: {}, headers: { totalCount: null }, cached: false };
    }

    const totalCount = res.headers?.get?.('X-Total-Count') ?? null;
    if (!res.ok) {
      const errorData = await res.json().catch(() => ({}));
      return {
        ok: false,
        status: res.status,
        data: null,
        errorData,
        headers: { totalCount },
        cached: false,
      };
    }

    const data = await res.json();
    if (getEpoch(key) === requestEpoch) {
      responseCache.set(key, {
        status: res.status,
        data,
        headers: { totalCount },
        fetchedAt: nowFn(),
      });
    }

    return {
      ok: true,
      status: res.status,
      data,
      errorData: null,
      headers: { totalCount },
      cached: false,
    };
  })().finally(() => {
    if (inFlightRequests.get(key) === requestPromise) {
      inFlightRequests.delete(key);
    }
  });

  inFlightRequests.set(key, requestPromise);
  return requestPromise;
}

export function invalidateSharedCache(urlPrefix = '') {
  bumpEpochs(urlPrefix);
  if (!urlPrefix) {
    responseCache.clear();
    inFlightRequests.clear();
    return;
  }
  for (const key of responseCache.keys()) {
    if (urlFromKey(key).startsWith(urlPrefix)) {
      responseCache.delete(key);
    }
  }
  for (const key of inFlightRequests.keys()) {
    if (urlFromKey(key).startsWith(urlPrefix)) {
      inFlightRequests.delete(key);
    }
  }
}

export function clearSharedDataStore() {
  inFlightRequests.clear();
  responseCache.clear();
  cacheEpochs.clear();
}

export function seedSharedCacheEntry(url, data, { userId = null, accessToken = '', status = 200, nowFn = Date.now } = {}) {
  const key = makeKey(url, userId, accessToken);
  responseCache.set(key, {
    status,
    data,
    headers: { totalCount: null },
    fetchedAt: nowFn(),
  });
}

/**
 * Coalesces bursts of `habittracker-stats-updated` events so consumers trigger
 * at most one leading-edge refresh per `dedupeMs` window, with a single trailing
 * catch-up if additional updates arrive inside that window.
 */
export function createStatsEventCoordinator({
  onRefresh,
  dedupeMs = STATS_EVENT_DEDUPE_MS,
  nowFn = Date.now,
} = {}) {
  let lastRefreshAt = null;
  let trailingTimer = null;
  let pendingDetail = null;

  const trigger = (detail = null) => {
    const now = nowFn();
    if (lastRefreshAt === null || now - lastRefreshAt >= dedupeMs) {
      if (trailingTimer) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      pendingDetail = null;
      lastRefreshAt = now;
      return onRefresh?.(detail);
    }

    pendingDetail = detail;
    if (!trailingTimer) {
      const waitMs = Math.max(0, dedupeMs - (now - lastRefreshAt));
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        const d = pendingDetail;
        pendingDetail = null;
        lastRefreshAt = nowFn();
        onRefresh?.(d);
      }, waitMs);
    }
    return undefined;
  };

  const cleanup = () => {
    if (trailingTimer) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
    pendingDetail = null;
  };

  return {
    trigger,
    cleanup,
    getLastRefreshAt: () => lastRefreshAt,
  };
}

