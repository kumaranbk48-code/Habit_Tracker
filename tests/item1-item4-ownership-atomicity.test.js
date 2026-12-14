import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import pushSubscribeHandler from '../api/_routes/push-subscribe.js';
import goalsHandler from '../api/_routes/goals.js';
import milestonesHandler from '../api/_routes/milestones.js';
import seasonsHandler from '../api/_routes/seasons.js';
import { getSafeResourceHref, normalizeSafeHttpUrl, validatePushSubscriptionPayload } from '../src/lib/safeUrl.js';

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    end() { return this; },
  };
}

function createRelationalMock(t, state, options = {}) {
  let activeUser = options.userId || 'u1';
  t.mock.method(supabase.auth, 'getClaims', async (token) => {
    if (options.tokenToUser && token && options.tokenToUser[token]) {
      return { data: { claims: { sub: options.tokenToUser[token] } }, error: null };
    }
    return { data: { claims: { sub: activeUser } }, error: null };
  });

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let isDelete = false;
    let singleMode = null;

    const matchRows = () =>
      (state[table] || []).filter((row) => {
        for (const [k, v] of Object.entries(filters)) {
          if (row[k] !== v) return false;
        }
        for (const [k, list] of Object.entries(inFilters)) {
          if (!list.includes(row[k])) return false;
        }
        return true;
      });

    const execute = async () => {
      if (options.onOp) {
        const injected = options.onOp({ table, filters: { ...filters }, inFilters: { ...inFilters }, insertPayload, updatePayload, isDelete });
        if (injected) return injected;
      }

      if (insertPayload) {
        const rows = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = rows.map((r, i) => ({
          id: r.id || `${table}-${Date.now()}-${i}`,
          ...r,
        }));
        // Enforce unique endpoint on push_subscriptions like DB
        if (table === 'push_subscriptions') {
          for (const item of inserted) {
            if ((state.push_subscriptions || []).some((x) => x.endpoint === item.endpoint)) {
              return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
            }
          }
        }
        state[table] = [...(state[table] || []), ...inserted];
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }

      if (updatePayload) {
        const matched = matchRows();
        matched.forEach((row) => Object.assign(row, updatePayload));
        if (singleMode) {
          return matched[0] ? { data: { ...matched[0] }, error: null } : { data: null, error: null };
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      }

      if (isDelete) {
        const removed = matchRows();
        const removedSet = new Set(removed);
        state[table] = (state[table] || []).filter((r) => !removedSet.has(r));
        return { data: removed, error: null };
      }

      const rows = matchRows();
      if (singleMode) {
        return { data: rows[0] ? { ...rows[0] } : null, error: null };
      }
      return { data: rows.map((r) => ({ ...r })), error: null };
    };

    const chain = {
      select() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      delete() { isDelete = true; return chain; },
      eq(k, v) { filters[k] = v; return chain; },
      in(k, list) { inFilters[k] = list; return chain; },
      is(k, v) { filters[k] = v; return chain; },
      order() { return chain; },
      limit() { return chain; },
      single() { singleMode = 'single'; return execute(); },
      maybeSingle() { singleMode = 'maybeSingle'; return execute(); },
      then(res, rej) { return execute().then(res, rej); },
    };
    return chain;
  });

  return { setUser(u) { activeUser = u; } };
}

