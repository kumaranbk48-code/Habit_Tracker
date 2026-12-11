import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import { computeJourneyProgress } from '../src/lib/completionProgress.js';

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
    const chain = {
      select() { return chain; },
      eq(k, v) { filters[k] = v; return chain; },
      order() { return chain; },
      limit() { return chain; },
      maybeSingle() {
        const rows = (state[table] || []).filter((r) =>
          Object.entries(filters).every(([k, v]) => r[k] === v)
        );
        return Promise.resolve({ data: rows[0] ? { ...rows[0] } : null, error: null });
      },
      then(resolve, reject) {
        const rows = (state[table] || [])
          .filter((r) => Object.entries(filters).every(([k, v]) => r[k] === v))
          .map((r) => ({ ...r }));
        return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
      },
    };
    return chain;
  });
}

test('F8: Learning card progress matches detail (2 topics: 1/2 tasks done + 1 completed = 75%)', async (t) => {
  const state = {
    learning_journeys: [
      { id: 'j1', user_id: 'u1', title: 'Systems Design', status: 'Active', category: 'Tech', created_at: '2026-12-01T00:00:00Z' },
    ],
    learning_phases: [],
    learning_topics: [
      { id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Caching', status: 'In Progress', completion_progress: 50, understanding_progress: 40, order_index: 0 },
      { id: 't2', journey_id: 'j1', user_id: 'u1', title: 'Queues', status: 'Completed', completion_progress: 100, understanding_progress: 80, order_index: 1 },
    ],
    learning_tasks: [
      { id: 'tk1', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Read CDN guide', completed: true, order_index: 0 },
      { id: 'tk2', topic_id: 't1', journey_id: 'j1', user_id: 'u1', title: 'Practice LRU', completed: false, order_index: 1 },
    ],
    learning_activities: [],
    learning_resources: [],
    learning_notes: [],
    journey_habit_connections: [],
  };

  createDbMock(t, state, 'u1');

  const dashRes = createMockRes();
  await learningHandler({ method: 'GET', query: { action: 'dashboard' }, headers: { authorization: 'Bearer tok' } }, dashRes);
  assert.equal(dashRes.statusCode, 200);
  const dashJourney = dashRes.body.journeys[0];
  assert.equal(dashJourney.completion_progress, 75);
  assert.equal(
    computeJourneyProgress(dashJourney).pct,
    75,
    'Dashboard card journey progress must be 75% (not 50% from stripped topic summaries)'
  );
  assert.equal(
    computeJourneyProgress(dashRes.body.continueJourney).pct,
    75,
    'Continue Learning hero card must show 75%'
  );

  const detailRes = createMockRes();
  await learningHandler({ method: 'GET', query: { action: 'journey_detail', id: 'j1' }, headers: { authorization: 'Bearer tok' } }, detailRes);
  assert.equal(detailRes.statusCode, 200);
  assert.equal(detailRes.body.journey.completion_progress, 75);
  assert.equal(computeJourneyProgress(detailRes.body.journey, detailRes.body.topics).pct, 75);

  // Even when a caller receives un-enriched topic stubs (only id/status), server completion_progress must win over 0%-assumed stubs
  const stubbedCard = {
    id: 'j1',
    status: 'Active',
    completion_progress: 75,
    topics_count: 2,
    topics: [
      { id: 't1', status: 'In Progress' },
      { id: 't2', status: 'Completed' },
    ],
  };
  assert.equal(computeJourneyProgress(stubbedCard).pct, 75);

  const hubSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'LearningHubDashboard.jsx'), 'utf8');
  assert.ok(hubSrc.includes('computeJourneyProgress'), 'LearningHubDashboard.jsx still uses computeJourneyProgress');
});

