import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import webPush from 'web-push';
import supabase from '../api/_routes/db-client.js';
import pushSendHandler from '../api/_routes/push-send.js';
import * as goalReminderUtils from '../src/lib/goalReminderUtils.js';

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

test('G2: null/empty days_before_deadline defaults to 0 ("On due date") across label, getDeadlineFireDateYMD, Reminders.jsx, and push-send', async (t) => {
  assert.equal(typeof goalReminderUtils.getEffectiveDaysBeforeDeadline, 'function');
  assert.equal(typeof goalReminderUtils.formatDeadlineScheduleLabel, 'function');

  for (const emptyVal of [null, undefined, '', 0]) {
    const rem = {
      reminder_mode: 'deadline_proximity',
      days_before_deadline: emptyVal,
      target_date: '2026-12-20',
    };
    assert.equal(goalReminderUtils.getDeadlineFireDateYMD(rem), '2026-12-20');
    const label = goalReminderUtils.formatDeadlineScheduleLabel(rem, '9:00 AM');
    assert.ok(label.startsWith('On due date'), `Expected "On due date" for days_before_deadline=${String(emptyVal)}, got: ${label}`);
    assert.ok(label.includes('20 Dec 2026'));
  }

  const label3 = goalReminderUtils.formatDeadlineScheduleLabel(
    { reminder_mode: 'deadline_proximity', days_before_deadline: 3, target_date: '2026-12-20' },
    '9:00 AM'
  );
  assert.equal(label3, '3 days before deadline (17 Dec 2026) at 9:00 AM');

  const pushSrc = fs.readFileSync(path.join(ROOT, 'api', '_routes', 'push-send.js'), 'utf8');
  assert.ok(pushSrc.includes('getEffectiveDaysBeforeDeadline'), 'push-send.js must share getEffectiveDaysBeforeDeadline');

  // Verify push-send fires ON target_date (2026-12-20) when days_before_deadline is null
  const origSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret';
  t.after(() => { process.env.CRON_SECRET = origSecret; });

  const sentPayloads = [];
  t.mock.method(webPush, 'sendNotification', async (sub, payload) => {
    sentPayloads.push(JSON.parse(payload));
    return { statusCode: 201 };
  });

  const goalRem = {
    id: 'rem-due',
    user_id: 'u1',
    target_type: 'goal',
    goal_id: 'g1',
    reminder_mode: 'deadline_proximity',
    days_before_deadline: null,
    reminder_time: '09:00',
    alerts: ['09:00'],
    notification_status: 'Active',
    goals: { id: 'g1', goal_name: 'Launch App', target_date: '2026-12-20', status: 'In Progress' },
  };
  const state = {
    reminders: [goalRem],
    push_subscriptions: [
      { id: 's1', user_id: 'u1', endpoint: 'https://push.test/u1', subscription: { endpoint: 'https://push.test/u1' }, timezone: 'UTC' },
    ],
    goal_milestones: [],
    habit_tracking: [],
  };

  t.mock.method(supabase, 'from', (table) => {
    const chain = {
      select() { return chain; },
      eq() { return chain; },
      in() { return chain; },
      order() { return chain; },
      range(from) { return Promise.resolve({ data: from > 0 ? [] : state[table] || [], error: null }); },
      then(resolve, reject) { return Promise.resolve({ data: state[table] || [], error: null }).then(resolve, reject); },
    };
    return chain;
  });

  await withMockedClock('2026-12-20T09:00:00.000Z', async () => {
    const res = createMockRes();
    await pushSendHandler({ method: 'GET', headers: { 'x-cron-secret': 'test-cron-secret' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.sent, 1);
    assert.match(sentPayloads[0].body, /Today is the target deadline/);
  });
});

function createSyncReactRuntime() {
  const states = [];
  const refs = [];
  const pendingEffects = [];
  let stateIdx = 0;
  let refIdx = 0;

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
      pendingEffects.push(fn);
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
      pendingEffects.length = 0;
    },
    flushEffects() {
      const list = pendingEffects.splice(0, pendingEffects.length);
      for (const fn of list) {
        fn();
      }
    },
  };
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      try {
        return collectText(node.type(node.props || {}));
      } catch {
        return collectText(node.props?.children);
      }
    }
    return collectText(node.props?.children);
  }
  return '';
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

function findButtonByText(tree, needle, { exact = false } = {}) {
  return findElement(tree, (el) => {
    if (el?.type !== 'button') return false;
    const text = collectText(el).replace(/\s+/g, ' ').trim();
    return exact ? text === needle : text.includes(needle);
  });
}

