import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import supabase from '../api/_routes/db-client.js';
import habitsHandler from '../api/_routes/habits.js';
import remindersHandler from '../api/_routes/reminders.js';
import pushSendHandler, { isPushReminderHabitPaused } from '../api/_routes/push-send.js';
import seasonsHandler from '../api/_routes/seasons.js';
import trackingHandler from '../api/_routes/tracking.js';
import heatmapHandler from '../api/_routes/heatmap.js';
import reportsHandler from '../api/_routes/reports.js';
import dashboardHandler, { invalidateDashboardCache } from '../api/_routes/dashboard.js';
import accountHandler from '../api/_routes/account.js';
import { calculateXP } from '../src/hooks/useGamification.js';
import { calculateHabitStrength } from '../src/lib/habitStrength.js';
import { isReminderHabitArchived, isReminderHabitPaused } from '../src/lib/goalReminderUtils.js';
import { getCellStatus, isHabitScheduledOnDate, calculateMonthlyAnalytics } from '../src/lib/calendarLogic.js';

const ROOT = process.cwd();

function listSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(full));
    } else if (/\.(js|jsx|ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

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
    data: { user: { id: currentUser, email: 'test@example.com', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser, email: 'test@example.com', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const nullFilters = [];
    const inFilters = {};
    const gteFilters = {};
    const lteFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let isDelete = false;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) rows = rows.filter((r) => r[k] === v);
      for (const [k, v] of nullFilters) {
        if (v === null) rows = rows.filter((r) => r[k] === null || r[k] === undefined);
      }
      for (const [k, vals] of Object.entries(inFilters)) rows = rows.filter((r) => vals.includes(r[k]));
      for (const [k, val] of Object.entries(gteFilters)) rows = rows.filter((r) => String(r[k]) >= String(val));
      for (const [k, val] of Object.entries(lteFilters)) rows = rows.filter((r) => String(r[k]) <= String(val));
      return rows;
    };

    const hydrateRow = (row) => {
      const copy = { ...row };
      if (table === 'reminders' && copy.habit_id && state.habits) {
        const h = state.habits.find((item) => item.id === copy.habit_id);
        copy.habits = h ? { ...h } : null;
      }
      return copy;
    };

    const execute = async () => {
      if (isDelete) {
        const matched = applyFilters();
        const matchSet = new Set(matched);
        state[table] = (state[table] || []).filter((r) => !matchSet.has(r));
        return { data: matched.map((r) => ({ ...r })), error: null };
      }
      if (insertPayload) {
        const items = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = items.map((item, idx) => {
          const row = { id: `${table}-${state[table].length + idx + 1}`, ...item };
          state[table].push(row);
          return hydrateRow(row);
        });
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }
      if (updatePayload) {
        const matched = applyFilters();
        const updated = [];
        for (const r of matched) {
          Object.assign(r, updatePayload);
          updated.push(hydrateRow(r));
        }
        return { data: (wantSingle || wantMaybeSingle) ? (updated[0] || null) : updated, error: null };
      }
      const matched = applyFilters().map(hydrateRow);
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] || null, error: null };
      }
      return { data: matched, error: null, count: matched.length };
    };

    const builder = {
      select() { return builder; },
      eq(k, v) { filters[k] = v; return builder; },
      is(k, v) { nullFilters.push([k, v]); return builder; },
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
      insert(payload) { insertPayload = payload; return builder; },
      update(payload) { updatePayload = payload; return builder; },
      delete() { isDelete = true; return builder; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
    };
    return builder;
  });
}

