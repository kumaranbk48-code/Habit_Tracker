import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import supabase from '../api/_routes/db-client.js';
import trackingHandler from '../api/_routes/tracking.js';
import {
  createTimerCompletionSnapshot,
  buildTimerUndoRequest,
  isTimerUndoStale,
  patchSingleTrackingRow,
  rollbackSingleTrackingRow,
} from '../src/lib/timerUndo.js';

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

function createVersionedTrackingDbMock(t, state, options = {}) {
  const { userId = 'u1', timeZone = 'UTC', missingColumns = new Set() } = options;
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  let seq = 10;
  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    let selectedCols = '*';
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matches = (row) => eqFilters.every(([k, v]) => row[k] === v);

    const checkMissing = (target) => {
      if (table !== 'habit_tracking' || missingColumns.size === 0) return null;
      if (typeof target === 'string') {
        const cols = target.split(',').map((s) => s.trim());
        for (const col of missingColumns) {
          if (cols.includes(col)) {
            return { code: '42703', message: `column habit_tracking.${col} does not exist` };
          }
        }
      } else if (target && typeof target === 'object') {
        for (const col of missingColumns) {
          if (col in target) {
            return { code: 'PGRST204', message: `Could not find the '${col}' column of 'habit_tracking' in the schema cache` };
          }
        }
      }
      return null;
    };

    const exec = async () => {
      const colErr = checkMissing(insertPayload || updatePayload || selectedCols);
      if (colErr) return { data: null, error: colErr };

      const rows = state[table] || (state[table] = []);
      if (insertPayload) {
        const next = {
          id: `ht-${seq++}`,
          row_version: 1,
          ...insertPayload,
        };
        rows.push(next);
        state.writesLog.push({ table, op: 'insert', id: next.id });
        return { data: { ...next }, error: null };
      }

      if (updatePayload) {
        const updated = [];
        for (const r of rows) {
          if (matches(r)) {
            Object.assign(r, updatePayload);
            state.writesLog.push({ table, op: 'update', id: r.id });
            updated.push({ ...r });
          }
        }
        return {
          data: wantSingle || wantMaybeSingle ? (updated[0] || null) : updated,
          error: null,
        };
      }

      const matched = rows.filter(matches).map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) return { data: matched[0] || null, error: null };
      return { data: matched, error: null, count: matched.length };
    };

    const chain = {
      select(cols = '*') { selectedCols = cols; return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      order() { return chain; },
      range() { return chain; },
      insert(p) { insertPayload = p; return chain; },
      update(p) { updatePayload = p; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('Fix 2 (versioned timer Undo, 409 conflicts, duplicate Undo, second habit isolation)', async (t) => {
  const baseHabits = [
    {
      id: 'h-water',
      user_id: 'u1',
      habit_name: 'Water',
      tracking_type: 'quantity',
      target_quantity: 2.5,
      unit: 'liters',
      target_frequency: 'Daily',
      status: 'active',
      archived_at: null,
    },
    {
      id: 'h-read',
      user_id: 'u1',
      habit_name: 'Read',
      tracking_type: 'quantity',
      target_quantity: 20,
      unit: 'pages',
      target_frequency: 'Daily',
      status: 'active',
      archived_at: null,
    },
  ];

  // 1. Happy path: 1 L (v1) -> timer saves 3.5 L (v2) -> matching Undo saves 1 L / incomplete at v3; second habit untouched
  const state1 = {
    habits: baseHabits.map((h) => ({ ...h })),
    habit_tracking: [
      { id: 'row-water', user_id: 'u1', habit_id: 'h-water', completion_date: '2026-12-13', status: false, quantity_completed: 1, row_version: 1 },
      { id: 'row-read', user_id: 'u1', habit_id: 'h-read', completion_date: '2026-12-13', status: true, quantity_completed: 20, row_version: 5 },
    ],
    reminder_events: [
      { id: 're-1', user_id: 'u1', habit_id: 'h-water', event_date: '2026-12-13', event_type: 'pending', next_reping_at: '2026-12-13T15:00:00Z' },
    ],
    writesLog: [],
  };
  createVersionedTrackingDbMock(t, state1);

  await withMockedClock('2026-12-13T12:00:00.000Z', async () => {
    const prior = { ...state1.habit_tracking[0] };
    const timerRes = createMockRes();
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
    }, timerRes);
    assert.equal(timerRes.statusCode, 200);
    assert.equal(timerRes.body.id, 'row-water');
    assert.equal(timerRes.body.row_version, 2);
    assert.equal(timerRes.body.quantity_completed, 3.5);

    const snapshot = createTimerCompletionSnapshot(baseHabits[0], prior, timerRes.body, '2026-12-13');
    assert.equal(snapshot.trackingId, 'row-water');
    assert.equal(snapshot.rowVersion, 2);

    const undoReqBody = buildTimerUndoRequest(baseHabits[0], snapshot, '2026-12-13');
    assert.equal(undoReqBody.undo_timer, true);
    assert.equal(undoReqBody.tracking_id, 'row-water');
    assert.equal(undoReqBody.expected_row_version, 2);
    assert.equal(undoReqBody.amount, 1);

    // Matching Undo saves 1 L at version N+1 (3)
    const undoRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: undoReqBody,
    }, undoRes);
    assert.equal(undoRes.statusCode, 200);
    assert.equal(undoRes.body.quantity_completed, 1);
    assert.equal(undoRes.body.status, false);
    assert.equal(undoRes.body.row_version, 3);

    // Second Undo request with the SAME stale version (2) -> 409, no write, 1 L @ v3 untouched
    const writesBeforeDup = state1.writesLog.length;
    const dupUndoRes = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: undoReqBody,
    }, dupUndoRes);
    assert.equal(dupUndoRes.statusCode, 409);
    assert.equal(state1.writesLog.length, writesBeforeDup, 'Duplicate Undo must make zero writes');
    assert.equal(state1.habit_tracking[0].row_version, 3);
    assert.equal(state1.habit_tracking[1].quantity_completed, 20, 'Second habit remains untouched');
    assert.equal(state1.habit_tracking[1].row_version, 5);
  });

  // 2. Another tab writes 4 L (bumps version to 3) -> Undo based on v2 returns 409 and 4 L remains, zero writes & zero reminder change
  const state4L = {
    habits: baseHabits.map((h) => ({ ...h })),
    habit_tracking: [
      { id: 'row-water', user_id: 'u1', habit_id: 'h-water', completion_date: '2026-12-13', status: true, quantity_completed: 4, row_version: 3 },
    ],
    reminder_events: [
      { id: 're-2', user_id: 'u1', habit_id: 'h-water', event_date: '2026-12-13', event_type: 'pending', next_reping_at: '2026-12-13T15:00:00Z' },
    ],
    writesLog: [],
  };
  createVersionedTrackingDbMock(t, state4L);
  await withMockedClock('2026-12-13T12:05:00.000Z', async () => {
    const conflictRes = createMockRes();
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
        undo_timer: true,
        tracking_id: 'row-water',
        expected_row_version: 2,
      },
    }, conflictRes);
    assert.equal(conflictRes.statusCode, 409);
    assert.equal(conflictRes.body.currentRecord.quantity_completed, 4);
    assert.equal(state4L.habit_tracking[0].quantity_completed, 4, '4 L MUST remain after 409');
    assert.equal(state4L.writesLog.length, 0, '409 must perform zero writes and touch no reminder_events');
    assert.equal(state4L.reminder_events[0].event_type, 'pending');
  });

  // 3. Another tab writes the SAME amount (3.5 L) with bumped version (v3) -> Undo based on v2 STILL returns 409!
  state4L.habit_tracking[0].quantity_completed = 3.5;
  state4L.habit_tracking[0].row_version = 3;
  // Also client stale detector catches bumped version even with same amount:
  assert.equal(
    isTimerUndoStale(
      baseHabits[0],
      { id: 'row-water', status: true, quantity_completed: 3.5, row_version: 3 },
      { trackingId: 'row-water', rowVersion: 2, applied: { status: true, quantity_completed: 3.5 } }
    ),
    true
  );
  await withMockedClock('2026-12-13T12:06:00.000Z', async () => {
    const sameAmtConflict = createMockRes();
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
        undo_timer: true,
        tracking_id: 'row-water',
        expected_row_version: 2,
      },
    }, sameAmtConflict);
    assert.equal(sameAmtConflict.statusCode, 409);
    assert.equal(state4L.writesLog.length, 0);
  });

  // 4. Missing row -> 409, zero insert/upsert fallback!
  state4L.habit_tracking.length = 0;
  await withMockedClock('2026-12-13T12:07:00.000Z', async () => {
    const missingRowUndo = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: {
        habit_id: 'h-water',
        completion_date: '2026-12-13',
        status: true,
        action: 'set',
        amount: 1,
        quantity_completed: 1,
        undo_timer: true,
        tracking_id: 'row-water',
        expected_row_version: 2,
      },
    }, missingRowUndo);
    assert.equal(missingRowUndo.statusCode, 409);
    assert.equal(state4L.habit_tracking.length, 0, 'Missing row must NOT insert/upsert on Undo');
    assert.equal(state4L.reminder_events[0].event_type, 'pending');
  });

  // 5. Missing row_version migration -> Undo fails cleanly with 503 naming habit_tracking_row_version.sql
  const unmigratedState = {
    habits: baseHabits.map((h) => ({ ...h })),
    habit_tracking: [
      { id: 'row-water', user_id: 'u1', habit_id: 'h-water', completion_date: '2026-12-13', status: true, quantity_completed: 3.5 },
    ],
    reminder_events: [],
    writesLog: [],
  };
  createVersionedTrackingDbMock(t, unmigratedState, { missingColumns: new Set(['row_version']) });
  await withMockedClock('2026-12-13T12:08:00.000Z', async () => {
    const unmigUndo = createMockRes();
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
        undo_timer: true,
        tracking_id: 'row-water',
        expected_row_version: 2,
      },
    }, unmigUndo);
    assert.equal(unmigUndo.statusCode, 503);
    assert.match(unmigUndo.body.error, /habit_tracking_row_version\.sql/);
    assert.equal(unmigratedState.writesLog.length, 0);
  });

  // 6. Client single-row rollback preserves unrelated habit edits
  const beforeUndoState = [
    { id: 'row-water', habit_id: 'h-water', completion_date: '2026-12-13', status: false, quantity_completed: 1, row_version: 3 },
    { id: 'row-read', habit_id: 'h-read', completion_date: '2026-12-13', status: true, quantity_completed: 25, row_version: 6 },
  ];
  const afterFailure = rollbackSingleTrackingRow(
    beforeUndoState,
    'h-water',
    '2026-12-13',
    { id: 'row-water', habit_id: 'h-water', completion_date: '2026-12-13', status: true, quantity_completed: 3.5, row_version: 2 },
    { matchDate: true }
  );
  assert.equal(afterFailure.find((r) => r.habit_id === 'h-water').quantity_completed, 3.5);
  assert.equal(afterFailure.find((r) => r.habit_id === 'h-read').quantity_completed, 25, 'Unrelated habit edit preserved on rollback');
  const afterConflictPatch = patchSingleTrackingRow(
    beforeUndoState,
    'h-water',
    '2026-12-13',
    { id: 'row-water', habit_id: 'h-water', completion_date: '2026-12-13', status: true, quantity_completed: 4, row_version: 3 },
    { matchDate: true }
  );
  assert.equal(afterConflictPatch.find((r) => r.habit_id === 'h-water').quantity_completed, 4);
  assert.equal(afterConflictPatch.find((r) => r.habit_id === 'h-read').quantity_completed, 25);
});

