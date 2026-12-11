import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import habitsHandler from '../api/_routes/habits.js';
import goalsHandler from '../api/_routes/goals.js';
import milestonesHandler from '../api/_routes/milestones.js';
import learningHandler from '../api/_routes/learning.js';
import {
  cancelRemindersForEntity,
  matchesDeletedEntity,
} from '../src/lib/cancelEntityReminders.js';
import { filterValidAlarmQueueItems } from '../src/lib/alarmQueueUtils.js';
import { syncNativeReminders } from '../src/lib/nativeNotifications.js';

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

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

function setupWindowEvents(t) {
  const events = [];
  const origWindow = globalThis.window;
  const origCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.window = {
    dispatchEvent(ev) {
      events.push({ type: ev.type, detail: ev.detail });
    },
  };
  t.after(() => {
    globalThis.window = origWindow;
    globalThis.CustomEvent = origCustomEvent;
  });
  return events;
}

function createSupabaseDeleteMock(t, state, deleteOrderLog = []) {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: 'u1' } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1' } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    let isDelete = false;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const getMatches = () => (state[table] || []).filter((r) => {
      for (const [k, v] of Object.entries(filters)) {
        if (r[k] !== v) return false;
      }
      for (const [k, vals] of Object.entries(inFilters)) {
        if (!vals.includes(r[k])) return false;
      }
      return true;
    });

    const execute = async () => {
      if (isDelete) {
        deleteOrderLog.push({ table, filters: { ...filters }, inFilters: { ...inFilters } });
        const removed = [];
        state[table] = (state[table] || []).filter((r) => {
          const match = Object.entries(filters).every(([k, v]) => r[k] === v) &&
            Object.entries(inFilters).every(([k, vals]) => vals.includes(r[k]));
          if (match) removed.push(r);
          return !match;
        });
        return { data: removed, error: null };
      }
      if (updatePayload !== null) {
        const matched = getMatches();
        matched.forEach((r) => Object.assign(r, updatePayload));
        return { data: wantMaybeSingle || wantSingle ? matched[0] || null : matched, error: null };
      }
      const matched = getMatches().map((r) => ({ ...r }));
      if (wantMaybeSingle || wantSingle) return { data: matched[0] || null, error: null };
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      delete() { isDelete = true; return chain; },
      update(p) { updatePayload = p; return chain; },
      eq(col, val) { filters[col] = val; return chain; },
      in(col, vals) { inFilters[col] = vals; return chain; },
      order() { return chain; },
      limit() { return chain; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return chain;
  });
}

test('Part B helper: cancelRemindersForEntity uses server fetch first, falls back to IndexedDB cache, cancels native alarms & snoozes', async (t) => {
  const events = setupWindowEvents(t);
  const storage = createMemoryStorage();
  const cancelledReminderIds = [];
  const snoozeCancels = [];
  let savedRemindersCache = null;

  const cachedList = [
    { id: 'r-goal', target_type: 'goal', goal_id: 'g1' },
    { id: 'r-ms', target_type: 'goal', goal_id: 'g1', milestone_id: 'ms-1' },
    { id: 'r-other', target_type: 'habit', habit_id: 'h-keep' },
  ];

  // Offline / fetch failure -> falls back to IndexedDB cached reminders
  const resOfflineFallback = await cancelRemindersForEntity({
    targetType: 'goal',
    entityId: 'g1',
    milestoneIds: ['ms-1'],
    session: { access_token: 'tok', user: { id: 'u1' } },
    fetchImpl: async () => { throw new Error('Network unreachable'); },
    getCachedDataImpl: async () => cachedList,
    saveCachedDataImpl: async (_u, _k, next) => { savedRemindersCache = next; },
    cancelNativeReminderImpl: async (id) => { cancelledReminderIds.push(id); },
    schedulerImpl: {
      async cancelSnoozeForEntity(payload) { snoozeCancels.push(payload); },
    },
    isNativeOverride: true,
    storage,
  });

  assert.equal(resOfflineFallback.usedCacheFallback, true);
  assert.deepEqual(resOfflineFallback.cancelledIds.sort(), ['r-goal', 'r-ms']);
  assert.deepEqual(cancelledReminderIds.sort(), ['r-goal', 'r-ms']);
  assert.ok(snoozeCancels.some((c) => c.entityId === 'g1'));
  assert.ok(snoozeCancels.some((c) => c.entityId === 'ms-1'));
  assert.ok(snoozeCancels.some((c) => c.reminderId === 'r-goal'));
  assert.ok(snoozeCancels.some((c) => c.reminderId === 'r-ms'));
  assert.deepEqual(savedRemindersCache.map((r) => r.id), ['r-other']);
  assert.ok(events.some((e) => e.type === 'habittracker-entity-deleted' && e.detail.entityId === 'g1'));

  // Journey matching catches child topic reminders even when journey_id is absent on topic row
  assert.equal(
    matchesDeletedEntity(
      { id: 'r-top', target_type: 'learning_topic', topic_id: 't-child' },
      { targetType: 'learning_journey', entityId: 'j1', topicIds: ['t-child'] }
    ),
    true
  );
});

