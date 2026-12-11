import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import webPush from 'web-push';
import supabase from '../api/_routes/db-client.js';
import remindersHandler, { resetColumnCache } from '../api/_routes/reminders.js';
import pushSendHandler from '../api/_routes/push-send.js';
import { normalizeReminderDays } from '../src/lib/reminderDedupe.js';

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

function withMockedClock(isoString, fn) {
  const OrigDate = globalThis.Date;
  const fixedTs = new OrigDate(isoString).getTime();
  class MockDate extends OrigDate {
    constructor(...args) {
      super(...(args.length === 0 ? [fixedTs] : args));
    }
    static now() {
      return fixedTs;
    }
  }
  globalThis.Date = MockDate;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.Date = OrigDate;
    });
}

test('F15: normalizeReminderDays and POST/PUT /api/reminders reject empty days_of_week instead of saving as Every day', async (t) => {
  assert.deepEqual(normalizeReminderDays([]), [], 'Empty days array must normalize to [], not 7 weekdays');

  const state = {
    habits: [{ id: 'h1', user_id: 'u1', habit_name: 'Read', archived_at: null }],
    reminders: [
      {
        id: 'rem-existing',
        user_id: 'u1',
        target_type: 'habit',
        habit_id: 'h1',
        reminder_mode: 'scheduled',
        reminder_time: '08:00',
        alerts: ['08:00'],
        days_of_week: ['Mon', 'Wed'],
        notification_status: 'Active',
      },
    ],
  };

  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: 'u1', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      limit() { return Promise.resolve({ data: [], error: null }); },
      insert() { return chain; },
      update() { return chain; },
      single() { return Promise.resolve({ data: null, error: null }); },
      maybeSingle() {
        const rows = (state[table] || []).filter((r) => eqFilters.every(([k, v]) => r[k] === v));
        return Promise.resolve({ data: rows[0] || null, error: null });
      },
      then(resolve, reject) {
        const rows = (state[table] || []).filter((r) => eqFilters.every(([k, v]) => r[k] === v));
        return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
      },
    };
    return chain;
  });

  resetColumnCache();
  const postRes = createMockRes();
  await remindersHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    query: {},
    body: {
      target_type: 'habit',
      habit_id: 'h1',
      reminder_mode: 'scheduled',
      reminder_time: '08:00',
      alerts: ['08:00'],
      days_of_week: [],
    },
  }, postRes);
  assert.equal(postRes.statusCode, 400, 'POST with empty days_of_week must return 400');
  assert.equal(state.reminders.length, 1);

  const putRes = createMockRes();
  await remindersHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    query: {},
    body: {
      id: 'rem-existing',
      days_of_week: [],
    },
  }, putRes);
  assert.equal(putRes.statusCode, 400, 'PUT with empty days_of_week must return 400');
});

test('F15: Reminders.jsx rejects empty days, uses displayReminders.length for All count, and shows Alarm: OFF disabled when inactive', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reminders.jsx'), 'utf8');

  assert.match(
    src,
    /id:\s*'All'[\s\S]*?count:\s*displayReminders\.length/,
    'Reminders.jsx All tab count must use displayReminders.length'
  );
  assert.equal(
    /id:\s*'All'[\s\S]*?count:\s*reminders\.length/.test(src),
    false,
    'Reminders.jsx All tab must not use un-deduplicated reminders.length'
  );
  assert.match(
    src,
    /disabled=\{!isActive\}/,
    'Alarm toggle button must be disabled when reminder is inactive'
  );
  assert.match(
    src,
    /!isActive\s*\?\s*'Alarm: OFF'/,
    'Inactive reminder must display Alarm: OFF instead of active red Alarm: ON'
  );
  assert.match(
    src,
    /validateReminderDays\(form\.days_of_week,\s*effectiveMode\)/,
    'Reminders.jsx handleSave must validate repeat days with validateReminderDays'
  );
});

test('F15: push-send skips habit reminder if the habit is already completed today in user timezone', async (t) => {
  const origSecret = process.env.CRON_SECRET;
  const origEmail = process.env.VAPID_EMAIL;
  const origPub = process.env.VITE_VAPID_PUBLIC_KEY;
  const origPriv = process.env.VAPID_PRIVATE_KEY;
  process.env.CRON_SECRET = 'test-cron-secret';
  t.after(() => {
    process.env.CRON_SECRET = origSecret;
    process.env.VAPID_EMAIL = origEmail;
    process.env.VITE_VAPID_PUBLIC_KEY = origPub;
    process.env.VAPID_PRIVATE_KEY = origPriv;
  });

  // 2026-12-10 08:00 IST = 2026-12-10 02:30 UTC (Thursday)
  const sentPayloads = [];
  t.mock.method(webPush, 'sendNotification', async (sub, payload) => {
    sentPayloads.push(JSON.parse(payload));
    return { statusCode: 201 };
  });

  const remDoneToday = {
    id: 'rem-done',
    user_id: 'u1',
    target_type: 'habit',
    habit_id: 'h-done',
    reminder_time: '08:00',
    alerts: ['08:00'],
    notification_status: 'Active',
    days_of_week: ['Thu'],
    habits: { id: 'h-done', habit_name: 'Morning Run', status: 'active' },
  };
  const remPendingToday = {
    id: 'rem-pending',
    user_id: 'u1',
    target_type: 'habit',
    habit_id: 'h-pending',
    reminder_time: '08:00',
    alerts: ['08:00'],
    notification_status: 'Active',
    days_of_week: ['Thu'],
    habits: { id: 'h-pending', habit_name: 'Evening Read', status: 'active' },
  };

  const state = {
    reminders: [remDoneToday, remPendingToday],
    push_subscriptions: [
      { id: 'sub-1', user_id: 'u1', endpoint: 'https://push.test/1', subscription: { endpoint: 'https://push.test/1' }, timezone: 'Asia/Kolkata' },
    ],
    goal_milestones: [],
    habit_tracking: [
      { id: 'ht-1', user_id: 'u1', habit_id: 'h-done', completion_date: '2026-12-10', status: true },
      { id: 'ht-2', user_id: 'u1', habit_id: 'h-pending', completion_date: '2026-12-09', status: true },
    ],
  };

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    let rangeBounds = null;
    const apply = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of eqFilters) rows = rows.filter((r) => r[k] === v);
      for (const [k, vals] of inFilters) rows = rows.filter((r) => vals.includes(r[k]));
      if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      return rows;
    };
    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      order() { return chain; },
      range(from, to) { rangeBounds = [from, to]; return Promise.resolve({ data: apply(), error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: apply(), error: null }).then(resolve, reject); },
    };
    return chain;
  });

  await withMockedClock('2026-12-10T02:30:00.000Z', async () => {
    const res = createMockRes();
    await pushSendHandler({
      method: 'GET',
      headers: { 'x-cron-secret': 'test-cron-secret' },
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sent, 1, 'Only pending habit reminder should send push, skipping h-done completed today');
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].habitId, 'h-pending');
  });
});
