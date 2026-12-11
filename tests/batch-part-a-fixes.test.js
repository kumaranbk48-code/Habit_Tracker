import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  syncOfflineQueue,
  subscribeSyncStatus,
  getIsSyncRunning,
  __resetSyncStateForTests,
} from '../src/lib/syncManager.js';
import { resolveOfflineBannerKind } from '../src/lib/offlineBannerState.js';
import {
  normalizeHHMM,
  getRoutineWindow,
  getReminderPrimaryTime,
  getReminderRoutineWindow,
} from '../src/lib/reminderWindow.js';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import remindersHandler, {
  computeRoutineWindow,
  computeReminderPrimaryTime,
  resetColumnCache,
} from '../api/_routes/reminders.js';

const ROOT = process.cwd();

function createMockRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    getHeader(k) { return this.headers[k]; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
    end() { return this; },
  };
}

// ============================================================================
// A1: Offline Sync Manager & Banner Stuck on "Uploading 0 offline update"
// ============================================================================

test('A1 (a): empty queue sync notifies listeners with isSyncing: false and resets lock', async () => {
  __resetSyncStateForTests();
  const events = [];
  const unsubscribe = subscribeSyncStatus('user-a1', (detail) => {
    events.push(detail);
  });

  try {
    // Allow initial subscribeSyncStatus emission to settle
    await new Promise((r) => setTimeout(r, 15));
    events.length = 0;

    const result = await syncOfflineQueue('user-a1', 'token-a1', {
      getOnlineStatus: () => true,
      getPendingActions: async () => [],
      getQueueStats: async () => ({ pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 }),
    });

    assert.equal(result.success, true);
    assert.equal(result.syncedCount, 0);
    assert.equal(getIsSyncRunning(), false);
    assert.ok(events.length >= 1, 'Listener should receive status notification on empty queue return');
    const last = events[events.length - 1];
    assert.equal(last.isSyncing, false);
    assert.equal(last.totalQueued, 0);
  } finally {
    unsubscribe();
    __resetSyncStateForTests();
  }
});

test('A1 (b): getPendingActions throwing resets isSyncRunning lock and notifies listener isSyncing: false', async () => {
  __resetSyncStateForTests();
  const events = [];
  const unsubscribe = subscribeSyncStatus('user-a1-err', (detail) => {
    events.push(detail);
  });

  try {
    await new Promise((r) => setTimeout(r, 15));
    events.length = 0;

    const result = await syncOfflineQueue('user-a1-err', 'token-a1', {
      getOnlineStatus: () => true,
      getPendingActions: async () => {
        throw new Error('IndexedDB corrupt');
      },
      getQueueStats: async () => ({ pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 }),
    });

    assert.equal(result.success, false);
    assert.equal(result.errorCount, 1);
    assert.equal(getIsSyncRunning(), false, 'Lock must reset when getPendingActions throws');
    assert.ok(events.length >= 1, 'Finally block must notify listeners even on throw');
    assert.equal(events[events.length - 1].isSyncing, false);
  } finally {
    unsubscribe();
    __resetSyncStateForTests();
  }
});

test('A1 (c): hung fetch aborts via AbortController timeout, marks action retryable, and resets lock', async () => {
  __resetSyncStateForTests();
  const statusUpdates = [];
  const events = [];
  const unsubscribe = subscribeSyncStatus('user-a1-hung', (detail) => {
    events.push(detail);
  });

  try {
    await new Promise((r) => setTimeout(r, 15));
    events.length = 0;

    const hungFetch = (_url, options = {}) => new Promise((_resolve, reject) => {
      const signal = options.signal;
      if (signal) {
        signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });

    const result = await syncOfflineQueue('user-a1-hung', 'token-a1', {
      getOnlineStatus: () => true,
      timeoutMs: 35,
      getPendingActions: async () => [
        {
          id: 'act-hung-1',
          actionType: 'TRACK_HABIT',
          payload: { habit_id: 'h1', completion_date: '2026-11-28', status: 'Done' },
          retries: 0,
        },
      ],
      updateActionStatus: async (id, status, errorMsg, meta) => {
        statusUpdates.push({ id, status, errorMsg, meta });
      },
      getQueueStats: async () => ({ pending: 1, syncing: 0, failed: 0, stuck: 0, total: 1 }),
      fetchImpl: hungFetch,
    });

    assert.equal(result.success, false);
    assert.equal(result.errorCount, 1);
    assert.equal(getIsSyncRunning(), false, 'Lock must reset after hung fetch abort');
    assert.equal(events[events.length - 1].isSyncing, false);

    const retryUpdate = statusUpdates.find((u) => u.status === 'pending' && u.errorMsg === 'Request timed out');
    assert.ok(retryUpdate, 'Timed-out action should be marked retryable (pending) with Request timed out');
    assert.equal(retryUpdate.meta?.errorCategory, 'network');
  } finally {
    unsubscribe();
    __resetSyncStateForTests();
  }
});

test('A1 (d): banner renders nothing when isSyncing && totalQueued === 0', () => {
  assert.equal(
    resolveOfflineBannerKind({ isOnline: true, isSyncing: true, totalQueued: 0, failedCount: 0, stuckCount: 0 }),
    'hidden'
  );
  assert.equal(
    resolveOfflineBannerKind({ isOnline: true, isSyncing: true, totalQueued: 3, failedCount: 0, stuckCount: 0 }),
    'uploading'
  );

  const bannerSrc = fs.readFileSync(path.join(ROOT, 'src/components/OfflineStatusBanner.jsx'), 'utf8');
  assert.match(bannerSrc, /resolveOfflineBannerKind/);
  assert.match(bannerSrc, /Uploading \{totalQueued\} offline update/);
});

// ============================================================================
// A2: Learning Journey Creation Reliability (no .catch on Supabase builders)
// ============================================================================

test('A2 (a): create_journey returns 201 even when learning_activities insert fails and no .catch( exists on Supabase builders', async (t) => {
  const userId = 'user-a2-1';
  const journeysInserted = [];

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      gte() { return chain; },
      order() { return chain; },
      async limit() { return { data: [], error: null }; },
      async insert(payload) {
        if (table === 'learning_journeys') {
          journeysInserted.push(payload);
          return { error: null };
        }
        if (table === 'learning_activities') {
          return { error: { message: 'learning_activities relation missing' } };
        }
        return { error: null };
      },
    };
    return chain;
  });

  const req = {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'x-client-idempotency-key': 'req-a2-1' },
    query: {},
    body: {
      action: 'create_journey',
      title: 'System Design Mastery',
      structure_type: 'simple',
      client_request_id: 'req-a2-1',
    },
  };
  const res = createMockRes();
  await learningHandler(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body?.journey?.title, 'System Design Mastery');
  assert.equal(journeysInserted.length, 1);

  // Retry with same idempotency key returns duplicate_prevented 200 without second insert
  const retryRes = createMockRes();
  await learningHandler(req, retryRes);
  assert.equal(retryRes.statusCode, 200);
  assert.equal(retryRes.body?.duplicate_prevented, true);
  assert.equal(journeysInserted.length, 1);

  // Guard: no .catch( directly on supabase.from(...) inside api/
  const apiFiles = [
    ...fs.readdirSync(path.join(ROOT, 'api')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'api', f)),
    ...fs.readdirSync(path.join(ROOT, 'api/_routes')).filter((f) => f.endsWith('.js')).map((f) => path.join(ROOT, 'api/_routes', f)),
  ];
  for (const filePath of apiFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(/supabase\.from\([^;]*\.catch\s*\(/s.test(content), false, `Found unsafe .catch() on Postgrest builder in ${filePath}`);
  }
});

