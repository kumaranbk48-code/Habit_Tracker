import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import webPush from 'web-push';
import supabase from '../api/_routes/db-client.js';
import pushSendHandler from '../api/_routes/push-send.js';
import * as goalReminderUtils from '../src/lib/goalReminderUtils.js';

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

test('G2: null/empty days_before_deadline defaults to 0 ("On due date") across label, getDeadlineFireDateYMD, Reminders.jsx, and push-send', async (t) => {
  assert.equal(typeof goalReminderUtils.getEffectiveDaysBeforeDeadline, 'function');
  assert.equal(typeof goalReminderUtils.formatDeadlineScheduleLabel, 'function');

  for (const emptyVal of [null, undefined, '', 0]) {
    const rem = {
      reminder_mode: 'deadline_proximity',
      days_before_deadline: emptyVal,
      target_date: '2026-12-20',
    };
    assert.equal(goalReminderUtils.getDeadlineFireDateYMD(rem), '2026-12-20');
    const label = goalReminderUtils.formatDeadlineScheduleLabel(rem, '9:00 AM');
    assert.ok(label.startsWith('On due date'), `Expected "On due date" for days_before_deadline=${String(emptyVal)}, got: ${label}`);
    assert.ok(label.includes('20 Dec 2026'));
  }

  const label3 = goalReminderUtils.formatDeadlineScheduleLabel(
    { reminder_mode: 'deadline_proximity', days_before_deadline: 3, target_date: '2026-12-20' },
    '9:00 AM'
  );
  assert.equal(label3, '3 days before deadline (17 Dec 2026) at 9:00 AM');

  const remindersSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reminders.jsx'), 'utf8');
  assert.equal(remindersSrc.includes('days_before_deadline ?? 1'), false, 'Reminders.jsx must not default days_before_deadline to 1');
  assert.ok(remindersSrc.includes('formatDeadlineScheduleLabel'), 'Reminders.jsx must use shared formatDeadlineScheduleLabel');

  const pushSrc = fs.readFileSync(path.join(ROOT, 'api', '_routes', 'push-send.js'), 'utf8');
  assert.ok(pushSrc.includes('getEffectiveDaysBeforeDeadline'), 'push-send.js must share getEffectiveDaysBeforeDeadline');

  // Verify push-send fires ON target_date (2026-12-20) when days_before_deadline is null
  const origSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret';
  t.after(() => { process.env.CRON_SECRET = origSecret; });

  const sentPayloads = [];
  t.mock.method(webPush, 'sendNotification', async (sub, payload) => {
    sentPayloads.push(JSON.parse(payload));
    return { statusCode: 201 };
  });

  const goalRem = {
    id: 'rem-due',
    user_id: 'u1',
    target_type: 'goal',
    goal_id: 'g1',
    reminder_mode: 'deadline_proximity',
    days_before_deadline: null,
    reminder_time: '09:00',
    alerts: ['09:00'],
    notification_status: 'Active',
    goals: { id: 'g1', goal_name: 'Launch App', target_date: '2026-12-20', status: 'In Progress' },
  };
  const state = {
    reminders: [goalRem],
    push_subscriptions: [
      { id: 's1', user_id: 'u1', endpoint: 'https://push.test/u1', subscription: { endpoint: 'https://push.test/u1' }, timezone: 'UTC' },
    ],
    goal_milestones: [],
    habit_tracking: [],
  };

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in() { return chain; },
      order() { return chain; },
      range(from) { return Promise.resolve({ data: from > 0 ? [] : state[table] || [], error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: state[table] || [], error: null }).then(resolve, reject); },
    };
    return chain;
  });

  await withMockedClock('2026-12-20T09:00:00.000Z', async () => {
    const res = createMockRes();
    await pushSendHandler({ method: 'GET', headers: { 'x-cron-secret': 'test-cron-secret' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sent, 1);
    assert.match(sentPayloads[0].body, /Today is the target deadline/);
  });
});

