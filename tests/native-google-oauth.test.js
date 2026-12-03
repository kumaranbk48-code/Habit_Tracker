import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { signInWithGoogle, formatGoogleAuthError } from '../src/lib/googleAuth.js';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('formatGoogleAuthError: maps common OAuth and network failures to clear user-facing messages', () => {
  assert.match(formatGoogleAuthError(new Error('Failed to fetch')), /internet connection/i);
  assert.match(formatGoogleAuthError('access_denied', 'User+denied+access'), /cancelled/i);
  assert.match(formatGoogleAuthError('redirect_uri_mismatch'), /redirect configuration mismatch/i);
  assert.match(formatGoogleAuthError(new Error('Unsupported provider: provider is not enabled')), /not enabled/i);
  assert.match(formatGoogleAuthError(new Error('invalid_grant: both auth code and code verifier should be non-empty')), /expired/i);
  assert.match(formatGoogleAuthError(new Error('ActivityNotFoundException: No browser')), /no system browser/i);
  assert.match(formatGoogleAuthError('server_error', 'Temporary+failure'), /^Google sign-in failed: Temporary failure$/);
  assert.match(formatGoogleAuthError(), /^Google sign-in failed\./);
});

test('signInWithGoogle: native uses deep-link PKCE redirect and opens system browser; web keeps origin flow unchanged', async (t) => {
  await t.test('native platform calls signInWithOAuth(skipBrowserRedirect: true) and Browser.open(url)', async () => {
    const oauthCalls = [];
    const browserCalls = [];
    const result = await signInWithGoogle({
      capacitor: { isNativePlatform: () => true },
      auth: {
        signInWithOAuth: async (args) => {
          oauthCalls.push(args);
          return { data: { provider: 'google', url: 'https://accounts.google.com/o/oauth2/auth?code_challenge=xyz' }, error: null };
        },
      },
      browser: {
        open: async (opts) => {
          browserCalls.push(opts);
        },
      },
    });

    assert.equal(result.error, null);
    assert.equal(oauthCalls.length, 1);
    assert.deepEqual(oauthCalls[0], {
      provider: 'google',
      options: {
        redirectTo: 'com.habiz.app://auth/callback',
        skipBrowserRedirect: true,
        queryParams: {
          prompt: 'select_account',
        },
      },
    });
    assert.deepEqual(browserCalls, [{ url: 'https://accounts.google.com/o/oauth2/auth?code_challenge=xyz' }]);
  });

  await t.test('native platform returns formatted OAuth error without calling Browser.open', async () => {
    const oauthErr = new Error('Failed to fetch');
    let browserOpenCount = 0;
    const result = await signInWithGoogle({
      capacitor: { isNativePlatform: () => true },
      auth: {
        signInWithOAuth: async () => ({ data: null, error: oauthErr }),
      },
      browser: {
        open: async () => {
          browserOpenCount += 1;
        },
      },
    });

    assert.equal(result.data, null);
    assert.match(result.error.message, /internet connection/i);
    assert.equal(browserOpenCount, 0);
  });

  await t.test('native platform catches Browser.open failures and returns clear message', async () => {
    const result = await signInWithGoogle({
      capacitor: { isNativePlatform: () => true },
      auth: {
        signInWithOAuth: async () => ({ data: { provider: 'google', url: 'https://accounts.google.com/o/oauth2/auth' }, error: null }),
      },
      browser: {
        open: async () => {
          throw new Error('ActivityNotFoundException: Unable to open URL');
        },
      },
    });

    assert.equal(result.data, null);
    assert.match(result.error.message, /no system browser could be opened/i);
  });

  await t.test('native platform rejects cleanly if Supabase returns empty OAuth URL', async () => {
    let browserOpenCount = 0;
    const result = await signInWithGoogle({
      capacitor: { isNativePlatform: () => true },
      auth: {
        signInWithOAuth: async () => ({ data: { provider: 'google', url: '' }, error: null }),
      },
      browser: {
        open: async () => {
          browserOpenCount += 1;
        },
      },
    });

    assert.equal(result.data, null);
    assert.ok(result.error instanceof Error);
    assert.equal(browserOpenCount, 0);
  });

  await t.test('web platform redirects in-tab to window.location.origin and never opens Browser plugin', async () => {
    const prevWindow = globalThis.window;
    globalThis.window = { location: { origin: 'https://habiz.example' } };

    try {
      const oauthCalls = [];
      let browserOpenCount = 0;
      const result = await signInWithGoogle({
        capacitor: { isNativePlatform: () => false },
        auth: {
          signInWithOAuth: async (args) => {
            oauthCalls.push(args);
            return { data: { provider: 'google', url: 'https://accounts.google.com/web' }, error: null };
          },
        },
        browser: {
          open: async () => {
            browserOpenCount += 1;
          },
        },
      });

      assert.equal(result.error, null);
      assert.equal(oauthCalls.length, 1);
      assert.deepEqual(oauthCalls[0], {
        provider: 'google',
        options: {
          redirectTo: 'https://habiz.example',
          queryParams: {
            prompt: 'select_account',
          },
        },
      });
      assert.equal(browserOpenCount, 0);
    } finally {
      if (prevWindow === undefined) {
        delete globalThis.window;
      } else {
        globalThis.window = prevWindow;
      }
    }
  });
});