test('A2 (b): LearningHubDashboard throws on non-OK create and CreateJourneyModal keeps modal open on error', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/LearningHubDashboard.jsx'), 'utf8');
  assert.match(dashSrc, /X-Client-Idempotency-Key/);
  assert.match(dashSrc, /throw new Error\(/);

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/learning/CreateJourneyModal.jsx'), 'utf8');
  assert.match(modalSrc, /setSubmitError/);
});

// ============================================================================
// A3: Reminder Routine Window Boundary & Filter/Card Consistency
// ============================================================================

test('A3 (a): getRoutineWindow and API computeRoutineWindow follow exact boundary rules', () => {
  const cases = [
    ['04:59', 'Evening'],
    ['05:00', 'Morning'],
    ['11:59', 'Morning'],
    ['12:00', 'Afternoon'],
    ['16:59', 'Afternoon'],
    ['17:00', 'Evening'],
    ['20:00', 'Evening'],
    ['23:59', 'Evening'],
    ['00:00', 'Evening'],
  ];

  for (const [hhmm, expected] of cases) {
    assert.equal(getRoutineWindow(hhmm), expected, `Client getRoutineWindow(${hhmm})`);
    assert.equal(computeRoutineWindow(hhmm), expected, `API computeRoutineWindow(${hhmm})`);
  }
  assert.equal(normalizeHHMM('8:05'), '08:05');
});

test('A3 (b): goal/deadline 20:00 reminder ignores stale routine_window="Morning" across filter and card', () => {
  const staleGoalReminder = {
    target_type: 'goal',
    reminder_mode: 'deadline_proximity',
    reminder_time: '20:00',
    alerts: ['08:00'],
    routine_window: 'Morning',
  };

  assert.equal(getReminderPrimaryTime(staleGoalReminder), '20:00');
  assert.equal(getReminderRoutineWindow(staleGoalReminder), 'Evening');
  assert.equal(computeReminderPrimaryTime(staleGoalReminder), '20:00');

  const remindersSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  assert.match(remindersSrc, /Evening \(5PM - 5AM\)/);
  assert.equal(remindersSrc.includes('Evening (5PM - 11PM)'), false);
  assert.match(remindersSrc, /getReminderRoutineWindow\(rem\)/);
});

test('A3 (c): POST /api/reminders derives routine_window from time instead of defaulting to Morning', async (t) => {
  resetColumnCache();
  let insertedPayload = null;

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: 'user-a3-1', user_metadata: {} } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'user-a3-1', user_metadata: {} } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      _insert: null,
      select() { return chain; },
      eq() { return chain; },
      limit() { return Promise.resolve({ error: null }); },
      maybeSingle: async () => {
        if (table === 'goals') {
          return { data: { id: 'goal-1', goal_name: 'Ship v2', target_date: '2099-12-31' }, error: null };
        }
        return { data: null, error: null };
      },
      insert(payload) {
        insertedPayload = payload;
        return {
          select() {
            return {
              async single() {
                return { data: { id: 'rem-1', ...payload }, error: null };
              },
            };
          },
        };
      },
    };
    return chain;
  });

  const req = {
    method: 'POST',
    headers: { authorization: 'Bearer test-token' },
    query: {},
    body: {
      target_type: 'goal',
      goal_id: 'goal-1',
      reminder_mode: 'deadline_proximity',
      days_before_deadline: 1,
      reminder_time: '20:00',
      alerts: ['20:00'],
      is_alarm: true,
    },
  };
  const res = createMockRes();
  await remindersHandler(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(insertedPayload?.routine_window, 'Evening');
  assert.equal(res.body?.routine_window, 'Evening');
});
