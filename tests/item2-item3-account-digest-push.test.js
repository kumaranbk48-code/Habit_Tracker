import test from 'node:test';
import assert from 'node:assert/strict';
import webPush from 'web-push';
import supabase from '../api/_routes/db-client.js';
import accountHandler from '../api/_routes/account.js';
import { verifyUserToken } from '../api/_routes/auth-helper.js';
import digestHandler, * as digestModule from '../api/_routes/digest.js';
import pushSendHandler from '../api/_routes/push-send.js';

function createMockRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
    send(d) { this.body = d; return this; },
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

function createStatefulMock(t, state, options = {}) {
  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = {};
    const inFilters = {};
    let rangeBounds = null;
    let insertPayload = null;
    let upsertPayload = null;
    let updatePayload = null;
    let isDelete = false;
    let singleMode = null;

    const matchRows = () =>
      (state[table] || []).filter((r) => {
        for (const [k, v] of Object.entries(eqFilters)) {
          if (r[k] !== v) return false;
        }
        for (const [k, list] of Object.entries(inFilters)) {
          if (!list.includes(r[k])) return false;
        }
        return true;
      });

    const execute = async () => {
      if (options.onOp) {
        const injected = options.onOp({ table, eqFilters: { ...eqFilters }, insertPayload, updatePayload, isDelete });
        if (injected) return injected;
      }

      if (upsertPayload) {
        const rows = Array.isArray(upsertPayload) ? upsertPayload : [upsertPayload];
        for (const row of rows) {
          const existingIdx = (state[table] || []).findIndex((r) => r.id === row.id);
          if (existingIdx >= 0) Object.assign(state[table][existingIdx], row);
          else {
            state[table] = [...(state[table] || []), { ...row }];
          }
        }
        return { data: Array.isArray(upsertPayload) ? rows : rows[0], error: null };
      }

      if (insertPayload) {
        const rows = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        if (table === 'push_dispatch_log') {
          for (const item of rows) {
            if ((state.push_dispatch_log || []).some((x) => x.occurrence_key === item.occurrence_key)) {
              return { data: null, error: { code: '23505', message: 'duplicate occurrence_key' } };
            }
          }
        }
        const inserted = rows.map((r, idx) => ({ id: r.id || `${table}-${Date.now()}-${idx}`, ...r }));
        state[table] = [...(state[table] || []), ...inserted];
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }

      if (updatePayload) {
        const matched = matchRows();
        matched.forEach((r) => Object.assign(r, updatePayload));
        if (singleMode) return { data: matched[0] ? { ...matched[0] } : null, error: null };
        return { data: matched, error: null };
      }

      if (isDelete) {
        const removed = matchRows();
        const set = new Set(removed);
        state[table] = (state[table] || []).filter((r) => !set.has(r));
        return { data: removed, error: null };
      }

      let rows = matchRows();
      if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1);
      if (singleMode) return { data: rows[0] ? { ...rows[0] } : null, error: null };
      return { data: rows.map((r) => ({ ...r })), error: null };
    };

    const chain = {
      select() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      upsert(p) { upsertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      delete() { isDelete = true; return chain; },
      eq(k, v) { eqFilters[k] = v; return chain; },
      in(k, v) { inFilters[k] = v; return chain; },
      order() { return chain; },
      range(from, to) { rangeBounds = [from, to]; return execute(); },
      single() { singleMode = 'single'; return execute(); },
      maybeSingle() { singleMode = 'maybeSingle'; return execute(); },
      then(res, rej) { return execute().then(res, rej); },
    };
    return chain;
  });
}

