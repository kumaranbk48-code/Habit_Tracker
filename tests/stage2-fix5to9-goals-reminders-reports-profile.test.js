import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import goalsHandler from '../api/_routes/goals.js';
import remindersHandler from '../api/_routes/reminders.js';
import reportsHandler, { computeEffectiveReportWindow } from '../api/_routes/reports.js';
import { computeTopicProgress } from '../src/lib/completionProgress.js';
import { resolveGoalProgressUpdate } from '../src/lib/goalProgressUtils.js';
import {
  DUPLICATE_REMINDER_MESSAGE,
  findDuplicateReminder,
  dedupeRemindersForDisplay,
} from '../src/lib/reminderDedupe.js';
import { getLevelInfo } from '../src/hooks/useGamification.js';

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

function createDbMock(t, state, currentUser = 'u1') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    const gteFilters = {};
    const lteFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) rows = rows.filter((r) => r[k] === v);
      for (const [k, vals] of Object.entries(inFilters)) rows = rows.filter((r) => vals.includes(r[k]));
      for (const [k, val] of Object.entries(gteFilters)) rows = rows.filter((r) => String(r[k]) >= String(val));
      for (const [k, val] of Object.entries(lteFilters)) rows = rows.filter((r) => String(r[k]) <= String(val));
      return rows;
    };

    const execute = async () => {
      if (insertPayload) {
        const row = { id: `${table}-${state[table].length + 1}`, ...insertPayload };
        state[table].push(row);
        return { data: { ...row }, error: null };
      }
      if (updatePayload) {
        const matched = applyFilters();
        const updated = [];
        for (const r of matched) {
          Object.assign(r, updatePayload);
          updated.push({ ...r });
        }
        return { data: wantSingle ? (updated[0] || null) : updated, error: null };
      }
      const matched = applyFilters();
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null };
      }
      return { data: matched.map((r) => ({ ...r })), error: null };
    };

    const builder = {
      select() { return builder; },
      eq(k, v) { filters[k] = v; return builder; },
      in(k, v) { inFilters[k] = v; return builder; },
      gte(k, v) { gteFilters[k] = v; return builder; },
      lte(k, v) { lteFilters[k] = v; return builder; },
      order() { return builder; },
      limit() { return execute(); },
      range(from, to) {
        return execute().then((res) => ({
          ...res,
          data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data,
        }));
      },
      insert(payload) { insertPayload = Array.isArray(payload) ? payload[0] : payload; return builder; },
      update(payload) { updatePayload = payload; return builder; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
    };
    return builder;
  });
}

test('FIX 5: 100%-progress topic with status In Progress is treated as completed and Undo Complete reopens it', async (t) => {
  // 100% completion_percentage / completion_progress while status is 'In Progress'
  const topicPct = computeTopicProgress({ id: 't1', status: 'In Progress', completion_percentage: 100, tasks: [] });
  assert.equal(topicPct.isCompleted, true);
  assert.equal(topicPct.pct, 100);

  const topicProg = computeTopicProgress({ id: 't2', status: 'In Progress', completion_progress: 100, tasks: [] });
  assert.equal(topicProg.isCompleted, true);

  const topicIncomplete = computeTopicProgress({ id: 't3', status: 'In Progress', completion_progress: 40, tasks: [] });
  assert.equal(topicIncomplete.isCompleted, false);

  const state = {
    learning_journeys: [{ id: 'j1', user_id: 'u1', title: 'Path', status: 'Completed' }],
    learning_topics: [
      { id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Topic A', status: 'In Progress', completion_progress: 100 },
      { id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Topic B', status: 'Completed', completion_progress: 100 },
    ],
    learning_tasks: [
      { id: 'tk1', topic_id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Subtask 1', completed: true },
    ],
  };
  createDbMock(t, state);

  // Undo on 100% progress topic (no subtasks) must lower completion_progress to 0 and keep status In Progress
  const undoNoTasks = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', status: 'In Progress' },
  }, undoNoTasks);
  assert.equal(undoNoTasks.statusCode, 200);
  assert.equal(state.learning_topics[0].status, 'In Progress');
  assert.equal(state.learning_topics[0].completion_progress, 0);

  // Undo on plain Completed topic with tasks reopens tasks + topic
  const undoWithTasks = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't2', status: 'In Progress' },
  }, undoWithTasks);
  assert.equal(undoWithTasks.statusCode, 200);
  assert.equal(state.learning_topics[1].status, 'In Progress');
  assert.equal(state.learning_topics[1].completion_progress, 0);
  assert.equal(state.learning_tasks[0].completed, false);

  const timelineCode = fs.readFileSync(
    path.join(ROOT, 'src', 'components', 'learning', 'JourneyTimelineView.jsx'),
    'utf8'
  );
  assert.ok(timelineCode.includes('const isTopicCompleted = topicProgress.isCompleted;'));
  assert.ok(timelineCode.includes("{isTopicCompleted ? 'Undo Complete' : 'Mark Complete'}"));
});

