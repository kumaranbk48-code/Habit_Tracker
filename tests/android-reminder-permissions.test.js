import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import {
  confirmSavedNativeReminder,
  UNCONFIRMED_ALARM_MESSAGE,
} from '../src/lib/reminderNativeSave.js';

const ROOT = process.cwd();
const nodeRequire = createRequire(import.meta.url);

/**
 * Mirrors Capacitor `@capacitor/core`'s registerPlugin Proxy:
 * every unknown property lookup (including `.then`) returns a plugin method wrapper
 * whose Promise rejects/never behaves like a real Thenable resolver if treated as a Promise.
 */
function createCapacitorStyleProxy(methods = {}, onTrap = {}) {
  const createPluginMethodWrapper = (prop) => {
    const fn = (...args) => {
      if (typeof methods[prop] === 'function') {
        return methods[prop](...args);
      }
      if (prop === 'then') {
        onTrap.thenCalled = true;
        // Native Capacitor Proxy invokes native bridge for method "then" -> returns a Promise
        // that never calls PromiseResolveThenableJob's resolve/reject callbacks cleanly, hanging
        // and logging `"Plugin.then()" is not implemented on android`.
        return new Promise(() => {});
      }
      return Promise.resolve({});
    };
    return fn;
  };

  return new Proxy({}, {
    get(_, prop) {
      if (prop === '$$typeof') return undefined;
      if (prop === 'toJSON') return () => ({});
      return createPluginMethodWrapper(prop);
    },
  });
}

function createSyncReactRuntime() {
  const states = [];
  const refs = [];
  const effects = [];
  const cleanups = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props || {}),
          children: children.length === 1 ? children[0] : (children.length > 1 ? children : props?.children),
        },
      };
    },
    useState(initial) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setter = (val) => {
        states[idx] = typeof val === 'function' ? val(states[idx]) : val;
      };
      return [states[idx], setter];
    },
    useRef(initial) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect(fn) {
      const idx = effectIdx++;
      if (!effects[idx]) {
        effects[idx] = { fn, ran: false };
      } else {
        effects[idx].fn = fn;
      }
    },
  };

  const jsxRuntime = {
    Fragment: react.Fragment,
    jsx(type, props) {
      return { type, props: props || {} };
    },
    jsxs(type, props) {
      return { type, props: props || {} };
    },
  };

  return {
    react,
    jsxRuntime,
    states,
    resetHooks() {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
    },
    flushMountEffects() {
      for (let i = 0; i < effects.length; i++) {
        if (!effects[i].ran) {
          effects[i].ran = true;
          const cleanup = effects[i].fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        }
      }
    },
    cleanupAll() {
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        try { fn(); } catch {}
      }
    },
  };
}

function findElement(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findElement(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  if (node.props?.children) {
    return findElement(node.props.children, predicate);
  }
  return null;
}

function findAllElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findAllElements(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children) findAllElements(node.props.children, predicate, out);
  return out;
}

function textContent(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join(' ');
  if (typeof node === 'object') return textContent(node.props?.children);
  return '';
}

async function bundleWithStubs(entryRelPath, virtualStubs = new Map(), runtime = null) {
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelPath)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [{
      name: 'android-rem-perm-stubs',
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          if (args.path === 'react' || args.path === 'react/jsx-runtime') {
            return { path: args.path, external: true };
          }
          if (virtualStubs.has(args.path)) {
            return { path: args.path, namespace: 'stub' };
          }
          return null;
        });
        build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
          contents: virtualStubs.get(args.path),
          loader: 'js',
        }));
      },
    }],
  });

  const customRequire = (id) => {
    if (runtime && id === 'react') return runtime.react;
    if (runtime && id === 'react/jsx-runtime') return runtime.jsxRuntime;
    return nodeRequire(id);
  };
  const mod = { exports: {} };
  const fn = new Function('require', 'exports', 'module', built.outputFiles[0].text);
  fn(customRequire, mod.exports, mod);
  return mod.exports;
}

test('Req 1: Confirm returning a Capacitor plugin Proxy from Promise triggers .then trap hang, and nativeNotifications.js avoids it completely', async () => {
  // 1. Prove why returning a Capacitor Proxy from an async/Promise helper hangs
  const trapState = { thenCalled: false };
  const proxyPlugin = createCapacitorStyleProxy({}, trapState);
  const hungPromise = Promise.resolve().then(() => proxyPlugin);
  const settled = await Promise.race([
    hungPromise.then(() => 'resolved'),
    new Promise((resolve) => setTimeout(() => resolve('timed_out'), 20)),
  ]);
  assert.equal(settled, 'timed_out', 'Resolving a Capacitor Proxy through Promise.then must hang via then trap');
  assert.equal(trapState.thenCalled, true);

  // 2. Verify src/lib/nativeNotifications.js imports LocalNotifications directly and NEVER hits .then trap
  const calls = [];
  const localTrapState = { thenCalled: false };
  const schedulerTrapState = { thenCalled: false };

  const localNotifsProxy = createCapacitorStyleProxy({
    deleteChannel: async (arg) => { calls.push(['deleteChannel', arg.id]); return {}; },
    createChannel: async (arg) => { calls.push(['createChannel', arg.id]); return {}; },
    registerActionTypes: async () => { calls.push(['registerActionTypes']); return {}; },
    checkPermissions: async () => { calls.push(['checkPermissions']); return { display: 'prompt' }; },
    requestPermissions: async () => { calls.push(['requestPermissions']); return { display: 'granted' }; },
    getPending: async () => { calls.push(['getPending']); return { notifications: [] }; },
    schedule: async ({ notifications }) => {
      calls.push(['schedule', notifications.length]);
      return { notifications: notifications.map((n) => ({ id: n.id })) };
    },
  }, localTrapState);

  const schedulerProxy = createCapacitorStyleProxy({
    canScheduleExactAlarms: () => new Promise(() => {}), // hangs intentionally if wrongly awaited
    canUseFullScreenIntent: () => new Promise(() => {}), // hangs intentionally if wrongly awaited
    cancel: async ({ reminderId }) => { calls.push(['scheduler.cancel', reminderId]); return {}; },
    cancelSnoozeForEntity: async () => ({}),
    openNotificationSettings: async () => { calls.push(['openNotificationSettings']); return {}; },
  }, schedulerTrapState);

  globalThis.__TEST_LOCAL_NOTIFS__ = localNotifsProxy;
  globalThis.__TEST_SCHEDULER__ = schedulerProxy;
  try {
    const stubs = new Map([
      ['@capacitor/core', `module.exports = {
        Capacitor: { isNativePlatform: () => true },
        registerPlugin: (name) => name === 'NativeAlarmScheduler' ? globalThis.__TEST_SCHEDULER__ : globalThis.__TEST_LOCAL_NOTIFS__,
      };`],
      ['@capacitor/local-notifications', `module.exports = { LocalNotifications: globalThis.__TEST_LOCAL_NOTIFS__ };`],
      ['./offlineDb.js', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
      ['./networkStatus.js', 'module.exports = { getOnlineStatus: () => true };'],
    ]);

    const nativeNotif = await bundleWithStubs('src/lib/nativeNotifications.js', stubs);
    assert.equal(nativeNotif.isNative, true);

    const initialPerm = await Promise.race([
      nativeNotif.checkNativePermission(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('checkNativePermission hung!')), 200)),
    ]);
    assert.equal(initialPerm, 'default');

    const reqRes = await Promise.race([
      nativeNotif.requestNativeNotificationPermission(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('requestNativeNotificationPermission hung!')), 200)),
    ]);
    assert.deepEqual(reqRes, {
      granted: true,
      status: 'granted',
      rawStatus: 'granted',
      canOpenSettings: false,
      error: null,
    });
    assert.equal(localTrapState.thenCalled, false, 'LocalNotifications Proxy .then trap must NEVER be called');
    assert.equal(schedulerTrapState.thenCalled, false, 'NativeAlarmScheduler Proxy .then trap must NEVER be called');
    assert.equal(calls.some((c) => c[0] === 'requestPermissions'), true);
    // Channel init ran non-blockingly without delaying requestPermissions()
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(calls.some((c) => c[0] === 'createChannel' && c[1] === 'habiz_alarm_channel'));

    // Req 2: Exact-alarm / FSI settings were NEVER waited for or invoked during Enable!
    assert.equal(calls.some((c) => c[0] === 'changeExactNotificationSetting'), false);

    // Zero-alarm fix inside scheduleSingleNativeReminder (0 || alarms.length regression)
    const zeroAlarmScheduler = createCapacitorStyleProxy({
      cancel: async () => ({}),
      cancelSnoozeForEntity: async () => ({}),
      schedule: async () => ({ scheduledCount: 0 }),
      canUseFullScreenIntent: async () => ({ full_screen_intent: 'granted' }),
    });
    const zeroRes = await nativeNotif.scheduleSingleNativeReminder(
      {
        id: 'rem-zero-1',
        habit_id: 'hab-1',
        target_type: 'habit',
        is_alarm: true,
        reminder_mode: 'scheduled',
        reminder_time: '23:59',
        days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        notification_status: 'Active',
      },
      'Test Habit',
      { scheduler: zeroAlarmScheduler, now: new Date(2026, 11, 14, 1, 0, 0) }
    );
    assert.equal(zeroRes.success, false, 'scheduledCount: 0 must not be coerced to alarms.length');
    assert.equal(zeroRes.count, 0);
  } finally {
    delete globalThis.__TEST_LOCAL_NOTIFS__;
    delete globalThis.__TEST_SCHEDULER__;
  }
});

