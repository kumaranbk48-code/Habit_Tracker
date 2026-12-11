import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('H7: burst of stats-updated events triggers only one /api/dashboard refetch across shared listeners', async () => {
  const {
    fetchSharedJson,
    clearSharedDataStore,
    invalidateSharedCache,
    createStatsEventCoordinator,
  } = await import('../src/lib/sharedDataStore.js');

  clearSharedDataStore();
  let dashFetches = 0;
  let now = 50_000;
  const mockFetch = async (url) => {
    if (url === '/api/dashboard') dashFetches += 1;
    await new Promise((r) => setTimeout(r, 10));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ currentStreak: 8, completedToday: 3, totalHabits: 4 }),
    };
  };

  const opts = { accessToken: 'tok-h7', userId: 'u-h7', fetchImpl: mockFetch, nowFn: () => now };

  // Initial load shared by Sidebar, Dashboard, Profile, ReminderScheduler
  await Promise.all([
    fetchSharedJson('/api/dashboard', opts),
    fetchSharedJson('/api/dashboard', opts),
    fetchSharedJson('/api/dashboard', opts),
  ]);
  assert.equal(dashFetches, 1);

  // Event burst (e.g., habit toggled -> stats-updated fired)
  const coord = createStatsEventCoordinator({
    dedupeMs: 2000,
    nowFn: () => now,
    onRefresh: async () => {
      invalidateSharedCache('/api/dashboard');
      // Even when 4 consumers immediately request /api/dashboard on refresh, only 1 HTTP call goes out
      await Promise.all([
        fetchSharedJson('/api/dashboard', opts),
        fetchSharedJson('/api/dashboard', opts),
        fetchSharedJson('/api/dashboard', opts),
        fetchSharedJson('/api/dashboard', opts),
      ]);
    },
  });

  now += 300;
  await coord.trigger({ source: 'dashboard' });
  await coord.trigger({ source: 'offline-sync' });
  await coord.trigger({ source: 'alarm' });
  assert.equal(dashFetches, 2, 'Expected exactly 1 refetch for the stats-updated burst');

  coord.cleanup();
});

test('H7: Sidebar streak badge and Dashboard tiles display old value with a small spinner while stats are refreshing', () => {
  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'src/components/Sidebar.jsx'), 'utf8');
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');

  assert.ok(sidebarSrc.includes('appStats.refreshing'), 'Sidebar.jsx must read shared refreshing flag from useAppStats');
  assert.ok(sidebarSrc.includes('Loader2'), 'Sidebar.jsx must render a small spinner alongside the streak badge while refreshing');
  assert.ok(sidebarSrc.includes('aria-label="Updating streak"'), 'Sidebar.jsx spinner must have an accessible label');

  assert.ok(dashSrc.includes('refreshing: statsRefreshing'), 'Dashboard.jsx must read refreshing state from useAppStats');
  assert.ok(dashSrc.includes('Loader2'), 'Dashboard.jsx must render small spinners beside existing tile values while refreshing');
  assert.ok(dashSrc.includes('statsRefreshing'), 'Dashboard.jsx tiles must keep old values visible while statsRefreshing is true');
});