test('Item 2: paginated 1,500+ row export includes all owned sections with private non-cacheable headers, and deletion handles auth failure/retry cleanly', async (t) => {
  const trackingRows = Array.from({ length: 1520 }, (_, i) => ({
    id: `trk-${String(i + 1).padStart(4, '0')}`,
    user_id: 'u1',
    habit_id: 'h1',
    completion_date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    status: true,
  }));

  let userMeta = {
    id: 'u1',
    email: 'u1@example.com',
    created_at: '2026-01-01T00:00:00Z',
    last_sign_in_at: new Date(Date.now() - 60_000).toISOString(),
    user_metadata: { full_name: 'Maya' },
    app_metadata: {},
  };

  const state = {
    habits: [{ id: 'h1', user_id: 'u1', habit_name: 'Walk' }],
    habit_tracking: trackingRows,
    goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Run 100k' }],
    goal_milestones: [],
    reminders: [],
    reminder_events: [{ id: 're1', user_id: 'u1', event_type: 'triggered', event_date: '2026-12-10' }],
    user_achievements: [],
    learning_journeys: [{ id: 'j1', user_id: 'u1', title: 'JS' }],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_resources: [],
    learning_notes: [],
    learning_practice_logs: [],
    learning_activities: [{ id: 'la1', user_id: 'u1', activity_type: 'task_completed' }],
    journey_habit_connections: [{ id: 'jhc1', user_id: 'u1', journey_id: 'j1', habit_id: 'h1' }],
    profiles: [{ id: 'u1', user_id: 'u1', digest_enabled: false }],
    seasons: [],
    season_habits: [],
    push_subscriptions: [
      { id: 'ps1', user_id: 'u1', endpoint: 'https://fcm.googleapis.com/fcm/send/secret-token', timezone: 'Asia/Kolkata', subscription: { keys: { auth: 'SECRET_AUTH_KEY', p256dh: 'SECRET_P256DH' } } },
    ],
    account_deletion_requests: [],
  };

  t.mock.method(supabase.auth, 'getUser', async () => ({ data: { user: { ...userMeta } }, error: null }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userMeta.id, app_metadata: userMeta.app_metadata } },
    error: null,
  }));
  t.mock.method(supabase.auth.admin, 'updateUserById', async (_uid, patch) => {
    if (patch?.app_metadata) userMeta.app_metadata = patch.app_metadata;
    if (patch?.user_metadata) userMeta.user_metadata = patch.user_metadata;
    return { data: { user: userMeta }, error: null };
  });
  let failAuthDelete = true;
  let authDeleteCalls = 0;
  t.mock.method(supabase.auth.admin, 'deleteUser', async () => {
    authDeleteCalls += 1;
    if (failAuthDelete) {
      return { error: { message: 'internal supabase auth-admin pg error code 500 SECRET_DSN' } };
    }
    return { error: null };
  });

  createStatefulMock(t, state);

  // 1. Export test
  const exportRes = createMockRes();
  await accountHandler({
    method: 'GET',
    headers: { authorization: 'Bearer tok' },
  }, exportRes);

  assert.equal(exportRes.statusCode, 200);
  assert.match(exportRes.getHeader('cache-control'), /private/i);
  assert.match(exportRes.getHeader('cache-control'), /no-store/i);
  assert.ok(exportRes.getHeader('x-request-id'));
  assert.equal(exportRes.body.habitTracking.length, 1520, 'Export must paginate beyond 1,000 rows without truncation');
  assert.equal(new Set(exportRes.body.habitTracking.map((r) => r.id)).size, 1520);
  assert.equal(exportRes.body.learning.activities.length, 1);
  assert.equal(exportRes.body.learning.habitConnections.length, 1);
  assert.equal(exportRes.body.reminderEvents.length, 1);
  assert.equal(exportRes.body.pushSubscriptions[0].endpointHost, 'fcm.googleapis.com');
  assert.equal(JSON.stringify(exportRes.body.pushSubscriptions).includes('SECRET_AUTH_KEY'), false, 'Export must omit raw Web Push encryption secrets');

  // 2. Delete fails cleanly at auth boundary without leaking internal message, locking concurrent writes
  const delRes1 = createMockRes();
  await accountHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok' },
  }, delRes1);
  assert.equal(delRes1.statusCode, 502);
  assert.equal(delRes1.body.status, 'pending_auth_delete');
  assert.equal(delRes1.body.retryable, true);
  assert.ok(delRes1.body.requestId);
  assert.equal(JSON.stringify(delRes1.body).includes('SECRET_DSN'), false, 'Never expose internal error strings');
  assert.equal(userMeta.app_metadata.deletion_status, 'pending_auth_delete');

  // Concurrent write/auth call blocked once deletion started
  const concurrentAuth = await verifyUserToken('tok');
  assert.equal(concurrentAuth.status, 409);

  // 3. Retry completes deletion cleanly
  failAuthDelete = false;
  const delRes2 = createMockRes();
  await accountHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok' },
  }, delRes2);
  assert.equal(delRes2.statusCode, 200);
  assert.equal(delRes2.body.status, 'completed');
  assert.equal(authDeleteCalls, 2);
});

