import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import seasonsHandler, { resolveSeasonReviewWindow } from '../api/_routes/seasons.js';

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

function createSeasonsMock(t, state, options = {}) {
  const { userId = 'u1', missingCols = new Set() } = options;
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = [];
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const matchRows = () =>
      (state[table] || []).filter((r) =>
        filters.every(([k, op, v]) => {
          if (op === 'eq') return r[k] === v;
          if (op === 'in') return v.includes(r[k]);
          if (op === 'gte') return String(r[k]) >= String(v);
          if (op === 'lte') return String(r[k]) <= String(v);
          return true;
        })
      );

    const exec = async () => {
      if (updatePayload && table === 'seasons') {
        for (const col of missingCols) {
          if (col in updatePayload) {
            return {
              data: null,
              error: {
                code: 'PGRST204',
                message: `Could not find the '${col}' column of 'seasons' in the schema cache`,
              },
            };
          }
        }
        const matched = matchRows();
        matched.forEach((r) => {
          Object.assign(r, updatePayload);
          state.writesLog.push({ table, id: r.id, payload: { ...updatePayload } });
        });
        return {
          data: wantSingle || wantMaybeSingle ? (matched[0] ? { ...matched[0] } : null) : matched,
          error: null,
        };
      }

      if (updatePayload) {
        const matched = matchRows();
        matched.forEach((r) => {
          Object.assign(r, updatePayload);
          state.writesLog.push({ table, id: r.id, payload: { ...updatePayload } });
        });
        return { data: matched, error: null };
      }

      const matched = matchRows();
      if (table === 'season_habits') {
        const hydrated = matched.map((row) => ({
          ...row,
          habits: (state.habits || []).find((h) => h.id === row.habit_id) || null,
        }));
        return { data: hydrated, error: null };
      }
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null };
      }
      return { data: matched, error: null };
    };

    const chain = {
      select() { return chain; },
      update(p) { updatePayload = p; return chain; },
      eq(k, v) { filters.push([k, 'eq', v]); return chain; },
      in(k, v) { filters.push([k, 'in', v]); return chain; },
      gte(k, v) { filters.push([k, 'gte', v]); return chain; },
      lte(k, v) { filters.push([k, 'lte', v]); return chain; },
      order() { return chain; },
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

test('Fix 3: Legacy ended Nov 13 -> Jan 11 season shows 60 days planned and Actual end unknown (never 3/31 or 7% or updated_at)', async (t) => {
  const state = {
    seasons: [
      {
        id: 's-legacy',
        user_id: 'u1',
        name: 'Winter Legacy',
        start_date: '2026-11-13',
        end_date: '2027-01-11',
        status: 'ended',
        ended_at: null,
        actual_end_date: null,
        updated_at: '2026-12-10T10:00:00Z',
      },
    ],
    habits: [
      { id: 'h1', user_id: 'u1', habit_name: 'Deep Work', target_frequency: 'Daily', status: 'active', created_at: '2026-11-01T00:00:00Z' },
    ],
    season_habits: [
      { id: 'sh1', user_id: 'u1', season_id: 's-legacy', habit_id: 'h1' },
    ],
    habit_tracking: [
      { id: 't1', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-13', status: true },
      { id: 't2', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-14', status: true },
      { id: 't3', user_id: 'u1', habit_id: 'h1', completion_date: '2026-11-15', status: true },
    ],
    writesLog: [],
  };
  createSeasonsMock(t, state);

  await withMockedClock('2026-12-13T12:00:00Z', async () => {
    const revRes = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's-legacy' },
    }, revRes);
    assert.equal(revRes.statusCode, 200);
    assert.equal(revRes.body.totalDurationDays, 60, 'Planned duration remains 60');
    assert.equal(revRes.body.isActualEndUnknown, true);
    assert.equal(revRes.body.actualEndDate, null);
    assert.equal(revRes.body.effectiveEndDate, null);
    assert.equal(revRes.body.daysElapsed, null, 'Must not fabricate 31 elapsed days on Dec 13');
    assert.equal(revRes.body.daysCompleted, null, 'Must not fabricate 3 completed days on Dec 13');
    assert.equal(revRes.body.overallRate, null, 'Must not fabricate 7%');
    assert.equal(revRes.body.bestStreak, null);
    assert.equal(revRes.body.habitStats[0].completions, null);
    assert.equal(revRes.body.habitStats[0].expectedDays, null);
    assert.equal(revRes.body.habitStats[0].rate, null);

    // Repeating manual end on already-ended legacy row MUST NOT invent an end date!
    const repeatEnd = createMockRes();
    await seasonsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { action: 'end_season', id: 's-legacy' },
    }, repeatEnd);
    assert.equal(repeatEnd.statusCode, 200);
    assert.equal(state.seasons[0].ended_at, null);
    assert.equal(state.seasons[0].actual_end_date, null);
    assert.equal(state.writesLog.length, 0);
  });

  // Even AFTER planned end date passes, an already-ended legacy row without recorded cutoff stays Actual end unknown!
  const afterPlanned = resolveSeasonReviewWindow(state.seasons[0], '2027-02-01', 'UTC');
  assert.equal(afterPlanned.isActualEndUnknown, true);
  assert.equal(afterPlanned.actualEndDate, null);
  assert.equal(afterPlanned.effectiveEndDate, null);
});

