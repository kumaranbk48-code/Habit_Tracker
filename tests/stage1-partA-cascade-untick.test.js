import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import goalsHandler from '../api/_routes/goals.js';
import milestonesHandler from '../api/_routes/milestones.js';
import learningHandler from '../api/_routes/learning.js';
import {
  computeGoalProgress,
  computeTopicProgress,
  computeJourneyProgress,
} from '../src/lib/completionProgress.js';
import { getReminderActionMode } from '../src/lib/goalReminderUtils.js';
import {
  executeReminderDone,
  undoReminderDone,
  formatCascadeConfirmMessage,
  fetchUnfinishedChildrenSummary,
  updateCachedGoalDone,
  updateCachedMilestoneDone,
  updateCachedLearningTopicDone,
  updateCachedLearningJourneyDone,
  updateCachedTaskToggled,
} from '../src/lib/goalReminderActions.js';
import { getCachedData, saveCachedData } from '../src/lib/offlineDb.js';
import {
  buildNotificationsForReminder,
  getNextFireTime,
} from '../src/lib/nativeNotifications.js';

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

function createSupabaseMock(t, state, options = {}) {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: options.userId || 'u1' } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: options.userId || 'u1' } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    let isSelectMode = false;
    let isDeleteMode = false;
    let updatePayload = null;
    let limitCount = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const getMatches = () => {
      const rows = state[table] || [];
      let matched = rows.filter((r) => {
        for (const [k, v] of Object.entries(filters)) {
          if (r[k] !== v) return false;
        }
        for (const [k, vals] of Object.entries(inFilters)) {
          if (!vals.includes(r[k])) return false;
        }
        return true;
      });
      if (limitCount !== null) matched = matched.slice(0, limitCount);
      return matched;
    };

    const execute = async () => {
      if (options.failTable === table && updatePayload !== null) {
        return { data: null, error: new Error(`Simulated failure on ${table}`) };
      }

      if (updatePayload !== null) {
        if (options.failUpdateColumns && Object.keys(updatePayload).some((k) => options.failUpdateColumns.includes(k))) {
          return { data: null, error: new Error('column does not exist') };
        }
        const matched = getMatches();
        const updatedRows = matched.map((row) => {
          Object.assign(row, updatePayload);
          return { ...row };
        });
        if (wantSingle) return { data: updatedRows[0] || null, error: updatedRows[0] ? null : new Error('No row') };
        if (wantMaybeSingle) return { data: updatedRows[0] || null, error: null };
        return { data: updatedRows, error: null };
      }

      if (isDeleteMode) {
        const rows = state[table] || [];
        const deleted = [];
        state[table] = rows.filter((r) => {
          const ok = Object.entries(filters).every(([k, v]) => r[k] === v);
          if (ok) deleted.push(r);
          return !ok;
        });
        return { data: deleted, error: null };
      }

      const matched = getMatches().map((r) => ({ ...r }));
      if (wantSingle) return { data: matched[0] || null, error: matched[0] ? null : new Error('Not found') };
      if (wantMaybeSingle) return { data: matched[0] || null, error: null };
      return { data: matched, error: null };
    };

    const chain = {
      select() {
        isSelectMode = true;
        return chain;
      },
      update(payload) {
        updatePayload = payload;
        return chain;
      },
      delete() {
        isDeleteMode = true;
        return chain;
      },
      insert(payload) {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((p, i) => ({ id: `${table}-${Date.now()}-${i}`, ...p }));
        state[table] = [...(state[table] || []), ...inserted];
        return {
          select() {
            return {
              async single() { return { data: inserted[0], error: null }; },
            };
          },
        };
      },
      eq(col, val) {
        filters[col] = val;
        return chain;
      },
      in(col, vals) {
        inFilters[col] = vals;
        return chain;
      },
      order() { return chain; },
      limit(n) { limitCount = n; return chain; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    void isSelectMode;
    return chain;
  });
}

