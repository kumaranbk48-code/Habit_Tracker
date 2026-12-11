import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import supabase from '../api/_routes/db-client.js';
import { verifyUserToken } from '../api/_routes/auth-helper.js';
import habitsHandler from '../api/_routes/habits.js';

function base64UrlEncode(input) {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signEs256Jwt(privateKey, header, payload) {
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

function createMockRes() {
  return {
    statusCode: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
    end() { return this; },
  };
}

test('H3: verifyUserToken uses cached JWKS via getClaims (zero Auth network call after key cache) and rejects expired/tampered tokens with 401', async (t) => {
  const authHelperSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'api/_routes/auth-helper.js'),
    'utf8'
  );
  assert.ok(
    authHelperSrc.includes('getClaims'),
    'auth-helper.js must use supabase.auth.getClaims for local JWT verification'
  );

  // Generate an asymmetric ES256 JWK keypair just like Supabase signing keys
  const { publicKey, privateKey } = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const publicJwk = await crypto.webcrypto.subtle.exportKey('jwk', publicKey);
  const kid = 'h3-test-kid-1';
  publicJwk.kid = kid;
  publicJwk.use = 'sig';
  publicJwk.alg = 'ES256';

  const nowSec = Math.floor(Date.now() / 1000);
  const validToken = await signEs256Jwt(
    privateKey,
    { alg: 'ES256', typ: 'JWT', kid },
    {
      sub: 'user-h3-123',
      email: 'h3@example.com',
      role: 'authenticated',
      aud: 'authenticated',
      user_metadata: { timezone: 'Asia/Kolkata' },
      iat: nowSec - 10,
      exp: nowSec + 3600,
    }
  );
  const expiredToken = await signEs256Jwt(
    privateKey,
    { alg: 'ES256', typ: 'JWT', kid },
    {
      sub: 'user-h3-123',
      role: 'authenticated',
      iat: nowSec - 7200,
      exp: nowSec - 60,
    }
  );
  // Tamper payload claim while preserving original signature
  const parts = validToken.split('.');
  const tamperedPayload = base64UrlEncode(
    JSON.stringify({
      sub: 'admin-hijacked',
      role: 'authenticated',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    })
  );
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

  // Clear GoTrueClient cached JWKS so the first call fetches JWKS once
  supabase.auth.jwks = { keys: [] };
  supabase.auth.jwks_cached_at = null;
  t.after(() => {
    supabase.auth.jwks = { keys: [] };
    supabase.auth.jwks_cached_at = null;
  });

  let jwksFetches = 0;
  let getUserEndpointCalls = 0;
  let otherAuthCalls = 0;

  t.mock.method(globalThis, 'fetch', async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('/.well-known/jwks.json')) {
      jwksFetches += 1;
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.includes('/auth/v1/user')) {
      getUserEndpointCalls += 1;
      return new Response(JSON.stringify({ error: 'should not call /auth/v1/user' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    otherAuthCalls += 1;
    return new Response(JSON.stringify({}), { status: 200 });
  });

  t.mock.method(supabase, 'from', () => ({
    select() { return this; },
    eq() { return this; },
    is() { return this; },
    order() { return this; },
    range: async () => ({ data: [{ id: 'h1', habit_name: 'Walk' }], error: null, count: 1 }),
  }));

  // 1st valid request: fetches JWKS once and succeeds with 200
  const req1 = {
    method: 'GET',
    query: {},
    headers: { authorization: `Bearer ${validToken}` },
  };
  const res1 = createMockRes();
  await habitsHandler(req1, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.length, 1);
  assert.equal(jwksFetches, 1, 'First call fetches JWKS once');
  assert.equal(getUserEndpointCalls, 0, 'Must not call /auth/v1/user for asymmetric JWT');

  // 2nd valid request: zero network calls to Auth (JWKS cached locally)
  const req2 = {
    method: 'GET',
    query: {},
    headers: { authorization: `Bearer ${validToken}` },
  };
  const res2 = createMockRes();
  await habitsHandler(req2, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(jwksFetches, 1, 'Cached JWKS must avoid additional Auth network calls');
  assert.equal(getUserEndpointCalls, 0);
  assert.equal(otherAuthCalls, 0);

  // Expired token -> 401 and zero Auth network calls
  const expiredRes = createMockRes();
  await habitsHandler(
    { method: 'GET', query: {}, headers: { authorization: `Bearer ${expiredToken}` } },
    expiredRes
  );
  assert.equal(expiredRes.statusCode, 401);

  // Tampered token -> 401 and zero Auth network calls
  const tamperedRes = createMockRes();
  await habitsHandler(
    { method: 'GET', query: {}, headers: { authorization: `Bearer ${tamperedToken}` } },
    tamperedRes
  );
  assert.equal(tamperedRes.statusCode, 401);
  assert.equal(jwksFetches, 1);
  assert.equal(getUserEndpointCalls, 0);

  // Direct verifyUserToken preserves user_metadata and id from claims
  const verified = await verifyUserToken(validToken);
  assert.equal(verified.error, null);
  assert.equal(verified.user?.id, 'user-h3-123');
  assert.equal(verified.user?.user_metadata?.timezone, 'Asia/Kolkata');
});