test('Reminders.jsx sets days_before_deadline to 0 on initial state, openAdd, and resets to 0 when mode becomes deadline', async (t) => {
  const virtualStubs = new Map([
    ['react-router-dom', 'module.exports = { useLocation: () => ({ state: null }) };'],
    ['../contexts/AuthContext', 'module.exports = { useAuth: () => ({ session: { access_token: "tok", user: { id: "u1" } }, user: { id: "u1" } }) };'],
    ['../lib/supabase', 'module.exports = { default: {} };'],
    ['../components/Modal', 'module.exports = { default: function Modal({ open, children }) { return open ? children : null; } };'],
    ['../components/Toast', 'module.exports = { default: function Toast() { return null; } };'],
    ['../components/CustomSelect', 'module.exports = { default: function CustomSelect({ children, ...rest }) { return { type: "select", props: { ...rest, children } }; } };'],
    ['../components/CustomDatePicker', 'module.exports = { default: function CustomDatePicker() { return null; } };'],
    ['../components/CustomTimePicker', 'module.exports = { default: function CustomTimePicker() { return null; } };'],
    ['../components/HabizLoader', 'module.exports = { default: function HabizLoader() { return null; } };'],
    ['../components/HorizontalPillBar', 'module.exports = { default: function HorizontalPillBar() { return null; } };'],
    ['lucide-react', 'const stub = () => null; module.exports = new Proxy({}, { get: () => stub });'],
    ['framer-motion', 'module.exports = { AnimatePresence: ({ children }) => children, motion: new Proxy({}, { get: (_, tag) => (tag === "button" ? "button" : "div") }) };'],
    ['../hooks/usePushNotifications', 'module.exports = { usePushNotifications: () => ({ permission: "granted", subscribed: true, swReady: true, requestPermissionAndSubscribe: async () => true, unsubscribe: async () => {}, scheduleLocalReminders: async () => {} }) };'],
    ['../hooks/useNetworkStatus', 'module.exports = { useRefreshOnConnectivity: () => {} };'],
    ['../lib/offlineDb', 'module.exports = { saveCachedData: async () => {}, getCachedData: async () => null };'],
    ['../lib/nativeNotifications', 'module.exports = { isNative: false, scheduleSingleNativeReminder: async () => {}, cancelNativeReminder: async () => {}, checkExactAlarmPermission: async () => true, requestExactAlarmPermission: async () => true, getAlarmPermissionStatus: async () => ({ exactAlarm: "granted" }), getNextFireTime: () => null, NativeAlarmScheduler: null };'],
    ['../lib/goalReminderActions', 'module.exports = { unacknowledgeReminderForDate: () => {} };'],
  ]);

  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'pages', 'Reminders.jsx')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [{
      name: 'reminders-test-stubs',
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

  const { react, jsxRuntime, states, resetHooks, flushEffects } = createSyncReactRuntime();
  const nodeRequire = createRequire(import.meta.url);
  const customRequire = (id) => {
    if (id === 'react') return react;
    if (id === 'react/jsx-runtime') return jsxRuntime;
    return nodeRequire(id);
  };
  const mod = { exports: {} };
  const fn = new Function('require', 'exports', 'module', built.outputFiles[0].text);
  fn(customRequire, mod.exports, mod);
  const Reminders = mod.exports.default;

  const getFormState = () => states.find((s) => s && typeof s === 'object' && 'days_before_deadline' in s && 'reminder_mode' in s);

  const origWindow = globalThis.window;
  const origLocalStorage = globalThis.localStorage;
  globalThis.window = globalThis.window || { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, CustomEvent: globalThis.CustomEvent || class {} };
  globalThis.localStorage = globalThis.localStorage || { getItem() { return null; }, setItem() {}, removeItem() {} };
  t.after(() => {
    if (origWindow === undefined) delete globalThis.window; else globalThis.window = origWindow;
    if (origLocalStorage === undefined) delete globalThis.localStorage; else globalThis.localStorage = origLocalStorage;
  });

  const render = () => {
    resetHooks();
    return Reminders();
  };

  // Mock fetch BEFORE initial render + flushEffects so loading flips to false
  const postCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const u = String(url);
    if (options.method === 'POST' && u.includes('/api/reminders')) {
      const payload = JSON.parse(options.body);
      postCalls.push(payload);
      return {
        ok: true,
        json: async () => ({ id: 'rem-new', ...payload }),
      };
    }
    if (u.includes('/api/habits')) {
      return { ok: true, json: async () => [{ id: 'h1', habit_name: 'Read', status: 'active' }] };
    }
    if (u.includes('/api/goals')) {
      return { ok: true, json: async () => [{ id: 'g1', goal_name: 'Launch App', status: 'In Progress', target_date: '2099-12-20' }] };
    }
    if (u.includes('/api/learning')) {
      return { ok: true, json: async () => ({ journeys: [{ id: 'j1', title: 'JS', status: 'In Progress', target_date: '2099-12-25' }] }) };
    }
    return { ok: true, json: async () => [] };
  };
  t.after(() => { globalThis.fetch = origFetch; });

  // 1. Initial form state must start with days_before_deadline === 0 (was 1)
  let tree = render();
  assert.equal(getFormState().days_before_deadline, 0, 'Initial form state days_before_deadline must be 0');

  flushEffects();
  await new Promise((r) => setTimeout(r, 20));
  tree = render();

  // 2. Click "New Reminder" -> calls openAdd('habit'), opening modal with days_before_deadline === 0
  const newBtn = findButtonByText(tree, 'New Reminder');
  assert.ok(newBtn, 'New Reminder button should render after loading completes');
  newBtn.props.onClick();
  tree = render();
  assert.equal(getFormState().days_before_deadline, 0, 'openAdd() must set days_before_deadline to 0');

  // 3. Switch Target Type to "Goal" -> mode becomes deadline_proximity and days_before_deadline stays/resets to 0
  const goalTypeBtn = findButtonByText(tree, 'Goal', { exact: true });
  assert.ok(goalTypeBtn, 'Goal target type button should render');
  goalTypeBtn.props.onClick();
  tree = render();
  assert.equal(getFormState().reminder_mode, 'deadline_proximity');
  assert.equal(getFormState().days_before_deadline, 0, 'Switching target type to Goal (deadline mode) must set days_before_deadline to 0');

  const onTargetBtn = findButtonByText(tree, 'On Target Date');
  const oneDayBtn = findButtonByText(tree, '1 Day Before');
  assert.ok(onTargetBtn?.props?.className?.includes('bg-[#3d7a75]'), '"On Target Date" button must be highlighted by default');
  assert.equal(Boolean(oneDayBtn?.props?.className?.includes('bg-[#3d7a75]')), false, '"1 Day Before" button must not be highlighted by default');

  // 4. Select "3 Days Before", then switch mode to Recurring Routine and back to Deadline Alert -> resets to 0
  const threeDaysBtn = findButtonByText(tree, '3 Days Before');
  assert.ok(threeDaysBtn, '3 Days Before button should render');
  threeDaysBtn.props.onClick();
  tree = render();
  assert.equal(getFormState().days_before_deadline, 3);

  const scheduledBtn = findButtonByText(tree, 'Recurring Routine');
  assert.ok(scheduledBtn, 'Recurring Routine button should render');
  scheduledBtn.props.onClick();
  tree = render();
  assert.equal(getFormState().reminder_mode, 'scheduled');

  const deadlineAlertBtn = findButtonByText(tree, 'Deadline Alert');
  assert.ok(deadlineAlertBtn, 'Deadline Alert button should render');
  deadlineAlertBtn.props.onClick();
  tree = render();
  assert.equal(getFormState().reminder_mode, 'deadline_proximity');
  assert.equal(getFormState().days_before_deadline, 0, 'Switching mode back to Deadline Alert must reset days_before_deadline to 0');
  assert.ok(findButtonByText(tree, 'On Target Date')?.props?.className?.includes('bg-[#3d7a75]'), '"On Target Date" must become active after resetting to deadline mode');

  // 5. Select "7 Days Before", switch Target Type to Habit -> Goal -> resets to 0
  findButtonByText(tree, '7 Days Before').props.onClick();
  tree = render();
  assert.equal(getFormState().days_before_deadline, 7);

  findButtonByText(tree, 'Habit', { exact: true }).props.onClick();
  tree = render();
  assert.equal(getFormState().reminder_mode, 'scheduled');

  findButtonByText(tree, 'Goal', { exact: true }).props.onClick();
  tree = render();
  assert.equal(getFormState().reminder_mode, 'deadline_proximity');
  assert.equal(getFormState().days_before_deadline, 0, 'Switching target back to Goal (deadline mode) must reset days_before_deadline to 0');

  // 6. Submit form -> POST payload carries days_before_deadline: 0
  const formEl = findElement(tree, (el) => el?.type === 'form' && typeof el?.props?.onSubmit === 'function');
  assert.ok(formEl, 'Modal form element should render');
  await formEl.props.onSubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].reminder_mode, 'deadline_proximity');
  assert.equal(postCalls[0].days_before_deadline, 0, 'Submitted deadline reminder payload must send days_before_deadline: 0');
});