test('Fix 2 (Postgres trigger in PGlite): row_version is non-null, increments on existing-client writes, and rejects stale conditional updates', async () => {
  const pg = new PGlite();
  await pg.exec(`
    CREATE TABLE public.habits (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE public.habit_tracking (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      habit_id UUID NOT NULL REFERENCES public.habits(id) ON DELETE CASCADE,
      completion_date DATE NOT NULL,
      status BOOLEAN DEFAULT TRUE,
      quantity_completed NUMERIC DEFAULT 0,
      note TEXT,
      mood TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE(habit_id, completion_date, user_id)
    );
    INSERT INTO public.habits (id) VALUES ('11111111-1111-1111-1111-111111111111');
    INSERT INTO public.habit_tracking (id, user_id, habit_id, completion_date, status, quantity_completed)
    VALUES ('22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333', '11111111-1111-1111-1111-111111111111', '2026-12-13', FALSE, 1);
  `);

  const migrationSql = fs.readFileSync(path.join(ROOT, 'supabase', 'habit_tracking_row_version.sql'), 'utf8');
  await pg.exec(migrationSql);
  // Idempotent second run must succeed cleanly!
  await pg.exec(migrationSql);

  const initial = await pg.query('SELECT row_version, quantity_completed FROM public.habit_tracking');
  assert.equal(Number(initial.rows[0].row_version), 1);

  // Old client update (without touching row_version column) -> trigger bumps row_version to 2!
  await pg.query(
    `UPDATE public.habit_tracking SET quantity_completed = 3.5, status = TRUE WHERE id = '22222222-2222-2222-2222-222222222222'`
  );
  const afterTimer = await pg.query('SELECT row_version FROM public.habit_tracking');
  assert.equal(Number(afterTimer.rows[0].row_version), 2);

  // Concurrent old-client edit to 4 L -> trigger bumps row_version to 3!
  await pg.query(
    `UPDATE public.habit_tracking SET quantity_completed = 4 WHERE id = '22222222-2222-2222-2222-222222222222'`
  );
  // Stale conditional Undo WHERE row_version = 2 -> affects 0 rows!
  const staleUndo = await pg.query(
    `UPDATE public.habit_tracking SET quantity_completed = 1, status = FALSE WHERE id = '22222222-2222-2222-2222-222222222222' AND row_version = 2 RETURNING *`
  );
  assert.equal(staleUndo.rows.length, 0);

  // Current conditional update WHERE row_version = 3 -> affects 1 row and trigger bumps to 4!
  const freshUndo = await pg.query(
    `UPDATE public.habit_tracking SET quantity_completed = 1, status = FALSE WHERE id = '22222222-2222-2222-2222-222222222222' AND row_version = 3 RETURNING *`
  );
  assert.equal(freshUndo.rows.length, 1);
  assert.equal(Number(freshUndo.rows[0].row_version), 4);
  assert.equal(Number(freshUndo.rows[0].quantity_completed), 1);

  await pg.close();
});
