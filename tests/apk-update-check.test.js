import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APK_VERSION_URL,
  APK_DOWNLOAD_URL,
  APK_UPDATE_LAST_CHECK_KEY,
  APK_UPDATE_CHECK_INTERVAL_MS,
  compareApkVersion,
  checkForApkUpdate,
} from '../src/lib/apkUpdateCheck.js';
import { parseGradleVersionInfo, writeVersionJson } from '../scripts/write-version-json.js';

const ROOT = process.cwd();

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
  };
}

test('APK update comparison: higher remote versionCode shows update, equal or lower does not', () => {
  const higher = compareApkVersion('7', {
    versionCode: 8,
    versionName: '1.0.7',
    apkUrl: APK_DOWNLOAD_URL,
  });
  assert.equal(higher.updateAvailable, true);
  assert.equal(higher.remoteVersionCode, 8);
  assert.equal(higher.remoteVersionName, '1.0.7');
  assert.equal(higher.apkUrl, APK_DOWNLOAD_URL);

  const equal = compareApkVersion('8', {
    versionCode: 8,
    versionName: '1.0.7',
    apkUrl: APK_DOWNLOAD_URL,
  });
  assert.equal(equal.updateAvailable, false);

  const lower = compareApkVersion('9', {
    versionCode: 8,
    versionName: '1.0.7',
    apkUrl: APK_DOWNLOAD_URL,
  });
  assert.equal(lower.updateAvailable, false);
});

test('checkForApkUpdate fetches absolute URL with cache-bust query when native, respects 24h throttle, and fails silently', async () => {
  const storage = createMemoryStorage();
  const calls = [];
  const baseNow = 1_800_000_000_000;

  // Higher remote version returns card payload and stores 24h timestamp
  const found = await checkForApkUpdate({
    isNative: true,
    getAppInfo: async () => ({ build: '7', version: '1.0.6' }),
    fetchImpl: async (url) => {
      calls.push(url);
      return {
        ok: true,
        json: async () => ({
          versionCode: 8,
          versionName: '1.0.7',
          apkUrl: APK_DOWNLOAD_URL,
        }),
      };
    },
    storage,
    isOnline: true,
    now: baseNow,
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith(`${APK_VERSION_URL}?`), 'Must fetch absolute URL with cache-busting query');
  assert.equal(found?.updateAvailable, true);
  assert.equal(found?.remoteVersionName, '1.0.7');
  assert.equal(storage.getItem(APK_UPDATE_LAST_CHECK_KEY), String(baseNow));

  // Within 24 hours: throttled, no fetch call
  const throttled = await checkForApkUpdate({
    isNative: true,
    getAppInfo: async () => ({ build: '7' }),
    fetchImpl: async () => {
      throw new Error('Should not fetch within 24h window');
    },
    storage,
    isOnline: true,
    now: baseNow + APK_UPDATE_CHECK_INTERVAL_MS - 1000,
  });
  assert.equal(throttled, null);

  // Equal version after 24h: returns null
  const equalRes = await checkForApkUpdate({
    isNative: true,
    getAppInfo: async () => ({ build: '8', version: '1.0.7' }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ versionCode: 8, versionName: '1.0.7', apkUrl: APK_DOWNLOAD_URL }),
    }),
    storage,
    isOnline: true,
    now: baseNow + APK_UPDATE_CHECK_INTERVAL_MS + 1000,
  });
  assert.equal(equalRes, null);

  // Web build (isNative=false): never checks
  const webRes = await checkForApkUpdate({
    isNative: false,
    getAppInfo: async () => {
      throw new Error('Should not call App.getInfo on web');
    },
    fetchImpl: async () => {
      throw new Error('Should not fetch on web');
    },
    storage: createMemoryStorage(),
    isOnline: true,
    now: baseNow,
  });
  assert.equal(webRes, null);

  // Failed fetch or HTTP error: returns null silently
  const failedNet = await checkForApkUpdate({
    isNative: true,
    getAppInfo: async () => ({ build: '7' }),
    fetchImpl: async () => {
      throw new Error('Network error');
    },
    storage: createMemoryStorage(),
    isOnline: true,
    now: baseNow,
  });
  assert.equal(failedNet, null);

  const failedHttp = await checkForApkUpdate({
    isNative: true,
    getAppInfo: async () => ({ build: '7' }),
    fetchImpl: async () => ({ ok: false, status: 503 }),
    storage: createMemoryStorage(),
    isOnline: true,
    now: baseNow,
  });
  assert.equal(failedHttp, null);
});

test('write-version-json reads build.gradle and writes expected version.json payload, and wiring is intact', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habiz-ver-'));
  try {
    const outPath = path.join(tmpDir, 'version.json');
    const written = writeVersionJson({
      gradlePath: path.join(ROOT, 'android', 'app', 'build.gradle'),
      outPath,
    });
    const parsedFromGradle = parseGradleVersionInfo(
      fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle'), 'utf8')
    );
    assert.deepEqual(written, {
      versionCode: parsedFromGradle.versionCode,
      versionName: parsedFromGradle.versionName,
      apkUrl: APK_DOWNLOAD_URL,
    });
    const onDisk = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(onDisk, written);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.build.startsWith('node scripts/write-version-json.js && tsc -b'));

  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.match(gitignore, /^public\/version\.json$/m);

  const cardSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'ApkUpdateCard.jsx'), 'utf8');
  assert.match(cardSrc, /Capacitor\.isNativePlatform\(\)/);
  assert.match(cardSrc, /App\.getInfo\(\)/);
  assert.match(cardSrc, /Browser\.open/);
  assert.match(cardSrc, /Update available/);

  const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /<ApkUpdateCard\s*\/>/);
});