test('Part A server cascade: PUT /api/goals Completed cascades unticked milestones & quantity target_value, fails safely on child error', async (t) => {
  const db = {
    goals: [
      { id: 'g1', user_id: 'u1', goal_name: 'Launch', status: 'In Progress', goal_type: 'Project' },
      { id: 'g-qty', user_id: 'u1', goal_name: 'Read Pages', status: 'In Progress', goal_type: 'Target', start_value: 0, current_value: 40, target_value: 100 },
    ],
    goal_milestones: [
      { id: 'ms-1', goal_id: 'g1', user_id: 'u1', title: 'Step 1', completed: true },
      { id: 'ms-2', goal_id: 'g1', user_id: 'u1', title: 'Step 2', completed: false },
    ],
  };

  createSupabaseMock(t, db, { userId: 'u1' });

  // 1. Cascade whole goal with 1 done + 1 unticked milestone
  const res1 = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g1', status: 'Completed' },
  }, res1);

  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.status, 'Completed');
  assert.equal(res1.body.previous_status, 'In Progress');
  assert.deepEqual(res1.body.cascaded_milestone_ids, ['ms-2']);
  assert.equal(db.goal_milestones.every((m) => m.completed === true), true);

  // 2. Quantity goal without milestones raises current_value to target_value
  const resQty = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g-qty', status: 'Completed' },
  }, resQty);

  assert.equal(resQty.statusCode, 200);
  assert.equal(resQty.body.current_value, 100);
  assert.equal(resQty.body.previous_current_value, 40);
  assert.equal(db.goals.find((g) => g.id === 'g-qty').current_value, 100);

  // 3. Failure in milestone cascade returns 500 and leaves goal untouched
  db.goals[0].status = 'In Progress';
  db.goal_milestones[1].completed = false;
  createSupabaseMock(t, db, { userId: 'u1', failTable: 'goal_milestones' });
  const resFail = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g1', status: 'Completed' },
  }, resFail);

  assert.equal(resFail.statusCode, 500);
  assert.equal(db.goals[0].status, 'In Progress');
});

test('Part A-EXTRA: goal with 4 milestones — Mark Done 100%, untick 1 -> 75% In Progress, untick 3 more -> 0% Pending, tick all -> Completed 100%', async (t) => {
  const db = {
    goals: [{ id: 'g4', user_id: 'u1', goal_name: '4 Steps', status: 'In Progress' }],
    goal_milestones: [
      { id: 'm1', goal_id: 'g4', user_id: 'u1', completed: false },
      { id: 'm2', goal_id: 'g4', user_id: 'u1', completed: false },
      { id: 'm3', goal_id: 'g4', user_id: 'u1', completed: false },
      { id: 'm4', goal_id: 'g4', user_id: 'u1', completed: false },
    ],
  };
  createSupabaseMock(t, db, { userId: 'u1' });

  // Mark whole goal done -> 100%
  const rComplete = createMockRes();
  await goalsHandler({ method: 'PUT', headers: { authorization: 'Bearer tok' }, body: { id: 'g4', status: 'Completed' } }, rComplete);
  assert.equal(rComplete.statusCode, 200);
  assert.equal(computeGoalProgress(db.goals[0], db.goal_milestones).pct, 100);

  // Untick 1 -> 75% & In Progress
  const rUntick1 = createMockRes();
  await milestonesHandler({ method: 'PUT', headers: { authorization: 'Bearer tok' }, body: { id: 'm2', completed: false } }, rUntick1);
  assert.equal(rUntick1.statusCode, 200);
  assert.equal(rUntick1.body.goal_status, 'In Progress');
  assert.equal(rUntick1.body.goal_pct, 75);
  assert.equal(db.goals[0].status, 'In Progress');
  assert.equal(computeGoalProgress(db.goals[0], db.goal_milestones).pct, 75);

  // Untick remaining 3 -> 0% & Pending
  for (const mId of ['m1', 'm3', 'm4']) {
    const r = createMockRes();
    await milestonesHandler({ method: 'PUT', headers: { authorization: 'Bearer tok' }, body: { id: mId, completed: false } }, r);
    assert.equal(r.statusCode, 200);
  }
  assert.equal(db.goals[0].status, 'Pending');
  assert.equal(computeGoalProgress(db.goals[0], db.goal_milestones).pct, 0);

  // Tick all 4 again -> Completed 100%
  for (const mId of ['m1', 'm2', 'm3', 'm4']) {
    const r = createMockRes();
    await milestonesHandler({ method: 'PUT', headers: { authorization: 'Bearer tok' }, body: { id: mId, completed: true } }, r);
    assert.equal(r.statusCode, 200);
  }
  assert.equal(db.goals[0].status, 'Completed');
  assert.equal(computeGoalProgress(db.goals[0], db.goal_milestones).pct, 100);
});

