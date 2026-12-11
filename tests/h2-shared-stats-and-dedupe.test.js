import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('H2: sharedDataStore deduplicates concurrent & 2s-window endpoint requests so opening /goals produces <=1 request per endpoint', async () => {
  const {
    fetchSharedJson,
    clearSharedDataStore,
    invalidateSharedCache,
    createStatsEventCoordinator,
  } = await import('../src/lib/sharedDataStore.js');

  clearSharedDataStore();

  let now = 100_000;
  const nowFn = () => now;
  const callCounts = new Map();

  const mockFetch = async (url) => {
    callCounts.set(url, (callCounts.get(url) || 0) + 1);
    await new Promise((r) => setTimeout(r, 15));
    const payloads = {
      '/api/dashboard': { currentStreak: 5, activeGoals: 2 },
      '/api/goals': [{ id: 'g1', goal_name: 'Read' }],
      '/api/milestones': [{ id: 'm1', goal_id: 'g1', title: 'Ch 1' }],
      '/api/reminders': [{ id: 'r1', habit_id: 'h1', notification_status: 'Active' }],
      '/api/tracking?date=2026-12-10': [{ habit_id: 'h1', status: true }],
    };
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => payloads[url] ?? [],
    };
  };

  // Simulate opening /goals where Sidebar/AppStats, useReminderScheduler, Goals page,
  // and NotificationCenter mount together and request overlapping endpoints.
  const opts = { accessToken: 'tok-user-a', userId: 'user-a', fetchImpl: mockFetch, nowFn };

  const [
    sidebarDash,
    schedulerDash,
    goalsPageGoals,
    schedulerGoals,
    notifGoals,
    goalsPageMs,
    schedulerMs,
    schedulerRem,
    notifRem,
    schedulerTrack,
  ] = await Promise.all([
    fetchSharedJson('/api/dashboard', opts),
    fetchSharedJson('/api/dashboard', opts),
    fetchSharedJson('/api/goals', opts),
    fetchSharedJson('/api/goals', opts),
    fetchSharedJson('/api/goals', opts),
    fetchSharedJson('/api/milestones', opts),
    fetchSharedJson('/api/milestones', opts),
    fetchSharedJson('/api/reminders', opts),
    fetchSharedJson('/api/reminders', opts),
    fetchSharedJson('/api/tracking?date=2026-12-10', opts),
  ]);

  assert.equal(callCounts.get('/api/dashboard'), 1, 'Expected <= 1 /api/dashboard request on /goals');
  assert.equal(callCounts.get('/api/goals'), 1, 'Expected <= 1 /api/goals request on /goals');
  assert.equal(callCounts.get('/api/milestones'), 1, 'Expected <= 1 /api/milestones request on /goals');
  assert.equal(callCounts.get('/api/reminders'), 1, 'Expected <= 1 /api/reminders request on /goals');
  assert.equal(callCounts.get('/api/tracking?date=2026-12-10'), 1, 'Expected <= 1 /api/tracking request on /goals');

  assert.equal(sidebarDash.data.currentStreak, 5);
  assert.equal(schedulerDash.data.currentStreak, 5);
  assert.equal(goalsPageGoals.data[0].id, 'g1');
  assert.equal(schedulerGoals.data[0].id, 'g1');
  assert.equal(notifGoals.data[0].id, 'g1');
  assert.equal(goalsPageMs.data[0].id, 'm1');
  assert.equal(schedulerMs.data[0].id, 'm1');
  assert.equal(schedulerRem.data[0].id, 'r1');
  assert.equal(notifRem.data[0].id, 'r1');
  assert.equal(schedulerTrack.data[0].habit_id, 'h1');

  // Sequential navigation / scheduler call 500ms later stays deduplicated (< 2000ms)
  now += 500;
  const cachedDash = await fetchSharedJson('/api/dashboard', opts);
  assert.equal(cachedDash.cached, true);
  assert.equal(callCounts.get('/api/dashboard'), 1, '500ms later should still hit 2s cache');

  // User isolation check: different userId must never share user-a cache
  const userBDash = await fetchSharedJson('/api/dashboard', {
    accessToken: 'tok-user-b',
    userId: 'user-b',
    fetchImpl: mockFetch,
    nowFn,
  });
  assert.equal(userBDash.cached, false);
  assert.equal(callCounts.get('/api/dashboard'), 2, 'Different user must trigger its own fetch');

  // After 2000ms TTL expiry, user-a refetches cleanly
  now += 2100;
  await fetchSharedJson('/api/dashboard', opts);
  assert.equal(callCounts.get('/api/dashboard'), 3, 'After 2s TTL expiry, fetch should refresh');

  // Invalidate clears cache immediately
  invalidateSharedCache('/api/dashboard');
  await fetchSharedJson('/api/dashboard', opts);
  assert.equal(callCounts.get('/api/dashboard'), 4);

  // Stats event coordinator: 2-second dedupe across rapid burst of habittracker-stats-updated
  let eventRefreshes = 0;
  const coord = createStatsEventCoordinator({
    dedupeMs: 2000,
    nowFn,
    onRefresh: () => {
      eventRefreshes += 1;
    },
  });

  coord.trigger();
  coord.trigger();
  coord.trigger();
  assert.equal(eventRefreshes, 1, 'Burst of stats-updated events within 2s must coalesce into 1 refresh');

  now += 1000;
  coord.trigger();
  assert.equal(eventRefreshes, 1, 'Within 2s window must not trigger duplicate immediate refresh');

  now += 1500;
  coord.trigger();
  assert.equal(eventRefreshes, 2, 'After 2s window elapses, next stats-updated event refreshes cleanly');

  coord.cleanup();
});