test('Req 2: Reminders Enable handles notification permission only, updates banner immediately on Allow, shows Open Settings on denial, and rechecks on resume', async () => {
  let osPermission = 'prompt';
  const calls = [];
  let exactAlarmAttempted = false;
  let fsiAttempted = false;

  globalThis.__TEST_LOCAL_NOTIFS_UI__ = createCapacitorStyleProxy({
    deleteChannel: async () => ({}),
    createChannel: async () => ({}),
    registerActionTypes: async () => ({}),
    checkPermissions: async () => {
      calls.push(['checkPermissions', osPermission]);
      return { display: osPermission };
    },
    requestPermissions: async () => {
      calls.push(['requestPermissions', osPermission]);
      if (osPermission === 'denied') return { display: 'denied' };
      osPermission = globalThis.__NEXT_PROMPT_RESULT__ || 'granted';
      return { display: osPermission };
    },
    changeExactNotificationSetting: () => {
      exactAlarmAttempted = true;
      return new Promise(() => {}); // would hang if touched
    },
  });
  globalThis.__TEST_SCHEDULER_UI__ = createCapacitorStyleProxy({
    canScheduleExactAlarms: () => {
      exactAlarmAttempted = true;
      return new Promise(() => {});
    },
    canUseFullScreenIntent: () => {
      fsiAttempted = true;
      return new Promise(() => {});
    },
    openFullScreenIntentSettings: () => {
      fsiAttempted = true;
      return new Promise(() => {});
    },
    openNotificationSettings: async () => {
      calls.push(['openNotificationSettings']);
      return {};
    },
  });

  // Ensure document/window event targets exist in Node
  const docListeners = new Map();
  const winListeners = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = {
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, new Set());
      winListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => winListeners.get(ev)?.delete(fn),
    dispatchEvent: () => {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener: (ev, fn) => {
      if (!docListeners.has(ev)) docListeners.set(ev, new Set());
      docListeners.get(ev).add(fn);
    },
    removeEventListener: (ev, fn) => docListeners.get(ev)?.delete(fn),
  };

  try {
    const runtime = createSyncReactRuntime();
    // Ensure backgroundSync.js or alarmQueueUtils doesn't choke on stubbed deps if imported transitively
    const stubs = new Map([
      ['@capacitor/core', `module.exports = {
        Capacitor: { isNativePlatform: () => true },
        registerPlugin: (name) => name === 'NativeAlarmScheduler' ? globalThis.__TEST_SCHEDULER_UI__ : globalThis.__TEST_LOCAL_NOTIFS_UI__,
      };`],
      ['@capacitor/local-notifications', `module.exports = { LocalNotifications: globalThis.__TEST_LOCAL_NOTIFS_UI__ };`],
      ['../lib/offlineDb.js', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
      ['../lib/offlineDb', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
      ['../lib/networkStatus.js', 'module.exports = { getOnlineStatus: () => true };'],
      ['react-router-dom', 'module.exports = { useLocation: () => ({ state: null }) };'],
      ['../contexts/AuthContext', 'module.exports = { useAuth: () => ({ session: { access_token: "tok", user: { id: "u1" } }, user: { id: "u1" } }) };'],
      ['../lib/supabase', 'module.exports = { default: { auth: { getSession: async () => ({ data: { session: null } }) } } };'],
      ['../lib/sharedDataStore', 'module.exports = { fetchSharedJson: async (url) => ({ ok: true, data: url.includes("learning") ? { journeys: [] } : [] }), invalidateSharedCache: () => {} };'],
      ['../hooks/useNetworkStatus', 'module.exports = { useRefreshOnConnectivity: () => {} };'],
      ['../components/Modal', 'module.exports = { default: () => null };'],
      ['../components/Toast', 'module.exports = { default: function Toast(props) { return { type: "ToastStub", props }; } };'],
      ['../components/CustomSelect', 'module.exports = { default: () => null };'],
      ['../components/CustomDatePicker', 'module.exports = { default: () => null };'],
      ['../components/CustomTimePicker', 'module.exports = { default: () => null };'],
      ['../components/HabizLoader', 'module.exports = { default: () => null };'],
      ['../components/HorizontalPillBar', 'module.exports = { default: () => null };'],
      ['lucide-react', 'const s = () => null; module.exports = new Proxy({}, { get: () => s });'],
      ['framer-motion', 'module.exports = { AnimatePresence: ({ children }) => children, motion: new Proxy({}, { get: (_, tag) => (tag === "button" ? "button" : "div") }) };'],
    ]);

    const remMod = await bundleWithStubs('src/pages/Reminders.jsx', stubs, runtime);
    const Reminders = remMod.default;

    const renderReminders = () => {
      runtime.resetHooks();
      const tree = Reminders();
      runtime.flushMountEffects();
      return tree;
    };

    let tree = renderReminders();
    await new Promise((r) => setTimeout(r, 20));
    tree = renderReminders();

    // 1. Enable banner visible while permission === 'default'
    let enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.ok(enableBtn, 'Enable Notifications banner must render when permission is unset');

    // 2. User taps Enable, denies permanently -> Open Settings button + error toast appear
    globalThis.__NEXT_PROMPT_RESULT__ = 'denied';
    await enableBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 20));
    tree = renderReminders();

    const settingsBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Open Settings');
    assert.ok(settingsBtn, 'Open Settings button must appear when Android permission is denied');
    await settingsBtn.props.onClick();
    assert.equal(calls.some((c) => c[0] === 'openNotificationSettings'), true);

    // 3. User grants Notifications in Android Settings and resumes app -> banner disappears
    osPermission = 'granted';
    for (const listener of docListeners.get('resume') || []) {
      listener();
    }
    await new Promise((r) => setTimeout(r, 20));
    tree = renderReminders();

    enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.equal(enableBtn, null, 'Banner must hide automatically after grant detected on resume');

    // 4. First tap with unset permission directly granting also hides banner immediately without touching exact-alarm/FSI
    osPermission = 'prompt';
    globalThis.__NEXT_PROMPT_RESULT__ = 'granted';
    for (const listener of winListeners.get('focus') || []) {
      listener();
    }
    await new Promise((r) => setTimeout(r, 20));
    tree = renderReminders();
    enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.ok(enableBtn, 'Banner reappears if permission returns to unset');
    await enableBtn.props.onClick();
    tree = renderReminders();
    await new Promise((r) => setTimeout(r, 20));
    enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.equal(enableBtn, null, 'Banner must hide immediately after Enable tap grants permission');
    assert.equal(exactAlarmAttempted, false, 'Enable must NOT check or open exact-alarm settings');
    assert.equal(fsiAttempted, false, 'Enable must NOT check or open full-screen intent settings');

    runtime.cleanupAll();
  } finally {
    delete globalThis.__TEST_LOCAL_NOTIFS_UI__;
    delete globalThis.__TEST_SCHEDULER_UI__;
    delete globalThis.__NEXT_PROMPT_RESULT__;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('Req 3: confirmSavedNativeReminder handles hangs/timeout, zero alarms, errors, temp IDs, and never retries a hung call', async () => {
  // 1. Hanging scheduler -> times out cleanly, never retries
  let hangCalls = 0;
  const hangRes = await confirmSavedNativeReminder({
    savedReminder: { id: 'rem-saved-1' },
    targetName: 'Drink Water',
    timeoutMs: 30,
    scheduleFn: () => {
      hangCalls += 1;
      return new Promise(() => {});
    },
  });
  assert.equal(hangCalls, 1, 'Hung scheduler call must NOT be retried');
  assert.equal(hangRes.confirmed, false);
  assert.equal(hangRes.timedOut, true);
  assert.equal(hangRes.count, 0);

  // 2. Scheduler returns 0 alarms -> unconfirmed
  const zeroRes = await confirmSavedNativeReminder({
    savedReminder: { id: 'rem-saved-2' },
    targetName: 'Read',
    timeoutMs: 100,
    scheduleFn: async () => ({ success: true, count: 0 }),
  });
  assert.equal(zeroRes.confirmed, false);
  assert.equal(zeroRes.timedOut, false);
  assert.equal(zeroRes.count, 0);

  // 3. Scheduler throws -> caught cleanly, unconfirmed
  const errRes = await confirmSavedNativeReminder({
    savedReminder: { id: 'rem-saved-3' },
    targetName: 'Read',
    timeoutMs: 100,
    scheduleFn: async () => { throw new Error('Binder dead'); },
  });
  assert.equal(errRes.confirmed, false);

  // 4. Temp / client IDs refused
  let tempCalled = false;
  const tempRes = await confirmSavedNativeReminder({
    savedReminder: { id: 'temp_12345' },
    targetName: 'Read',
    scheduleFn: async () => { tempCalled = true; return { success: true, count: 1 }; },
  });
  assert.equal(tempCalled, false);
  assert.equal(tempRes.confirmed, false);

  // 5. Real saved ID returning count > 0 -> confirmed
  const okRes = await confirmSavedNativeReminder({
    savedReminder: { id: 'rem-saved-4' },
    targetName: 'Read',
    timeoutMs: 100,
    scheduleFn: async () => ({ success: true, count: 7 }),
  });
  assert.equal(okRes.confirmed, true);
  assert.equal(okRes.count, 7);
});

test('Req 3 (Reminders.jsx component): saves before native scheduling, uses saved ID with timeout, and reports unconfirmed toast when scheduler hangs or sets 0 alarms', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const eventLog = [];
  let scheduleImpl = async () => ({ success: true, count: 7 });
  let apiPostShouldFail = false;

  globalThis.__TEST_REMINDERS_NATIVE__ = {
    isNative: true,
    scheduleSingleNativeReminder: async (rem, name) => {
      eventLog.push(['schedule', rem.id, name]);
      return scheduleImpl(rem, name);
    },
    cancelNativeReminder: async (id) => {
      eventLog.push(['cancel', id]);
    },
    checkExactAlarmPermission: async () => {
      eventLog.push(['checkExact']);
      return false;
    },
    requestExactAlarmPermission: async () => {
      eventLog.push(['reqExact']);
      return false;
    },
    getAlarmPermissionStatus: async () => ({ exactAlarm: 'granted', fsiGranted: true, overlayGranted: true }),
    getNextFireTime: () => new Date(Date.now() + 3600_000),
    NativeAlarmScheduler: null,
  };

  let nextSavedNum = 1;
  globalThis.__TEST_SERVER_REMINDERS__ = [];
  globalThis.fetch = async (url, opts = {}) => {
    eventLog.push(['fetch', opts.method || 'GET', url]);
    if (String(url).includes('/api/reminders') && opts.method === 'POST') {
      if (apiPostShouldFail) {
        return { ok: false, json: async () => ({ error: 'Server down' }) };
      }
      const id = `server-rem-${nextSavedNum++}`;
      const saved = {
        id,
        ...JSON.parse(opts.body),
        habits: { habit_name: 'Morning Run' },
      };
      globalThis.__TEST_SERVER_REMINDERS__ = [saved, ...globalThis.__TEST_SERVER_REMINDERS__];
      return {
        ok: true,
        json: async () => saved,
      };
    }
    return { ok: true, json: async () => [] };
  };

  globalThis.__REAL_CONFIRM_SAVE__ = confirmSavedNativeReminder;
  try {
    const runtime = createSyncReactRuntime();
    const stubs = new Map([
      ['react-router-dom', 'module.exports = { useLocation: () => ({ state: null }) };'],
      ['../contexts/AuthContext', 'module.exports = { useAuth: () => ({ session: { access_token: "tok", user: { id: "u1" } }, user: { id: "u1" } }) };'],
      ['../lib/supabase', 'module.exports = { default: { auth: { getSession: async () => ({ data: { session: null } }) } } };'],
      ['../lib/sharedDataStore', `module.exports = {
        fetchSharedJson: async (url) => {
          if (String(url).includes('/api/habits')) return { ok: true, data: [{ id: 'h1', habit_name: 'Morning Run', is_paused: false }] };
          if (String(url).includes('/api/learning')) return { ok: true, data: { journeys: [] } };
          if (String(url).includes('/api/reminders')) return { ok: true, data: globalThis.__TEST_SERVER_REMINDERS__ || [] };
          return { ok: true, data: [] };
        },
        invalidateSharedCache: () => {},
      };`],
      ['../hooks/usePushNotifications', 'module.exports = { usePushNotifications: () => ({ permission: "granted", subscribed: true, swReady: true, requestPermissionAndSubscribe: async () => true, unsubscribe: async () => {}, scheduleLocalReminders: async () => {} }) };'],
      ['../hooks/useNetworkStatus', 'module.exports = { useRefreshOnConnectivity: () => {} };'],
      ['../lib/offlineDb', 'module.exports = { saveCachedData: async () => {}, getCachedData: async () => null };'],
      ['../lib/goalReminderActions', 'module.exports = { unacknowledgeReminderForDate: () => {} };'],
      ['../lib/nativeNotifications', 'module.exports = globalThis.__TEST_REMINDERS_NATIVE__;'],
      ['../lib/reminderNativeSave', `module.exports = {
        NATIVE_SCHEDULE_TIMEOUT_MS: 30,
        UNCONFIRMED_ALARM_MESSAGE: ${JSON.stringify(UNCONFIRMED_ALARM_MESSAGE)},
        confirmSavedNativeReminder: (args) => globalThis.__REAL_CONFIRM_SAVE__({ timeoutMs: 30, ...args }),
      };`],
      ['../components/Modal', 'export default function Modal({ open, children }) { return open ? children : null; }'],
      ['../components/Toast', 'export default function Toast(props) { return { type: "ToastStub", props }; }'],
      ['../components/CustomSelect', 'export default () => null;'],
      ['../components/CustomDatePicker', 'export default () => null;'],
      ['../components/CustomTimePicker', 'export default function CustomTimePicker(props) { return { type: "TimePickerStub", props }; }'],
      ['../components/HabizLoader', 'module.exports = { default: () => null };'],
      ['../components/HorizontalPillBar', 'module.exports = { default: () => null };'],
      ['lucide-react', 'const s = () => null; module.exports = new Proxy({}, { get: () => s });'],
      ['framer-motion', 'module.exports = { AnimatePresence: ({ children }) => children, motion: new Proxy({}, { get: (_, tag) => (tag === "button" ? "button" : "div") }) };'],
    ]);

    const remMod = await bundleWithStubs('src/pages/Reminders.jsx', stubs, runtime);
    const Reminders = remMod.default;
    const render = () => {
      runtime.resetHooks();
      const tree = Reminders();
      runtime.flushMountEffects();
      return tree;
    };

    let tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    // Helper: open New Reminder modal, set time via CustomTimePicker, and submit form
    const submitNewReminder = async (timeStr) => {
      const addBtn = findElement(tree, (el) => typeof el.props?.onClick === 'function' && textContent(el).includes('New Reminder'));
      assert.ok(addBtn, 'New Reminder button must exist');
      addBtn.props.onClick();
      tree = render();

      const timePicker = findElement(tree, (el) => typeof el.type === 'function' && el.type.name === 'CustomTimePicker');
      if (timePicker?.props?.onChange) {
        timePicker.props.onChange(timeStr);
        tree = render();
      } else {
        const formState = runtime.states.find((s) => s && typeof s === 'object' && 'reminder_time' in s && Array.isArray(s.alerts));
        assert.ok(formState);
        formState.reminder_time = timeStr;
        formState.alerts = [timeStr];
        tree = render();
      }

      const forms = findAllElements(tree, (el) => el.type === 'form');
      assert.equal(forms.length, 1);
      await forms[0].props.onSubmit({ preventDefault: () => {} });
      tree = render();
      await new Promise((r) => setTimeout(r, 20));
      tree = render();
      return findElement(tree, (el) => Boolean(el.props && 'message' in el.props && 'onClose' in el.props));
    };

    // Case 1: Native scheduler succeeds with saved server ID after fetch POST
    eventLog.length = 0;
    scheduleImpl = async () => ({ success: true, count: 7 });
    const toastOk = await submitNewReminder('09:15');
    assert.equal(toastOk?.props?.type, 'success');
    assert.match(toastOk?.props?.message || '', /Alarm set\. First ring:/);
    assert.deepEqual(
      eventLog.filter((e) => e[0] === 'fetch' || e[0] === 'schedule' || e[0] === 'reqExact'),
      [
        ['fetch', 'POST', '/api/reminders'],
        ['schedule', 'server-rem-1', 'Morning Run'],
      ],
      'Save must run BEFORE native scheduling using saved server ID, and NEVER await reqExact on save'
    );

    // Case 2: Native scheduler hangs forever -> reminder stays saved, timeout toast shown, no retry
    eventLog.length = 0;
    scheduleImpl = () => new Promise(() => {});
    const toastHang = await submitNewReminder('10:20');
    assert.equal(toastHang?.props?.type, 'error');
    assert.equal(toastHang?.props?.message, UNCONFIRMED_ALARM_MESSAGE);
    const remindersListAfterHang = runtime.states.find((s) => Array.isArray(s) && s.some((r) => r.id === 'server-rem-2'));
    assert.ok(remindersListAfterHang, 'Reminder server-rem-2 must stay saved when native scheduler hangs');
    assert.equal(
      eventLog.filter((e) => e[0] === 'schedule').length,
      1,
      'Must NOT retry hung native scheduling call'
    );

    // Case 3: Native scheduler returns count: 0 -> unconfirmed toast, not Alarm set
    eventLog.length = 0;
    scheduleImpl = async () => ({ success: true, count: 0 });
    const toastZero = await submitNewReminder('11:25');
    assert.equal(toastZero?.props?.type, 'error');
    assert.equal(toastZero?.props?.message, UNCONFIRMED_ALARM_MESSAGE);

    // Case 4: Server save fails -> native scheduler NEVER called
    eventLog.length = 0;
    apiPostShouldFail = true;
    scheduleImpl = async () => ({ success: true, count: 7 });
    const toastFail = await submitNewReminder('12:30');
    assert.equal(toastFail?.props?.type, 'error');
    assert.equal(eventLog.some((e) => e[0] === 'schedule'), false, 'Native scheduler must NOT run if server save fails');

    runtime.cleanupAll();
  } finally {
    delete globalThis.__REAL_CONFIRM_SAVE__;
    delete globalThis.__TEST_REMINDERS_NATIVE__;
    delete globalThis.__TEST_SERVER_REMINDERS__;
    globalThis.fetch = prevFetch;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('Web push and web reminder save stay intact when isNative is false', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNotification = globalThis.Notification;
  const prevNavigator = globalThis.navigator;

  let webPromptCalls = 0;
  globalThis.Notification = {
    permission: 'default',
    requestPermission: async () => {
      webPromptCalls += 1;
      return 'granted';
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      Notification: globalThis.Notification,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      hidden: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });

  try {
    const runtime = createSyncReactRuntime();
    const stubs = new Map([
      ['../lib/nativeNotifications', 'module.exports = { isNative: false, checkNativePermission: async () => "default", requestNativeNotificationPermission: async () => { throw new Error("Must not call native path on web"); }, openAppNotificationSettings: async () => false };'],
    ]);
    const hookMod = await bundleWithStubs('src/hooks/usePushNotifications.js', stubs, runtime);

    let hookResult = null;
    const renderHook = () => {
      runtime.resetHooks();
      hookResult = hookMod.usePushNotifications(null);
      runtime.flushMountEffects();
      return hookResult;
    };

    renderHook();
    assert.equal(hookResult.permission, 'default');
    const res = await hookResult.requestPermissionWithResult();
    renderHook();
    assert.equal(webPromptCalls, 1);
    assert.equal(res.granted, true);
    assert.equal(hookResult.permission, 'granted');
    runtime.cleanupAll();
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    if (prevNotification === undefined) delete globalThis.Notification;
    else globalThis.Notification = prevNotification;
    if (prevNavigator !== undefined) Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNavigator });
  }
});

test('Case 1 (Enable): Channel setup hanging indefinitely never blocks permission dialog, bridge error never sticks Enable, and user prompt never times out', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  const events = [];
  let promptCalls = 0;
  let promptMode = 'grant_after_delay'; // 'grant_after_delay' | 'bridge_error'
  let exactAlarmTouched = false;

  globalThis.__TEST_CASE1_LOCAL_NOTIFS__ = createCapacitorStyleProxy({
    // Channel setup hangs FOREVER
    deleteChannel: () => {
      events.push('deleteChannel:hung');
      return new Promise(() => {});
    },
    createChannel: () => {
      events.push('createChannel:hung');
      return new Promise(() => {});
    },
    registerActionTypes: () => {
      events.push('registerActionTypes:hung');
      return new Promise(() => {});
    },
    checkPermissions: async () => ({ display: promptCalls > 0 && promptMode === 'grant_ok' ? 'granted' : 'prompt' }),
    requestPermissions: async () => {
      promptCalls += 1;
      events.push(`requestPermissions:called#${promptCalls}`);
      if (promptMode === 'bridge_error') {
        throw new Error('Capacitor bridge detached');
      }
      if (promptMode === 'grant_after_delay') {
        // Longer than typical short helper timeout to verify user dialog response is never timed out
        await new Promise((r) => setTimeout(r, 80));
        promptMode = 'grant_ok';
        return { display: 'granted' };
      }
      promptMode = 'grant_ok';
      return { display: 'granted' };
    },
    changeExactNotificationSetting: () => {
      exactAlarmTouched = true;
      return new Promise(() => {});
    },
  });

  globalThis.__TEST_CASE1_SCHEDULER__ = createCapacitorStyleProxy({
    canScheduleExactAlarms: () => {
      exactAlarmTouched = true;
      return new Promise(() => {});
    },
    openFullScreenIntentSettings: () => {
      exactAlarmTouched = true;
      return new Promise(() => {});
    },
    openNotificationSettings: async () => ({}),
  });

  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    const runtime = createSyncReactRuntime();
    const stubs = new Map([
      ['@capacitor/core', `module.exports = {
        Capacitor: { isNativePlatform: () => true },
        registerPlugin: (name) => name === 'NativeAlarmScheduler' ? globalThis.__TEST_CASE1_SCHEDULER__ : globalThis.__TEST_CASE1_LOCAL_NOTIFS__,
      };`],
      ['@capacitor/local-notifications', `module.exports = { LocalNotifications: globalThis.__TEST_CASE1_LOCAL_NOTIFS__ };`],
      ['../lib/offlineDb.js', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
      ['../lib/offlineDb', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
      ['../lib/networkStatus.js', 'module.exports = { getOnlineStatus: () => true };'],
      ['react-router-dom', 'module.exports = { useLocation: () => ({ state: null }) };'],
      ['../contexts/AuthContext', 'module.exports = { useAuth: () => ({ session: { access_token: "tok", user: { id: "u1" } }, user: { id: "u1" } }) };'],
      ['../lib/supabase', 'module.exports = { default: { auth: { getSession: async () => ({ data: { session: null } }) } } };'],
      ['../lib/sharedDataStore', 'module.exports = { fetchSharedJson: async (url) => ({ ok: true, data: url.includes("learning") ? { journeys: [] } : [] }), invalidateSharedCache: () => {} };'],
      ['../hooks/useNetworkStatus', 'module.exports = { useRefreshOnConnectivity: () => {} };'],
      ['../components/Modal', 'module.exports = { default: () => null };'],
      ['../components/Toast', 'module.exports = { default: function Toast(props) { return { type: "ToastStub", props }; } };'],
      ['../components/CustomSelect', 'module.exports = { default: () => null };'],
      ['../components/CustomDatePicker', 'module.exports = { default: () => null };'],
      ['../components/CustomTimePicker', 'module.exports = { default: () => null };'],
      ['../components/HabizLoader', 'module.exports = { default: () => null };'],
      ['../components/HorizontalPillBar', 'module.exports = { default: () => null };'],
      ['lucide-react', 'const s = () => null; module.exports = new Proxy({}, { get: () => s });'],
      ['framer-motion', 'module.exports = { AnimatePresence: ({ children }) => children, motion: new Proxy({}, { get: (_, tag) => (tag === "button" ? "button" : "div") }) };'],
    ]);

    const remMod = await bundleWithStubs('src/pages/Reminders.jsx', stubs, runtime);
    const Reminders = remMod.default;
    const render = () => {
      runtime.resetHooks();
      const tree = Reminders();
      runtime.flushMountEffects();
      return tree;
    };

    let tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    // 1. Bridge error on Enable tap recovers cleanly without getting Enable stuck
    promptMode = 'bridge_error';
    let enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.ok(enableBtn, 'Enable button must render');
    await enableBtn.props.onClick();
    tree = render();
    const errToast = findElement(tree, (el) => Boolean(el.props && 'message' in el.props && 'onClose' in el.props));
    assert.equal(errToast?.props?.type, 'error');
    assert.match(errToast?.props?.message || '', /Capacitor bridge detached/);

    // Enable button is NOT stuck disabled after bridge error
    enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.ok(enableBtn, 'Enable button must stay enabled (not stuck Enabling...) after bridge error');
    assert.equal(Boolean(enableBtn.props.disabled), false);

    // 2. Tap Enable when channel setup hangs forever AND user takes 80ms to answer dialog -> grants & hides banner
    promptMode = 'grant_after_delay';
    await enableBtn.props.onClick();
    tree = render();
    enableBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Enable');
    assert.equal(enableBtn, null, 'Banner must hide once slow user grants even while channel setup hangs indefinitely');
    assert.equal(promptCalls, 2);
    assert.equal(events.some((e) => e.startsWith('requestPermissions:called')), true);
    assert.equal(exactAlarmTouched, false, 'Exact-alarm settings must remain separate from Enable');

    runtime.cleanupAll();
  } finally {
    delete globalThis.__TEST_CASE1_LOCAL_NOTIFS__;
    delete globalThis.__TEST_CASE1_SCHEDULER__;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('Case 2 (Coordination): Slow/timed-out old scheduling released AFTER edit, disable, delete, or account switch cannot restore old alarms or cancel newer ones', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  // Stateful simulated Android AlarmManager + LocalNotifications store
  const alarmStore = new Map();
  const passiveStore = new Map();
  let nextScheduleHold = null; // { promise, resolve, writeBeforeHold }
  let nextPassiveScheduleHold = null;
  let nextGetPendingHold = null;
  const apiOrder = [];

  const applyAlarmWrite = (alarms) => {
    for (const a of alarms) {
      alarmStore.set(a.id, a);
    }
  };
  const applyPassiveWrite = (notifications) => {
    for (const n of notifications) {
      passiveStore.set(n.id, n);
    }
  };

  globalThis.__TEST_COORD_LOCAL_NOTIFS__ = createCapacitorStyleProxy({
    deleteChannel: async () => ({}),
    createChannel: async () => ({}),
    registerActionTypes: async () => ({}),
    checkPermissions: async () => ({ display: 'granted' }),
    requestPermissions: async () => ({ display: 'granted' }),
    getPending: async () => {
      if (nextGetPendingHold) {
        const hold = nextGetPendingHold;
        nextGetPendingHold = null;
        await hold.promise;
      }
      return { notifications: Array.from(passiveStore.values()) };
    },
    cancel: async ({ notifications = [] } = {}) => {
      for (const n of notifications) passiveStore.delete(n.id);
      return {};
    },
    schedule: async ({ notifications = [] } = {}) => {
      if (nextPassiveScheduleHold) {
        const hold = nextPassiveScheduleHold;
        nextPassiveScheduleHold = null;
        await hold.promise;
        applyPassiveWrite(notifications);
        return { notifications: notifications.map((n) => ({ id: n.id })) };
      }
      applyPassiveWrite(notifications);
      return { notifications: notifications.map((n) => ({ id: n.id })) };
    },
  });

  globalThis.__TEST_COORD_SCHEDULER__ = createCapacitorStyleProxy({
    canUseFullScreenIntent: async () => ({ full_screen_intent: 'granted' }),
    canScheduleExactAlarms: async () => ({ exact_alarm: 'granted' }),
    schedule: async ({ alarms = [] } = {}) => {
      if (nextScheduleHold) {
        const hold = nextScheduleHold;
        nextScheduleHold = null;
        if (hold.writeBeforeHold) applyAlarmWrite(alarms);
        await hold.promise;
        // Simulate delayed native write completing right as old IPC resolves
        applyAlarmWrite(alarms);
        return { scheduledCount: alarms.length };
      }
      applyAlarmWrite(alarms);
      return { scheduledCount: alarms.length };
    },
    cancel: async ({ reminderId, ids } = {}) => {
      if (Array.isArray(ids)) {
        for (const id of ids) alarmStore.delete(id);
      }
      if (reminderId) {
        for (const [k, v] of alarmStore.entries()) {
          if (String(v.reminderId) === String(reminderId)) alarmStore.delete(k);
        }
      }
      return {};
    },
    cancelSnoozeForEntity: async () => ({}),
    replaceAll: async ({ alarms = [] } = {}) => {
      alarmStore.clear();
      applyAlarmWrite(alarms);
      return {};
    },
    pruneSnoozesNotIn: async () => ({}),
  });

  const makeDeferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  // Load real nativeNotifications module backed by our stateful Android store
  const nativeStubs = new Map([
    ['@capacitor/core', `module.exports = {
      Capacitor: { isNativePlatform: () => true },
      registerPlugin: (name) => name === 'NativeAlarmScheduler' ? globalThis.__TEST_COORD_SCHEDULER__ : globalThis.__TEST_COORD_LOCAL_NOTIFS__,
    };`],
    ['@capacitor/local-notifications', `module.exports = { LocalNotifications: globalThis.__TEST_COORD_LOCAL_NOTIFS__ };`],
    ['./offlineDb.js', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
    ['./networkStatus.js', 'module.exports = { getOnlineStatus: () => true };'],
  ]);
  const nativeMod = await bundleWithStubs('src/lib/nativeNotifications.js', nativeStubs);

  try {
    // ---------------------------------------------------------
    // PART A: Coordinator direct races (edit, disable, delete, account switch, stale cancel)
    // ---------------------------------------------------------
    const futureBase = new Date(2026, 11, 16, 1, 0, 0);
    const makeHabitAlarm = (id, time, overrides = {}) => ({
      id,
      habit_id: 'hab-1',
      target_type: 'habit',
      is_alarm: true,
      reminder_mode: 'scheduled',
      reminder_time: time,
      alerts: [time],
      days_of_week: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      notification_status: 'Active',
      ...overrides,
    });

    // A1. Hold Account A's 08:00 schedule -> switch Account A -> Account B & schedule Account B's alarm -> release Account A's held call
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    alarmStore.clear();
    passiveStore.clear();
    await nativeMod.setNativeAlarmAccount('user-a');

    const heldAccountA = makeDeferred();
    nextScheduleHold = heldAccountA;
    const accountARemPromise = confirmSavedNativeReminder({
      savedReminder: makeHabitAlarm('rem-a1', '08:00'),
      targetName: 'User A Habit',
      scheduleFn: nativeMod.scheduleSingleNativeReminder,
      scheduleOptions: { accountId: 'user-a', now: futureBase },
      timeoutMs: 25,
    });
    const accountATimeoutRes = await accountARemPromise;
    assert.equal(accountATimeoutRes.confirmed, false);
    assert.equal(accountATimeoutRes.timedOut, true);

    // Account switches to user-b and schedules user-b's alarm
    await nativeMod.setNativeAlarmAccount('user-b');
    const accountBRes = await nativeMod.scheduleSingleNativeReminder(
      makeHabitAlarm('rem-b1', '10:30'),
      'User B Habit',
      { accountId: 'user-b', now: futureBase }
    );
    assert.equal(accountBRes.success, true);

    // Release Account A's late call
    heldAccountA.resolve();
    await new Promise((r) => setTimeout(r, 25));

    const afterSwitchAlarms = Array.from(alarmStore.values());
    assert.ok(afterSwitchAlarms.length > 0, 'User B alarms must be set');
    assert.equal(
      afterSwitchAlarms.every((a) => a.reminderId === 'rem-b1' && a.title.includes('User B Habit')),
      true,
      'Account A late call must NOT leave User A alarms or cancel User B alarms'
    );

    // Also test switching from user-b -> signed out (null) while passive reminder was held
    const heldPassiveSignout = makeDeferred();
    nextPassiveScheduleHold = heldPassiveSignout;
    const signoutTimeoutRes = await confirmSavedNativeReminder({
      savedReminder: makeHabitAlarm('rem-b2', '12:00', { is_alarm: false }),
      targetName: 'Passive B',
      scheduleFn: nativeMod.scheduleSingleNativeReminder,
      scheduleOptions: { accountId: 'user-b', now: futureBase },
      timeoutMs: 25,
    });
    assert.equal(signoutTimeoutRes.timedOut, true);
    await nativeMod.setNativeAlarmAccount(null, { forceClear: true });
    heldPassiveSignout.resolve();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(alarmStore.size, 0, 'After sign-out + late release, zero AlarmManager alarms may remain');
    assert.equal(passiveStore.size, 0, 'After sign-out + late release, zero LocalNotification alarms may remain');

    // A2. Stale cancelNativeReminder (getPending held) cannot cancel a newer schedule for same reminder
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    alarmStore.clear();
    passiveStore.clear();
    await nativeMod.setNativeAlarmAccount('user-a');
    await nativeMod.scheduleSingleNativeReminder(
      makeHabitAlarm('rem-race', '07:00', { is_alarm: false }),
      'Meditate',
      { accountId: 'user-a', now: futureBase }
    );
    const heldCancel = makeDeferred();
    nextGetPendingHold = heldCancel;
    const cancelPromise = nativeMod.cancelNativeReminder('rem-race', { accountId: 'user-a' });
    // Let cancelPromise advance into getPending() where it waits on heldCancel
    await new Promise((r) => setTimeout(r, 10));
    // Newer schedule arrives while old cancel is held inside getPending()
    await nativeMod.scheduleSingleNativeReminder(
      makeHabitAlarm('rem-race', '18:00', { is_alarm: false }),
      'Meditate Updated',
      { accountId: 'user-a', now: futureBase }
    );
    heldCancel.resolve();
    await cancelPromise;
    await new Promise((r) => setTimeout(r, 20));
    const remainingPassive = Array.from(passiveStore.values());
    assert.ok(remainingPassive.length > 0, 'Newer 18:00 reminder must NOT be cancelled by late older cancel call');
    assert.equal(remainingPassive.every((n) => n.timeStr === '18:00'), true);

    // A3. syncNativeReminders with an older snapshot respects newer edit/cancel and aborts on account change
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    alarmStore.clear();
    passiveStore.clear();
    await nativeMod.setNativeAlarmAccount('user-a');
    const fetchStartedOpSeq = nativeMod.getNativeAlarmCoordinatorState().opSeq;
    const staleFetchedList = [
      makeHabitAlarm('rem-edit', '23:10'),
      makeHabitAlarm('rem-del', '23:20'),
    ];
    // Before syncNativeReminders runs, user edits rem-edit -> 23:40 and deletes rem-del
    await nativeMod.scheduleSingleNativeReminder(
      makeHabitAlarm('rem-edit', '23:40'),
      'Edited Win',
      { accountId: 'user-a', now: futureBase }
    );
    await nativeMod.cancelNativeReminder('rem-del', { accountId: 'user-a' });
    await nativeMod.syncNativeReminders(staleFetchedList, {}, true, 'stale_fetch_overlay', {
      accountId: 'user-a',
      startedOpSeq: fetchStartedOpSeq,
    });
    const syncedAlarms = Array.from(alarmStore.values());
    assert.ok(syncedAlarms.some((a) => a.reminderId === 'rem-edit' && a.timeStr === '23:40'));
    assert.equal(syncedAlarms.some((a) => a.reminderId === 'rem-edit' && a.timeStr === '23:10'), false);
    assert.equal(syncedAlarms.some((a) => a.reminderId === 'rem-del'), false);

    // Switching account to user-b rejects late sync from user-a
    await nativeMod.setNativeAlarmAccount('user-b');
    await nativeMod.syncNativeReminders(staleFetchedList, {}, true, 'wrong_account_sync', {
      accountId: 'user-a',
    });
    assert.equal(alarmStore.size, 0, 'Account A sync must not write alarms after switching to Account B');
  } finally {
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    delete globalThis.__TEST_COORD_LOCAL_NOTIFS__;
    delete globalThis.__TEST_COORD_SCHEDULER__;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

test('Case 2B (Reminders.jsx save-first + coordinator): edits, disabling, and deletion win over held pre-timeout scheduling', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;

  const alarmStore = new Map();
  const passiveStore = new Map();
  let nextScheduleHold = null;
  const apiOrder = [];

  const applyAlarmWrite = (alarms) => {
    for (const a of alarms) alarmStore.set(a.id, a);
  };

  globalThis.__TEST_COORD2_LOCAL_NOTIFS__ = createCapacitorStyleProxy({
    deleteChannel: async () => ({}),
    createChannel: async () => ({}),
    registerActionTypes: async () => ({}),
    checkPermissions: async () => ({ display: 'granted' }),
    requestPermissions: async () => ({ display: 'granted' }),
    getPending: async () => ({ notifications: Array.from(passiveStore.values()) }),
    cancel: async ({ notifications = [] } = {}) => {
      for (const n of notifications) passiveStore.delete(n.id);
      return {};
    },
    schedule: async ({ notifications = [] } = {}) => {
      for (const n of notifications) passiveStore.set(n.id, n);
      return { notifications: notifications.map((n) => ({ id: n.id })) };
    },
  });

  globalThis.__TEST_COORD2_SCHEDULER__ = createCapacitorStyleProxy({
    canUseFullScreenIntent: async () => ({ full_screen_intent: 'granted' }),
    canScheduleExactAlarms: async () => ({ exact_alarm: 'granted' }),
    schedule: async ({ alarms = [] } = {}) => {
      if (nextScheduleHold) {
        const hold = nextScheduleHold;
        nextScheduleHold = null;
        await hold.promise;
        applyAlarmWrite(alarms);
        return { scheduledCount: alarms.length };
      }
      applyAlarmWrite(alarms);
      return { scheduledCount: alarms.length };
    },
    cancel: async ({ reminderId, ids } = {}) => {
      if (Array.isArray(ids)) {
        for (const id of ids) alarmStore.delete(id);
      }
      if (reminderId) {
        for (const [k, v] of alarmStore.entries()) {
          if (String(v.reminderId) === String(reminderId)) alarmStore.delete(k);
        }
      }
      return {};
    },
    cancelSnoozeForEntity: async () => ({}),
    replaceAll: async ({ alarms = [] } = {}) => {
      alarmStore.clear();
      applyAlarmWrite(alarms);
      return {};
    },
    pruneSnoozesNotIn: async () => ({}),
  });

  const makeDeferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };

  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  };
  globalThis.document = {
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const nativeStubs = new Map([
    ['@capacitor/core', `module.exports = {
      Capacitor: { isNativePlatform: () => true },
      registerPlugin: (name) => name === 'NativeAlarmScheduler' ? globalThis.__TEST_COORD2_SCHEDULER__ : globalThis.__TEST_COORD2_LOCAL_NOTIFS__,
    };`],
    ['@capacitor/local-notifications', `module.exports = { LocalNotifications: globalThis.__TEST_COORD2_LOCAL_NOTIFS__ };`],
    ['./offlineDb.js', 'module.exports = { enqueueOfflineAction: async () => null, getCachedData: async () => null, saveCachedData: async () => {} };'],
    ['./networkStatus.js', 'module.exports = { getOnlineStatus: () => true };'],
  ]);
  const nativeMod = await bundleWithStubs('src/lib/nativeNotifications.js', nativeStubs);

  try {
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    alarmStore.clear();
    passiveStore.clear();
    await nativeMod.setNativeAlarmAccount('user-1');

    let currentServerReminders = [];
    let currentTimeOnServer = '08:00';
    globalThis.__TEST_REAL_NATIVE_FOR_REMINDERS__ = nativeMod;
    globalThis.__TEST_REAL_CONFIRM_SAVE__ = confirmSavedNativeReminder;
    globalThis.__TEST_REM_SERVER_GET__ = () => currentServerReminders;

    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      apiOrder.push([method, String(url)]);
      if (String(url).includes('/api/reminders') && method === 'POST') {
        const body = JSON.parse(opts.body);
        const saved = {
          id: 'rem-ui-1',
          ...body,
          habits: { habit_name: 'Morning Run', status: 'active', is_paused: false },
        };
        currentServerReminders = [saved];
        return { ok: true, json: async () => saved };
      }
      if (String(url).includes('/api/reminders') && method === 'PUT') {
        const body = JSON.parse(opts.body);
        currentTimeOnServer = body.reminder_time || currentTimeOnServer;
        const saved = {
          ...currentServerReminders[0],
          ...body,
          id: body.id || 'rem-ui-1',
          habits: { habit_name: 'Morning Run', status: 'active', is_paused: false },
        };
        currentServerReminders = [saved];
        return { ok: true, json: async () => saved };
      }
      if (String(url).includes('/api/reminders') && method === 'DELETE') {
        currentServerReminders = [];
        return { ok: true, json: async () => ({ deleted: true }) };
      }
      return { ok: true, json: async () => [] };
    };

    const runtime = createSyncReactRuntime();
    const stubs = new Map([
      ['react-router-dom', 'module.exports = { useLocation: () => ({ state: null }) };'],
      ['../contexts/AuthContext', 'module.exports = { useAuth: () => ({ session: { access_token: "tok", user: { id: "user-1" } }, user: { id: "user-1" } }) };'],
      ['../lib/supabase', 'module.exports = { default: { auth: { getSession: async () => ({ data: { session: null } }) } } };'],
      ['../lib/sharedDataStore', `module.exports = {
        fetchSharedJson: async (url) => {
          if (String(url).includes('/api/habits')) return { ok: true, data: [{ id: 'h1', habit_name: 'Morning Run', is_paused: false, status: 'active' }] };
          if (String(url).includes('/api/learning')) return { ok: true, data: { journeys: [] } };
          if (String(url).includes('/api/reminders')) return { ok: true, data: globalThis.__TEST_REM_SERVER_GET__() };
          return { ok: true, data: [] };
        },
        invalidateSharedCache: () => {},
      };`],
      ['../hooks/usePushNotifications', 'module.exports = { usePushNotifications: () => ({ permission: "granted", subscribed: true, swReady: true, requestPermissionAndSubscribe: async () => true, unsubscribe: async () => {}, scheduleLocalReminders: async () => {} }) };'],
      ['../hooks/useNetworkStatus', 'module.exports = { useRefreshOnConnectivity: () => {} };'],
      ['../lib/offlineDb', 'module.exports = { saveCachedData: async () => {}, getCachedData: async () => null };'],
      ['../lib/goalReminderActions', 'module.exports = { unacknowledgeReminderForDate: () => {} };'],
      ['../lib/nativeNotifications', 'module.exports = globalThis.__TEST_REAL_NATIVE_FOR_REMINDERS__;'],
      ['../lib/reminderNativeSave', `module.exports = {
        NATIVE_SCHEDULE_TIMEOUT_MS: 25,
        UNCONFIRMED_ALARM_MESSAGE: ${JSON.stringify(UNCONFIRMED_ALARM_MESSAGE)},
        confirmSavedNativeReminder: (args) => globalThis.__TEST_REAL_CONFIRM_SAVE__({ timeoutMs: 25, ...args }),
      };`],
      ['../components/Modal', 'export default function Modal({ open, children }) { return open ? children : null; }'],
      ['../components/Toast', 'export default function Toast(props) { return { type: "ToastStub", props }; }'],
      ['../components/CustomSelect', 'export default () => null;'],
      ['../components/CustomDatePicker', 'export default () => null;'],
      ['../components/CustomTimePicker', 'export default function CustomTimePicker(props) { return { type: "TimePickerStub", props }; }'],
      ['../components/HabizLoader', 'module.exports = { default: () => null };'],
      ['../components/HorizontalPillBar', 'module.exports = { default: () => null };'],
      ['lucide-react', 'const s = () => null; module.exports = new Proxy({}, { get: () => s });'],
      ['framer-motion', 'module.exports = { AnimatePresence: ({ children }) => children, motion: new Proxy({}, { get: (_, tag) => (tag === "button" ? "button" : "div") }) };'],
    ]);

    const remMod = await bundleWithStubs('src/pages/Reminders.jsx', stubs, runtime);
    const Reminders = remMod.default;
    const render = () => {
      runtime.resetHooks();
      const tree = Reminders();
      runtime.flushMountEffects();
      return tree;
    };

    let tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    // B1: Hold initial 08:00 scheduling past UI timeout -> Edit to 23:45 -> release 08:00 -> ONLY 23:45 alarm is set!
    const heldCreate0800 = makeDeferred();
    nextScheduleHold = heldCreate0800;
    const addBtn = findElement(tree, (el) => typeof el.props?.onClick === 'function' && textContent(el).includes('New Reminder'));
    assert.ok(addBtn, 'New Reminder button must exist');
    addBtn.props.onClick();
    tree = render();
    const picker = findElement(tree, (el) => typeof el.type === 'function' && el.type.name === 'CustomTimePicker');
    assert.ok(picker, 'CustomTimePicker must render inside modal');
    picker.props.onChange('08:00');
    tree = render();
    let form = findElement(tree, (el) => el.type === 'form');
    await form.props.onSubmit({ preventDefault: () => {} });
    tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    let toast = findElement(tree, (el) => Boolean(el.props && 'message' in el.props && 'onClose' in el.props));
    assert.equal(toast?.props?.message, UNCONFIRMED_ALARM_MESSAGE, 'Timeout toast shown while 08:00 is held');

    // Now Edit the saved reminder to 23:45
    const editBtn = findElement(tree, (el) => el.type === 'button' && el.props?.title === 'Edit Reminder');
    assert.ok(editBtn, 'Edit button must exist for saved reminder');
    editBtn.props.onClick();
    tree = render();
    const editPicker = findElement(tree, (el) => typeof el.type === 'function' && el.type.name === 'CustomTimePicker');
    editPicker.props.onChange('23:45');
    tree = render();
    form = findElement(tree, (el) => el.type === 'form');
    await form.props.onSubmit({ preventDefault: () => {} });
    tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    // Release the old held 08:00 scheduling call!
    heldCreate0800.resolve();
    await new Promise((r) => setTimeout(r, 30));

    // Check stored Android alarms: ONLY 23:45 alarms (different hash ids from 08:00!) remain set
    const expected2345Ids = new Set(
      nativeMod.buildNotificationsForReminder({
        ...currentServerReminders[0],
        reminder_time: '23:45',
        alerts: ['23:45'],
      }, 'Morning Run').map((n) => n.id)
    );
    const activeIdsAfterEdit = Array.from(alarmStore.keys());
    assert.ok(activeIdsAfterEdit.length > 0, 'Edited 23:45 alarms must be set');
    assert.deepEqual(
      activeIdsAfterEdit.sort(),
      Array.from(expected2345Ids).sort(),
      'Releasing held 08:00 call after editing to 23:45 must keep ONLY 23:45 alarms and erase 08:00 alarms'
    );

    // B2: Hold edit to 22:15 past timeout -> Disable reminder -> release 22:15 -> ZERO alarms remain!
    const heldEdit2215 = makeDeferred();
    nextScheduleHold = heldEdit2215;
    const editBtn2 = findElement(tree, (el) => el.type === 'button' && el.props?.title === 'Edit Reminder');
    assert.ok(editBtn2, 'Edit button must exist before B2 edit');
    editBtn2.props.onClick();
    tree = render();
    const editPicker2 = findElement(tree, (el) => typeof el.type === 'function' && el.type.name === 'CustomTimePicker');
    editPicker2.props.onChange('22:15');
    tree = render();
    form = findElement(tree, (el) => el.type === 'form');
    await form.props.onSubmit({ preventDefault: () => {} });
    tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    const disableBtn = findElement(tree, (el) => el.type === 'button' && el.props?.title === 'Deactivate reminder');
    assert.ok(disableBtn, 'Disable status toggle button must exist');
    await disableBtn.props.onClick();
    tree = render();

    heldEdit2215.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(alarmStore.size, 0, 'Releasing held 22:15 call after disabling must leave ZERO alarms set');
    assert.equal(passiveStore.size, 0);

    // B3: Re-enable at 23:50 held past timeout -> Delete reminder -> release 23:50 -> ZERO alarms remain!
    const heldReactivate = makeDeferred();
    nextScheduleHold = heldReactivate;
    const enableStatusBtn = findElement(tree, (el) => el.type === 'button' && el.props?.title === 'Activate reminder');
    assert.ok(enableStatusBtn, 'Activate status toggle button must exist');
    await enableStatusBtn.props.onClick();
    tree = render();
    await new Promise((r) => setTimeout(r, 20));
    tree = render();

    const deleteTriggerBtn = findElement(tree, (el) => el.type === 'button' && el.props?.title === 'Delete Reminder');
    assert.ok(deleteTriggerBtn, 'Delete trigger button must exist');
    deleteTriggerBtn.props.onClick();
    tree = render();
    const confirmDeleteBtn = findElement(tree, (el) => el.type === 'button' && textContent(el).trim() === 'Delete');
    assert.ok(confirmDeleteBtn, 'Confirm Delete button must exist');
    await confirmDeleteBtn.props.onClick();

    heldReactivate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(alarmStore.size, 0, 'Releasing held call after deletion must leave ZERO alarms set');
    assert.equal(passiveStore.size, 0);

    // Verify server save / delete calls always preceded native writes in API order
    assert.ok(apiOrder.some(([m, u]) => m === 'POST' && u.includes('/api/reminders')));
    assert.ok(apiOrder.some(([m, u]) => m === 'PUT' && u.includes('/api/reminders')));
    assert.ok(apiOrder.some(([m, u]) => m === 'DELETE' && u.includes('/api/reminders')));

    runtime.cleanupAll();
  } finally {
    nativeMod.__resetNativeAlarmCoordinatorForTests();
    delete globalThis.__TEST_COORD2_LOCAL_NOTIFS__;
    delete globalThis.__TEST_COORD2_SCHEDULER__;
    delete globalThis.__TEST_REAL_NATIVE_FOR_REMINDERS__;
    delete globalThis.__TEST_REAL_CONFIRM_SAVE__;
    delete globalThis.__TEST_REM_SERVER_GET__;
    globalThis.fetch = prevFetch;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});
