const DASHBOARD_CACHE_TTL_MS = 5000;
const MAX_DASHBOARD_CACHE_ENTRIES = 500;

const dashboardCache = new Map();

export function getCachedDashboardPayload({ userId, timeZone, today, fromFn, now = Date.now() }) {
  if (!userId) return null;
  const key = `${userId}::${timeZone}::${today}`;
  const entry = dashboardCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now || entry.fromFn !== fromFn) {
    dashboardCache.delete(key);
    return null;
  }
  return entry.payload;
}

export function setCachedDashboardPayload({ userId, timeZone, today, payload, fromFn, now = Date.now(), ttlMs = DASHBOARD_CACHE_TTL_MS }) {
  if (!userId || !payload) return;
  if (dashboardCache.size >= MAX_DASHBOARD_CACHE_ENTRIES) {
    const oldestKey = dashboardCache.keys().next().value;
    if (oldestKey !== undefined) dashboardCache.delete(oldestKey);
  }
  const key = `${userId}::${timeZone}::${today}`;
  dashboardCache.set(key, {
    payload,
    fromFn,
    expiresAt: now + ttlMs,
  });
}

export function invalidateDashboardCache(userId = null) {
  if (!userId) {
    dashboardCache.clear();
    return;
  }
  const prefix = `${userId}::`;
  for (const key of dashboardCache.keys()) {
    if (key.startsWith(prefix)) {
      dashboardCache.delete(key);
    }
  }
}
