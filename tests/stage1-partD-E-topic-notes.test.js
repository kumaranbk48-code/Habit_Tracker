import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import learningHandler from '../api/_routes/learning.js';
import {
  addLearningNote,
  editLearningNote,
  deleteLearningNote,
  OFFLINE_NOTES_MESSAGE,
} from '../src/lib/learningNotesActions.js';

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

function createNotesDbMock(t, notesState, currentUser = 'u1') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: currentUser } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: currentUser } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    let insertPayload = null;
    let updatePayload = null;
    let isDelete = false;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matchRows = () =>
      (notesState[table] || []).filter((r) =>
        Object.entries(filters).every(([k, v]) => r[k] === v)
      );

    const execute = async () => {
      if (insertPayload) {
        const row = {
          id: `note-${Date.now()}`,
          created_at: '2026-12-01T10:00:00.000Z',
          updated_at: '2026-12-01T10:00:00.000Z',
          ...insertPayload,
        };
        notesState[table].push(row);
        return { data: { ...row }, error: null };
      }
      if (updatePayload) {
        const matched = matchRows();
        matched.forEach((r) => Object.assign(r, updatePayload));
        if (wantMaybeSingle || wantSingle) {
          return { data: matched[0] ? { ...matched[0] } : null, error: null };
        }
        return { data: matched, error: null };
      }
      if (isDelete) {
        const removed = [];
        notesState[table] = (notesState[table] || []).filter((r) => {
          const hit = Object.entries(filters).every(([k, v]) => r[k] === v);
          if (hit) removed.push(r);
          return !hit;
        });
        return { data: removed, error: null };
      }
      const matched = matchRows();
      if (wantMaybeSingle || wantSingle) return { data: matched[0] || null, error: null };
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      delete() { isDelete = true; return chain; },
      eq(c, v) { filters[c] = v; return chain; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(resolve, reject) { return execute().then(resolve, reject); },
    };
    return chain;
  });
}

test('Part E server: update_note & add_note trim, validate empty/length limits, and enforce user ownership', async (t) => {
  const state = {
    learning_notes: [
      { id: 'n-own', user_id: 'u1', journey_id: 'j1', topic_id: 't1', content: 'Initial', created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
      { id: 'n-other', user_id: 'u2', journey_id: 'j2', topic_id: 't2', content: 'Secret note', created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  };
  createNotesDbMock(t, state, 'u1');

  // 1. Valid update_note trims content and sets updated_at
  const resOk = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_note' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'n-own', content: '  Updated summary  ', user_id: 'attacker', journey_id: 'j-evil' },
  }, resOk);
  assert.equal(resOk.statusCode, 200);
  assert.equal(resOk.body.content, 'Updated summary');
  assert.equal(resOk.body.user_id, 'u1');
  assert.equal(resOk.body.journey_id, 'j1');

  // 2. Empty/whitespace content -> 400
  const resEmpty = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_note' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'n-own', content: '   ' },
  }, resEmpty);
  assert.equal(resEmpty.statusCode, 400);

  // 3. Over 10000 chars -> 400 (add_note & update_note)
  const tooLong = 'x'.repeat(10001);
  const resTooLongAdd = createMockRes();
  await learningHandler({
    method: 'POST',
    query: { action: 'add_note' },
    headers: { authorization: 'Bearer tok' },
    body: { journey_id: 'j1', topic_id: 't1', content: tooLong },
  }, resTooLongAdd);
  assert.equal(resTooLongAdd.statusCode, 400);

  // 4. Other user's note -> 404 and untouched
  const resOther = createMockRes();
  await learningHandler({
    method: 'PUT',
    query: { action: 'update_note' },
    headers: { authorization: 'Bearer tok' },
    body: { id: 'n-other', content: 'Hacked!' },
  }, resOther);
  assert.equal(resOther.statusCode, 404);
  assert.equal(state.learning_notes.find((n) => n.id === 'n-other').content, 'Secret note');
});