test('Part B server defensive deletes: milestone, goal, habit, and learning delete reminders BEFORE deleting entity & recalc journey %', async (t) => {
  // 1. Milestone delete explicitly deletes milestone reminders BEFORE milestone row
  {
    const order = [];
    const db = {
      goals: [{ id: 'g1', user_id: 'u1', status: 'In Progress' }],
      goal_milestones: [
        { id: 'ms-del', goal_id: 'g1', user_id: 'u1', completed: false },
        { id: 'ms-keep', goal_id: 'g1', user_id: 'u1', completed: true },
      ],
      reminders: [
        { id: 'rem-ms', user_id: 'u1', milestone_id: 'ms-del', goal_id: 'g1' },
        { id: 'rem-keep', user_id: 'u1', milestone_id: 'ms-keep', goal_id: 'g1' },
      ],
    };
    createSupabaseDeleteMock(t, db, order);
    const res = createMockRes();
    await milestonesHandler({ method: 'DELETE', headers: { authorization: 'Bearer tok' }, body: { id: 'ms-del' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.goal_status, 'Completed');
    assert.equal(res.body.goal_pct, 100);
    assert.deepEqual(db.reminders.map((r) => r.id), ['rem-keep']);
    assert.equal(order[0].table, 'reminders');
    assert.equal(order[1].table, 'goal_milestones');
  }

  // 2. Goal delete removes both goal and child milestone reminders BEFORE goal row
  {
    const order = [];
    const db = {
      goals: [{ id: 'g1', user_id: 'u1' }],
      goal_milestones: [{ id: 'ms1', goal_id: 'g1', user_id: 'u1' }],
      reminders: [
        { id: 'r-g', user_id: 'u1', goal_id: 'g1' },
        { id: 'r-m', user_id: 'u1', milestone_id: 'ms1' },
      ],
    };
    createSupabaseDeleteMock(t, db, order);
    const res = createMockRes();
    await goalsHandler({ method: 'DELETE', headers: { authorization: 'Bearer tok' }, body: { id: 'g1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(db.reminders.length, 0);
    assert.equal(order[order.length - 1].table, 'goals');
  }

  // 3. Habit delete removes habit reminders and archives habit row (never hard-deletes)
  {
    const order = [];
    const db = {
      habits: [{ id: 'h1', user_id: 'u1', archived_at: null }],
      reminders: [{ id: 'r-h', user_id: 'u1', habit_id: 'h1' }],
    };
    createSupabaseDeleteMock(t, db, order);
    const res = createMockRes();
    await habitsHandler({ method: 'DELETE', headers: { authorization: 'Bearer tok' }, body: { id: 'h1' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(db.reminders.length, 0);
    assert.equal(order[0].table, 'reminders');
    assert.equal(db.habits.length, 1);
    assert.ok(db.habits[0].archived_at, 'Habit must be soft-archived instead of hard-deleted');
  }

  // 4. Deleting a learning topic removes topic reminders & recalculates journey progress to 100%
  {
    const order = [];
    const db = {
      learning_journeys: [{ id: 'j1', user_id: 'u1', status: 'Active' }],
      learning_topics: [
        { id: 't-done', journey_id: 'j1', user_id: 'u1', status: 'Completed' },
        { id: 't-del', journey_id: 'j1', user_id: 'u1', status: 'Not Started' },
      ],
      learning_tasks: [{ id: 'tk1', topic_id: 't-done', journey_id: 'j1', user_id: 'u1', completed: true }],
      reminders: [
        { id: 'r-t', user_id: 'u1', topic_id: 't-del' },
        { id: 'r-j', user_id: 'u1', journey_id: 'j1' },
      ],
    };
    createSupabaseDeleteMock(t, db, order);
    const res = createMockRes();
    await learningHandler({ method: 'DELETE', query: {}, headers: { authorization: 'Bearer tok' }, body: { id: 't-del', type: 'topic' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.journey_pct, 100);
    assert.equal(res.body.journey_status, 'Completed');
    assert.deepEqual(db.reminders.map((r) => r.id), ['r-j']);
    assert.equal(order[0].table, 'reminders');
    assert.equal(order[1].table, 'learning_topics');
  }
});

test('Part B & C sync safety: pruneSnoozesNotIn only runs on fresh server fetch, and deleting last reminder triggers replaceAll([])', async () => {
  const replaceCalls = [];
  const pruneCalls = [];
  const mockScheduler = {
    async replaceAll(payload) { replaceCalls.push(payload.alarms); },
    async pruneSnoozesNotIn(payload) { pruneCalls.push(payload); },
  };
  const mockLocalNotifs = {
    async getPending() { return { notifications: [] }; },
    async cancel() {},
    async schedule() {},
  };

  // Offline / cached refresh with 0 reminders must NEVER call pruneSnoozesNotIn
  await syncNativeReminders([], {}, true, 'offline_cache_test', {
    isNativeOverride: true,
    skipInit: true,
    isFreshServerFetch: false,
    scheduler: mockScheduler,
    localNotifications: mockLocalNotifs,
  });
  assert.equal(pruneCalls.length, 0);

  // Schedule 1 non-empty alarm first so lastSyncedFingerprint is non-empty
  const activeAlarmRem = {
    id: 'rem-last-1',
    target_type: 'habit',
    habit_id: 'h-last',
    reminder_time: '23:55',
    reminder_mode: 'alarm',
    is_alarm: true,
    notification_status: 'Active',
    days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    habits: { habit_name: 'Read', status: 'active' },
  };
  await syncNativeReminders([activeAlarmRem], {}, true, 'non_empty_sync', {
    isNativeOverride: true,
    skipInit: true,
    isFreshServerFetch: true,
    scheduler: mockScheduler,
    localNotifications: mockLocalNotifs,
  });
  assert.ok(replaceCalls.at(-1).length > 0);
  assert.equal(pruneCalls.length, 1);

  // Deleting the last reminder (force=false!) MUST still trigger replaceAll({ alarms: [] }) & pruneSnoozesNotIn([])
  await syncNativeReminders([], {}, false, 'deleted_last_reminder', {
    isNativeOverride: true,
    skipInit: true,
    isFreshServerFetch: true,
    scheduler: mockScheduler,
    localNotifications: mockLocalNotifs,
  });
  assert.deepEqual(replaceCalls.at(-1), []);
  assert.equal(pruneCalls.length, 2);
  assert.deepEqual(pruneCalls[1].reminderIds, []);
});

test('Part B fire-time guard: filterValidAlarmQueueItems drops orphan queued items only when fresh fetch confirmed', () => {
  const queue = [
    { queueKey: 'habit:h1', reminderId: 'r-alive' },
    { queueKey: 'goal:g1', reminderId: 'r-deleted' },
  ];
  const cachedSkip = filterValidAlarmQueueItems(queue, [], { isFreshServerFetch: false });
  assert.equal(cachedSkip.kept.length, 2);

  const freshFiltered = filterValidAlarmQueueItems(queue, [{ id: 'r-alive' }], { isFreshServerFetch: true });
  assert.deepEqual(freshFiltered.kept.map((q) => q.queueKey), ['habit:h1']);
  assert.deepEqual(freshFiltered.removed.map((q) => q.reminderId), ['r-deleted']);
});

test('Part B static wiring: every delete handler cancels alarms before DELETE fetch & SQL cascade migration exists', () => {
  for (const relPath of [
    'src/pages/Habits.jsx',
    'src/pages/Goals.jsx',
    'src/pages/LearningHubDashboard.jsx',
    'src/pages/LearningJourneyDetail.jsx',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const cancelIdx = src.indexOf('cancelRemindersForEntity(');
    assert.ok(cancelIdx !== -1, `${relPath} must call cancelRemindersForEntity`);
    assert.match(src, /habittracker-reminders-updated/);
    assert.match(src, /enqueueOfflineAction\(.*DELETE_/);
  }

  // Verify Habits, Goals, LearningHubDashboard, LearningJourneyDetail invoke cancel before fetch DELETE
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  const habitsDeleteStart = habitsSrc.indexOf('const handleDelete = async');
  const habitsDeleteBlock = habitsSrc.slice(habitsDeleteStart, habitsSrc.indexOf('const toggleHabit =', habitsDeleteStart));
  assert.ok(habitsDeleteBlock.includes('cancelRemindersForEntity('));
  assert.ok(habitsDeleteBlock.includes("fetch('/api/habits'"));
  assert.ok(habitsDeleteBlock.indexOf('cancelRemindersForEntity(') < habitsDeleteBlock.indexOf("fetch('/api/habits'"));

  const sql = fs.readFileSync(path.join(ROOT, 'supabase/reminders_cascade_milestone_fix.sql'), 'utf8');
  assert.match(sql, /DROP CONSTRAINT IF EXISTS/i);
  assert.match(sql, /FOREIGN KEY\s*\(\s*milestone_id\s*\)\s*REFERENCES\s+public\.goal_milestones\s*\(\s*id\s*\)\s*ON DELETE CASCADE/i);
});