test('Item 1: two-account ownership enforcement on learning notes/resources and unsafe URL blocking', async (t) => {
  const state = {
    learning_journeys: [
      { id: 'jA', user_id: 'uA', title: 'Journey A' },
      { id: 'jA2', user_id: 'uA', title: 'Journey A2' },
      { id: 'jB', user_id: 'uB', title: 'Journey B' },
    ],
    learning_topics: [
      { id: 'tA', journey_id: 'jA', user_id: 'uA', title: 'Topic A' },
      { id: 'tA2', journey_id: 'jA2', user_id: 'uA', title: 'Topic A2' },
    ],
    learning_resources: [],
    learning_notes: [],
  };

  createRelationalMock(t, state, {
    tokenToUser: { 'tok-A': 'uA', 'tok-B': 'uB' },
  });

  // 1. User B attempts to add note / resource under User A's journey -> 404, nothing inserted
  const foreignNoteRes = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_note' },
    headers: { authorization: 'Bearer tok-B' },
    body: { journey_id: 'jA', topic_id: 'tA', content: 'Attacker note' },
  }, foreignNoteRes);
  assert.equal(foreignNoteRes.statusCode, 404);
  assert.equal(state.learning_notes.length, 0);

  const foreignResourceRes = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_resource' },
    headers: { authorization: 'Bearer tok-B' },
    body: { journey_id: 'jA', topic_id: 'tA', title: 'Doc', url: 'https://example.com' },
  }, foreignResourceRes);
  assert.equal(foreignResourceRes.statusCode, 404);
  assert.equal(state.learning_resources.length, 0);

  // 2. User A attempts to cross-link topic tA2 (from jA2) under jA -> 404, nothing inserted
  const mismatchedRes = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_note' },
    headers: { authorization: 'Bearer tok-A' },
    body: { journey_id: 'jA', topic_id: 'tA2', content: 'Wrong parent' },
  }, mismatchedRes);
  assert.equal(mismatchedRes.statusCode, 404);
  assert.equal(state.learning_notes.length, 0);

  // 3. Dangerous URL protocols rejected on store AND render helper
  for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:msgbox', 'https://user:pass@evil.com/x', '//evil.com']) {
    assert.equal(getSafeResourceHref(badUrl), null, `UI must block unsafe URL: ${badUrl}`);
    assert.equal(normalizeSafeHttpUrl(badUrl).valid, false);
    const badRes = createMockRes();
    await learningHandler({
      method: 'POST',
      query: { action: 'add_resource' },
      headers: { authorization: 'Bearer tok-A' },
      body: { journey_id: 'jA', topic_id: 'tA', title: 'Evil', url: badUrl },
    }, badRes);
    assert.equal(badRes.statusCode, 400);
  }
  assert.equal(state.learning_resources.length, 0);

  // 4. Same-owner valid writes succeed
  const okNote = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_note' },
    headers: { authorization: 'Bearer tok-A' },
    body: { journey_id: 'jA', topic_id: 'tA', content: 'Valid study note' },
  }, okNote);
  assert.equal(okNote.statusCode, 201);

  const okResource = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_resource' },
    headers: { authorization: 'Bearer tok-A' },
    body: { journey_id: 'jA', topic_id: 'tA', title: 'Docs', url: 'https://developer.mozilla.org/en-US/' },
  }, okResource);
  assert.equal(okResource.statusCode, 201);
  assert.equal(state.learning_resources.length, 1);

  // TopicWorkspaceModal checks safe render helper
  const modalSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'learning', 'TopicWorkspaceModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('getSafeResourceHref'), 'TopicWorkspaceModal must sanitize resource hrefs on render');
});

test('Item 1: push-subscribe enforces owner safety, HTTPS push host allowlist, SSRF egress blocks, and key schema', async (t) => {
  const state = { push_subscriptions: [] };
  createRelationalMock(t, state, {
    tokenToUser: { 'tok-A': 'uA', 'tok-B': 'uB' },
  });

  const validKeys = {
    p256dh: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
    auth: 'tBHItJI5svbpez7KI4CCXg',
  };

  // Reject HTTP, loopback, cloud metadata, arbitrary webhook domains, and invalid keys
  const badSubs = [
    { endpoint: 'http://fcm.googleapis.com/fcm/send/abc', keys: validKeys },
    { endpoint: 'https://127.0.0.1/push', keys: validKeys },
    { endpoint: 'https://169.254.169.254/latest/meta-data', keys: validKeys },
    { endpoint: 'https://metadata.google.internal/computeMetadata/v1/', keys: validKeys },
    { endpoint: 'https://webhook.attacker.com/exfil', keys: validKeys },
    { endpoint: 'https://fcm.googleapis.com:8443/fcm/send/abc', keys: validKeys },
    { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'bad', auth: validKeys.auth } },
  ];
  for (const subscription of badSubs) {
    assert.equal(validatePushSubscriptionPayload(subscription).valid, false);
    const badRes = createMockRes();
    await pushSubscribeHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok-A' },
      body: { subscription },
    }, badRes);
    assert.equal(badRes.statusCode, 400);
  }

  // Account A subscribes valid FCM endpoint -> 200
  const endpointA = 'https://fcm.googleapis.com/fcm/send/token-owner-a';
  const okRes = createMockRes();
  await pushSubscribeHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok-A' },
    body: { subscription: { endpoint: endpointA, keys: validKeys } },
  }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(state.push_subscriptions.length, 1);
  assert.equal(state.push_subscriptions[0].user_id, 'uA');

  // Account B attempts to register the same endpoint without unsubscribing -> 409 Conflict; owner A stays intact
  const hijackRes = createMockRes();
  await pushSubscribeHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok-B' },
    body: { subscription: { endpoint: endpointA, keys: validKeys } },
  }, hijackRes);
  assert.equal(hijackRes.statusCode, 409);
  assert.equal(hijackRes.body.code, 'ENDPOINT_OWNER_MISMATCH');
  assert.equal(state.push_subscriptions[0].user_id, 'uA');

  // Account B cannot delete Account A's subscription
  const delForeign = createMockRes();
  await pushSubscribeHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok-B' },
    body: { endpoint: endpointA },
  }, delForeign);
  assert.equal(state.push_subscriptions.length, 1);

  // Account A explicitly deletes on sign-out -> then Account B can re-register if reassigned by browser
  const delOwn = createMockRes();
  await pushSubscribeHandler({
    method: 'DELETE',
    headers: { authorization: 'Bearer tok-A' },
    body: { endpoint: endpointA },
  }, delOwn);
  assert.equal(delOwn.statusCode, 200);
  assert.equal(state.push_subscriptions.length, 0);
});