test('Item 3: weekly digest enforces explicit opt-in, checks Resend delivery errors, and supports signed unsubscribe', async (t) => {
  const prevCron = process.env.CRON_SECRET;
  const prevResend = process.env.RESEND_API_KEY;
  process.env.CRON_SECRET = 'cron-sec-321';
  process.env.RESEND_API_KEY = 're_key_test';
  t.after(() => {
    digestModule.setResendClientForTest(null);
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
    if (prevResend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = prevResend;
  });

  const state = {
    profiles: [
      { id: 'u-opted-out', digest_enabled: false, digest_unsubscribed_at: null },
      { id: 'u-opted-in', digest_enabled: true, digest_unsubscribed_at: null },
    ],
    habits: [
      { id: 'h1', user_id: 'u-opted-out', target_frequency: 'Daily', status: 'active', archived_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'h2', user_id: 'u-opted-in', target_frequency: 'Daily', status: 'active', archived_at: null, created_at: '2026-12-01T00:00:00Z' },
      { id: 'h3', user_id: 'u-no-profile', target_frequency: 'Daily', status: 'active', archived_at: null, created_at: '2026-12-01T00:00:00Z' },
    ],
    habit_tracking: [],
    goals: [],
    job_runs: [],
  };

  t.mock.method(supabase.auth.admin, 'getUserById', async (uid) => ({
    data: { user: { id: uid, email: `${uid}@example.com`, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  createStatefulMock(t, state);

  const attemptedRecipients = [];
  let resendFails = true;
  digestModule.setResendClientForTest({
    emails: {
      send: async (msg) => {
        attemptedRecipients.push(msg.to);
        if (resendFails) return { data: null, error: { message: 'provider outage' } };
        return { data: { id: 'email-123' }, error: null };
      },
    },
  });

  // 1. Provider failure -> NOT counted as sent; opted-out & no-profile users skipped completely
  const resFail = createMockRes();
  await digestHandler({
    method: 'POST',
    headers: { 'x-cron-secret': 'cron-sec-321' },
  }, resFail);
  assert.equal(resFail.statusCode, 200);
  assert.deepEqual(attemptedRecipients, ['u-opted-in@example.com']);
  assert.equal(resFail.body.sent, 0, 'Provider error must not increment sent count');
  assert.equal(resFail.body.failed, 1);
  assert.equal(state.job_runs.at(-1).status, 'partial_failure');

  // 2. Dry-run never invokes Resend
  const dryRes = createMockRes();
  await digestHandler({
    method: 'POST',
    query: { dryRun: '1' },
    headers: { 'x-cron-secret': 'cron-sec-321' },
  }, dryRes);
  assert.equal(attemptedRecipients.length, 1);
  assert.equal(dryRes.body.sent, 0);

  // 3. Successful send + one-click signed unsubscribe
  resendFails = false;
  const unsubTok = digestModule.createDigestUnsubscribeToken('u-opted-in');
  assert.ok(unsubTok);

  const unsubRes = createMockRes();
  await digestHandler({
    method: 'GET',
    query: { action: 'unsubscribe', token: unsubTok },
    headers: { accept: 'application/json' },
  }, unsubRes);
  assert.equal(unsubRes.statusCode, 200);
  assert.equal(state.profiles.find((p) => p.id === 'u-opted-in').digest_enabled, false);

  // Next cron sends 0 emails because user unsubscribed
  const resAfterUnsub = createMockRes();
  await digestHandler({
    method: 'POST',
    headers: { 'x-cron-secret': 'cron-sec-321' },
  }, resAfterUnsub);
  assert.equal(resAfterUnsub.body.sent, 0);
});

test('Item 3: push-send catches up within bounded window and deduplicates repeated cron runs via push_dispatch_log', async (t) => {
  const prevCron = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'push-cron-sec';
  t.after(() => {
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
  });

  const state = {
    reminders: [
      {
        id: 'rem-catchup',
        user_id: 'u1',
        target_type: 'habit',
        habit_id: 'h1',
        reminder_time: '08:00',
        alerts: ['08:00'],
        days_of_week: ['Thu'],
        notification_status: 'Active',
        habits: { id: 'h1', habit_name: 'Stretch', status: 'active' },
      },
    ],
    push_subscriptions: [
      {
        id: 'sub-1',
        user_id: 'u1',
        endpoint: 'https://fcm.googleapis.com/fcm/send/dev-1',
        subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/dev-1', keys: { p256dh: 'abc123456789012345', auth: 'auth12345' } },
        timezone: 'UTC',
      },
      {
        id: 'sub-ssrf',
        user_id: 'u1',
        endpoint: 'http://169.254.169.254/latest/meta-data',
        subscription: { endpoint: 'http://169.254.169.254/latest/meta-data' },
        timezone: 'UTC',
      },
    ],
    goal_milestones: [],
    habit_tracking: [],
    push_dispatch_log: [],
    job_runs: [],
  };

  createStatefulMock(t, state);
  const deliveredEndpoints = [];
  t.mock.method(webPush, 'sendNotification', async (sub) => {
    deliveredEndpoints.push(sub.endpoint);
    return { statusCode: 201 };
  });

  // 08:10 UTC (10 min late for 08:00 reminder, within 15-min catch-up window): delivers once, blocks unsafe egress sub
  await withMockedClock('2026-12-10T08:10:00.000Z', async () => {
    const res1 = createMockRes();
    await pushSendHandler({
      method: 'POST',
      headers: { 'x-cron-secret': 'push-cron-sec' },
    }, res1);
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.sent, 1);
    assert.equal(res1.body.failed, 1, 'Unsafe HTTP/metadata subscription must be blocked');
    assert.deepEqual(deliveredEndpoints, ['https://fcm.googleapis.com/fcm/send/dev-1']);
    assert.equal(state.push_dispatch_log.length, 1);
    assert.equal(state.push_dispatch_log[0].status, 'sent');
  });

  // Duplicate cron tick at 08:11 UTC for the exact same occurrence -> skipped! Zero duplicate pushes!
  await withMockedClock('2026-12-10T08:11:00.000Z', async () => {
    const res2 = createMockRes();
    await pushSendHandler({
      method: 'POST',
      headers: { 'x-cron-secret': 'push-cron-sec' },
    }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.sent, 0);
    assert.equal(res2.body.skippedDuplicates, 1);
    assert.equal(deliveredEndpoints.length, 1);
  });
});