test('FIX 10: browser confirm() is completely removed from src/ and every delete uses ConfirmDialog', () => {
  const srcFiles = listSourceFiles(path.join(ROOT, 'src'));
  for (const file of srcFiles) {
    const code = fs.readFileSync(file, 'utf8');
    const match = code.match(/\bconfirm\s*\(/);
    assert.equal(match, null, `Unexpected browser confirm() in ${path.relative(ROOT, file)}`);
  }

  const confirmDialogCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ConfirmDialog.jsx'), 'utf8');
  assert.ok(confirmDialogCode.includes("e.key === 'Escape'"), 'ConfirmDialog handles Escape key');
  assert.ok(confirmDialogCode.includes("e.key === 'Tab'"), 'ConfirmDialog traps focus with Tab');
  assert.ok(confirmDialogCode.includes('onClick={onClose}'), 'Cancel button calls onClose only');
  assert.ok(confirmDialogCode.includes('onClick={onConfirm}'), 'Destructive button triggers onConfirm');

  const migratedFiles = [
    'src/pages/Habits.jsx',
    'src/pages/Goals.jsx',
    'src/pages/LearningJourneyDetail.jsx',
    'src/pages/LearningHubDashboard.jsx',
    'src/components/SeasonManagerModal.jsx',
    'src/components/SeasonReviewModal.jsx',
  ];
  for (const rel of migratedFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(content.includes('<ConfirmDialog'), `${rel} must render shared ConfirmDialog`);
  }
});

test('FIX 11: BadgeGrid shows loading skeleton instead of 0/24 while fetching and error retry on failure', () => {
  const badgeCode = fs.readFileSync(path.join(ROOT, 'src', 'components', 'BadgeGrid.jsx'), 'utf8');
  const profileCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Profile.jsx'), 'utf8');

  assert.ok(badgeCode.includes('data-testid="badge-grid-loading"'), 'BadgeGrid must render loading state');
  assert.ok(badgeCode.includes('data-testid="badge-grid-error"'), 'BadgeGrid must render error state');
  assert.ok(badgeCode.includes('Retry'), 'BadgeGrid error state must render Retry button');
  assert.ok(
    badgeCode.indexOf('if (loading)') < badgeCode.indexOf('{totalUnlocked}'),
    'BadgeGrid must short-circuit with loading skeleton before rendering 0 / N counts'
  );
  assert.ok(profileCode.includes('badgesLoading'), 'Profile tracks badgesLoading independently');
  assert.ok(profileCode.includes('badgesError'), 'Profile tracks badgesError');
  assert.ok(profileCode.includes('loading={badgesLoading || loading}'), 'Profile passes loading state to BadgeGrid');
  assert.ok(profileCode.includes('error={badgesError'), 'Profile passes error state to BadgeGrid');
});

test('FIX 12: habitStrength and client date helpers use local calendar dates (Asia/Kolkata midnight & 23:30)', () => {
  // Verify zero client-side .toISOString().split('T')[0] or .slice(0, 10) remain in src/
  const srcFiles = listSourceFiles(path.join(ROOT, 'src'));
  for (const file of srcFiles) {
    const code = fs.readFileSync(file, 'utf8');
    assert.equal(
      /toISOString\(\)\.(split\('T'\)|slice\(0,\s*10\))/.test(code),
      false,
      `Found UTC toISOString date slicing in ${path.relative(ROOT, file)}`
    );
  }

  // Run child Node evaluation under TZ=Asia/Kolkata to verify 01:00 and 23:30 local date handling
  const script = `
    import { calculateHabitStrength } from './src/lib/habitStrength.js';
    const logsDec5 = [{ habit_id: 'h1', completion_date: '2026-12-05', status: true }];
    const logsDec4 = [{ habit_id: 'h1', completion_date: '2026-12-04', status: true }];
    // 01:00 AM IST on Dec 5 is 2026-12-04T19:30:00.000Z (UTC date is still Dec 4!)
    const earlyMorningIST = new Date('2026-12-05T01:00:00+05:30');
    // 23:30 PM IST on Dec 5 is 2026-12-05T18:00:00.000Z
    const lateNightIST = new Date('2026-12-05T23:30:00+05:30');
    const sEarly = calculateHabitStrength('h1', logsDec5, 30, earlyMorningIST);
    const sWrongDay = calculateHabitStrength('h1', logsDec4, 30, earlyMorningIST);
    const sLate = calculateHabitStrength('h1', logsDec5, 30, lateNightIST);
    if (!(sEarly === 8 && sLate === 8 && sWrongDay < 8)) {
      throw new Error(JSON.stringify({ sEarly, sWrongDay, sLate }));
    }
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, TZ: 'Asia/Kolkata' },
  });

  // Also test directly under UTC
  const utcNow = new Date('2026-12-05T12:00:00.000Z');
  assert.equal(
    calculateHabitStrength('h1', [{ habit_id: 'h1', completion_date: '2026-12-05', status: true }], 30, utcNow),
    8
  );
});

test('FIX 13: soft-archiving a habit keeps past history/XP/heatmap/reports while silencing lists, reminders, and active picks', async (t) => {
  const state = {
    habits: [
      { id: 'h1', user_id: 'u1', habit_name: 'Morning Run', category: 'Fitness', target_frequency: 'Daily', status: 'active', created_at: '2026-12-01T06:00:00.000Z', archived_at: null },
      { id: 'h2', user_id: 'u1', habit_name: 'Read', category: 'Learning', target_frequency: 'Daily', status: 'active', created_at: '2026-12-01T06:00:00.000Z', archived_at: null },
    ],
    habit_tracking: [
      { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-02', status: true },
      { id: 't2', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-02', status: true },
      { id: 't3', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-03', status: true },
      { id: 't4', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-03', status: true },
    ],
    goals: [],
    goal_milestones: [],
    learning_journeys: [],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_resources: [],
    learning_notes: [],
    learning_practice_logs: [],
    profiles: null,
    seasons: [],
    season_habits: [],
    push_subscriptions: [{ id: 'ps1', user_id: 'u1', endpoint: 'https://push.example', timezone: 'UTC' }],
    user_achievements: [],
    reminder_events: [],
    reminders: [
      {
        id: 'rem-h1',
        user_id: 'u1',
        target_type: 'habit',
        habit_id: 'h1',
        reminder_mode: 'scheduled',
        reminder_time: '08:00',
        alerts: ['08:00'],
        days_of_week: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        notification_status: 'Active',
      },
    ],
  };

  createDbMock(t, state);

  // Measure XP before deleting h1
  const dashBefore = createMockRes();
  await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, dashBefore);
  assert.equal(dashBefore.statusCode, 200);
  const xpBefore = calculateXP(dashBefore.body);
  assert.equal(dashBefore.body.perfectDayCount, 2);

  // Archive h1 via DELETE /api/habits
  const delRes = createMockRes();
  await habitsHandler({ method: 'DELETE', headers: { authorization: 'Bearer tok' }, body: { id: 'h1' } }, delRes);
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.body.ok, true);
  assert.equal(state.habits.length, 2, 'Habit row must NOT be hard-deleted');
  assert.ok(state.habits[0].archived_at, 'archived_at timestamp must be set');
  // Pin archive date cleanly to Dec 4 for deterministic day math check
  state.habits[0].archived_at = '2026-12-04T12:00:00.000Z';

  // 1. Default GET /api/habits omits archived habit; ?includeArchived=true includes it for Calendar
  const activeListRes = createMockRes();
  await habitsHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, activeListRes);
  assert.deepEqual(activeListRes.body.map((h) => h.id), ['h2']);

  const allListRes = createMockRes();
  await habitsHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: { includeArchived: 'true' } }, allListRes);
  assert.deepEqual(allListRes.body.map((h) => h.id), ['h1', 'h2']);

  // 2. Dashboard XP unchanged & past perfect days preserved; active totalHabits is 1
  const dashAfter = createMockRes();
  await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, dashAfter);
  assert.equal(dashAfter.statusCode, 200);
  assert.equal(dashAfter.body.totalHabits, 1);
  assert.equal(dashAfter.body.perfectDayCount, 2);
  assert.equal(calculateXP(dashAfter.body), xpBefore, 'XP must remain unchanged after archiving');

  // Under Decision F19, archived_at date (Dec 4) IS inclusive: h1+h2 are both eligible on Dec 4
  state.habit_tracking.push({ id: 't5', user_id: 'u1', habit_id: 'h2', completion_date: '2026-12-04', status: true });
  invalidateDashboardCache('u1');
  const dashDay4Incomplete = createMockRes();
  await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, dashDay4Incomplete);
  assert.equal(dashDay4Incomplete.body.perfectDayCount, 2, 'Only h2 done on Dec 4 archive day (1/2) is not perfect');
  state.habit_tracking.push({ id: 't6', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-04', status: true });
  invalidateDashboardCache('u1');
  const dashDay4Complete = createMockRes();
  await dashboardHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, dashDay4Complete);
  assert.equal(dashDay4Complete.body.perfectDayCount, 3, 'Dec 4 with both h1 and h2 completed is perfect');
  state.habit_tracking.pop();

  // 3. Heatmap preserves old completions of archived habit
  const heatRes = createMockRes();
  await heatmapHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, heatRes);
  assert.equal(heatRes.statusCode, 200);
  assert.equal(heatRes.body.totalHabits, 1);
  assert.equal(heatRes.body.data['2026-12-02'].completed, 2);

  // 4. Reports keeps archived habit's historical count
  const repRes = createMockRes();
  await reportsHandler({
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
    query: { type: 'custom', fromDate: '2026-12-01', toDate: '2026-12-04' },
  }, repRes);
  assert.equal(repRes.statusCode, 200);
  assert.equal(repRes.body.totalCompletions, 5);
  assert.ok(repRes.body.habitStats.some((s) => s.id === 'h1' && s.count === 2));

  // 5. Reject completing, editing, or pausing an archived habit (400)
  const trackArchived = createMockRes();
  await trackingHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_id: 'h1', completion_date: '2026-12-04', status: true },
  }, trackArchived);
  assert.equal(trackArchived.statusCode, 400);

  const editArchived = createMockRes();
  await habitsHandler({ method: 'PUT', headers: { authorization: 'Bearer tok' }, body: { id: 'h1', habit_name: 'Renamed' } }, editArchived);
  assert.equal(editArchived.statusCode, 400);

  const pauseArchived = createMockRes();
  await seasonsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { action: 'toggle_habit', habit_id: 'h1', status: 'paused' },
  }, pauseArchived);
  assert.equal(pauseArchived.statusCode, 400);

  // 6. Seasons picks exclude archived habit
  const seasonPost = createMockRes();
  await seasonsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { name: 'Winter', start_date: '2026-12-01', end_date: '2026-12-31', active_habit_ids: ['h1', 'h2'] },
  }, seasonPost);
  assert.equal(seasonPost.statusCode, 201);
  assert.deepEqual(seasonPost.body.activeHabitIds, ['h2']);

  // 7. Even if a reminder row remained in DB for archived habit, GET /api/reminders & push-send skip it
  const orphanRem = {
    id: 'rem-stale',
    user_id: 'u1',
    target_type: 'habit',
    habit_id: 'h1',
    notification_status: 'Active',
    reminder_time: '08:00',
    habits: state.habits[0],
  };
  state.reminders.push(orphanRem);
  assert.equal(isReminderHabitArchived(orphanRem), true);
  assert.equal(isReminderHabitPaused(orphanRem), true);
  assert.equal(isPushReminderHabitPaused(orphanRem), true);

  const remGet = createMockRes();
  await remindersHandler({ method: 'GET', headers: { authorization: 'Bearer tok' }, query: {} }, remGet);
  assert.equal(remGet.statusCode, 200);
  assert.equal(remGet.body.some((r) => r.id === 'rem-stale'), false);
  void pushSendHandler;

  // 8. Export still contains archived habit and its historical tracking
  const expRes = createMockRes();
  await accountHandler({ method: 'GET', headers: { authorization: 'Bearer tok' } }, expRes);
  assert.equal(expRes.statusCode, 200);
  assert.equal(expRes.body.habits.some((h) => h.id === 'h1' && Boolean(h.archived_at)), true);
  assert.equal(expRes.body.habitTracking.some((tr) => tr.habit_id === 'h1'), true);

  // 9. Calendar logic shows archived habit before archive date, hides after archive date
  const archivedHabit = state.habits[0];
  assert.equal(isHabitScheduledOnDate(archivedHabit, '2026-12-03'), true);
  assert.equal(isHabitScheduledOnDate(archivedHabit, '2026-12-05'), false);
  const pastDoneStatus = getCellStatus(archivedHabit, '2026-12-03', { status: true }, '2026-12-06');
  assert.equal(pastDoneStatus.isDone, true);
  const futureArchivedStatus = getCellStatus(archivedHabit, '2026-12-05', null, '2026-12-06');
  assert.equal(futureArchivedStatus.type, 'ARCHIVED');
  const monthStats = calculateMonthlyAnalytics(state.habits, state.habit_tracking, 2026, 11, '2026-12-04');
  assert.ok(monthStats.dailySummaryMap['2026-12-02'].completed >= 2);

  // 10. Verify SQL file, exact habit delete ConfirmDialog copy, Calendar Deleted pill, and zero hard-deletes outside account GDPR wipe
  const sqlCode = fs.readFileSync(path.join(ROOT, 'supabase', 'habits_archive_soft_delete.sql'), 'utf8');
  assert.ok(sqlCode.includes('ADD COLUMN IF NOT EXISTS archived_at timestamptz DEFAULT NULL'));
  assert.ok(sqlCode.includes('WHERE archived_at IS NULL'));

  const habitsPageCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Habits.jsx'), 'utf8');
  assert.ok(habitsPageCode.includes('The habit leaves your list and its reminders stop. Your past days stay: calendar, heatmap, reports, streaks and XP keep everything you already did.'));
  assert.ok(habitsPageCode.includes('confirmLabel="Delete habit"'));
  assert.equal(/Pause instead|erases all history/i.test(habitsPageCode), false);

  const calCode = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'CalendarPage.jsx'), 'utf8');
  assert.ok(calCode.includes('/api/habits?includeArchived=true'));
  assert.ok(calCode.includes('Deleted'));

  const apiHabitsCode = fs.readFileSync(path.join(ROOT, 'api', '_routes', 'habits.js'), 'utf8');
  assert.equal(/\.from\(['"]habits['"]\)[\s\S]{0,120}\.delete\(/.test(apiHabitsCode), false);
});
