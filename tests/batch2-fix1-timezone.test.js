import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import trackingHandler from '../api/_routes/tracking.js';
import { getUserTimeZone, getDateInTimeZone } from '../api/_routes/date-utils.js';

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

test('FIX 1 client: AuthContext persists timezone to user_metadata once per session and ignores errors', async () => {
  const { syncSessionTimeZone } = await import('../src/lib/timezoneSync.js');
  const authSrc = fs.readFileSync(path.join(ROOT, 'src', 'contexts', 'AuthContext.jsx'), 'utf8');
  assert.ok(authSrc.includes('syncSessionTimeZone'), 'AuthContext.jsx must invoke syncSessionTimeZone');

  const dateUtilsSrc = fs.readFileSync(path.join(ROOT, 'api', '_routes', 'date-utils.js'), 'utf8');
  assert.match(dateUtilsSrc, /source of truth.*override/i, 'date-utils.js must document stored timezone as source of truth and header as override');

  const updateCalls = [];
  const fakeSupabase = {
    auth: {
      updateUser: async (payload) => {
        updateCalls.push(payload);
        return { data: { user: { id: 'u1', user_metadata: payload.data } }, error: null };
      },
    },
  };
  const syncedKeys = new Set();

  // First call with missing user_metadata.timezone persists detected timezone
  await syncSessionTimeZone({
    supabaseClient: fakeSupabase,
    user: { id: 'u1', user_metadata: {} },
    syncedKeys,
    detectTimeZone: () => 'Asia/Kolkata',
  });
  assert.deepEqual(updateCalls, [{ data: { timezone: 'Asia/Kolkata' } }]);

  // Second call in same session for same user+tz must not loop even if local metadata is stale
  await syncSessionTimeZone({
    supabaseClient: fakeSupabase,
    user: { id: 'u1', user_metadata: {} },
    syncedKeys,
    detectTimeZone: () => 'Asia/Kolkata',
  });
  assert.equal(updateCalls.length, 1, 'Guard must prevent repeated updateUser calls for same session user and timezone');

  // Matching user_metadata.timezone should skip updateUser altogether
  await syncSessionTimeZone({
    supabaseClient: fakeSupabase,
    user: { id: 'u2', user_metadata: { timezone: 'Asia/Kolkata' } },
    syncedKeys,
    detectTimeZone: () => 'Asia/Kolkata',
  });
  assert.equal(updateCalls.length, 1);

  // Errors from updateUser are ignored without throwing
  const failingSupabase = {
    auth: {
      updateUser: async () => {
        throw new Error('Network unavailable');
      },
    },
  };
  await assert.doesNotReject(() => syncSessionTimeZone({
    supabaseClient: failingSupabase,
    user: { id: 'u3', user_metadata: {} },
    syncedKeys,
    detectTimeZone: () => 'Asia/Kolkata',
  }));
});

test('FIX 1 server: timezone resolution, header override, UTC fallback, and tracking date guard at 00:05/00:30 IST', async (t) => {
  // 1. No x-timezone header + user_metadata.timezone 'Asia/Kolkata' at 2026-12-11T18:35:00Z (00:05 IST on 12 Dec)
  const tz1 = getUserTimeZone({ headers: {} }, { user_metadata: { timezone: 'Asia/Kolkata' } });
  assert.equal(tz1, 'Asia/Kolkata');
  assert.equal(getDateInTimeZone(new Date('2026-12-11T18:35:00.000Z'), tz1), '2026-12-12');

  // 2. Header 'America/New_York' wins over stored value
  const tz2 = getUserTimeZone(
    { headers: { 'x-timezone': 'America/New_York' } },
    { user_metadata: { timezone: 'Asia/Kolkata' } }
  );
  assert.equal(tz2, 'America/New_York');
  assert.equal(getDateInTimeZone(new Date('2026-12-11T18:35:00.000Z'), tz2), '2026-12-11');

  // 3. No header and no stored value falls back to UTC cleanly
  const tz3 = getUserTimeZone({ headers: {} }, { user_metadata: {} });
  assert.equal(tz3, 'UTC');
  const tz4 = getUserTimeZone(null, null);
  assert.equal(tz4, 'UTC');
  assert.equal(getDateInTimeZone(new Date('2026-12-11T18:35:00.000Z'), tz3), '2026-12-11');

  // 4. POST /api/tracking completion_date 2026-12-12 at 2026-12-11T19:00:00Z (00:30 IST on 12 Dec)
  let currentClaimsTz = 'Asia/Kolkata';
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: {
      claims: {
        sub: 'user-tz',
        email: 'tz@example.com',
        user_metadata: currentClaimsTz ? { timezone: currentClaimsTz } : {},
      },
    },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      maybeSingle: async () => {
        if (table === 'habits') {
          return {
            data: { id: 'h1', tracking_type: 'binary', target_quantity: 1, unit: '', status: 'active', archived_at: null },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      insert(row) {
        return {
          select() {
            return {
              single: async () => ({ data: { id: 'trk-1', ...row }, error: null }),
            };
          },
        };
      },
      update() {
        return chain;
      },
    };
    return chain;
  });

  await withMockedClock('2026-12-11T19:00:00.000Z', async () => {
    const resOk = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { habit_id: 'h1', completion_date: '2026-12-12', status: true },
    }, resOk);
    assert.equal(resOk.statusCode, 200, 'With stored Asia/Kolkata timezone at 00:30 IST, 2026-12-12 completion must succeed');

    // Without stored timezone (falls back to UTC = 2026-12-11), 2026-12-12 is rejected as future date
    currentClaimsTz = null;
    const resRejected = createMockRes();
    await trackingHandler({
      method: 'POST',
      headers: { authorization: 'Bearer tok' },
      body: { habit_id: 'h1', completion_date: '2026-12-12', status: true },
    }, resRejected);
    assert.equal(resRejected.statusCode, 400);
    assert.match(resRejected.body.error, /future date/i);
  });
});