test('Item 4: goals, milestones, and seasons recover cleanly when a later multi-record write fails', async (t) => {
  // 1. Goals PUT second-step (goals update) failure rolls back cascaded milestones cleanly
  {
    const state = {
      goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Goal', status: 'In Progress' }],
      goal_milestones: [
        { id: 'ms1', user_id: 'u1', goal_id: 'g1', title: 'M1', completed: true },
        { id: 'ms2', user_id: 'u1', goal_id: 'g1', title: 'M2', completed: false },
      ],
      reminders: [],
    };
    createRelationalMock(t, state, {
      userId: 'u1',
      onOp: ({ table, updatePayload }) => {
        if (table === 'goals' && updatePayload?.status === 'Completed') {
          return { data: null, error: { message: 'forced goal write failure' } };
        }
        return null;
      },
    });
    const res = createMockRes();
    await goalsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok' },
      body: { id: 'g1', status: 'Completed' },
    }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(state.goals[0].status, 'In Progress');
    assert.equal(state.goal_milestones.find((m) => m.id === 'ms1').completed, true);
    assert.equal(state.goal_milestones.find((m) => m.id === 'ms2').completed, false, 'Newly cascaded ms2 must roll back');
  }

  // 2. Goals PUT milestone read error fails closed (500) instead of pretending 0 milestones
  {
    const state = {
      goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Weight', status: 'In Progress', start_value: 100, current_value: 80, target_value: 70 }],
      goal_milestones: [{ id: 'ms1', user_id: 'u1', goal_id: 'g1', title: 'M1', completed: false }],
    };
    createRelationalMock(t, state, {
      userId: 'u1',
      onOp: ({ table, updatePayload, isDelete, insertPayload }) => {
        if (table === 'goal_milestones' && !updatePayload && !isDelete && !insertPayload) {
          return { data: null, error: { message: 'forced milestone lookup failure' } };
        }
        return null;
      },
    });
    const res = createMockRes();
    await goalsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok' },
      body: { id: 'g1', current_value: 70 },
    }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(state.goals[0].status, 'In Progress');
  }

  // 3. Milestones PUT fails closed and rolls back milestone toggle if recomputeGoalStatus write fails
  {
    const state = {
      goals: [{ id: 'g1', user_id: 'u1', goal_name: 'Goal', status: 'In Progress' }],
      goal_milestones: [{ id: 'ms1', user_id: 'u1', goal_id: 'g1', title: 'M1', completed: false }],
    };
    createRelationalMock(t, state, {
      userId: 'u1',
      onOp: ({ table, updatePayload }) => {
        if (table === 'goals' && updatePayload) {
          return { data: null, error: { message: 'forced recompute goal error' } };
        }
        return null;
      },
    });
    const res = createMockRes();
    await milestonesHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok' },
      body: { id: 'ms1', completed: true },
    }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(state.goal_milestones[0].completed, false, 'Milestone toggle must roll back if goal recompute fails');
  }

  // 4. Seasons POST launch failure rolls back created season when season_habits insert fails
  {
    const state = {
      habits: [{ id: 'h1', user_id: 'u1', habit_name: 'Run', status: 'active' }],
      seasons: [],
      season_habits: [],
    };
    createRelationalMock(t, state, {
      userId: 'u1',
      onOp: ({ table, insertPayload }) => {
        if (table === 'season_habits' && insertPayload) {
          return { data: null, error: { message: 'forced season_habits write failure' } };
        }
        return null;
      },
    });
    const res = createMockRes();
    await seasonsHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { name: 'Winter', start_date: '2026-12-01', end_date: '2026-12-30', active_habit_ids: ['h1'] },
    }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(state.seasons.length, 0, 'Season launch must roll back partial season row');
  }
});
