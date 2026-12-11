import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import learningHandler, * as learningModule from '../api/_routes/learning.js';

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
    const eqFilters = [];
    const inFilters = [];
    let updatePayload = null;
    let isSingle = false;
    let isMaybeSingle = false;

    const matches = (r) => {
      for (const [k, v] of eqFilters) {
        if (r[k] !== v) return false;
      }
      for (const [k, vals] of inFilters) {
        if (!vals.includes(r[k])) return false;
      }
      return true;
    };

    const exec = async () => {
      if (updatePayload) {
        const updated = [];
        for (let i = 0; i < (state[table] || []).length; i++) {
          if (matches(state[table][i])) {
            state[table][i] = { ...state[table][i], ...updatePayload };
            updated.push({ ...state[table][i] });
          }
        }
        if (isSingle || isMaybeSingle) {
          return { data: updated[0] || null, error: null };
        }
        return { data: updated, error: null };
      }
      const rows = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (isMaybeSingle) return { data: rows[0] || null, error: null };
      if (isSingle) return { data: rows[0] || null, error: null };
      return { data: rows, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      order() { return chain; },
      update(payload) { updatePayload = payload; return chain; },
      single() { isSingle = true; return exec(); },
      maybeSingle() { isMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('G1: calculateJourneyMastery clamps each topic understanding_progress to 0..100', () => {
  assert.equal(typeof learningModule.calculateJourneyMastery, 'function');

  // Topic 1 over 100 (250 -> 100), Topic 2 = 0 => (100 + 0) / 2 = 50 (not 125)
  assert.equal(
    learningModule.calculateJourneyMastery('j1', [
      { id: 't1', journey_id: 'j1', understanding_progress: 250 },
      { id: 't2', journey_id: 'j1', understanding_progress: 0 },
    ]),
    50
  );

  // Topic 1 negative (-20 -> 0), Topic 2 = 60 => (0 + 60) / 2 = 30 (not 20)
  assert.equal(
    learningModule.calculateJourneyMastery('j1', [
      { id: 't1', journey_id: 'j1', understanding_progress: -20 },
      { id: 't2', journey_id: 'j1', understanding_progress: 60 },
    ]),
    30
  );
});

test('G1: update_topic clamps completion_progress & understanding_progress to whole 0..100 and rejects non-numbers with 400', async (t) => {
  const state = {
    learning_journeys: [
      { id: 'j1', user_id: 'u1', title: 'DS&A', status: 'Active' },
    ],
    learning_topics: [
      { id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Trees', status: 'In Progress', completion_progress: 20, understanding_progress: 30 },
    ],
    learning_tasks: [],
  };

  createDbMock(t, state, 'u1');

  // 1. understanding_progress 250 -> saves as 100
  let res = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', understanding_progress: 250 },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.understanding_progress, 100);
  assert.equal(state.learning_topics[0].understanding_progress, 100);

  // 2. understanding_progress -5 -> saves as 0
  res = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', understanding_progress: -5 },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.understanding_progress, 0);
  assert.equal(state.learning_topics[0].understanding_progress, 0);

  // 3. completion_progress 180 -> 100, -12 -> 0, 42.6 -> 43
  res = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', completion_progress: 180 },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(state.learning_topics[0].completion_progress, 100);

  res = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 't1', completion_progress: -12, understanding_progress: 42.6 },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(state.learning_topics[0].completion_progress, 0);
  assert.equal(state.learning_topics[0].understanding_progress, 43);

  // 4. Non-numbers return 400 and leave topic untouched
  for (const badBody of [
    { id: 't1', understanding_progress: 'abc' },
    { id: 't1', completion_progress: 'not-a-num' },
    { id: 't1', understanding_progress: '' },
    { id: 't1', completion_progress: null },
    { id: 't1', understanding_progress: true },
  ]) {
    res = createMockRes();
    await learningHandler({
      method: 'PUT',
      query: { action: 'update_topic' },
      headers: { authorization: 'Bearer tok' },
      body: badBody,
    }, res);
    assert.equal(res.statusCode, 400, `Expected 400 for body ${JSON.stringify(badBody)}`);
  }

  assert.equal(state.learning_topics[0].completion_progress, 0);
  assert.equal(state.learning_topics[0].understanding_progress, 43);
});