test('Native Google OAuth wiring & launch splash: PKCE client, error surfacing, intent filter, and blank splash icon', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.dependencies['@capacitor/app'] || '', /^\^8\./);
  assert.match(pkg.dependencies['@capacitor/browser'] || '', /^\^8\./);

  const supabaseSrc = read('src/lib/supabase.js');
  assert.match(supabaseSrc, /Capacitor\.isNativePlatform/);
  assert.match(supabaseSrc, /flowType:\s*['"]pkce['"]/);
  assert.match(supabaseSrc, /:\s*createClient\(supabaseUrl,\s*supabaseAnonKey\)/);

  const authCtxSrc = read('src/contexts/AuthContext.jsx');
  assert.match(authCtxSrc, /from\s+['"]@capacitor\/app['"]/);
  assert.match(authCtxSrc, /from\s+['"]@capacitor\/browser['"]/);
  assert.match(authCtxSrc, /com\.habiz\.app:\/\/auth\/callback/);
  assert.match(authCtxSrc, /App\.addListener\(\s*['"]appUrlOpen['"]/);
  assert.match(authCtxSrc, /App\.getLaunchUrl\(/);
  assert.match(authCtxSrc, /Browser\.close\(/);
  assert.match(authCtxSrc, /setOauthError/);
  assert.match(authCtxSrc, /clearOauthError/);
  assert.match(authCtxSrc, /supabase\.auth\.exchangeCodeForSession\(\s*code\s*\)/);
  assert.match(authCtxSrc, /appUrlListener\.remove\(/);
  assert.match(authCtxSrc, /-code-verifier/);

  const loginSrc = read('src/pages/Login.jsx');
  assert.match(loginSrc, /oauthError/);
  assert.match(loginSrc, /clearOauthError/);
  assert.match(loginSrc, /formatGoogleAuthError/);

  const manifest = read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.intent\.action\.MAIN/);
  assert.match(manifest, /android\.intent\.action\.VIEW/);
  assert.match(manifest, /android\.intent\.category\.DEFAULT/);
  assert.match(manifest, /android\.intent\.category\.BROWSABLE/);
  assert.match(manifest, /<data\s+android:scheme="com\.habiz\.app"\s+android:host="auth"\s*\/>/);

  const styles = read('android/app/src/main/res/values/styles.xml');
  assert.equal(styles.includes('@drawable/ic_stat_name'), false, 'Launch splash must not display broad ic_stat_name H icon');
  assert.equal(styles.includes('@drawable/splash'), false, 'Launch splash must use solid dark #080d12 background');
  assert.match(styles, /@drawable\/ic_splash_blank/);

  const blankSplash = read('android/app/src/main/res/drawable/ic_splash_blank.xml');
  assert.match(blankSplash, /<vector[\s\S]*android:viewportWidth="24"/);
});