test('H2: Sidebar, useReminderScheduler, AlarmTakeoverModal, NotificationCenter, and pages use shared stats/data store instead of unshared fetches', () => {
  const layoutSrc = fs.readFileSync(path.join(ROOT, 'src/components/Layout.jsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'src/components/Sidebar.jsx'), 'utf8');
  const schedulerSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useReminderScheduler.js'), 'utf8');
  const alarmModalSrc = fs.readFileSync(path.join(ROOT, 'src/components/AlarmTakeoverModal.jsx'), 'utf8');
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  const calSrc = fs.readFileSync(path.join(ROOT, 'src/pages/CalendarPage.jsx'), 'utf8');
  const profileSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Profile.jsx'), 'utf8');
  const goalsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Goals.jsx'), 'utf8');
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  const remindersSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  const notifSrc = fs.readFileSync(path.join(ROOT, 'src/components/NotificationCenter.jsx'), 'utf8');

  assert.ok(layoutSrc.includes('AppStatsProvider'), 'Layout.jsx must wrap children in AppStatsProvider');
  assert.ok(sidebarSrc.includes('useAppStats'), 'Sidebar.jsx must read dashboard stats from AppStatsContext');
  assert.ok(
    !sidebarSrc.includes("fetch('/api/dashboard'"),
    'Sidebar.jsx must not directly fetch /api/dashboard on every render/route change'
  );
  assert.ok(!sidebarSrc.includes('location.pathname'), 'Sidebar.jsx must not refetch stats on route change');

  for (const [name, src] of [
    ['useReminderScheduler.js', schedulerSrc],
    ['AlarmTakeoverModal.jsx', alarmModalSrc],
    ['Dashboard.jsx', dashSrc],
    ['CalendarPage.jsx', calSrc],
    ['Profile.jsx', profileSrc],
    ['Goals.jsx', goalsSrc],
    ['Habits.jsx', habitsSrc],
    ['Reminders.jsx', remindersSrc],
    ['NotificationCenter.jsx', notifSrc],
  ]) {
    assert.ok(src.includes('fetchSharedJson'), `${name} must use fetchSharedJson for deduplicated GET fetches`);
  }
});