test('Part A & A-EXTRA Learning: update_topic & update_journey cascade children and unticking reverts parent status & %', async (t) => {
  const db = {
    learning_journeys: [{ id: 'j1', user_id: 'u1', title: 'React Deep Dive', status: 'Active' }],
    learning_topics: [
      { id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Hooks', status: 'In Progress', completion_progress: 33 },
      { id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Perf', status: 'Not Started', completion_progress: 0 },
    ],
    learning_tasks: [
      { id: 'tk1', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'useState', completed: true },
      { id: 'tk2', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'useEffect', completed: false },
      { id: 'tk3', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'useMemo', completed: false },
      { id: 'tk4', topic_id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Profiler', completed: false },
      { id: 'tk5', topic_id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Memo', completed: false },
    ],
  };
  createSupabaseMock(t, db, { userId: 'u1' });

  // 1. Update topic t1 -> Completed cascades tk2, tk3
  const rTopic = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', status: 'Completed' },
  }, rTopic);
  assert.equal(rTopic.statusCode, 200);
  assert.deepEqual(rTopic.body.cascaded_task_ids, ['tk2', 'tk3']);
  assert.equal(rTopic.body.previous_status, 'In Progress');
  assert.equal(db.learning_tasks.filter((tk) => tk.topic_id === 't1').every((tk) => tk.completed), true);

  // Reset t1 & tk2/tk3 then test whole journey cascade
  db.learning_topics[0].status = 'In Progress';
  db.learning_tasks[1].completed = false;
  db.learning_tasks[2].completed = false;

  const rJourney = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_journey' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'j1', status: 'Completed' },
  }, rJourney);
  assert.equal(rJourney.statusCode, 200);
  assert.deepEqual(rJourney.body.cascaded_topic_ids, ['t1', 't2']);
  assert.equal(db.learning_tasks.every((tk) => tk.completed === true), true);
  assert.equal(db.learning_topics.every((tp) => tp.status === 'Completed' && tp.completion_progress === 100), true);

  // Untick tk5 inside t2 -> t2 drops to 50% 'In Progress' & journey reverts to 'Active' 75%
  const rUntick = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'toggle_task' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'tk5', completed: false },
  }, rUntick);
  assert.equal(rUntick.statusCode, 200);
  assert.equal(rUntick.body.topic_status, 'In Progress');
  assert.equal(rUntick.body.topic_pct, 50);
  assert.equal(rUntick.body.journey_status, 'Active');
  assert.equal(rUntick.body.journey_pct, 75);
});

test('Part A-EXTRA display helper: never shows 100% from stale parent status when children are unticked', () => {
  const goalWithStaleCompleted = { id: 'g', status: 'Completed' };
  const milestones = [{ id: '1', completed: true }, { id: '2', completed: false }];
  assert.equal(computeGoalProgress(goalWithStaleCompleted, milestones).pct, 50);
  assert.equal(computeGoalProgress(goalWithStaleCompleted, []).pct, 100);

  const topicWithStaleCompleted = {
    id: 't',
    status: 'Completed',
    tasks: [{ id: 'a', completed: true }, { id: 'b', completed: true }, { id: 'c', completed: false }, { id: 'd', completed: false }],
  };
  const tProg = computeTopicProgress(topicWithStaleCompleted);
  assert.equal(tProg.pct, 50);
  assert.equal(tProg.isCompleted, false);

  const journeyStale = computeJourneyProgress(
    { id: 'j', status: 'Completed' },
    [topicWithStaleCompleted, { id: 't2', status: 'Completed', tasks: [{ id: 'e', completed: true }] }]
  );
  assert.equal(journeyStale.pct, 75);
  assert.equal(journeyStale.status, 'Active');
  assert.equal(journeyStale.isCompleted, false);
});

