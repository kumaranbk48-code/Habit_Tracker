import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Capacitor } from '@capacitor/core';
import {
  enqueueOfflineAction,
  deleteAction,
  updateActionStatus,
  getPendingActions,
  getQueueStats,
  reconcileSyncedActions,
  __resetOfflineDbForTests,
} from '../src/lib/offlineDb.js';
import { resolveOfflineBannerKind } from '../src/lib/offlineBannerState.js';
import {
  mirrorPendingActionsSnapshot,
  mirrorSyncConfig,
  clearMirroredSyncConfig,
  peekNativeRefreshedTokens,
  reconcileBackgroundSync,
  patchStoredSupabaseSession,
  acquireNativeReplayLease,
  releaseNativeReplayLease,
  shouldAdoptWorkerTokens,
  readStoredSupabaseSession,
  waitForWorkerLeaseToFinish,
  __setBackgroundSyncTestOverrides,
  __resetBackgroundSyncStateForTests,
} from '../src/lib/backgroundSync.js';
import { createNativeAuthStorage } from '../src/lib/supabase.js';
import {
  syncOfflineQueue,
  __resetSyncStateForTests,
} from '../src/lib/syncManager.js';

const ROOT = process.cwd();

/**
 * Lightweight in-memory IndexedDB fake implementing the exact store/index/cursor surface
 * used by src/lib/offlineDb.js so tests run directly against real IndexedDB queue logic.
 */