test('FIX 6: Quick Log on a Completed goal keeps Completed on +1 and confirms before reopening below target', async (t) => {
  // Completed goal at 10/10 + Quick Log +1 (11) -> stays Completed without confirm
  const incCompleted = resolveGoalProgressUpdate({
    goal: { id: 'g1', status: 'Completed', current_value: 10, target_value: 10 },
    newValue: 11,
  });
  assert.equal(incCompleted.needsConfirm, false);
  assert.equal(incCompleted.nextStatus, 'Completed');

  // Legacy Completed goal at 3/10 + Quick Log +1 (4) -> stays Completed without pace nag
  const incLegacy = resolveGoalProgressUpdate({
    goal: { id: 'g2', status: 'Completed', current_value: 3, target_value: 10 },
    newValue: 4,
  });
  assert.equal(incLegacy.needsConfirm, false);
  assert.equal(incLegacy.nextStatus, 'Completed');

  // Subtracting below target on Completed goal asks first, and Reopen confirms -> In Progress
  const subWithoutConfirm = resolveGoalProgressUpdate({
    goal: { id: 'g1', status: 'Completed', current_value: 10, target_value: 10 },
    newValue: 9,
    confirmedReopen: false,
  });
  assert.equal(subWithoutConfirm.needsConfirm, true);
  assert.equal(subWithoutConfirm.nextStatus, 'Completed');

  const subConfirmed = resolveGoalProgressUpdate({
    goal: { id: 'g1', status: 'Completed', current_value: 10, target_value: 10 },
    newValue: 9,
    confirmedReopen: true,
  });
  assert.equal(subConfirmed.needsConfirm, false);
  assert.equal(subConfirmed.nextStatus, 'In Progress');

  // In Progress goal reaching target completes cleanly
  const reachTarget = resolveGoalProgressUpdate({
    goal: { id: 'g3', status: 'In Progress', current_value: 9, target_value: 10 },
    newValue: 10,
  });
  assert.equal(reachTarget.needsConfirm, false);
  assert.equal(reachTarget.nextStatus, 'Completed');

  // Server PUT preserves Completed on +1
  const state = {
    goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Read books', status: 'Completed', current_value: 10, target_value: 10 }],
    goal_milestones: [],
  };
  createDbMock(t, state);
  const putRes = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g1', current_value: 11 },
  }, putRes);
  assert.equal(putRes.statusCode, 200);
  assert.equal(state.goals[0].status, 'Completed');
  assert.equal(state.goals[0].current_value, 11);

  const cardCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'GoalCard.jsx'), 'utf8');
  const goalsCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Goals.jsx'), 'utf8');
  assert.ok(cardCode.includes("effectiveStatus === 'Completed' || goal.status === 'Completed'"));
  assert.ok(goalsCode.includes('This will reopen the goal as In Progress. Continue?'));
  assert.ok(goalsCode.includes("confirmLabel: 'Reopen'"));
});

test('FIX 7: duplicate active reminders are rejected on create/edit and deduplicated in UI list', async (t) => {
  const existing = [
    {
      id: 'r1',
      user_id: 'u1',
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00:00',
      alerts: ['08:00'],
      days_of_week: ['Mon', 'Wed', 'Fri'],
      notification_status: 'Active',
    },
    {
      id: 'r1-dup',
      user_id: 'u1',
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00',
      alerts: ['08:00'],
      days_of_week: ['Fri', 'Mon', 'Wed'],
      notification_status: 'Active',
    },
    {
      id: 'r2',
      user_id: 'u1',
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '09:00',
      alerts: ['09:00'],
      days_of_week: ['Mon', 'Wed', 'Fri'],
      notification_status: 'Active',
    },
  ];

  // Visual dedupe removes exact duplicate while preserving rows with different time/days
  const visible = dedupeRemindersForDisplay(existing);
  assert.equal(visible.length, 2);
  assert.deepEqual(visible.map((r) => r.id), ['r1', 'r2']);

  assert.ok(
    findDuplicateReminder({
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00',
      alerts: ['08:00'],
      days_of_week: ['Wed', 'Fri', 'Mon'],
      notification_status: 'Active',
    }, existing)
  );

  // Server POST & PUT validation
  const state = {
    habits: [{ id: 'h1', user_id: 'u1', habit_name: 'Water' }],
    reminders: [existing[0], existing[2]],
  };
  createDbMock(t, state);

  const dupPostRes = createMockRes();
  await remindersHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: {
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00',
      alerts: ['08:00'],
      days_of_week: ['Mon', 'Wed', 'Fri'],
    },
  }, dupPostRes);
  assert.equal(dupPostRes.statusCode, 409);
  assert.equal(dupPostRes.body.error, DUPLICATE_REMINDER_MESSAGE);
  assert.equal(state.reminders.length, 2);

  // Different time -> allowed
  const okPostRes = createMockRes();
  await remindersHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: {
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '18:00',
      alerts: ['18:00'],
      days_of_week: ['Mon', 'Wed', 'Fri'],
    },
  }, okPostRes);
  assert.equal(okPostRes.statusCode, 201);
  assert.equal(state.reminders.length, 3);

  // Editing r2 to 08:00 same days -> refused
  const dupPutRes = createMockRes();
  await remindersHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: {
      id: 'r2',
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00',
      alerts: ['08:00'],
      days_of_week: ['Mon', 'Wed', 'Fri'],
    },
  }, dupPutRes);
  assert.equal(dupPutRes.statusCode, 409);
  assert.equal(dupPutRes.body.error, DUPLICATE_REMINDER_MESSAGE);
});

