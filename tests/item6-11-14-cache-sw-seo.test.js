import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  saveCachedData,
  getCachedData,
  __resetOfflineDbForTests,
} from '../src/lib/offlineDb.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function installMockIndexedDb() {
  const cachedMap = new Map();
  const syncQueueMap = new Map([['existing-op-1', { id: 'existing-op-1', userId: 'user-a' }]]);

  const makeReq = (fn) => {
    const req = { result: undefined, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const makeStoreObj = (storeName, txCallbacks) => {
    if (storeName === 'sync_queue') {
      return {
        getAll: () => makeReq(() => Array.from(syncQueueMap.values())),
      };
    }
    return {
      put(rec) {
        cachedMap.set(rec.cacheKey, rec);
        queueMicrotask(() => txCallbacks.complete?.());
      },
      delete(key) {
        cachedMap.delete(key);
      },
      get(key) {
        return makeReq(() => cachedMap.get(key) || null);
      },
      index(idxName) {
        assert.equal(idxName, 'userId');
        return {
          getAll(userId) {
            return makeReq(() =>
              Array.from(cachedMap.values()).filter((entry) => entry.userId === userId)
            );
          },
        };
      },
    };
  };

  const db = {
    transaction(storeName) {
      const tx = { oncomplete: null, onerror: null };
      tx.objectStore = () => makeStoreObj(storeName, { complete: () => tx.oncomplete?.() });
      return tx;
    },
  };

  const mockIdb = {
    open() {
      const req = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  globalThis.window = { indexedDB: mockIdb };
  globalThis.indexedDB = mockIdb;

  return { cachedMap, syncQueueMap };
}

test('Item 6: offline cache refuses unverified fallback overwrites, enforces 14-day TTL and 80-entry cap, and preserves sync_queue', async (t) => {
  const prevWindow = globalThis.window;
  const prevIndexedDb = globalThis.indexedDB;
  __resetOfflineDbForTests();
  const { cachedMap, syncQueueMap } = installMockIndexedDb();
  t.after(() => {
    __resetOfflineDbForTests();
    globalThis.window = prevWindow;
    if (prevIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = prevIndexedDb;
  });

  const savedGood = await saveCachedData('user-a', 'dashboard', { stats: { total: 4 } });
  assert.equal(savedGood, true);

  // Unverified error substitute must never overwrite known-good cache
  const savedUnverified = await saveCachedData('user-a', 'dashboard', { stats: { total: 0 } }, '', {
    verified: false,
  });
  assert.equal(savedUnverified, false);
  const loaded = await getCachedData('user-a', 'dashboard');
  assert.deepEqual(loaded, { stats: { total: 4 } });

  // Tenant isolation on cache reads
  assert.equal(await getCachedData('user-b', 'dashboard'), null);

  // Expired > 14 days entry returns null and gets cleaned up
  cachedMap.set('user-a:expired_item', {
    cacheKey: 'user-a:expired_item',
    userId: 'user-a',
    dataType: 'expired_item',
    data: { old: true },
    cachedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(),
    schemaVersion: 1,
  });
  assert.equal(await getCachedData('user-a', 'expired_item'), null);
  assert.equal(cachedMap.has('user-a:expired_item'), false);

  // Bounded cache growth <= 80 entries per user without affecting sync_queue
  for (let i = 0; i < 85; i += 1) {
    await saveCachedData('user-a', 'report', { idx: i }, `range-${i}`);
  }
  const userEntries = Array.from(cachedMap.values()).filter((e) => e.userId === 'user-a');
  assert.ok(userEntries.length <= 80, `Expected <= 80 user cache entries, got ${userEntries.length}`);
  assert.equal(syncQueueMap.size, 1, 'sync_queue must never be modified or pruned by cache pruning');
});

test('Item 6: UI pages distinguish error/partial states instead of turning failures into zero/404 metrics', () => {
  const reports = fs.readFileSync(path.join(ROOT, 'src/pages/Reports.jsx'), 'utf8');
  const dashboard = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  const learning = fs.readFileSync(path.join(ROOT, 'src/pages/LearningJourneyDetail.jsx'), 'utf8');
  const goals = fs.readFileSync(path.join(ROOT, 'src/pages/Goals.jsx'), 'utf8');
  const reminders = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  const calendar = fs.readFileSync(path.join(ROOT, 'src/pages/CalendarPage.jsx'), 'utf8');

  assert.match(reports, /loading \|\| \(!data && !fetchError\) \? \([\s\S]*\) : !data \? null :/);
  assert.match(dashboard, /heatmapUnavailable/);
  assert.match(dashboard, /degradedSections/);
  assert.match(learning, /isNotFound/);
  assert.match(learning, /Unable to Load Learning Journey/);
  assert.match(goals, /partialError/);
  assert.match(reminders, /partialError/);
  assert.match(calendar, /secondaryWarning/);
});

test('Item 11 & 14: SW, CSP, offline copy, canonicals, sitemap, robots, and Vercel routing config are aligned', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /const SW_VERSION = 'habittracker-pwa-v3'/);
  assert.match(sw, /'\/offline\.js'/);
  assert.match(sw, /response\.status >= 500/);

  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(indexHtml, /<html[^>]*class="dark"/);
  assert.doesNotMatch(indexHtml, /<script(?![^>]*src=)/i, 'index.html must not contain inline scripts');
  assert.match(indexHtml, /rel="canonical"/);
  assert.match(indexHtml, /https:\/\/habit-tracker-phi-six-20\.vercel\.app\/habiz-logo-tile\.png/);

  const offlineHtml = fs.readFileSync(path.join(ROOT, 'public/offline.html'), 'utf8');
  assert.doesNotMatch(offlineHtml, /<script(?![^>]*src=)/i, 'offline.html must not contain inline scripts');
  assert.doesNotMatch(offlineHtml, /\sonclick=/i, 'offline.html must not use inline event handlers');
  assert.match(offlineHtml, /<script src="\/offline\.js"><\/script>/);
  assert.match(offlineHtml, /HabiZ Android app/i);
  assert.match(offlineHtml, /Offline Mode/);

  const offlineJs = fs.readFileSync(path.join(ROOT, 'public/offline.js'), 'utf8');
  assert.match(offlineJs, /\/api\/health\?lite=1/);

  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const globalHeaders = vercel.headers.find((h) => h.source === '/(.*)')?.headers || [];
  const csp = globalHeaders.find((h) => h.key === 'Content-Security-Policy')?.value || '';
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/, 'CSP script-src must forbid unsafe-inline');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /form-action 'self' https:\/\/accounts\.google\.com/);

  const assetHeaders = vercel.headers.find((h) => h.source === '/assets/(.*)')?.headers || [];
  assert.match(assetHeaders.find((h) => h.key === 'Cache-Control')?.value || '', /immutable/);

  const spaRewrite = vercel.rewrites.find((r) => r.destination === '/index.html');
  assert.ok(spaRewrite, 'SPA rewrite must exist');
  const spaPattern = new RegExp(`^${spaRewrite.source}$`);
  assert.equal(spaPattern.test('/'), true);
  assert.equal(spaPattern.test('/habits'), true);
  assert.equal(spaPattern.test('/learning/journey/123'), true);
  assert.equal(spaPattern.test('/privacy'), true);
  assert.equal(spaPattern.test('/unknown-page-404'), false, 'Unknown paths must not rewrite to 200 index.html');
  assert.equal(spaPattern.test('/assets/missing.js'), false, 'Missing assets must not rewrite to 200 index.html');

  const robots = fs.readFileSync(path.join(ROOT, 'public/robots.txt'), 'utf8');
  assert.match(robots, /Sitemap:\s*https:\/\/habit-tracker-phi-six-20\.vercel\.app\/sitemap\.xml/);

  const sitemap = fs.readFileSync(path.join(ROOT, 'public/sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/habit-tracker-phi-six-20\.vercel\.app\/privacy<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/habit-tracker-phi-six-20\.vercel\.app\/terms<\/loc>/);

  const notFoundHtml = fs.readFileSync(path.join(ROOT, 'public/404.html'), 'utf8');
  assert.match(notFoundHtml, /404/);
  assert.match(notFoundHtml, /Page Not Found/);

  const appTsx = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');
  assert.match(appTsx, /RouteMetaManager/);
  assert.match(appTsx, /document\.title = title/);

  const loginJsx = fs.readFileSync(path.join(ROOT, 'src/pages/Login.jsx'), 'utf8');
  const privacyJsx = fs.readFileSync(path.join(ROOT, 'src/pages/PrivacyPolicy.jsx'), 'utf8');
  const termsJsx = fs.readFileSync(path.join(ROOT, 'src/pages/TermsOfService.jsx'), 'utf8');
  assert.match(loginJsx, /PublicOfflineBanner/);
  assert.match(privacyJsx, /PublicOfflineBanner/);
  assert.match(termsJsx, /PublicOfflineBanner/);
});

test('Item 14: server.js returns real HTTP 404 on unknown GET routes instead of 200 SPA shell', async (t) => {
  const port = 3498;
  const proc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    proc.kill();
  });

  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 8000;
    const poll = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/health?lite=1`, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() > deadline) reject(new Error('server.js startup timeout'));
        else setTimeout(poll, 100);
      });
    };
    poll();
  });

  const unknownGet = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/this-route-does-not-exist`, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });

  assert.equal(unknownGet.status, 404);
  assert.match(unknownGet.body, /404|Page Not Found/i);
});