test('Part A reminder execute & exact Undo: whole-goal Mark Done completes all milestones & Undo restores exact prior state', async () => {
  const storage = createMemoryStorage();
  const wholeGoalRem = {
    id: 'rem-g1',
    target_type: 'goal',
    goal_id: 'g1',
    goal_has_milestones: true,
    notification_status: 'Active',
  };

  assert.equal(getReminderActionMode(wholeGoalRem, true), 'confirm_goal');
  const cascadeMsgGoal = formatCascadeConfirmMessage('confirm_goal', { unfinishedMilestones: 2 });
  assert.equal(cascadeMsgGoal, 'This will also tick 2 unfinished milestones. Continue?');
  const cascadeMsgJourney = formatCascadeConfirmMessage('confirm_journey', { unfinishedTopics: 2, unfinishedTasks: 5 });
  assert.equal(cascadeMsgJourney, 'This will also complete 2 topics and 5 sub-tasks. Continue?');

  const undoCalls = [];
  const execRes = await executeReminderDone({
    reminder: wholeGoalRem,
    session: { access_token: 'tok', user: { id: 'u1' } },
    isOnline: true,
    hasMilestones: true,
    storage,
    todayYMD: '2026-12-06',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        id: 'g1',
        status: 'Completed',
        previous_status: 'In Progress',
        previous_current_value: 2,
        cascaded_milestone_ids: ['ms-2'],
      }),
    }),
  });

  assert.equal(execRes.ok, true);
  assert.equal(execRes.toast.actionLabel, 'Undo');
  assert.deepEqual(execRes.undoData.cascadedMilestoneIds, ['ms-2']);

  // Undo unticks ONLY ms-2 (never ms-1 which was already done) and restores goal
  const undoRes = await undoReminderDone({
    undoData: execRes.undoData,
    session: { access_token: 'tok', user: { id: 'u1' } },
    storage,
    fetchImpl: async (url, opts) => {
      undoCalls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({}) };
    },
  });
  assert.equal(undoRes.ok, true);
  assert.deepEqual(undoCalls, [
    { url: '/api/milestones', body: { id: 'ms-2', completed: false } },
    { url: '/api/goals', body: { id: 'g1', status: 'In Progress', current_value: 2 } },
  ]);

  // Cascade error returns error and no undo/success
  const failRes = await executeReminderDone({
    reminder: wholeGoalRem,
    session: { access_token: 'tok', user: { id: 'u1' } },
    isOnline: true,
    storage,
    fetchImpl: async () => ({ ok: false, json: async () => ({ error: 'Cascade update failed' }) }),
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /Cascade update failed/);
});

test('Part A & A-EXTRA reminder suppression: Completed goal reminder stays silent tomorrow, and unticking restores tomorrow occurrence', () => {
  const goalRem = {
    id: 'rem-daily-goal',
    target_type: 'goal',
    goal_id: 'g1',
    reminder_time: '09:00',
    reminder_mode: 'scheduled',
    notification_status: 'Active',
    goals: { goal_name: 'Write Book', status: 'In Progress' },
  };
  const now = new Date(2026, 11, 6, 10, 0, 0);

  // Completed goal -> no notifications scheduled, getNextFireTime is null
  const completedSet = new Set(['g1']);
  assert.deepEqual(
    buildNotificationsForReminder(goalRem, 'Write Book', { now, completedGoalIds: completedSet }),
    []
  );
  assert.equal(getNextFireTime(goalRem, now, { completedGoalIds: completedSet }), null);

  // Reverted to active (unticked child removes from completedGoalIds) -> tomorrow's reminder schedules cleanly
  const activeNotifs = buildNotificationsForReminder(goalRem, 'Write Book', { now, completedGoalIds: new Set() });
  assert.ok(activeNotifs.length > 0);
  const nextFire = getNextFireTime(goalRem, now, { completedGoalIds: new Set() });
  assert.ok(nextFire instanceof Date && nextFire.getTime() > now.getTime());
});

test('Part A UI static contracts: GoalLearningReminderPrompt & AlarmTakeoverModal include cascade confirm & Mark Done / dismiss copy', async () => {
  const promptSrc = fs.readFileSync(path.join(ROOT, 'src/components/GoalLearningReminderPrompt.jsx'), 'utf8');
  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/AlarmTakeoverModal.jsx'), 'utf8');
  assert.match(promptSrc, /Not finished, just dismiss for today/);
  assert.match(promptSrc, /Mark Done/);
  assert.match(modalSrc, /handleMarkDoneNonHabit/);
  assert.match(modalSrc, /Not finished, just dismiss for today/);

  // Summary helper counts unfinished items cleanly from inline / API data
  const sum = await fetchUnfinishedChildrenSummary({
    reminder: { target_type: 'goal', goal_id: 'g1' },
    session: { access_token: 'tok' },
    fetchImpl: async () => ({
      ok: true,
      json: async () => [
        { id: '1', goal_id: 'g1', completed: true },
        { id: '2', goal_id: 'g1', completed: false },
        { id: '3', goal_id: 'g1', completed: false },
      ],
    }),
  });
  assert.equal(sum.unfinishedMilestones, 2);
});