test('FIX 8: Monthly report counts only days up to and including today for current month and full length for past months', async (t) => {
  // 5th of the month -> denominator 5
  const dec5 = computeEffectiveReportWindow({
    type: 'monthly',
    fromDate: '2026-12-01',
    toDate: '2026-12-31',
    today: '2026-12-05',
  });
  assert.equal(dec5.daysCount, 5);
  assert.equal(dec5.toDate, '2026-12-05');

  // 1st of month -> 1
  const dec1 = computeEffectiveReportWindow({
    type: 'monthly',
    fromDate: '2026-12-01',
    toDate: '2026-12-31',
    today: '2026-12-01',
  });
  assert.equal(dec1.daysCount, 1);

  // Last day of month -> full month
  const dec31 = computeEffectiveReportWindow({
    type: 'monthly',
    fromDate: '2026-12-01',
    toDate: '2026-12-31',
    today: '2026-12-31',
  });
  assert.equal(dec31.daysCount, 31);

  // Past month -> full length
  const nov = computeEffectiveReportWindow({
    type: 'monthly',
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    today: '2026-12-05',
  });
  assert.equal(nov.daysCount, 30);

  // End-to-end /api/reports check with real clock mocked to Dec 5, 2026
  const origDate = globalThis.Date;
  const fixedNow = new origDate('2026-12-05T10:00:00.000Z').getTime();
  class MockDate extends origDate {
    constructor(...args) {
      super(...(args.length === 0 ? [fixedNow] : args));
    }
    static now() { return fixedNow; }
  }
  globalThis.Date = MockDate;
  try {
    const state = {
      habits: [
        { id: 'h1', user_id: 'u1', habit_name: 'A', status: 'active' },
        { id: 'h2', user_id: 'u1', habit_name: 'B', status: 'active' },
        { id: 'h3', user_id: 'u1', habit_name: 'C', status: 'active' },
      ],
      habit_tracking: [
        { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-05', status: true },
      ],
      goals: [],
    };
    createDbMock(t, state);
    const res = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'monthly', fromDate: '2026-12-01', toDate: '2026-12-31' },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.daysCount, 5);
    assert.equal(res.body.totalPossible, 15, '3 habits * 5 days = 15, not 93');
    assert.equal(res.body.dailyBreakdown.length, 5);
  } finally {
    globalThis.Date = origDate;
  }
});

test('FIX 9: Profile uses shared getLevelInfo from useGamification across all level boundaries', () => {
  const cases = [
    [99, 1, 'Beginner'],
    [100, 2, 'Apprentice'],
    [101, 2, 'Apprentice'],
    [142, 2, 'Apprentice'],
    [249, 2, 'Apprentice'],
    [250, 3, 'Consistent'],
    [251, 3, 'Consistent'],
  ];
  for (const [xp, expectedLevel, expectedTitle] of cases) {
    const info = getLevelInfo(xp);
    assert.equal(info.current.level, expectedLevel);
    assert.equal(info.current.title, expectedTitle);
  }

  const profileCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Profile.jsx'), 'utf8');
  assert.ok(profileCode.includes('getLevelInfo'), 'Profile.jsx must import and call getLevelInfo');
  assert.ok(!profileCode.includes('Math.floor(xp / 100)'), 'Profile.jsx must not use hardcoded floor(xp / 100)');
});
