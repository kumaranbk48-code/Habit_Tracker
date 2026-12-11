import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import milestonesHandler from '../api/_routes/milestones.js';
import goalsHandler from '../api/_routes/goals.js';
import learningHandler from '../api/_routes/learning.js';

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
    data: { user: { id: currentUser } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) rows = rows.filter((r) => r[k] === v);
      for (const [k, vals] of Object.entries(inFilters)) rows = rows.filter((r) => vals.includes(r[k]));
      return rows;
    };

    const execute = async () => {
      if (insertPayload) {
        const items = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = items.map((item, idx) => {
          const row = { id: `${table}-${state[table].length + idx + 1}`, ...item };
          state[table].push(row);
          return { ...row };
        });
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }
      if (updatePayload) {
        const matched = applyFilters();
        const updated = [];
        for (const r of matched) {
          Object.assign(r, updatePayload);
          updated.push({ ...r });
        }
        return { data: (wantSingle || wantMaybeSingle) ? (updated[0] || null) : updated, error: null };
      }
      const matched = applyFilters().map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] || null, error: null };
      }
      return { data: matched, error: null };
    };

    const builder = {
      select() { return builder; },
      eq(k, v) { filters[k] = v; return builder; },
      in(k, v) { inFilters[k] = v; return builder; },
      order() { return builder; },
      limit() { return execute(); },
      insert(payload) { insertPayload = payload; return builder; },
      update(payload) { updatePayload = payload; return builder; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
    };
    return builder;
  });
}

test('Milestone untick reopens Done reminders back to Active on /api/milestones and /api/goals', async (t) => {
  const state = {
    goals: [
      { id: 'g1', user_id: 'u1', goal_name: 'Launch Beta', status: 'Completed' },
    ],
    goal_milestones: [
      { id: 'ms1', goal_id: 'g1', user_id: 'u1', title: 'Write docs', completed: true },
      { id: 'ms2', goal_id: 'g1', user_id: 'u1', title: 'Ship APK', completed: true },
    ],
    reminders: [
      { id: 'r-ms1', user_id: 'u1', target_type: 'goal', goal_id: 'g1', milestone_id: 'ms1', notification_status: 'Done' },
      { id: 'r-ms1-inactive', user_id: 'u1', target_type: 'goal', goal_id: 'g1', milestone_id: 'ms1', notification_status: 'Inactive' },
      { id: 'r-ms2', user_id: 'u1', target_type: 'goal', goal_id: 'g1', milestone_id: 'ms2', notification_status: 'Done' },
      { id: 'r-goal', user_id: 'u1', target_type: 'goal', goal_id: 'g1', milestone_id: null, notification_status: 'Done' },
    ],
  };
  createDbMock(t, state);

  // Untick ms1 -> r-ms1 & whole-goal r-goal go from Done to Active; Inactive stays Inactive; ms2 stays Done
  const res = createMockRes();
  await milestonesHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'ms1', completed: false },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.goal_status, 'In Progress');
  assert.equal(state.reminders.find((r) => r.id === 'r-ms1').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-goal').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-ms1-inactive').notification_status, 'Inactive');
  assert.equal(state.reminders.find((r) => r.id === 'r-ms2').notification_status, 'Done');
  assert.deepEqual(res.body.reopened_reminder_ids.sort(), ['r-goal', 'r-ms1']);

  // Goals PUT reopening Completed -> In Progress also reopens whole-goal & uncompleted-milestone Done reminders
  state.goals[0].status = 'Completed';
  state.reminders.find((r) => r.id === 'r-ms1').notification_status = 'Done';
  state.reminders.find((r) => r.id === 'r-goal').notification_status = 'Done';

  const goalRes = createMockRes();
  await goalsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'g1', status: 'In Progress' },
  }, goalRes);

  assert.equal(goalRes.statusCode, 200);
  assert.equal(state.reminders.find((r) => r.id === 'r-ms1').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-goal').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-ms2').notification_status, 'Done');
});

test('Learning sub-task untick reopens Done topic & whole-journey reminders back to Active', async (t) => {
  const state = {
    learning_journeys: [
      { id: 'j1', user_id: 'u1', title: 'System Design', status: 'Completed' },
    ],
    learning_topics: [
      { id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Caching', status: 'Completed', completion_progress: 100 },
      { id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Sharding', status: 'Completed', completion_progress: 100 },
    ],
    learning_tasks: [
      { id: 'tk1', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'LRU Cache', completed: true },
      { id: 'tk2', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Write-through', completed: true },
    ],
    reminders: [
      { id: 'r-t1', user_id: 'u1', target_type: 'learning_topic', journey_id: 'j1', topic_id: 't1', notification_status: 'Done' },
      { id: 'r-t1-inactive', user_id: 'u1', target_type: 'learning_topic', journey_id: 'j1', topic_id: 't1', notification_status: 'Inactive' },
      { id: 'r-t2', user_id: 'u1', target_type: 'learning_topic', journey_id: 'j1', topic_id: 't2', notification_status: 'Done' },
      { id: 'r-j1', user_id: 'u1', target_type: 'learning_journey', journey_id: 'j1', topic_id: null, notification_status: 'Done' },
    ],
  };
  createDbMock(t, state);

  // Untick sub-task tk1 -> topic t1 & journey j1 reopen from Completed, r-t1 & r-j1 go back to Active, r-t2 stays Done
  const res = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'toggle_task' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'tk1', completed: false },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.topic_status, 'In Progress');
  assert.equal(res.body.journey_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-t1').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-j1').notification_status, 'Active');
  assert.equal(state.reminders.find((r) => r.id === 'r-t1-inactive').notification_status, 'Inactive');
  assert.equal(state.reminders.find((r) => r.id === 'r-t2').notification_status, 'Done');
  assert.deepEqual(res.body.reopened_reminder_ids.sort(), ['r-j1', 'r-t1']);
});

test('Android build excludes public/downloads and bumps version', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(
    pkg.scripts['build:android'].includes('exclude-android-downloads.js'),
    'npm run build:android must invoke scripts/exclude-android-downloads.js'
  );

  const scriptSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'exclude-android-downloads.js'), 'utf8');
  assert.ok(scriptSrc.includes('downloads'), 'exclude script targets android assets downloads folder');

  const gradleSrc = fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle'), 'utf8');
  assert.ok(gradleSrc.includes(':!downloads'), 'build.gradle ignoreAssetsPattern excludes downloads');
  assert.match(gradleSrc, /versionCode\s+([3-9]|\d{2,})/, 'Android versionCode must be bumped past 2');
});