test('Part A & A-EXTRA offline cache helpers cascade children on completion and recompute parent on untick', async (t) => {
  const stores = { cached_data: new Map(), sync_queue: new Map() };
  const origWindow = globalThis.window;
  const origIndexedDB = globalThis.indexedDB;

  const makeMockDb = () => ({
    objectStoreNames: { contains: () => true },
    transaction(storeName) {
      const storeMap = stores[storeName] || new Map();
      const tx = {
        oncomplete: null,
        onerror: null,
        objectStore() {
          return {
            put(rec) {
              storeMap.set(rec.cacheKey || rec.id, rec);
              queueMicrotask(() => tx.oncomplete && tx.oncomplete());
              return {};
            },
            get(key) {
              const req = { result: storeMap.get(key) || null, onsuccess: null, onerror: null };
              queueMicrotask(() => req.onsuccess && req.onsuccess());
              return req;
            },
          };
        },
      };
      return tx;
    },
  });

  const mockIndexedDb = {
    open() {
      const req = { result: makeMockDb(), onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => req.onsuccess && req.onsuccess());
      return req;
    },
  };
  globalThis.indexedDB = mockIndexedDb;
  globalThis.window = { dispatchEvent() {}, indexedDB: mockIndexedDb };
  t.after(() => {
    globalThis.window = origWindow;
    globalThis.indexedDB = origIndexedDB;
  });

  // Seed goal + 4 milestones in cache
  await saveCachedData('u1', 'goals', [
    { id: 'g-cache', status: 'In Progress', current_value: 2, target_value: 5 },
  ]);
  await saveCachedData('u1', 'milestones', [
    { id: 'cm1', goal_id: 'g-cache', completed: true },
    { id: 'cm2', goal_id: 'g-cache', completed: false },
    { id: 'cm3', goal_id: 'g-cache', completed: false },
    { id: 'cm4', goal_id: 'g-cache', completed: false },
  ]);

  await updateCachedGoalDone('u1', 'g-cache', 'Completed');
  let cachedG = await getCachedData('u1', 'goals');
  let cachedM = await getCachedData('u1', 'milestones');
  assert.equal(cachedG[0].status, 'Completed');
  assert.equal(cachedG[0].current_value, 5);
  assert.equal(cachedM.every((m) => m.completed === true), true);

  // Untick 1 milestone offline -> parent reverts to 'In Progress' and 75%
  await updateCachedMilestoneDone('u1', 'cm2', false, 'g-cache');
  cachedG = await getCachedData('u1', 'goals');
  cachedM = await getCachedData('u1', 'milestones');
  assert.equal(cachedG[0].status, 'In Progress');
  const untickedProg = computeGoalProgress(cachedG[0], cachedM);
  assert.equal(untickedProg.milestonesPct, 75);
  assert.equal(untickedProg.pct, 99);

  // Tick last milestone back -> Completed 100%
  await updateCachedMilestoneDone('u1', 'cm2', true, 'g-cache');
  cachedG = await getCachedData('u1', 'goals');
  assert.equal(cachedG[0].status, 'Completed');

  // Seed learning journey + topics + tasks
  await saveCachedData('u1', 'learning_hub', {
    journeys: [{
      id: 'j-cache',
      status: 'Active',
      topics_count: 2,
      topics: [
        {
          id: 't1',
          status: 'In Progress',
          completion_progress: 50,
          tasks: [
            { id: 'tk1', topic_id: 't1', completed: true },
            { id: 'tk2', topic_id: 't1', completed: false },
          ],
        },
        {
          id: 't2',
          status: 'Not Started',
          completion_progress: 0,
          tasks: [{ id: 'tk3', topic_id: 't2', completed: false }],
        },
      ],
    }],
    continueJourney: null,
  });

  await updateCachedLearningJourneyDone('u1', 'j-cache', 'Completed');
  let hub = await getCachedData('u1', 'learning_hub');
  assert.equal(hub.journeys[0].status, 'Completed');
  assert.equal(hub.journeys[0].completion_progress, 100);
  assert.equal(hub.journeys[0].topics.every((t) => t.status === 'Completed' && t.tasks.every((tk) => tk.completed)), true);

  // Untick tk1 offline -> topic 1 becomes 50% In Progress and journey becomes Active 75%
  await updateCachedTaskToggled('u1', 'tk1', false, 't1', 'j-cache');
  hub = await getCachedData('u1', 'learning_hub');
  assert.equal(hub.journeys[0].topics[0].status, 'In Progress');
  assert.equal(hub.journeys[0].topics[0].completion_progress, 50);
  assert.equal(hub.journeys[0].status, 'Active');
  assert.equal(hub.journeys[0].completion_progress, 75);

  // Topic Done helper cascades topic subtasks
  await updateCachedLearningTopicDone('u1', 't1', 'Completed', { journeyId: 'j-cache' });
  hub = await getCachedData('u1', 'learning_hub');
  assert.equal(hub.journeys[0].topics[0].status, 'Completed');
  assert.equal(hub.journeys[0].topics[0].tasks.every((tk) => tk.completed), true);
  assert.equal(hub.journeys[0].status, 'Completed');
  assert.equal(hub.journeys[0].completion_progress, 100);
});
