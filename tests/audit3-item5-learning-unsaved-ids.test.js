import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import { addLearningNote } from '../src/lib/learningNotesActions.js';
import { computeTopicProgress } from '../src/lib/completionProgress.js';
import {
  isTempLearningId,
  isPendingLearningTopic,
  isPendingLearningTask,
  resolvePersistedLearningId,
  reconcileSavedTopicInDetail,
  reconcileSavedTopicSelection,
  reconcileSelectedTopicOnRefresh,
  mergeDetailWithPendingTopics,
  runAddTopicAction,
  runAddTaskAction,
  runAddResourceAction,
  getTopicActionBlockReason,
  getTaskActionBlockReason,
} from '../src/lib/learningPending.js';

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

function createLearningMemoryDbMock(t, state, currentUser = 'u1') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = [];
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matchRows = () =>
      (state[table] || []).filter((r) => filters.every(([k, op, v]) => (op === 'in' ? v.includes(r[k]) : r[k] === v)));

    const execute = async () => {
      if (insertPayload) {
        const rows = Array.isArray(insertPayload) ? insertPayload : [insertPayload];
        const inserted = rows.map((p) => {
          const row = {
            id: p.id || `${table}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            created_at: p.created_at || new Date().toISOString(),
            ...p,
          };
          state[table].push(row);
          return { ...row };
        });
        return { data: Array.isArray(insertPayload) ? inserted : inserted[0], error: null };
      }
      if (updatePayload) {
        const matched = matchRows();
        matched.forEach((r) => Object.assign(r, updatePayload));
        if (wantMaybeSingle || wantSingle) {
          return { data: matched[0] ? { ...matched[0] } : null, error: null };
        }
        return { data: matched, error: null };
      }
      const matched = matchRows();
      if (wantMaybeSingle || wantSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null };
      }
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      eq(c, v) { filters.push([c, 'eq', v]); return chain; },
      in(c, v) { filters.push([c, 'in', v]); return chain; },
      order() { return chain; },
      limit() { return chain; },
      range(from, to) {
        const prevExecute = execute;
        const pagedExecute = async () => {
          const res = await prevExecute();
          return { ...res, data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data };
        };
        chain.then = (resolve, reject) => pagedExecute().then(resolve, reject);
        return chain;
      },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return chain;
  });
}

test('Audit Item 5: delayed add_topic blocks dependent actions while pending, reconciles selected workspace, and allows subsequent tasks/notes without stale 404/500', async () => {
  const session = { access_token: 'tok-1', user: { id: 'u1' } };
  const tempIdMap = new Map();
  const inFlightKeys = new Set();
  let resolveTopicPost;

  let detail = {
    journey: { id: 'j-1', title: 'Systems Design', status: 'Active', completion_progress: 0 },
    topics: [],
  };
  let selectedTopic = null;
  const fetchCalls = [];

  const mockFetch = async (url, init = {}) => {
    fetchCalls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    if (url.includes('action=add_topic')) {
      return new Promise((resolve) => {
        resolveTopicPost = () =>
          resolve({
            ok: true,
            status: 201,
            async json() {
              return {
                id: 'server-topic-uuid-1',
                journey_id: 'j-1',
                title: 'Distributed Locks',
                status: 'Not Started',
                completion_progress: 0,
                understanding_progress: 40,
                journey_status: 'Active',
                journey_pct: 0,
              };
            },
          });
      });
    }
    if (url.includes('action=add_task')) {
      const payload = JSON.parse(init.body);
      if (payload.topic_id !== 'server-topic-uuid-1') {
        return {
          ok: false,
          status: 404,
          async json() { return { error: 'Learning topic not found or access denied' }; },
        };
      }
      return {
        ok: true,
        status: 201,
        async json() {
          return {
            id: 'server-task-uuid-1',
            topic_id: payload.topic_id,
            journey_id: 'j-1',
            title: payload.title,
            completed: false,
            topic_status: 'In Progress',
            topic_pct: 0,
          };
        },
      };
    }
    if (url.includes('action=add_note')) {
      const payload = JSON.parse(init.body);
      if (payload.topic_id !== 'server-topic-uuid-1') {
        return {
          ok: false,
          status: 500,
          async json() { return { error: 'Failed to add note' }; },
        };
      }
      return {
        ok: true,
        status: 201,
        async json() {
          return { id: 'server-note-uuid-1', topic_id: payload.topic_id, content: payload.content };
        },
      };
    }
    return { ok: true, status: 200, async json() { return {}; } };
  };

  // 1. Start delayed topic creation and open its workspace immediately
  const addTopicPromise = runAddTopicAction({
    journeyId: 'j-1',
    title: '  Distributed Locks ',
    session,
    isOnline: true,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_topic_1',
    fetchImpl: mockFetch,
    getCurrentJourneyId: () => 'j-1',
    applyOptimisticTopic: (tempTopic) => {
      detail = { ...detail, topics: [...detail.topics, tempTopic] };
      selectedTopic = tempTopic; // user opens modal right away
    },
    reconcileSavedTopic: (tempId, saved) => {
      detail = reconcileSavedTopicInDetail(detail, tempId, saved);
      selectedTopic = reconcileSavedTopicSelection(selectedTopic, tempId, saved);
    },
    rollbackTempTopic: () => {},
  });

  // While pending: duplicate submit with same payload must be blocked
  const duplicateTopicResult = await runAddTopicAction({
    journeyId: 'j-1',
    title: 'Distributed Locks',
    session,
    isOnline: true,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_topic_dup',
    fetchImpl: mockFetch,
    applyOptimisticTopic: () => {},
    reconcileSavedTopic: () => {},
    rollbackTempTopic: () => {},
  });
  assert.equal(duplicateTopicResult.ok, false);
  assert.equal(duplicateTopicResult.duplicate, true);
  assert.equal(fetchCalls.length, 1);

  assert.equal(isTempLearningId(selectedTopic.id), true);
  assert.equal(isPendingLearningTopic(selectedTopic), true);

  // Even a concurrent stale GET fetch while topic POST is still pending must keep pending topic in detail & selectedTopic
  const mergedDuringPending = mergeDetailWithPendingTopics(
    { journey: { id: 'j-1', title: 'Systems Design' }, topics: [] },
    detail
  );
  assert.equal(mergedDuringPending.topics.length, 1);
  assert.equal(mergedDuringPending.topics[0].id, 'temp_topic_1');
  selectedTopic = reconcileSelectedTopicOnRefresh(selectedTopic, [], tempIdMap);
  assert.equal(selectedTopic.id, 'temp_topic_1');

  // Dependent subtask / note / resource calls against pending topic must be blocked client-side before network
  const blockedReason = getTopicActionBlockReason(selectedTopic.id, detail.topics, tempIdMap);
  assert.equal(blockedReason.pending, true);
  const earlyTaskAttempt = await runAddTaskAction({
    journeyId: 'j-1',
    topicId: selectedTopic.id,
    title: 'Read Chandy-Lamport',
    session,
    journeyTopics: detail.topics,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_task_early',
    fetchImpl: mockFetch,
    applyOptimisticTask: () => { throw new Error('Should not add optimistic task while topic pending'); },
    reconcileSavedTask: () => {},
    rollbackTempTask: () => {},
  });
  assert.equal(earlyTaskAttempt.ok, false);
  assert.equal(earlyTaskAttempt.pending, true);

  const earlyNoteAttempt = await addLearningNote({
    journeyId: 'j-1',
    topicId: selectedTopic.id,
    content: 'Quorum leases',
    session,
    isOnline: true,
    fetchImpl: mockFetch,
  });
  assert.equal(earlyNoteAttempt.ok, false);
  assert.equal(earlyNoteAttempt.pending, true);
  assert.equal(fetchCalls.length, 1, 'neither add_task nor add_note should fire for temp topic ID');

  // 2. Finish delayed add_topic POST
  resolveTopicPost();
  const topicRes = await addTopicPromise;
  assert.equal(topicRes.ok, true);
  assert.equal(selectedTopic.id, 'server-topic-uuid-1');
  assert.equal(isPendingLearningTopic(selectedTopic), false);
  assert.equal(resolvePersistedLearningId('temp_topic_1', tempIdMap), 'server-topic-uuid-1');

  // Also test stale refresh callback holding only temp ID still finds server topic via tempIdMap
  const refreshedSelected = reconcileSelectedTopicOnRefresh(
    { id: 'temp_topic_1', title: 'Distributed Locks' },
    detail.topics,
    tempIdMap
  );
  assert.equal(refreshedSelected.id, 'server-topic-uuid-1');

  // 3. Immediately add subtask and note (even if a caller still passes temp_topic_1!)
  const taskRes = await runAddTaskAction({
    journeyId: 'j-1',
    topicId: 'temp_topic_1',
    title: 'Implement lease renewal',
    session,
    journeyTopics: detail.topics,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_task_1',
    fetchImpl: mockFetch,
    applyOptimisticTask: (_topicId, tempTask) => {
      assert.equal(isTempLearningId(tempTask.id), true);
      assert.equal(isPendingLearningTask(tempTask), true);
      assert.equal(getTaskActionBlockReason(tempTask.id, detail.topics, tempIdMap).pending, true);
    },
    reconcileSavedTask: () => {},
    rollbackTempTask: () => {},
  });
  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.task.id, 'server-task-uuid-1');
  assert.equal(resolvePersistedLearningId('temp_task_1', tempIdMap), 'server-task-uuid-1');
  assert.equal(getTaskActionBlockReason('server-task-uuid-1', detail.topics, tempIdMap), null);

  const noteRes = await addLearningNote({
    journeyId: 'j-1',
    topicId: selectedTopic.id,
    content: 'Fencing tokens prevent stale writes',
    session,
    isOnline: true,
    currentDetail: detail,
    fetchImpl: mockFetch,
    saveCachedDataImpl: async () => {},
  });
  assert.equal(noteRes.ok, true);
  assert.equal(noteRes.note.id, 'server-note-uuid-1');
});

test('Audit Item 5: failed operations restore optimistic state, preserve typed input, and allow clean retry + navigation guard', async () => {
  const session = { access_token: 'tok-1', user: { id: 'u1' } };
  const tempIdMap = new Map();
  const inFlightKeys = new Set();
  let detail = {
    journey: { id: 'j-1', title: 'Algorithms', status: 'Active', completion_progress: 0 },
    topics: [{ id: 'topic-persisted-1', title: 'Graphs', understanding_progress: 65, tasks: [] }],
  };
  let selectedTopic = detail.topics[0];
  let shouldFail = true;

  const flakyFetch = async (url, init = {}) => {
    if (shouldFail) {
      return {
        ok: false,
        status: 500,
        async json() { return { error: 'Temporary server error' }; },
      };
    }
    const body = JSON.parse(init.body);
    return {
      ok: true,
      status: 201,
      async json() {
        if (url.includes('action=add_topic')) {
          return { id: 'topic-retry-1', journey_id: body.journey_id, title: body.title, status: 'Not Started' };
        }
        if (url.includes('action=add_task')) {
          return { id: 'task-retry-1', topic_id: body.topic_id, journey_id: body.journey_id, title: body.title, completed: false };
        }
        return { id: 'res-retry-1', topic_id: body.topic_id, journey_id: body.journey_id, title: body.title, url: body.url, resource_type: body.resource_type };
      },
    };
  };

  // Failed add_topic removes optimistic topic, returns preservedTitle for retry
  const failedTopic = await runAddTopicAction({
    journeyId: 'j-1',
    title: 'Dynamic Programming',
    session,
    isOnline: true,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_topic_fail',
    fetchImpl: flakyFetch,
    applyOptimisticTopic: (tempTopic) => {
      detail = { ...detail, topics: [...detail.topics, tempTopic] };
    },
    reconcileSavedTopic: () => {},
    rollbackTempTopic: (tempId) => {
      detail = { ...detail, topics: detail.topics.filter((t) => t.id !== tempId) };
    },
  });
  assert.equal(failedTopic.ok, false);
  assert.equal(failedTopic.preservedTitle, 'Dynamic Programming');
  assert.equal(detail.topics.length, 1);

  // Failed add_task rolls back task and returns preservedTitle
  const failedTask = await runAddTaskAction({
    journeyId: 'j-1',
    topicId: 'topic-persisted-1',
    title: 'BFS shortest path',
    session,
    journeyTopics: detail.topics,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_task_fail',
    fetchImpl: flakyFetch,
    applyOptimisticTask: (tId, tempTask) => {
      detail = {
        ...detail,
        topics: detail.topics.map((t) => (t.id === tId ? { ...t, tasks: [...t.tasks, tempTask] } : t)),
      };
    },
    reconcileSavedTask: () => {},
    rollbackTempTask: (tId, tempTaskId) => {
      detail = {
        ...detail,
        topics: detail.topics.map((t) => (t.id === tId ? { ...t, tasks: t.tasks.filter((tk) => tk.id !== tempTaskId) } : t)),
      };
    },
  });
  assert.equal(failedTask.ok, false);
  assert.equal(failedTask.preservedTitle, 'BFS shortest path');
  assert.equal(detail.topics[0].tasks.length, 0);

  // Failed add_resource returns error and preserves title/url
  const failedResource = await runAddResourceAction({
    journeyId: 'j-1',
    topicId: 'topic-persisted-1',
    title: 'CP-Algorithms',
    url: 'https://cp-algorithms.com',
    resourceType: 'Documentation',
    session,
    isOnline: true,
    journeyTopics: detail.topics,
    tempIdMap,
    inFlightKeys,
    fetchImpl: flakyFetch,
    applySavedResource: () => { throw new Error('Should not apply on !res.ok'); },
  });
  assert.equal(failedResource.ok, false);
  assert.equal(failedResource.preservedTitle, 'CP-Algorithms');
  assert.equal(failedResource.preservedUrl, 'https://cp-algorithms.com');

  // Now retry succeeds & manual mastery stays isolated from task completion
  shouldFail = false;
  const retryTopic = await runAddTopicAction({
    journeyId: 'j-1',
    title: failedTopic.preservedTitle,
    session,
    isOnline: true,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_topic_retry',
    fetchImpl: flakyFetch,
    applyOptimisticTopic: (tempTopic) => {
      detail = { ...detail, topics: [...detail.topics, tempTopic] };
    },
    reconcileSavedTopic: (tempId, saved) => {
      detail = reconcileSavedTopicInDetail(detail, tempId, saved);
    },
    rollbackTempTopic: () => {},
  });
  assert.equal(retryTopic.ok, true);
  assert.equal(detail.topics[1].id, 'topic-retry-1');

  const retryTask = await runAddTaskAction({
    journeyId: 'j-1',
    topicId: 'topic-persisted-1',
    title: failedTask.preservedTitle,
    session,
    journeyTopics: detail.topics,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_task_retry',
    fetchImpl: flakyFetch,
    applyOptimisticTask: (tId, tempTask) => {
      detail = {
        ...detail,
        topics: detail.topics.map((t) => (t.id === tId ? { ...t, tasks: [...t.tasks, tempTask] } : t)),
      };
    },
    reconcileSavedTask: () => {},
    rollbackTempTask: () => {},
  });
  assert.equal(retryTask.ok, true);

  // Navigation away mid-flight aborts cleanly without mutating new page state
  let currentJourney = 'j-1';
  let navigatedApplyCalled = false;
  const navPromise = runAddTopicAction({
    journeyId: 'j-1',
    title: 'After Nav',
    session,
    isOnline: true,
    tempIdMap,
    inFlightKeys,
    createTempId: () => 'temp_topic_nav',
    fetchImpl: async (url, init) => {
      currentJourney = 'j-2'; // user navigated away during request
      return flakyFetch(url, init);
    },
    getCurrentJourneyId: () => currentJourney,
    applyOptimisticTopic: () => {},
    reconcileSavedTopic: () => { navigatedApplyCalled = true; },
    rollbackTempTopic: () => {},
  });
  const navResult = await navPromise;
  assert.equal(navResult.aborted, true);
  assert.equal(navigatedApplyCalled, false);

  // Completing tasks never alters manual mastery (understanding_progress)
  const progBefore = computeTopicProgress({
    ...selectedTopic,
    tasks: [{ id: 'task-retry-1', completed: true }],
  });
  assert.equal(progBefore.pct, 100);
  assert.equal(selectedTopic.understanding_progress, 65);
});

test('Audit Item 5 server: completing a newly saved topic task updates Learning Consistency streak & totalActiveDays', async (t) => {
  const dbState = {
    learning_journeys: [{ id: 'j-1', user_id: 'u1', title: 'React', status: 'Active', created_at: '2026-12-01T00:00:00Z' }],
    learning_phases: [],
    learning_topics: [],
    learning_tasks: [],
    learning_activities: [],
    learning_notes: [],
  };
  createLearningMemoryDbMock(t, dbState, 'u1');

  // 1. Add topic on server
  const resTopic = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { journey_id: 'j-1', title: 'Hooks', understanding_progress: 30 },
  }, resTopic);
  assert.equal(resTopic.statusCode, 201);
  const topicId = resTopic.body.id;

  // 2. Add task under persisted topic
  const resTask = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_task' },
    headers: { authorization: 'Bearer tok' },
    body: { journey_id: 'j-1', topic_id: topicId, title: 'Practice useEffect' },
  }, resTask);
  assert.equal(resTask.statusCode, 201);
  const taskId = resTask.body.id;

  // 3. Toggle task complete -> writes completed_at and does not alter understanding_progress
  const resToggle = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'toggle_task' },
    headers: { authorization: 'Bearer tok' },
    body: { id: taskId, completed: true },
  }, resToggle);
  assert.equal(resToggle.statusCode, 200);
  assert.equal(dbState.learning_topics[0].understanding_progress, 0);

  // Set manual understanding_progress -> stays separate when another task is added & completed
  const resMastery = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_topic' },
    headers: { authorization: 'Bearer tok' },
    body: { id: topicId, understanding_progress: 45 },
  }, resMastery);
  assert.equal(resMastery.statusCode, 200);
  assert.equal(dbState.learning_topics[0].understanding_progress, 45);

  // 4. Dashboard reflects Learning Consistency updated from freshly completed task
  const resDash = createMockRes();
  await learningHandler({
    method: 'GET',
    query: { action: 'dashboard' },
    headers: { authorization: 'Bearer tok' },
  }, resDash);
  assert.equal(resDash.statusCode, 200);
  assert.equal(resDash.body.stats.totalActiveDays, 1);
  assert.equal(resDash.body.stats.streak, 1);
  assert.equal(resDash.body.journeys[0].understanding_progress, 45);
});

test('Audit Item 5 server: foreign-key 23503 on add_note / add_resource returns 404 instead of 500', async (t) => {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u1' } },
    error: null,
  }));
  t.mock.method(supabase, 'from', () => {
    const chain = {
      insert() { return chain; },
      select() { return chain; },
      single: async () => ({ data: null, error: { code: '23503', message: 'violates foreign key constraint' } }),
    };
    return chain;
  });

  const noteRes = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_note' },
    headers: { authorization: 'Bearer tok' },
    body: { journey_id: 'j-1', topic_id: 'unsaved-id', content: 'Test' },
  }, noteRes);
  assert.equal(noteRes.statusCode, 404);

  const resourceRes = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_resource' },
    headers: { authorization: 'Bearer tok' },
    body: { journey_id: 'j-1', topic_id: 'unsaved-id', title: 'Doc', url: 'https://example.com' },
  }, resourceRes);
  assert.equal(resourceRes.statusCode, 404);
});
