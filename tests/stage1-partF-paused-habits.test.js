import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import pushSendHandler, { isPushReminderHabitPaused } from '../api/_routes/push-send.js';
import { isReminderHabitPaused } from '../src/lib/goalReminderUtils.js';
import {
  buildNotificationsForReminder,
  getNextFireTime,
  shouldSkipInAppAlarmFire,
  syncNativeReminders,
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

test('Part F helpers: isReminderHabitPaused & shouldSkipInAppAlarmFire & getNextFireTime skip paused habits cleanly', () => {
  const pausedHabitRem = {
    id: 'rem-p1',
    target_type: 'habit',
    habit_id: 'h-paused',
    reminder_time: '23:55',
    alerts: ['08:00', '23:55'],
    reminder_mode: 'alarm',
    is_alarm: true,
    notification_status: 'Active',
    days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    habits: { id: 'h-paused', habit_name: 'Evening Walk', status: 'paused' },
  };

  assert.equal(isReminderHabitPaused(pausedHabitRem), true);
  assert.equal(isPushReminderHabitPaused(pausedHabitRem), true);

  const skip = shouldSkipInAppAlarmFire(pausedHabitRem, {
    todayYMD: '2026-12-06',
    currentTime: '23:55',
  });
  assert.equal(skip.skip, true);
  assert.equal(skip.reason, 'habit_paused');

  // While paused: buildNotificationsForReminder and getNextFireTime yield empty / null
  const midDayNow = new Date(2026, 11, 6, 12, 0, 0);
  assert.deepEqual(buildNotificationsForReminder(pausedHabitRem, 'Evening Walk', { now: midDayNow }), []);
  assert.equal(getNextFireTime(pausedHabitRem, midDayNow), null);

  // On resume (status='active'): schedules ONLY the next future normal slot (23:55 today, NEVER missed 08:00 catch-up burst)
  const resumedRem = {
    ...pausedHabitRem,
    habits: { ...pausedHabitRem.habits, status: 'active' },
  };
  assert.equal(isReminderHabitPaused(resumedRem), false);
  const nextFire = getNextFireTime(resumedRem, midDayNow);
  assert.ok(nextFire instanceof Date);
  assert.ok(nextFire.getTime() > midDayNow.getTime(), 'Resumed reminder must only fire in the future');
  assert.equal(nextFire.getHours(), 23);
  assert.equal(nextFire.getMinutes(), 55);
});

test('Part F native sync: syncNativeReminders filters out paused habits from replaceAll and cancels their snoozes, then restores on resume', async () => {
  const replaceCalls = [];
  const snoozeCancels = [];
  const pruneCalls = [];
  const mockScheduler = {
    async replaceAll(payload) { replaceCalls.push(payload.alarms); },
    async cancelSnoozeForEntity(payload) { snoozeCancels.push(payload); },
    async pruneSnoozesNotIn(payload) { pruneCalls.push(payload); },
  };
  const mockLocalNotifs = {
    async getPending() { return { notifications: [] }; },
    async cancel() {},
    async schedule() {},
  };

  const activeHabitRem = {
    id: 'rem-a',
    target_type: 'habit',
    habit_id: 'h-a',
    reminder_time: '23:50',
    reminder_mode: 'alarm',
    is_alarm: true,
    notification_status: 'Active',
    days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    habits: { habit_name: 'Read', status: 'active' },
  };
  const pausedHabitRem = {
    id: 'rem-b',
    target_type: 'habit',
    habit_id: 'h-b',
    reminder_time: '23:55',
    reminder_mode: 'alarm',
    is_alarm: true,
    notification_status: 'Active',
    days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    habits: { habit_name: 'Meditate', status: 'paused' },
  };

  // Sync with one active & one paused habit reminder -> replaceAll contains ONLY h-a!
  await syncNativeReminders([activeHabitRem, pausedHabitRem], {}, true, 'pause_sync', {
    isNativeOverride: true,
    skipInit: true,
    isFreshServerFetch: true,
    scheduler: mockScheduler,
    localNotifications: mockLocalNotifs,
  });

  const firstScheduledReminderIds = new Set(replaceCalls.at(-1).map((a) => a.reminderId));
  assert.equal(firstScheduledReminderIds.has('rem-a'), true);
  assert.equal(firstScheduledReminderIds.has('rem-b'), false);
  assert.ok(snoozeCancels.some((c) => c.reminderId === 'rem-b' || c.entityId === 'h-b'));
  assert.deepEqual(pruneCalls.at(-1).reminderIds, ['rem-a']);

  // Resume h-b -> next sync schedules both rem-a and rem-b again!
  const unpausedB = { ...pausedHabitRem, habits: { habit_name: 'Meditate', status: 'active' } };
  await syncNativeReminders([activeHabitRem, unpausedB], {}, true, 'resume_sync', {
    isNativeOverride: true,
    skipInit: true,
    isFreshServerFetch: true,
    scheduler: mockScheduler,
    localNotifications: mockLocalNotifs,
  });
  const resumedReminderIds = new Set(replaceCalls.at(-1).map((a) => a.reminderId));
  assert.equal(resumedReminderIds.has('rem-a'), true);
  assert.equal(resumedReminderIds.has('rem-b'), true);
});

test('Part F push-send cron: skips paused habit reminders while preserving their reminder rows', async (t) => {
  const origSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret';
  t.after(() => {
    process.env.CRON_SECRET = origSecret;
  });

  const now = new Date();
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  const currentHHMM = `${hh}:${mm}`;

  const pausedRow = {
    id: 'rem-push-paused',
    user_id: 'u1',
    target_type: 'habit',
    habit_id: 'h-paused',
    reminder_time: currentHHMM,
    alerts: [currentHHMM],
    notification_status: 'Active',
    days_of_week: ['everyday'],
    habits: { id: 'h-paused', habit_name: 'Run', status: 'paused' },
  };

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in() { return chain; },
      order() { return chain; },
      async range(from) {
        if (from > 0) return { data: [], error: null };
        if (table === 'reminders') return { data: [pausedRow], error: null };
        if (table === 'push_subscriptions') {
          return {
            data: [{ id: 'sub-1', user_id: 'u1', endpoint: 'https://invalid.local/push', p256dh: 'k', auth: 'a', timezone: 'UTC' }],
            error: null,
          };
        }
        return { data: [], error: null };
      },
      then(resolve, reject) {
        return Promise.resolve({ data: [], error: null }).then(resolve, reject);
      },
    };
    return chain;
  });

  const res = createMockRes();
  await pushSendHandler({
    method: 'GET',
    headers: { 'x-cron-secret': 'test-cron-secret' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.sent, 0, 'Paused habit must not trigger web push');
  assert.equal(pausedRow.notification_status, 'Active', 'Reminder row stays preserved in DB');
});

