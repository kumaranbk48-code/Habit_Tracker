import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import digestHandler, * as digestModule from '../api/_routes/digest.js';
import { calculateXP, getLevelInfo } from '../src/hooks/useGamification.js';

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

function addDaysYMD(ymd, delta) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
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

test('F12: weekly digest uses shared XP/level/streak logic, all-time data, user timezone, and excludes paused/deleted habits', async (t) => {
  const digestSrc = fs.readFileSync(path.join(ROOT, 'api', '_routes', 'digest.js'), 'utf8');
  assert.ok(digestSrc.includes('useGamification'), 'digest.js must import shared functions from useGamification.js');
  assert.equal(typeof digestModule.setResendClientForTest, 'function');

  // Clock: 2026-12-09T19:30:00Z = 2026-12-10 01:00 IST (today = 2026-12-10 in Asia/Kolkata, 2026-12-09 in UTC)
  const todayIST = '2026-12-10';
  const habits = [
    { id: 'h-active', user_id: 'u1', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z', archived_at: null },
    { id: 'h-paused', user_id: 'u1', status: 'paused', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z', archived_at: null },
    { id: 'h-deleted', user_id: 'u1', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z', archived_at: '2026-11-26T12:00:00Z' },
  ];

  const tracking = [];
  // All-time 10-day streak ending 15 days ago (Nov 16..25):
  // Also completed h-deleted on those same 10 days -> only h-active & h-deleted existed then (not paused h-paused!).
  // So all 10 days (Nov 16..25) are perfect days!
  for (let i = 0; i < 10; i++) {
    const d = addDaysYMD('2026-11-16', i);
    tracking.push({ id: `a-${i}`, user_id: 'u1', habit_id: 'h-active', completion_date: d, status: true });
    tracking.push({ id: `d-${i}`, user_id: 'u1', habit_id: 'h-deleted', completion_date: d, status: true });
  }
  // Current 3-day streak ending yesterday IST (Dec 7, 8, 9; Dec 10 not done yet)
  for (let i = 1; i <= 3; i++) {
    tracking.push({
      id: `cur-${i}`,
      user_id: 'u1',
      habit_id: 'h-active',
      completion_date: addDaysYMD(todayIST, -i),
      status: true,
    });
  }

  // Total completions = 20 + 3 = 23 -> base = 230
  // Current streak = 3 -> streakBonus = 6
  // Completed goals = 1 -> goalBonus = 100
  // Perfect days = 10 (Nov 16..25 when paused excluded) + 3 (Dec 7,8,9 when paused excluded & deleted already past archived_at!) = 13 -> perfectBonus = 650
  // Total XP = 230 + 6 + 100 + 650 = 986 -> Level 4 (Consistent=250, Dedicated=500, Motivated=1000)
  const expectedXp = calculateXP({
    totalAllTimeCompletions: 23,
    currentStreak: 3,
    completedGoals: 1,
    perfectDayCount: 13,
  });
  const expectedLevel = getLevelInfo(expectedXp).current.level;
  assert.equal(expectedXp, 986);
  assert.equal(expectedLevel, 4);

  const state = {
    profiles: [{ id: 'u1', digest_enabled: true, digest_unsubscribed_at: null }],
    habits,
    habit_tracking: tracking,
    goals: [
      { id: 'g1', user_id: 'u1', status: 'Completed' },
      { id: 'g2', user_id: 'u1', status: 'In Progress' },
    ],
  };

  t.mock.method(supabase.auth.admin, 'getUserById', async (id) => ({
    data: {
      user: {
        id,
        email: 'user1@example.com',
        user_metadata: { full_name: 'Aarav', timezone: 'Asia/Kolkata' },
      },
    },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
    let rangeBounds = null;

    const apply = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of eqFilters) rows = rows.filter((r) => r[k] === v);
      for (const [k, vals] of inFilters) rows = rows.filter((r) => vals.includes(r[k]));
      for (const [k, v] of gteFilters) rows = rows.filter((r) => String(r[k]) >= String(v));
      for (const [k, v] of lteFilters) rows = rows.filter((r) => String(r[k]) <= String(v));
      if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      return rows.map((r) => ({ ...r }));
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeBounds = [from, to]; return Promise.resolve({ data: apply(), error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: apply(), error: null }).then(resolve, reject); },
    };
    return chain;
  });

  const sentEmails = [];
  digestModule.setResendClientForTest({
    emails: {
      send: async (msg) => {
        sentEmails.push(msg);
        return { id: 'mail-1' };
      },
    },
  });

  const prevCron = process.env.CRON_SECRET;
  const prevResend = process.env.RESEND_API_KEY;
  process.env.CRON_SECRET = 'secret-123';
  process.env.RESEND_API_KEY = 're_test_123';

  try {
    await withMockedClock('2026-12-09T19:30:00.000Z', async () => {
      const res = createMockRes();
      await digestHandler({
        method: 'GET',
        headers: { 'x-cron-secret': 'secret-123' },
      }, res);

      assert.equal(res.statusCode, 200);
      assert.equal(res.body.sent, 1);
      assert.equal(sentEmails.length, 1);

      const mail = sentEmails[0];
      assert.ok(mail.subject.includes('3-day streak'), `Expected 3-day streak in subject, got: ${mail.subject}`);
      assert.ok(mail.html.includes('Personal best: 10 days'), 'HTML must show all-time longestStreak 10');
      assert.ok(mail.html.includes(`>${expectedXp.toLocaleString()}<`), `HTML must include exact XP ${expectedXp}`);
      assert.ok(mail.html.includes('>986<'), 'Digest email body xp must equal 986');
      assert.ok(mail.html.includes(`Level ${expectedLevel}`), `HTML must include Level ${expectedLevel}`);
      assert.ok(mail.html.includes('>1<') && mail.html.includes('ACTIVE HABITS'), 'ACTIVE HABITS must exclude paused & deleted (count = 1)');
    });
  } finally {
    digestModule.setResendClientForTest(null);
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
  }
});

