import test from 'node:test';
import assert from 'node:assert/strict';
import supabase from '../api/_routes/db-client.js';
import gatewayHandler from '../api/index.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    headersSent: false,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; },
  };
}

test('H4: API gateway allows >=300 requests/min (100 page-like bursts do not 429) while capping /api/account at 30/min', async (t) => {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: 'u-h4', user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: 'u-h4', last_sign_in_at: new Date().toISOString() } },
    error: null,
  }));
  t.mock.method(supabase, 'from', () => ({
    select() { return this; },
    eq() { return this; },
    is() { return this; },
    order() { return this; },
    maybeSingle: async () => ({ data: null, error: null }),
    range: async () => ({ data: [], error: null, count: 0 }),
  }));

  // 1. Standard routes: simulate 100 page-like bursts of 2 requests = 200 requests (must NEVER 429)
  // Using 250 requests from one client IP cleanly exceeds the old 120/min cap while staying under 300/min.
  const stdIp = '198.51.100.44';
  for (let i = 0; i < 250; i++) {
    const res = createMockRes();
    await gatewayHandler(
      {
        url: i % 2 === 0 ? '/api/habits' : '/api/goals',
        method: 'GET',
        headers: {
          'x-real-ip': stdIp,
          authorization: 'Bearer tok-h4',
        },
      },
      res
    );
    assert.notEqual(res.statusCode, 429, `Standard route unexpectedly returned 429 on request #${i + 1}`);
  }

  // Up to 300th request succeeds; 301st triggers 429
  for (let i = 250; i < 300; i++) {
    const res = createMockRes();
    await gatewayHandler(
      {
        url: '/api/habits',
        method: 'GET',
        headers: { 'x-real-ip': stdIp, authorization: 'Bearer tok-h4' },
      },
      res
    );
    assert.notEqual(res.statusCode, 429, `Standard route unexpectedly returned 429 at #${i + 1} (<= 300)`);
  }

  const overLimitRes = createMockRes();
  await gatewayHandler(
    {
      url: '/api/habits',
      method: 'GET',
      headers: { 'x-real-ip': stdIp, authorization: 'Bearer tok-h4' },
    },
    overLimitRes
  );
  assert.equal(overLimitRes.statusCode, 429, '301st request in 1 minute must still rate limit with 429');

  // 2. Sensitive /api/account route must remain strictly capped at 30 requests/min
  const acctIp = '198.51.100.45';
  for (let i = 0; i < 30; i++) {
    const res = createMockRes();
    await gatewayHandler(
      {
        url: '/api/account',
        method: 'GET',
        headers: { 'x-real-ip': acctIp }, // 401 still counts toward limiter
      },
      res
    );
    assert.notEqual(res.statusCode, 429, `/api/account should allow up to 30 req/min (failed at #${i + 1})`);
  }

  const acct31 = createMockRes();
  await gatewayHandler(
    {
      url: '/api/account',
      method: 'GET',
      headers: { 'x-real-ip': acctIp },
    },
    acct31
  );
  assert.equal(acct31.statusCode, 429, '/api/account 31st request in 1 minute must return 429');
});