test('Part F static contracts: selects carry habits.status, Pause cancels alarms & keeps rows, Seasons/Resume re-sync, Reminders shows badge', () => {
  const remindersRoute = fs.readFileSync(path.join(ROOT, 'api/_routes/reminders.js'), 'utf8');
  const pushRoute = fs.readFileSync(path.join(ROOT, 'api/_routes/push-send.js'), 'utf8');
  assert.equal((remindersRoute.match(/habits\([^)]*status[^)]*\)/g) || []).length >= 5, true);
  assert.equal((pushRoute.match(/habits\([^)]*status[^)]*\)/g) || []).length >= 2, true);

  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  assert.match(habitsSrc, /handleTogglePause[\s\S]*cancelRemindersForEntity[\s\S]*removeFromCache:\s*false[\s\S]*habittracker-reminders-updated/);

  const seasonModalSrc = fs.readFileSync(path.join(ROOT, 'src/components/SeasonManagerModal.jsx'), 'utf8');
  assert.match(seasonModalSrc, /habittracker-reminders-updated/);
  assert.match(seasonModalSrc, /cancelRemindersForEntity/);

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  assert.match(dashSrc, /habittracker-reminders-updated/);

  const schedulerSrc = fs.readFileSync(path.join(ROOT, 'src/hooks/useReminderScheduler.js'), 'utf8');
  assert.match(schedulerSrc, /isReminderHabitPaused/);
  assert.match(schedulerSrc, /pausedHabitsRef/);

  const remindersPageSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  assert.match(remindersPageSrc, /Habit paused/);
  assert.match(remindersPageSrc, /isReminderHabitPaused/);
});