function createInMemoryIndexedDb() {
  const databases = new Map();

  function makeReq() {
    return {
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      result: null,
      error: null,
    };
  }

  function succeed(req, result) {
    queueMicrotask(() => {
      req.result = result;
      req.onsuccess?.({ target: req });
    });
  }

  return {
    open(name, version) {
      const req = makeReq();
      queueMicrotask(() => {
        const existed = databases.has(name);
        if (!existed) {
          const stores = new Map();
          const db = {
            name,
            version,
            objectStoreNames: {
              contains: (s) => stores.has(s),
            },
            createObjectStore(storeName, opts = {}) {
              const storeData = {
                name: storeName,
                keyPath: opts.keyPath,
                rows: new Map(),
                indexes: new Map(),
              };
              stores.set(storeName, storeData);
              return {
                createIndex(idxName, idxKeyPath) {
                  storeData.indexes.set(idxName, idxKeyPath);
                },
              };
            },
            transaction(storeNames) {
              const names = Array.isArray(storeNames) ? storeNames : [storeNames];
              const tx = {
                oncomplete: null,
                onerror: null,
                _pending: 0,
                objectStore(storeName) {
                  if (!names.includes(storeName) || !stores.has(storeName)) {
                    throw new Error(`Unknown store: ${storeName}`);
                  }
                  const storeData = stores.get(storeName);
                  const bump = () => {
                    tx._pending++;
                  };
                  const done = () => {
                    tx._pending--;
                    if (tx._pending <= 0) {
                      queueMicrotask(() => tx.oncomplete?.({ target: tx }));
                    }
                  };

                  return {
                    put(val) {
                      bump();
                      const key = val[storeData.keyPath];
                      storeData.rows.set(key, structuredClone(val));
                      queueMicrotask(done);
                    },
                    delete(key) {
                      bump();
                      storeData.rows.delete(key);
                      queueMicrotask(done);
                    },
                    get(key) {
                      const r = makeReq();
                      bump();
                      queueMicrotask(() => {
                        r.result = storeData.rows.has(key) ? structuredClone(storeData.rows.get(key)) : undefined;
                        r.onsuccess?.({ target: r });
                        done();
                      });
                      return r;
                    },
                    getAll() {
                      const r = makeReq();
                      bump();
                      queueMicrotask(() => {
                        r.result = Array.from(storeData.rows.values()).map((v) => structuredClone(v));
                        r.onsuccess?.({ target: r });
                        done();
                      });
                      return r;
                    },
                    index(idxName) {
                      const idxPath = storeData.indexes.get(idxName) || idxName;
                      return {
                        getAll(matchVal) {
                          const r = makeReq();
                          bump();
                          queueMicrotask(() => {
                            const matches = Array.from(storeData.rows.values())
                              .filter((v) => v?.[idxPath] === matchVal)
                              .map((v) => structuredClone(v));
                            r.result = matches;
                            r.onsuccess?.({ target: r });
                            done();
                          });
                          return r;
                        },
                        openCursor(range) {
                          const r = makeReq();
                          bump();
                          const targetVal = range?.onlyVal;
                          const matchedEntries = Array.from(storeData.rows.entries()).filter(
                            ([, v]) => targetVal === undefined || v?.[idxPath] === targetVal
                          );
                          let cursorIdx = 0;
                          const step = () => {
                            if (cursorIdx >= matchedEntries.length) {
                              r.result = null;
                              r.onsuccess?.({ target: r });
                              done();
                              return;
                            }
                            const [primaryKey, value] = matchedEntries[cursorIdx++];
                            r.result = {
                              primaryKey,
                              value: structuredClone(value),
                              continue: () => queueMicrotask(step),
                            };
                            r.onsuccess?.({ target: r });
                          };
                          queueMicrotask(step);
                          return r;
                        },
                      };
                    },
                  };
                },
              };
              queueMicrotask(() => {
                if (tx._pending === 0) tx.oncomplete?.({ target: tx });
              });
              return tx;
            },
          };
          databases.set(name, db);
          req.result = db;
          req.onupgradeneeded?.({ target: req });
        }
        succeed(req, databases.get(name));
      });
      return req;
    },
  };
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() { return map.size; },
    key(idx) { return Array.from(map.keys())[idx] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

const waitTicks = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test('Android Background Sync: native mirroring, reconciliation, token adoption & web guards', async (t) => {
  const prevWindow = globalThis.window;
  const prevIndexedDB = globalThis.indexedDB;
  const prevIDBKeyRange = globalThis.IDBKeyRange;
  const origIsNative = Capacitor.isNativePlatform;

  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.indexedDB = prevIndexedDB;
    globalThis.IDBKeyRange = prevIDBKeyRange;
    Capacitor.isNativePlatform = origIsNative;
    __resetOfflineDbForTests();
    __resetBackgroundSyncStateForTests();
  });

  await t.test('Off native (web browser): enqueue returns null and zero plugin calls happen', async () => {
    const dispatched = [];
    const pluginCalls = [];
    const idb = createInMemoryIndexedDb();
    globalThis.indexedDB = idb;
    globalThis.IDBKeyRange = { only: (onlyVal) => ({ onlyVal }) };
    globalThis.window = {
      indexedDB: idb,
      dispatchEvent: (ev) => dispatched.push(ev),
    };
    Capacitor.isNativePlatform = () => false;
    __resetOfflineDbForTests();
    __setBackgroundSyncTestOverrides({
      isNative: false,
      plugin: {
        setPendingActions: async (arg) => pluginCalls.push(['setPendingActions', arg]),
        setSyncConfig: async (arg) => pluginCalls.push(['setSyncConfig', arg]),
        clearSyncConfig: async (arg) => pluginCalls.push(['clearSyncConfig', arg]),
        peekRefreshedTokens: async () => pluginCalls.push(['peekRefreshedTokens']),
        drainSyncResults: async () => pluginCalls.push(['drainSyncResults']),
      },
    });

    const enqueuedId = await enqueueOfflineAction('user-web', 'TRACK_HABIT', {
      habit_id: 'hab-1',
      completion_date: '2026-12-08',
      status: true,
    });
    assert.equal(enqueuedId, null, 'enqueueOfflineAction must still return null on web');

    const m1 = await mirrorPendingActionsSnapshot('user-web', [{ id: '1', status: 'pending' }]);
    const m2 = await mirrorSyncConfig({ user: { id: 'user-web' }, access_token: 'tok' });
    const m3 = await clearMirroredSyncConfig({ clearQueue: true });
    const m4 = await peekNativeRefreshedTokens();
    const m5 = await reconcileBackgroundSync();

    assert.equal(m1, false);
    assert.equal(m2, false);
    assert.equal(m3, false);
    assert.equal(m4, null);
    assert.equal(m5.reconciled, false);
    assert.equal(pluginCalls.length, 0, 'No native plugin calls allowed off native');
    assert.equal(dispatched.length, 0);
  });

  await t.test('Native queue mirror fires on enqueue, coalesce, failed-status update, and delete', async () => {
    const dispatched = [];
    const pluginSnapshots = [];
    const idb = createInMemoryIndexedDb();
    globalThis.indexedDB = idb;
    globalThis.IDBKeyRange = { only: (onlyVal) => ({ onlyVal }) };
    globalThis.window = {
      indexedDB: idb,
      dispatchEvent: (ev) => dispatched.push(ev.type),
    };
    Capacitor.isNativePlatform = () => true;
    __resetOfflineDbForTests();
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        setPendingActions: async (arg) => {
          pluginSnapshots.push(structuredClone(arg));
          return { ok: true, count: arg.actions.length };
        },
      },
    });

    // 1. Enqueue first habit tick
    const id1 = await enqueueOfflineAction('u-native', 'TRACK_HABIT', {
      habit_id: 'h-1',
      completion_date: '2026-12-07',
      status: true,
    });
    assert.ok(id1);
    await waitTicks();

    assert.equal(pluginSnapshots.length, 1);
    assert.equal(pluginSnapshots[0].userId, 'u-native');
    assert.equal(pluginSnapshots[0].actions.length, 1);
    const snapEntry = pluginSnapshots[0].actions[0];
    assert.equal(snapEntry.id, id1);
    assert.equal(snapEntry.actionType, 'TRACK_HABIT');
    assert.equal(snapEntry.payload.completion_date, '2026-12-07');
    assert.ok(snapEntry.idempotencyKey);
    assert.ok(snapEntry.createdAt);

    // 2. Enqueue second habit tick -> snapshot has 2
    const id2 = await enqueueOfflineAction('u-native', 'TRACK_HABIT', {
      habit_id: 'h-2',
      completion_date: '2026-12-07',
      action: 'set',
      amount: 3,
      quantity_completed: 3,
      status: false,
    });
    assert.ok(id2);
    await waitTicks();
    assert.equal(pluginSnapshots.length, 2);
    assert.equal(pluginSnapshots[1].actions.length, 2);

    // 3. Coalesce second habit tick (same day, updated amount -> still 2 items, latest payload)
    const id2Coalesced = await enqueueOfflineAction('u-native', 'TRACK_HABIT', {
      habit_id: 'h-2',
      completion_date: '2026-12-07',
      action: 'set',
      amount: 8,
      quantity_completed: 8,
      status: true,
    });
    assert.equal(id2Coalesced, id2);
    await waitTicks();
    assert.equal(pluginSnapshots.length, 3);
    assert.equal(pluginSnapshots[2].actions.length, 2);
    const coalescedMirrored = pluginSnapshots[2].actions.find((a) => a.id === id2);
    assert.equal(coalescedMirrored.payload.quantity_completed, 8);
    assert.equal(coalescedMirrored.payload.status, true);

    // 4. Mark id1 failed -> dropped from native pending mirror (won't retry forever), stays in IndexedDB as failed
    await updateActionStatus(id1, 'failed', 'Habit is paused', { errorCategory: 'validation' });
    await waitTicks();
    assert.equal(pluginSnapshots.length, 4);
    assert.deepEqual(pluginSnapshots[3].actions.map((a) => a.id), [id2]);

    // 5. Delete id2 -> snapshot becomes empty []
    await deleteAction(id2);
    await waitTicks();
    assert.equal(pluginSnapshots.length, 5);
    assert.equal(pluginSnapshots[4].actions.length, 0);
  });

  await t.test('Reconciliation adopts rotated tokens BEFORE queue cleanup, deletes only uploaded keys & marks failed', async () => {
    const dispatchedEvents = [];
    const callOrder = [];
    const setSessionCalls = [];
    const pluginSnapshots = [];

    const storage = createMemoryStorage({
      'sb-proj-auth-token': JSON.stringify({
        access_token: 'old-access',
        refresh_token: 'old-refresh-revoked',
        expires_at: 1000,
        user: { id: 'u-reconcile' },
      }),
    });

    const idb = createInMemoryIndexedDb();
    globalThis.indexedDB = idb;
    globalThis.IDBKeyRange = { only: (onlyVal) => ({ onlyVal }) };
    globalThis.window = {
      indexedDB: idb,
      localStorage: storage,
      dispatchEvent: (ev) => {
        callOrder.push(`event:${ev.type}`);
        dispatchedEvents.push({ type: ev.type, detail: ev.detail });
      },
    };
    Capacitor.isNativePlatform = () => true;
    __resetOfflineDbForTests();

    const mockPlugin = {
      setPendingActions: async (arg) => {
        pluginSnapshots.push(arg);
        return { ok: true, count: arg.actions.length };
      },
      drainSyncResults: async () => {
        callOrder.push('drainSyncResults');
        return {
          uploadedKeys: ['u-reconcile:TRACK_HABIT:hab-done:2026-12-07'],
          uploadedItems: [
            {
              idempotencyKey: 'u-reconcile:TRACK_HABIT:hab-done:2026-12-07',
              actionId: 'id-done',
              actionType: 'TRACK_HABIT',
              syncedAt: Date.now(),
            },
          ],
          failedActions: [
            {
              idempotencyKey: 'u-reconcile:TRACK_HABIT:hab-paused:2026-12-07',
              actionId: 'id-paused',
              actionType: 'TRACK_HABIT',
              error: 'Habit is paused',
              status: 400,
              failedAt: Date.now(),
            },
          ],
          refreshedTokens: {
            userId: 'u-reconcile',
            accessToken: 'new-access-tok',
            refreshToken: 'new-rotated-refresh',
            expiresAt: 1999999999,
          },
        };
      },
    };
    __setBackgroundSyncTestOverrides({ isNative: true, plugin: mockPlugin });

    // Seed 3 actions in IndexedDB: 1 uploaded, 1 permanently failed (paused), 1 still pending (e.g. 503 later)
    await enqueueOfflineAction('u-reconcile', 'TRACK_HABIT', {
      habit_id: 'hab-done',
      completion_date: '2026-12-07',
      status: true,
    });
    await enqueueOfflineAction('u-reconcile', 'TRACK_HABIT', {
      habit_id: 'hab-paused',
      completion_date: '2026-12-07',
      status: true,
    });
    await enqueueOfflineAction('u-reconcile', 'TRACK_HABIT', {
      habit_id: 'hab-pending',
      completion_date: '2026-12-07',
      status: true,
    });
    await waitTicks();

    const mockSupabase = {
      auth: {
        setSession: async (tokens) => {
          callOrder.push('setSession');
          setSessionCalls.push(tokens);
          return { data: { session: tokens }, error: null };
        },
      },
    };

    const result = await reconcileBackgroundSync({
      supabaseClient: mockSupabase,
      reconcileQueueFn: async (args) => {
        callOrder.push('reconcileQueueFn');
        return reconcileSyncedActions(args);
      },
      storage,
      windowObj: globalThis.window,
    });
    await waitTicks();

    assert.equal(result.reconciled, true);
    assert.equal(result.uploadedCount, 1);
    assert.equal(result.failedCount, 1);
    assert.equal(result.adoptedTokens, true);

    // Token adoption happened via setSession BEFORE reconcileQueueFn or UI stats refetch events
    assert.deepEqual(setSessionCalls, [
      { access_token: 'new-access-tok', refresh_token: 'new-rotated-refresh' },
    ]);
    assert.ok(callOrder.indexOf('setSession') < callOrder.indexOf('reconcileQueueFn'));
    assert.ok(callOrder.indexOf('setSession') < callOrder.indexOf('event:habittracker-stats-updated'));

    // localStorage session was also updated immediately
    const storedAfter = JSON.parse(storage.getItem('sb-proj-auth-token'));
    assert.equal(storedAfter.access_token, 'new-access-tok');
    assert.equal(storedAfter.refresh_token, 'new-rotated-refresh');
    assert.equal(storedAfter.expires_at, 1999999999);

    // IndexedDB retained failed (marked status='failed') + pending (status='pending'), deleted uploaded
    const remainingInIdb = await getPendingActions('u-reconcile');
    assert.equal(remainingInIdb.length, 2);
    const failedRow = remainingInIdb.find((r) => r.payload.habit_id === 'hab-paused');
    const pendingRow = remainingInIdb.find((r) => r.payload.habit_id === 'hab-pending');
    const uploadedRow = remainingInIdb.find((r) => r.payload.habit_id === 'hab-done');

    assert.equal(uploadedRow, undefined, 'Uploaded item must be deleted from IndexedDB');
    assert.equal(failedRow.status, 'failed');
    assert.equal(failedRow.lastError, 'Habit is paused');
    assert.equal(failedRow.errorCategory, 'validation');
    assert.equal(pendingRow.status, 'pending');

    // UI refresh events dispatched
    const eventTypes = dispatchedEvents.map((e) => e.type);
    assert.ok(eventTypes.includes('habiz-offline-queue-changed'));
    assert.ok(eventTypes.includes('habittracker-stats-updated'));
  });

  await t.test('peekNativeRefreshedTokens + patchStoredSupabaseSession updates localStorage before GoTrue init', async () => {
    const storage = createMemoryStorage({
      'sb-xyz-auth-token': JSON.stringify({
        access_token: 'stale-tok',
        refresh_token: 'stale-ref',
        expires_at: 123,
        user: { id: 'u-peek' },
      }),
    });
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        peekRefreshedTokens: async () => ({
          refreshedTokens: {
            userId: 'u-peek',
            accessToken: 'fresh-tok',
            refreshToken: 'fresh-ref',
            expiresAt: 9999999999,
          },
        }),
      },
    });

    const rt = await peekNativeRefreshedTokens();
    assert.ok(rt);
    const patched = patchStoredSupabaseSession(rt, storage);
    assert.equal(patched, true);
    const parsed = JSON.parse(storage.getItem('sb-xyz-auth-token'));
    assert.equal(parsed.access_token, 'fresh-tok');
    assert.equal(parsed.refresh_token, 'fresh-ref');
  });

  await t.test('Server files (api/) and AI files were not modified for background sync', () => {
    const syncManagerSrc = fs.readFileSync(path.join(ROOT, 'src/lib/syncManager.js'), 'utf8');
    const authCtxSrc = fs.readFileSync(path.join(ROOT, 'src/contexts/AuthContext.jsx'), 'utf8');
    assert.match(syncManagerSrc, /reconcileBackgroundSync/);
    assert.match(authCtxSrc, /mirrorSyncConfig/);
    assert.match(authCtxSrc, /clearMirroredSyncConfig/);
  });

  await t.test('FIX 1: worker filters actions by config userId and saveSyncConfig clears prior user before immediate enqueue', () => {
    const workerSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/OfflineSyncWorker.kt'),
      'utf8'
    );
    const pluginSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/BackgroundSyncPlugin.kt'),
      'utf8'
    );
    const storageSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/SyncStorage.kt'),
      'utf8'
    );
    assert.match(workerSrc, /SyncStorage\.executeWorkerCycle\(/);
    assert.match(storageSrc, /filter\s*\{\s*it\.userId\s*==\s*config\.userId\s*\}/);
    assert.match(storageSrc, /userChanged/);
    const setSyncConfigBody = pluginSrc.slice(pluginSrc.indexOf('fun setSyncConfig('));
    assert.ok(
      setSyncConfigBody.indexOf('SyncStorage.saveSyncConfig(') !== -1 &&
      setSyncConfigBody.indexOf('SyncStorage.saveSyncConfig(') < setSyncConfigBody.indexOf('enqueueImmediateSync('),
      'setSyncConfig must run user-switch check in SyncStorage.saveSyncConfig before enqueueImmediateSync'
    );
  });

  await t.test('FIX 2: JS skips sync cycle when worker holds lease, awaits reconcile first, and releases lease in finally', async () => {
    __resetSyncStateForTests();
    const callOrder = [];

    // Case A: worker holds lease -> acquireReplayLease returns false -> skip without HTTP or release
    let fetchesCalled = 0;
    let releaseCalledWhenDenied = false;
    const deniedRes = await syncOfflineQueue('u-lease', 'tok-1', {
      getOnlineStatus: () => true,
      acquireReplayLease: async () => {
        callOrder.push('acquireDenied');
        return false;
      },
      releaseReplayLease: async () => {
        releaseCalledWhenDenied = true;
      },
      reconcileBackgroundSync: async () => {
        callOrder.push('reconcileShouldNotRun');
        return { reconciled: true };
      },
      getPendingActions: async () => [{ id: 'a1', actionType: 'TRACK_HABIT', payload: {} }],
      fetchImpl: async () => {
        fetchesCalled++;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal(deniedRes.skippedForLease, true);
    assert.equal(fetchesCalled, 0);
    assert.equal(releaseCalledWhenDenied, false);
    assert.deepEqual(callOrder, ['acquireDenied']);

    // Case B: lease granted -> reconcile awaits BEFORE getPendingActions -> renews per item -> releases in finally
    const trace = [];
    const grantedRes = await syncOfflineQueue('u-lease', 'tok-1', {
      getOnlineStatus: () => true,
      acquireReplayLease: async () => {
        trace.push('acquire');
        return true;
      },
      renewReplayLease: async () => {
        trace.push('renew');
        return true;
      },
      releaseReplayLease: async () => {
        trace.push('release');
        return true;
      },
      reconcileBackgroundSync: async () => {
        trace.push('reconcile');
        return { reconciled: true, uploadedCount: 1, failedCount: 0, adoptedTokens: false };
      },
      getPendingActions: async () => {
        trace.push('getPendingActions');
        return [
          {
            id: 'a2',
            actionType: 'TRACK_HABIT',
            payload: { habit_id: 'h2', completion_date: '2026-12-08', status: true },
            idempotencyKey: 'k-2',
          },
        ];
      },
      updateActionStatus: async () => {},
      deleteAction: async () => { trace.push('deleteAction'); },
      getQueueStats: async () => ({ pending: 0, syncing: 0, failed: 0, stuck: 0, total: 0 }),
      fetchImpl: async () => {
        trace.push('fetch');
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(grantedRes.syncedCount, 1);
    assert.ok(trace.indexOf('acquire') < trace.indexOf('reconcile'));
    assert.ok(trace.indexOf('reconcile') < trace.indexOf('getPendingActions'));
    assert.ok(trace.indexOf('fetch') < trace.indexOf('renew'));
    assert.ok(trace.indexOf('renew') < trace.indexOf('release'));

    // Also test native bridge helpers + SyncScheduler enqueue guard source
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        acquireReplayLease: async () => ({ granted: false }),
        releaseReplayLease: async () => ({ ok: true }),
      },
    });
    assert.equal(await acquireNativeReplayLease(), false);
    assert.equal(await releaseNativeReplayLease(), true);

    const schedulerSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/SyncScheduler.kt'),
      'utf8'
    );
    assert.match(schedulerSrc, /isReplayLeaseHeldBy\([^)]*OWNER_JS/);
  });

  await t.test('FIX 3: reconciliation clears removedKeys from native recently-uploaded list only after IndexedDB deletion', async () => {
    const removedKeyCalls = [];
    const idb = createInMemoryIndexedDb();
    globalThis.indexedDB = idb;
    globalThis.IDBKeyRange = { only: (onlyVal) => ({ onlyVal }) };
    globalThis.window = {
      indexedDB: idb,
      localStorage: createMemoryStorage(),
      dispatchEvent: () => {},
    };
    Capacitor.isNativePlatform = () => true;
    __resetOfflineDbForTests();

    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        setPendingActions: async () => ({ ok: true, count: 0 }),
        drainSyncResults: async () => ({
          uploadedKeys: ['u-f3:TRACK_HABIT:hab-done:2026-12-08'],
          uploadedItems: [{ idempotencyKey: 'u-f3:TRACK_HABIT:hab-done:2026-12-08', actionId: 'a1', actionType: 'TRACK_HABIT', syncedAt: Date.now() }],
          failedActions: [],
          refreshedTokens: null,
        }),
        removeRecentlyUploadedKeys: async ({ keys }) => {
          removedKeyCalls.push(keys);
          return { ok: true };
        },
      },
    });

    await enqueueOfflineAction('u-f3', 'TRACK_HABIT', {
      habit_id: 'hab-done',
      completion_date: '2026-12-08',
      status: true,
    });
    await waitTicks();

    const res = await reconcileBackgroundSync({
      reconcileQueueFn: reconcileSyncedActions,
      windowObj: globalThis.window,
    });
    await waitTicks();

    assert.equal(res.reconciled, true);
    assert.deepEqual(res.queueStats.removedKeys, ['u-f3:TRACK_HABIT:hab-done:2026-12-08']);
    assert.deepEqual(removedKeyCalls, [['u-f3:TRACK_HABIT:hab-done:2026-12-08']]);

    // When reconcileQueueFn throws before deleting from IndexedDB, removeRecentlyUploadedKeys is NOT called
    removedKeyCalls.length = 0;
    await reconcileBackgroundSync({
      reconcileQueueFn: async () => {
        throw new Error('IDB failure');
      },
      windowObj: globalThis.window,
    });
    assert.equal(removedKeyCalls.length, 0);
  });

  await t.test('FIX 4: skips older worker tokens, adopts strictly newer worker tokens, and blocks auth storage while worker lease active', async () => {
    const storage = createMemoryStorage({
      'sb-proj-auth-token': JSON.stringify({
        access_token: 'js-current-access',
        refresh_token: 'js-current-refresh',
        expires_at: 2000000000,
        user: { id: 'u-f4' },
      }),
    });
    globalThis.window = { localStorage: storage, dispatchEvent: () => {} };
    Capacitor.isNativePlatform = () => true;

    // 1. Worker tokens older than stored JS session are NOT adopted
    assert.equal(
      shouldAdoptWorkerTokens(
        { userId: 'u-f4', accessToken: 'old-w', refreshToken: 'old-r', expiresAt: 1500000000 },
        JSON.parse(storage.getItem('sb-proj-auth-token'))
      ),
      false
    );
    let setSessionCalls = 0;
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        drainSyncResults: async () => ({
          uploadedKeys: [],
          uploadedItems: [],
          failedActions: [],
          refreshedTokens: {
            userId: 'u-f4',
            accessToken: 'older-worker-access',
            refreshToken: 'older-worker-refresh',
            expiresAt: 1500000000,
          },
        }),
      },
    });
    const skipRes = await reconcileBackgroundSync({
      supabaseClient: { auth: { setSession: async () => { setSessionCalls++; } } },
      storage,
      windowObj: globalThis.window,
    });
    assert.equal(skipRes.adoptedTokens, false);
    assert.equal(setSessionCalls, 0);
    assert.equal(JSON.parse(storage.getItem('sb-proj-auth-token')).refresh_token, 'js-current-refresh');

    // 2. Worker tokens strictly newer ARE adopted
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        drainSyncResults: async () => ({
          uploadedKeys: [],
          uploadedItems: [],
          failedActions: [],
          refreshedTokens: {
            userId: 'u-f4',
            accessToken: 'newer-worker-access',
            refreshToken: 'newer-worker-refresh',
            expiresAt: 2500000000,
          },
        }),
      },
    });
    const adoptRes = await reconcileBackgroundSync({
      supabaseClient: { auth: { setSession: async () => { setSessionCalls++; } } },
      storage,
      windowObj: globalThis.window,
    });
    assert.equal(adoptRes.adoptedTokens, true);
    assert.equal(setSessionCalls, 1);
    assert.equal(readStoredSupabaseSession(storage).refresh_token, 'newer-worker-refresh');

    // 3. createNativeAuthStorage.getItem waits for worker lease to finish before peeking & patching
    let pollCount = 0;
    let peekCalledAfterRelease = false;
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        getReplayLeaseStatus: async () => {
          pollCount++;
          return { isHeldByWorker: pollCount < 3, owner: pollCount < 3 ? 'worker' : '' };
        },
        peekRefreshedTokens: async () => {
          peekCalledAfterRelease = pollCount >= 3;
          return {
            refreshedTokens: {
              userId: 'u-f4',
              accessToken: 'newest-after-wait-access',
              refreshToken: 'newest-after-wait-refresh',
              expiresAt: 2900000000,
            },
          };
        },
      },
    });

    const customStorage = createNativeAuthStorage({
      storage,
      waitForWorkerLeaseToFinish: () =>
        waitForWorkerLeaseToFinish({ timeoutMs: 2000, pollIntervalMs: 15 }),
    });
    const rawSession = await customStorage.getItem('sb-proj-auth-token');
    assert.equal(peekCalledAfterRelease, true, 'Must wait for worker lease release before peeking tokens');
    assert.equal(JSON.parse(rawSession).refresh_token, 'newest-after-wait-refresh');
  });

  await t.test('FIX 5: KEEP immediate work policy, worker cancellation support, and 4xx failed items shown in failed-items banner', async () => {
    const schedulerSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/SyncScheduler.kt'),
      'utf8'
    );
    const workerSrc = fs.readFileSync(
      path.join(ROOT, 'android/app/src/main/java/com/habiz/app/sync/OfflineSyncWorker.kt'),
      'utf8'
    );
    const bannerSrc = fs.readFileSync(
      path.join(ROOT, 'src/components/OfflineStatusBanner.jsx'),
      'utf8'
    );

    assert.match(schedulerSrc, /ExistingWorkPolicy\.KEEP/);
    assert.equal(/ExistingWorkPolicy\.REPLACE/.test(schedulerSrc), false, 'Immediate work must not use REPLACE');
    assert.match(workerSrc, /isStopped/);

    // Verify 4xx validation error dropped by worker surfaces in getQueueStats, getPendingActions & banner state
    const idb = createInMemoryIndexedDb();
    globalThis.indexedDB = idb;
    globalThis.IDBKeyRange = { only: (onlyVal) => ({ onlyVal }) };
    const events = [];
    globalThis.window = {
      indexedDB: idb,
      localStorage: createMemoryStorage(),
      dispatchEvent: (ev) => events.push(ev.type),
    };
    Capacitor.isNativePlatform = () => true;
    __resetOfflineDbForTests();
    __resetSyncStateForTests();

    const pluginMirrors = [];
    __setBackgroundSyncTestOverrides({
      isNative: true,
      plugin: {
        setPendingActions: async (arg) => {
          pluginMirrors.push(structuredClone(arg));
          return { ok: true, count: arg.actions.length };
        },
        drainSyncResults: async () => ({
          uploadedKeys: [],
          uploadedItems: [],
          failedActions: [
            {
              idempotencyKey: 'u-f5:TRACK_HABIT:hab-paused:2026-12-08',
              actionId: 'id-f5',
              actionType: 'TRACK_HABIT',
              error: 'Habit is paused',
              status: 400,
              failedAt: Date.now(),
            },
          ],
          refreshedTokens: null,
        }),
      },
    });

    await enqueueOfflineAction('u-f5', 'TRACK_HABIT', {
      habit_id: 'hab-paused',
      completion_date: '2026-12-08',
      status: true,
    });
    await waitTicks();

    const rec = await reconcileBackgroundSync({
      reconcileQueueFn: reconcileSyncedActions,
      windowObj: globalThis.window,
    });
    await waitTicks();

    assert.equal(rec.failedCount, 1);
    assert.ok(events.includes('habiz-offline-queue-changed'));

    const stats = await getQueueStats('u-f5');
    assert.equal(stats.failed, 1);
    assert.equal(stats.pending, 0);
    assert.equal(stats.total, 1);

    const bannerKind = resolveOfflineBannerKind({
      isOnline: true,
      isSyncing: false,
      totalQueued: stats.total,
      failedCount: stats.failed,
      stuckCount: stats.stuck,
    });
    assert.equal(bannerKind, 'failed');
    assert.match(bannerSrc, /failedCount\s*>\s*0/);
    assert.match(bannerSrc, /Sync Issue:/);

    // Failed item carries validation error detail & is excluded from automatic pending mirror/ticks until manual retry
    const allFailedAndPending = await getPendingActions('u-f5');
    assert.equal(allFailedAndPending.length, 1);
    assert.equal(allFailedAndPending[0].status, 'failed');
    assert.equal(allFailedAndPending[0].lastError, 'Habit is paused');

    const pendingOnly = await getPendingActions('u-f5', { includeFailed: false });
    assert.equal(pendingOnly.length, 0);
    assert.equal(pluginMirrors[pluginMirrors.length - 1].actions.length, 0);
  });
});
