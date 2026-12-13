import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import trackingHandler from '../api/_routes/tracking.js';
import * as timerUndo from '../src/lib/timerUndo.js';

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

function createTrackingDbMock(t, state, userId = 'u1', timeZone = 'UTC') {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matches = (row) => eqFilters.every(([k, v]) => row[k] === v);

    const exec = async () => {
      const rows = state[table] || (state[table] = []);
      if (insertPayload) {
        const next = { id: `${table}-${rows.length + 1}`, ...insertPayload };
        rows.push(next);
        return { data: { ...next }, error: null };
      }
      if (updatePayload) {
        const updated = [];
        for (const r of rows) {
          if (matches(r)) {
            Object.assign(r, updatePayload);
            updated.push({ ...r });
          }
        }
        return { data: wantSingle || wantMaybeSingle ? (updated[0] || null) : updated, error: null };
      }
      const res = rows.filter(matches).map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) return { data: res[0] || null, error: null };
      return { data: res, error: null, count: res.length };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      order() { return chain; },
      range() { return chain; },
      insert(payload) { insertPayload = payload; return chain; },
      update(payload) { updatePayload = payload; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };

    return chain;
  });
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

test('Audit Item 4: /api/tracking preserves prior partial quantity when action=set is sent alongside status=false on Undo', async (t) => {
  const state = {
    habits: [
      {
        id: 'h-water',
        user_id: 'u1',
        habit_name: 'Drink Water',
        tracking_type: 'quantity',
        target_quantity: 2.5,
        unit: 'liters',
        target_frequency: 'Daily',
        status: 'active',
        archived_at: null,
      },
      {
        id: 'h-bool',
        user_id: 'u1',
        habit_name: 'Stretch',
        tracking_type: 'boolean',
        target_frequency: 'Daily',
        status: 'active',
        archived_at: null,
      },
    ],
    habit_tracking: [
      {
        id: 'row-1',
        user_id: 'u1',
        habit_id: 'h-water',
        completion_date: '2026-12-13',
        status: false,
        quantity_completed: 1,
      },
    ],
    reminder_events: [],
  };
  createTrackingDbMock(t, state, 'u1', 'UTC');

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    // 1. Timer completes h-water (+2.5 L -> 3.5 L)
    const completeRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: {
        habit_id: 'h-water',
        completion_date: '2026-12-13',
        status: true,
        completion_source: 'timer',
        action: 'set',
        amount: 3.5,
        quantity_completed: 3.5,
      },
    }, completeRes);
    assert.equal(completeRes.statusCode, 200);
    assert.equal(completeRes.body.quantity_completed, 3.5);
    assert.equal(completeRes.body.status, true);

    // 2. Undo restores EXACT prior quantity (1 L, incomplete), even when status=false is present!
    const undoRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: {
        habit_id: 'h-water',
        completion_date: '2026-12-13',
        status: false,
        action: 'set',
        amount: 1,
        quantity_completed: 1,
      },
    }, undoRes);
    assert.equal(undoRes.statusCode, 200);
    assert.equal(undoRes.body.quantity_completed, 1, 'Undo MUST restore exact 1 L partial quantity, not destroy it to 0');
    assert.equal(undoRes.body.status, false);

    // 3. Persistence check via GET /api/tracking (as happens on navigation/reload)
    const getRes = createMockRes();
    await trackingHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { habit_id: 'h-water', date: '2026-12-13' },
    }, getRes);
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.body[0].quantity_completed, 1);
    assert.equal(getRes.body[0].status, false);

    // 4. Boolean habit with no prior record: complete -> undo -> status:false
    const boolComplete = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-bool', completion_date: '2026-12-13', status: true, completion_source: 'timer' },
    }, boolComplete);
    assert.equal(boolComplete.statusCode, 200);

    const boolUndo = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { habit_id: 'h-bool', completion_date: '2026-12-13', status: false },
    }, boolUndo);
    assert.equal(boolUndo.statusCode, 200);
    assert.equal(boolUndo.body.status, false);
  });
});

test('Audit Item 4: timerUndo helpers snapshot exact prior state, detect stale undo, and refuse toast on server rejection', () => {
  assert.equal(typeof timerUndo.createTimerCompletionSnapshot, 'function');
  assert.equal(typeof timerUndo.buildTimerUndoRequest, 'function');
  assert.equal(typeof timerUndo.isTimerUndoStale, 'function');

  const waterHabit = { id: 'h-water', tracking_type: 'quantity', target_quantity: 2.5, unit: 'liters' };
  const priorExisting = { habit_id: 'h-water', completion_date: '2026-12-13', status: false, quantity_completed: 1 };

  // Both manual Complete Habit Now and auto countdown produce the exact same undo snapshot restoring 1 L
  const snap = timerUndo.createTimerCompletionSnapshot(
    waterHabit,
    priorExisting,
    { status: true, quantity_completed: 3.5, completion_date: '2026-12-13' },
    '2026-12-13'
  );
  const undoBody = timerUndo.buildTimerUndoRequest(waterHabit, snap, '2026-12-13');
  assert.deepEqual(undoBody, {
    habit_id: 'h-water',
    completion_date: '2026-12-13',
    status: false,
    action: 'set',
    amount: 1,
    quantity_completed: 1,
  });

  // Fresh undo (record matches applied 3.5 L) is NOT stale
  assert.equal(
    timerUndo.isTimerUndoStale(waterHabit, { habit_id: 'h-water', status: true, quantity_completed: 3.5 }, snap),
    false
  );

  // If user manually added +0.5 L after timer (now 4.0 L), stale undo MUST abort rather than wiping newer edit!
  assert.equal(
    timerUndo.isTimerUndoStale(waterHabit, { habit_id: 'h-water', status: true, quantity_completed: 4.0 }, snap),
    true
  );

  // If user manually reset to 0 L after timer, stale undo MUST NOT resurrect 1 L
  assert.equal(
    timerUndo.isTimerUndoStale(waterHabit, { habit_id: 'h-water', status: false, quantity_completed: 0 }, snap),
    true
  );

  // No-prior-record case -> restores to 0 L / incomplete
  const noPriorSnap = timerUndo.createTimerCompletionSnapshot(
    waterHabit,
    null,
    { status: true, quantity_completed: 2.5, completion_date: '2026-12-13' },
    '2026-12-13'
  );
  const noPriorBody = timerUndo.buildTimerUndoRequest(waterHabit, noPriorSnap, '2026-12-13');
  assert.equal(noPriorBody.action, 'set');
  assert.equal(noPriorBody.amount, 0);
  assert.equal(noPriorBody.quantity_completed, 0);
  assert.equal(noPriorBody.status, false);

  // Verify FocusTimerModal passes stored snapshot on Undo, and Dashboard & Habits share timerUndo (never action: 'reset')
  const focusSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'FocusTimerModal.jsx'), 'utf8');
  assert.ok(focusSrc.includes('autoCompleteBanner.snapshot'), 'FocusTimerModal Undo must pass saved snapshot');
  assert.ok(focusSrc.includes('await onCompleteHabit'), 'FocusTimerModal must await server completion before showing Undo banner');

  for (const rel of ['src/pages/Dashboard.jsx', 'src/pages/Habits.jsx']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.includes('buildTimerUndoRequest'), `${rel} must use shared buildTimerUndoRequest`);
    assert.ok(src.includes('isTimerUndoStale'), `${rel} must guard against stale undo`);
  }
});