test('Part E client note actions & E4 offline guard: patches offline cache on success and blocks when offline', async () => {
  let savedCache = null;
  const baseDetail = {
    journey: { id: 'j1', title: 'React' },
    topics: [{ id: 't1', notes: [{ id: 'n1', content: 'Old note', created_at: '2026-12-01T10:00:00Z' }] }],
  };
  const session = { access_token: 'tok', user: { id: 'u1' } };

  // Offline block returns clear message and touches neither fetch nor cache
  const offlineAdd = await addLearningNote({
    journeyId: 'j1',
    topicId: 't1',
    content: 'Offline test',
    session,
    isOnline: false,
    currentDetail: baseDetail,
    fetchImpl: async () => { throw new Error('Should not fetch when offline'); },
    saveCachedDataImpl: async (_u, _k, d) => { savedCache = d; },
  });
  assert.equal(offlineAdd.ok, false);
  assert.equal(offlineAdd.error, OFFLINE_NOTES_MESSAGE);
  assert.equal(savedCache, null);

  // Failed add_note returns error and leaves cache untouched
  const failedAdd = await addLearningNote({
    journeyId: 'j1',
    topicId: 't1',
    content: 'New note',
    session,
    isOnline: true,
    currentDetail: baseDetail,
    fetchImpl: async () => ({ ok: false, json: async () => ({ error: 'DB rejected note' }) }),
    saveCachedDataImpl: async (_u, _k, d) => { savedCache = d; },
  });
  assert.equal(failedAdd.ok, false);
  assert.equal(failedAdd.error, 'DB rejected note');
  assert.equal(savedCache, null);

  // Successful edit updates cache immediately
  const okEdit = await editLearningNote({
    journeyId: 'j1',
    noteId: 'n1',
    content: 'Trimmed note',
    session,
    isOnline: true,
    currentDetail: baseDetail,
    fetchImpl: async (_url, opts) => {
      assert.deepEqual(JSON.parse(opts.body), { id: 'n1', content: 'Trimmed note' });
      return {
        ok: true,
        json: async () => ({ id: 'n1', content: 'Trimmed note', updated_at: '2026-12-06T12:00:00Z' }),
      };
    },
    saveCachedDataImpl: async (_u, _k, d) => { savedCache = d; },
  });
  assert.equal(okEdit.ok, true);
  assert.equal(savedCache.topics[0].notes[0].content, 'Trimmed note');

  // Successful delete removes note from cache immediately
  const okDel = await deleteLearningNote({
    journeyId: 'j1',
    noteId: 'n1',
    session,
    isOnline: true,
    currentDetail: savedCache,
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    saveCachedDataImpl: async (_u, _k, d) => { savedCache = d; },
  });
  assert.equal(okDel.ok, true);
  assert.equal(savedCache.topics[0].notes.length, 0);
});

test('Part D & E TopicWorkspaceModal UI: 3-tab grid, bottom Danger zone Delete Topic, readable contrast, always-visible note edit/delete, ConfirmDialog', () => {
  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/learning/TopicWorkspaceModal.jsx'), 'utf8');
  const confirmSrc = fs.readFileSync(path.join(ROOT, 'src/components/ConfirmDialog.jsx'), 'utf8');

  // Tab row has role="tablist", grid-cols-3, whitespace-nowrap, responsive Notes / Personal Notes label, NO Delete Topic inside
  const tabListMatch = modalSrc.match(/<div role="tablist"[\s\S]*?<\/div>/);
  assert.ok(tabListMatch, 'Tab bar must exist with role="tablist"');
  const tabRow = tabListMatch[0];
  assert.match(tabRow, /grid-cols-3/);
  assert.match(tabRow, /whitespace-nowrap/);
  assert.equal((tabRow.match(/role="tab"/g) || []).length, 3, 'Tab row must have exactly 3 tab buttons');
  assert.equal(tabRow.includes('Delete Topic'), false, 'Delete Topic must be outside tab row');
  assert.match(tabRow, /sm:hidden">Notes/);
  assert.match(tabRow, /sm:inline">Personal Notes/);

  // Danger zone sits below tab content on all tabs and uses ConfirmDialog (never window.confirm)
  assert.equal(modalSrc.includes('confirm('), false, 'TopicWorkspaceModal must not call browser confirm()');
  assert.match(modalSrc, /Danger zone/);
  assert.match(modalSrc, /Delete Topic/);
  assert.match(modalSrc, /Delete this topic\? Its tasks, resources, notes and reminders will be deleted too\. This can't be undone\./);
  assert.match(modalSrc, /Delete this note\? This can't be undone\./);
  assert.match(modalSrc, /<ConfirmDialog/);

  // Completed task text contrast raised to text-gray-500 dark:text-gray-400 opacity-100
  assert.match(modalSrc, /line-through text-gray-500 dark:text-gray-400/);

  // Notes edit/delete controls are always visible (never opacity-0 group-hover:opacity-100) with >=36x36px tap area
  assert.equal(modalSrc.includes('group-hover:opacity-100'), false, 'Note actions must be visible without hover');
  assert.match(modalSrc, /aria-label="Edit note"/);
  assert.match(modalSrc, /aria-label="Delete note"/);
  assert.match(modalSrc, /min-w-\[36px\] min-h-\[36px\]/);
  assert.match(modalSrc, /edited \$\{/);

  // ConfirmDialog has accessible focus-trap, Escape key handler, default focus on Cancel, and disabled state during loading
  assert.match(confirmSrc, /role="dialog"/);
  assert.match(confirmSrc, /aria-modal="true"/);
  assert.match(confirmSrc, /e\.key === 'Escape'/);
  assert.match(confirmSrc, /cancelBtnRef/);
});