test('Fix 3: With both columns Dec 13 manual end of Dec 13->Jan 11 shows 30 days planned, 1 day elapsed on Dec 13 & Dec 14; missing either column returns 503 leaving season & habits untouched', async (t) => {
  // 1. Missing only actual_end_date -> 503, season stays active, paused habit & reminders untouched
  for (const missingCol of ['ended_at', 'actual_end_date']) {
    const statePre = {
      seasons: [
        { id: 's-1', user_id: 'u1', name: 'Dec 30', start_date: '2026-12-13', end_date: '2027-01-11', status: 'active' },
      ],
      habits: [
        { id: 'h-paused', user_id: 'u1', habit_name: 'Paused', status: 'paused', season_id: 's-1' },
      ],
      season_habits: [],
      habit_tracking: [],
      writesLog: [],
    };
    createSeasonsMock(t, statePre, { missingCols: new Set([missingCol]) });
    await withMockedClock('2026-12-13T10:00:00Z', async () => {
      const res = createMockRes();
      await seasonsHandler({
        method: 'PUT',
        headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
        body: { action: 'end_season', id: 's-1' },
      }, res);
      assert.equal(res.statusCode, 503, `Missing ${missingCol} must return 503`);
      assert.match(res.body.error, /seasons_ended_at\.sql/);
      assert.equal(statePre.seasons[0].status, 'active');
      assert.equal(statePre.habits[0].status, 'paused', 'Paused habits must remain untouched on 503');
      assert.equal(statePre.writesLog.length, 0);
    });
  }

  // 2. Both columns present: manual end on Dec 13 of Dec 13 -> Jan 11 season -> 30 planned, 1 elapsed, frozen on Dec 14!
  const stateMigrated = {
    seasons: [
      { id: 's-dec13', user_id: 'u1', name: 'Dec 30', start_date: '2026-12-13', end_date: '2027-01-11', status: 'active', ended_at: null, actual_end_date: null },
    ],
    habits: [
      { id: 'h1', user_id: 'u1', habit_name: 'Focus', target_frequency: 'Daily', status: 'active', created_at: '2026-12-01T00:00:00Z' },
    ],
    season_habits: [
      { id: 'sh1', user_id: 'u1', season_id: 's-dec13', habit_id: 'h1' },
    ],
    habit_tracking: [
      { id: 't13', user_id: 'u1', habit_id: 'h1', completion_date: '2026-12-13', status: true },
    ],
    writesLog: [],
  };
  createSeasonsMock(t, stateMigrated);

  await withMockedClock('2026-12-13T18:00:00Z', async () => {
    const endRes = createMockRes();
    await seasonsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { action: 'end_season', id: 's-dec13' },
    }, endRes);
    assert.equal(endRes.statusCode, 200);
    assert.equal(stateMigrated.seasons[0].actual_end_date, '2026-12-13');
    assert.equal(stateMigrated.seasons[0].ended_at, '2026-12-13T18:00:00.000Z');
  });

  // Review on Dec 14 keeps 30 planned, 1 elapsed, cutoff 2026-12-13!
  // Also repeating end_season on Dec 14 must NOT overwrite Dec 13 cutoff!
  await withMockedClock('2026-12-14T18:00:00Z', async () => {
    const rev14 = createMockRes();
    await seasonsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { action: 'review', id: 's-dec13' },
    }, rev14);
    assert.equal(rev14.statusCode, 200);
    assert.equal(rev14.body.totalDurationDays, 30);
    assert.equal(rev14.body.daysElapsed, 1);
    assert.equal(rev14.body.actualEndDate, '2026-12-13');
    assert.equal(rev14.body.isActualEndUnknown, false);

    const repeatEnd14 = createMockRes();
    await seasonsHandler({
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      body: { action: 'end_season', id: 's-dec13' },
    }, repeatEnd14);
    assert.equal(repeatEnd14.statusCode, 200);
    assert.equal(stateMigrated.seasons[0].actual_end_date, '2026-12-13', 'Recorded cutoff must never be overwritten');
    assert.equal(stateMigrated.seasons[0].ended_at, '2026-12-13T18:00:00.000Z');
  });

  // 3. UI modal renders Actual end unknown & suppresses measured numbers cleanly
  const modalSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'SeasonReviewModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('Actual end unknown'));
  assert.ok(modalSrc.includes('isActualEndUnknown'));
});
