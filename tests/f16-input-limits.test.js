import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import habitsHandler from '../api/_routes/habits.js';
import trackingHandler from '../api/_routes/tracking.js';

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
    const eqFilters = [];
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matches = (r) => eqFilters.every(([k, v]) => r[k] === v);

    const exec = async () => {
      if (insertPayload) {
        const row = { id: `${table}-${state[table].length + 1}`, ...insertPayload };
        state[table].push(row);
        return { data: { ...row }, error: null };
      }
      if (updatePayload) {
        let updated = null;
        for (let i = 0; i < (state[table] || []).length; i++) {
          if (matches(state[table][i])) {
            state[table][i] = { ...state[table][i], ...updatePayload };
            updated = { ...state[table][i] };
          }
        }
        return { data: updated, error: null };
      }
      const rows = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (wantSingle || wantMaybeSingle) {
        return { data: rows[0] || null, error: null };
      }
      return { data: rows, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      insert(payload) { insertPayload = payload; return chain; },
      update(payload) { updatePayload = payload; return chain; },
      single() { wantSingle = true; return exec(); },
      maybeSingle() { wantMaybeSingle = true; return exec(); },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
}

test('F16: habits POST/PUT enforces 60-char max habit_name and unit-aware quantity target max', async (t) => {
  const inputLimits = await import('../src/lib/inputLimits.js').catch(() => null);
  assert.ok(inputLimits, 'src/lib/inputLimits.js must exist');
  assert.equal(inputLimits.MAX_HABIT_NAME_LENGTH, 60);
  assert.equal(inputLimits.MAX_WATER_QUANTITY, 20);
  assert.equal(inputLimits.getMaxQuantityForUnit('L'), 20);
  assert.equal(inputLimits.getMaxQuantityForUnit('liters'), 20);
  assert.equal(inputLimits.getMaxQuantityForUnit('pages'), inputLimits.MAX_GENERIC_QUANTITY);

  const state = {
    habits: [{ id: 'h-edit', user_id: 'u1', habit_name: 'Water', tracking_type: 'quantity', target_quantity: 3, unit: 'L', status: 'active' }],
    habit_tracking: [],
    reminder_events: [],
  };
  createDbMock(t, state);

  // 60 chars ok
  let res = createMockRes();
  await habitsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_name: 'A'.repeat(60) },
  }, res);
  assert.equal(res.statusCode, 201);

  // 61 chars rejected (400) on POST & PUT
  res = createMockRes();
  await habitsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_name: 'A'.repeat(61) },
  }, res);
  assert.equal(res.statusCode, 400);

  res = createMockRes();
  await habitsHandler({
    method: 'PUT',
    headers: { authorization: 'Bearer tok' },
    body: { id: 'h-edit', habit_name: 'B'.repeat(61) },
  }, res);
  assert.equal(res.statusCode, 400);

  // Water target > 20L rejected, 20L accepted
  res = createMockRes();
  await habitsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_name: 'Drink Water', tracking_type: 'quantity', target_quantity: 25, unit: 'L' },
  }, res);
  assert.equal(res.statusCode, 400);

  res = createMockRes();
  await habitsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_name: 'Drink Water', tracking_type: 'quantity', target_quantity: 20, unit: 'L' },
  }, res);
  assert.equal(res.statusCode, 201);

  // Generic target > MAX_GENERIC_QUANTITY rejected
  res = createMockRes();
  await habitsHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok' },
    body: { habit_name: 'Walk', tracking_type: 'quantity', target_quantity: inputLimits.MAX_GENERIC_QUANTITY + 1, unit: 'steps' },
  }, res);
  assert.equal(res.statusCode, 400);
});

test('F16: tracking POST rejects excessive water (>20 L) and generic quantity amounts and UI enforces limits', async (t) => {
  const inputLimits = await import('../src/lib/inputLimits.js').catch(() => null);
  assert.ok(inputLimits, 'src/lib/inputLimits.js must exist');

  const state = {
    habits: [
      { id: 'h-water', user_id: 'u1', habit_name: 'Water', tracking_type: 'quantity', target_quantity: 3, unit: 'liters', status: 'active' },
      { id: 'h-read', user_id: 'u1', habit_name: 'Read', tracking_type: 'quantity', target_quantity: 20, unit: 'pages', status: 'active' },
    ],
    habit_tracking: [
      { id: 'ht-1', user_id: 'u1', habit_id: 'h-water', completion_date: '2026-12-09', status: false, quantity_completed: 10 },
    ],
    reminder_events: [],
  };
  createDbMock(t, state);

  // Setting 25 L on water habit -> 400
  let res = createMockRes();
  await trackingHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
    body: { habit_id: 'h-water', completion_date: '2026-12-09', action: 'set', amount: 25 },
  }, res);
  assert.equal(res.statusCode, 400);

  // Adding 15 L on top of 10 L (= 25 L > 20 L) -> 400
  res = createMockRes();
  await trackingHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
    body: { habit_id: 'h-water', completion_date: '2026-12-09', amount: 15 },
  }, res);
  assert.equal(res.statusCode, 400);

  // Valid 2 L on top of 10 L -> 200
  res = createMockRes();
  await trackingHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
    body: { habit_id: 'h-water', completion_date: '2026-12-09', amount: 2 },
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.quantity_completed, 12);

  // Generic pages > MAX_GENERIC_QUANTITY -> 400
  res = createMockRes();
  await trackingHandler({
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
    body: { habit_id: 'h-read', completion_date: '2026-12-09', quantity_completed: inputLimits.MAX_GENERIC_QUANTITY + 50 },
  }, res);
  assert.equal(res.statusCode, 400);

  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Habits.jsx'), 'utf8');
  assert.ok(habitsSrc.includes('MAX_HABIT_NAME_LENGTH'), 'Habits.jsx must use MAX_HABIT_NAME_LENGTH');
  assert.ok(habitsSrc.includes('getMaxQuantityForUnit'), 'Habits.jsx must use getMaxQuantityForUnit');

  const qtSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'QuantityTracker.jsx'), 'utf8');
  assert.ok(qtSrc.includes('getMaxQuantityForUnit'), 'QuantityTracker.jsx must enforce getMaxQuantityForUnit');
});

