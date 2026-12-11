import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from './AuthContext';
import {
  fetchSharedJson,
  invalidateSharedCache,
  clearSharedDataStore,
  seedSharedCacheEntry,
  createStatsEventCoordinator,
  STATS_EVENT_DEDUPE_MS,
} from '../lib/sharedDataStore';

const noopAsync = async () => null;
const noop = () => {};

const AppStatsContext = createContext({
  hasProvider: false,
  stats: null,
  loading: false,
  refreshing: false,
  error: '',
  refreshStats: noopAsync,
  setStatsData: noop,
});

export function AppStatsProvider({ children }) {
  const { session, user } = useAuth();
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const prevUserIdRef = useRef(user?.id || null);

  const accessToken = session?.access_token || '';
  const userId = user?.id || null;

  useEffect(() => {
    if (prevUserIdRef.current && prevUserIdRef.current !== userId) {
      clearSharedDataStore();
      setStats(null);
    }
    prevUserIdRef.current = userId;
  }, [userId]);

  const refreshStats = useCallback(async ({ force = false, silent = false } = {}) => {
    if (!accessToken) {
      setStats(null);
      return null;
    }
    if (!silent) {
      setRefreshing(true);
    }
    setError('');
    try {
      const result = await fetchSharedJson('/api/dashboard', {
        accessToken,
        userId,
        ttlMs: STATS_EVENT_DEDUPE_MS,
        force,
      });
      if (result.ok && result.data) {
        setStats(result.data);
        return result.data;
      }
      if (!result.ok) {
        setError(result.errorData?.error || 'Failed to load stats.');
      }
      return null;
    } catch {
      return null;
    } finally {
      if (!silent) {
        setRefreshing(false);
      }
      setLoading(false);
    }
  }, [accessToken, userId]);

  const setStatsData = useCallback((nextStats) => {
    setStats(nextStats);
    if (nextStats && accessToken) {
      seedSharedCacheEntry('/api/dashboard', nextStats, { userId, accessToken });
    }
  }, [accessToken, userId]);

  useEffect(() => {
    if (!accessToken) {
      setStats(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    setLoading((prev) => (prev ? prev : true));
    refreshStats({ force: false, silent: true });
  }, [accessToken, userId, refreshStats]);

  useEffect(() => {
    if (!accessToken || typeof window === 'undefined') return undefined;

    const coordinator = createStatsEventCoordinator({
      dedupeMs: STATS_EVENT_DEDUPE_MS,
      onRefresh: () => {
        invalidateSharedCache('/api/dashboard');
        refreshStats({ force: false });
      },
    });

    const handleStatsUpdated = (e) => {
      coordinator.trigger(e?.detail || null);
    };

    window.addEventListener('habittracker-stats-updated', handleStatsUpdated);
    return () => {
      window.removeEventListener('habittracker-stats-updated', handleStatsUpdated);
      coordinator.cleanup();
    };
  }, [accessToken, refreshStats]);

  return (
    <AppStatsContext.Provider
      value={{
        hasProvider: true,
        stats,
        loading,
        refreshing,
        error,
        refreshStats,
        setStatsData,
      }}
    >
      {children}
    </AppStatsContext.Provider>
  );
}

export function useAppStats() {
  return useContext(AppStatsContext);
}

