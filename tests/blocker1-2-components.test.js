import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function createMiniDomEnvironment() {
  class MiniEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.immediatePropagationStopped = false;
      this.detail = init.detail;
      this.key = init.key;
      this.target = null;
      this.currentTarget = null;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
    stopImmediatePropagation() {
      this.immediatePropagationStopped = true;
      this.propagationStopped = true;
    }
  }

  class MiniEventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event) {
      if (!event.target) event.target = this;
      let cur = this;
      while (cur) {
        event.currentTarget = cur;
        const set = cur._listeners?.get(event.type);
        if (set) {
          for (const fn of Array.from(set)) {
            fn.call(cur, event);
            if (event.immediatePropagationStopped) break;
          }
        }
        if (!event.bubbles || event.propagationStopped) break;
        cur = cur.parentNode || null;
      }
      return !event.defaultPrevented;
    }
  }

  class MiniNode extends MiniEventTarget {
    constructor(nodeType, nodeName, ownerDocument = null) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 && idx < this.parentNode.childNodes.length - 1 ? this.parentNode.childNodes[idx + 1] : null;
    }
    appendChild(child) {
      return this.insertBefore(child, null);
    }
    insertBefore(child, refNode) {
      if (child.nodeType === 11) {
        for (const fragChild of [...child.childNodes]) {
          this.insertBefore(fragChild, refNode);
        }
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (refNode && this.childNodes.includes(refNode)) {
        const idx = this.childNodes.indexOf(refNode);
        this.childNodes.splice(idx, 0, child);
      } else {
        this.childNodes.push(child);
      }
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue || '';
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this.childNodes.forEach((c) => { c.parentNode = null; });
      this.childNodes = [];
      if (val !== undefined && val !== null && String(val) !== '') {
        this.appendChild(this.ownerDocument.createTextNode(String(val)));
      }
    }
  }

  class MiniElement extends MiniNode {
    constructor(tagName, ownerDocument) {
      super(1, String(tagName).toUpperCase(), ownerDocument);
      this.tagName = String(tagName).toUpperCase();
      this.localName = String(tagName).toLowerCase();
      this.attributes = new Map();
      this.style = {};
      this.className = '';
      this.disabled = false;
      this.value = '';
      this.checked = false;
      this.classList = {
        add: () => {},
        remove: () => {},
        contains: () => false,
      };
    }
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      const strVal = String(value);
      this.attributes.set(key, strVal);
      if (key === 'disabled') this.disabled = true;
      if (key === 'value') this.value = strVal;
      if (key === 'class') this.className = strVal;
    }
    getAttribute(name) {
      const key = String(name).toLowerCase();
      if (key === 'class' && this.className && !this.attributes.has('class')) return this.className;
      return this.attributes.has(key) ? this.attributes.get(key) : null;
    }
    removeAttribute(name) {
      const key = String(name).toLowerCase();
      this.attributes.delete(key);
      if (key === 'disabled') this.disabled = false;
      if (key === 'class') this.className = '';
    }
    hasAttribute(name) {
      return this.attributes.has(String(name).toLowerCase());
    }
    getBoundingClientRect() {
      return { top: 100, bottom: 200, left: 0, right: 200, width: 200, height: 40 };
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {}
    closest() { return null; }
    click() {
      if (this.disabled) return;
      this.dispatchEvent(new MiniEvent('click', { bubbles: true, cancelable: true }));
    }
    querySelectorAll(selector) {
      const matches = [];
      const walk = (node) => {
        for (const ch of node.childNodes) {
          if (ch.nodeType === 1) {
            if (matchesSimpleSelector(ch, selector)) matches.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return matches;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchesSimpleSelector(el, selector) {
    return selector.split(',').some((part) => {
      const s = part.trim();
      if (s === '*') return true;
      const attrMatch = s.match(/^([a-zA-Z0-9*]*)\[([^\]*=]+)(\*)?="([^"]*)"\]$/)
        || s.match(/^([a-zA-Z0-9*]*)\[([^\]*=]+)\]$/);
      if (attrMatch) {
        const [, tag, attr, op, val] = attrMatch;
        if (tag && tag !== '*' && el.localName !== tag.toLowerCase()) return false;
        const actual = el.getAttribute(attr);
        if (actual === null) return false;
        if (val === undefined) return true;
        return op === '*' ? actual.includes(val) : actual === val;
      }
      if (/^[a-zA-Z0-9-]+$/.test(s)) {
        return el.localName === s.toLowerCase();
      }
      return false;
    });
  }

  class MiniDocument extends MiniNode {
    constructor() {
      super(9, '#document', null);
      this.ownerDocument = this;
      this.documentElement = new MiniElement('html', this);
      this.head = new MiniElement('head', this);
      this.body = new MiniElement('body', this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag) { return new MiniElement(tag, this); }
    createElementNS(_ns, tag) { return new MiniElement(tag, this); }
    createTextNode(text) {
      const n = new MiniNode(3, '#text', this);
      n.nodeValue = String(text ?? '');
      return n;
    }
    createComment(text) {
      const n = new MiniNode(8, '#comment', this);
      n.nodeValue = String(text ?? '');
      return n;
    }
    createDocumentFragment() {
      return new MiniNode(11, '#document-fragment', this);
    }
    getElementById(id) {
      return this.documentElement.querySelectorAll('*').find((el) => el.getAttribute('id') === id) || null;
    }
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
    querySelector(sel) { return this.documentElement.querySelector(sel); }
  }

  class DummyIFrameElement extends MiniElement {}
  class DummySVGElement extends MiniElement {}

  class MiniWindow extends MiniEventTarget {
    constructor(document, indexedDBMock) {
      super();
      this.document = document;
      document.defaultView = this;
      this.window = this;
      this.navigator = { onLine: true, userAgent: 'node-component-test' };
      this.innerHeight = 800;
      this.innerWidth = 360;
      this.indexedDB = indexedDBMock;
      this.localStorage = createMemoryStorage();
      this.Event = MiniEvent;
      this.CustomEvent = MiniEvent;
      this.MouseEvent = MiniEvent;
      this.HTMLElement = MiniElement;
      this.Element = MiniElement;
      this.Node = MiniNode;
      this.DocumentFragment = MiniNode;
      this.HTMLIFrameElement = DummyIFrameElement;
      this.SVGElement = DummySVGElement;
      this.HTMLInputElement = MiniElement;
      this.HTMLTextAreaElement = MiniElement;
      this.HTMLSelectElement = MiniElement;
      this.getComputedStyle = () => ({ getPropertyValue: () => '' });
      this.scrollTo = () => {};
    }
  }

  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(String(k), String(v)); },
      removeItem: (k) => { map.delete(String(k)); },
      clear: () => { map.clear(); },
    };
  }

  const cachedMap = new Map();
  let holdIdbGetResolvers = null;
  const makeIdbReq = (fn) => {
    const req = { result: undefined, onsuccess: null, onerror: null };
    const run = () => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    };
    queueMicrotask(() => {
      if (holdIdbGetResolvers) {
        holdIdbGetResolvers.push(run);
      } else {
        run();
      }
    });
    return req;
  };
  const dbInstance = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = { oncomplete: null, onerror: null };
      tx.objectStore = () => ({
        put(rec) {
          cachedMap.set(rec.cacheKey, structuredClone(rec));
          queueMicrotask(() => tx.oncomplete?.());
        },
        delete(key) {
          cachedMap.delete(key);
        },
        get(key) {
          return makeIdbReq(() => (cachedMap.has(key) ? structuredClone(cachedMap.get(key)) : null));
        },
        index() {
          return {
            getAll(userId) {
              return makeIdbReq(() =>
                Array.from(cachedMap.values())
                  .filter((r) => r.userId === userId)
                  .map((r) => structuredClone(r))
              );
            },
          };
        },
      });
      return tx;
    },
  };
  const indexedDBMock = {
    open() {
      const req = { result: dbInstance, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  const document = new MiniDocument();
  const window = new MiniWindow(document, indexedDBMock);

  return {
    document,
    window,
    cachedMap,
    MiniEvent,
    pauseIdbReads() {
      holdIdbGetResolvers = [];
      return () => {
        const queued = holdIdbGetResolvers || [];
        holdIdbGetResolvers = null;
        queued.forEach((fn) => fn());
      };
    },
    installGlobals() {
      const saved = {
        window: globalThis.window,
        document: globalThis.document,
        navigator: globalThis.navigator,
        indexedDB: globalThis.indexedDB,
        localStorage: globalThis.localStorage,
        Node: globalThis.Node,
        Element: globalThis.Element,
        HTMLElement: globalThis.HTMLElement,
        Event: globalThis.Event,
        CustomEvent: globalThis.CustomEvent,
        MouseEvent: globalThis.MouseEvent,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
        IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
      };
      globalThis.window = window;
      globalThis.document = document;
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: window.navigator });
      globalThis.indexedDB = indexedDBMock;
      globalThis.localStorage = window.localStorage;
      globalThis.Node = MiniNode;
      globalThis.Element = MiniElement;
      globalThis.HTMLElement = MiniElement;
      globalThis.Event = MiniEvent;
      globalThis.CustomEvent = MiniEvent;
      globalThis.MouseEvent = MiniEvent;
      const pendingRafs = new Set();
      globalThis.requestAnimationFrame = (cb) => {
        const id = setTimeout(() => {
          pendingRafs.delete(id);
          cb(Date.now());
        }, 0);
        pendingRafs.add(id);
        return id;
      };
      globalThis.cancelAnimationFrame = (id) => {
        pendingRafs.delete(id);
        clearTimeout(id);
      };
      globalThis.IS_REACT_ACT_ENVIRONMENT = true;
      return () => {
        for (const id of pendingRafs) clearTimeout(id);
        pendingRafs.clear();
        for (const [k, v] of Object.entries(saved)) {
          if (k === 'navigator') {
            Object.defineProperty(globalThis, 'navigator', { configurable: true, value: v });
          } else if (v === undefined) {
            delete globalThis[k];
          } else {
            globalThis[k] = v;
          }
        }
      };
    },
  };
}

let compiledBundlePromise = null;
async function loadComponentTestBundle() {
  if (!compiledBundlePromise) {
    compiledBundlePromise = (async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habiz-comp-test-'));
      process.once('exit', () => {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      });
      const entryFile = path.join(tmpDir, 'entry.js');
      const outFile = path.join(tmpDir, 'bundle.mjs');
      fs.writeFileSync(
        entryFile,
        `
        export { default as FocusTimerModal } from ${JSON.stringify(path.join(ROOT, 'src/components/FocusTimerModal.jsx'))};
        export { default as Goals } from ${JSON.stringify(path.join(ROOT, 'src/pages/Goals.jsx'))};
        export * from ${JSON.stringify(path.join(ROOT, 'src/lib/offlineDb.js'))};
        export * from ${JSON.stringify(path.join(ROOT, 'src/lib/sharedDataStore.js'))};
        `
      );

      await esbuild.build({
        entryPoints: [entryFile],
        outfile: outFile,
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        jsx: 'automatic',
        plugins: [
          {
            name: 'test-shims',
            setup(build) {
              build.onResolve({ filter: /^(react|react\/jsx-runtime|react\/jsx-dev-runtime|react-dom|react-dom\/client)$/ }, (args) => ({
                path: import.meta.resolve(args.path),
                external: true,
              }));
              build.onResolve({ filter: /AuthContext(\.jsx)?$/ }, () => ({
                path: 'auth-context-shim',
                namespace: 'shim',
              }));
              build.onResolve({ filter: /networkStatus(\.js)?$/ }, () => ({
                path: 'network-status-shim',
                namespace: 'shim',
              }));
              build.onResolve({ filter: /^(react-router-dom|canvas-confetti|@capacitor\/core|lucide-react|framer-motion)$/ }, (args) => ({
                path: args.path,
                namespace: 'shim',
              }));
              build.onLoad({ filter: /.*/, namespace: 'shim' }, (args) => {
                if (args.path === 'auth-context-shim') {
                  return {
                    contents: `export function useAuth() { return globalThis.__TEST_AUTH_STATE__ || { user: null, session: null }; }`,
                    loader: 'js',
                  };
                }
                if (args.path === 'network-status-shim') {
                  return {
                    contents: `
                    export function getOnlineStatus() { return globalThis.__TEST_ONLINE__ !== false; }
                    export function getConnectionDetail() { return 'online'; }
                    export function subscribeConnectivity(cb) { cb({ isOnline: true, isChecking: false }); return () => {}; }
                    export async function verifyServerReachability() { return true; }
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === 'react-router-dom') {
                  return {
                    contents: `export function useNavigate() { return () => {}; } export function useLocation() { return { pathname: '/goals' }; }`,
                    loader: 'js',
                  };
                }
                if (args.path === 'canvas-confetti') {
                  return { contents: `export default function confetti() {}`, loader: 'js' };
                }
                if (args.path === '@capacitor/core') {
                  return { contents: `export const Capacitor = { isNativePlatform: () => false };\nexport const registerPlugin = () => ({});\nexport class WebPlugin {}`, loader: 'js' };
                }
                if (args.path === 'framer-motion') {
                  return {
                    contents: `
                    import React from 'react';
                    export const motion = new Proxy({}, {
                      get: (_, tag) => ({ children, ...rest }) => {
                        const clean = {};
                        for (const [k, v] of Object.entries(rest)) {
                          if (!['initial','animate','exit','transition','whileHover','whileTap','layout','layoutId'].includes(k)) clean[k] = v;
                        }
                        return React.createElement(String(tag), clean, children);
                      }
                    });
                    export function AnimatePresence({ children }) { return children || null; }
                    `,
                    loader: 'js',
                  };
                }
                if (args.path === 'lucide-react') {
                  return {
                    contents: `
                    import React from 'react';
                    const Icon = (props) => React.createElement('span', { 'data-icon': props['aria-hidden'] ? 'hidden' : 'icon' });
                    ${['Play','Pause','RotateCcw','CheckCircle','CheckCircle2','Clock','Volume2','Sparkles','Undo2','X','ChevronDown','Check','Plus','Target','AlertCircle','AlertTriangle','XCircle','ChevronLeft','ChevronRight','Search','Filter','Layers','Activity','Flame','ShieldAlert','Pencil','Trash2','Calendar','TrendingUp','TrendingDown','Bell','PauseCircle','Circle','Minus','BookOpen','Heart','Zap','Shield','Trophy','RefreshCw'].map((n) => `export const ${n} = Icon;`).join('\n')}
                    `,
                    loader: 'js',
                  };
                }
                return null;
              });
            },
          },
        ],
      });

      const mod = await import(pathToFileURL(outFile).href);
      return { mod, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
    })();
  }
  return compiledBundlePromise;
}

function findButtonsByText(root, regex) {
  return root.querySelectorAll('button').filter((b) => regex.test(b.textContent));
}

function findElementWithText(root, regex) {
  return root.querySelectorAll('*').find((el) => regex.test(el.textContent));
}

test('Blocker 1 (component): FocusTimerModal stops countdown and shows removal message when running habit A is paused with B due, without completing A or B', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const { mod } = await loadComponentTestBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);

  t.after(async () => {
    await act(async () => {
      root.unmount();
    });
    restoreGlobals();
  });

  const habitA = { id: 'hab-a', habit_name: 'Habit A', category: 'Health', target_frequency: 'Daily', timer_duration: 1, status: 'active' };
  const habitB = { id: 'hab-b', habit_name: 'Habit B', category: 'Mind', target_frequency: 'Daily', timer_duration: 1, status: 'active' };
  const completionCalls = [];

  await act(async () => {
    root.render(
      React.createElement(mod.FocusTimerModal, {
        open: true,
        onClose: () => {},
        habits: [habitA, habitB],
        tracking: [],
        onCompleteHabit: async (h) => {
          completionCalls.push(h.id);
          return { ok: true };
        },
      })
    );
  });

  // Start countdown on Habit A
  const startBtn = findButtonsByText(dom.document.body, /Start Focus/)[0];
  assert.ok(startBtn, 'Start Focus button must render');
  await act(async () => {
    startBtn.click();
  });

  assert.ok(findButtonsByText(dom.document.body, /Pause/).length > 0, 'Countdown must be running');

  // Pause Habit A while countdown is running, with Habit B still due
  await act(async () => {
    root.render(
      React.createElement(mod.FocusTimerModal, {
        open: true,
        onClose: () => {},
        habits: [{ ...habitA, status: 'paused' }, habitB],
        tracking: [],
        onCompleteHabit: async (h) => {
          completionCalls.push(h.id);
          return { ok: true };
        },
      })
    );
  });

  // Countdown must stop immediately, show the removal message, and write zero completions for A or B
  assert.equal(findButtonsByText(dom.document.body, /Pause/).length, 0, 'Countdown must stop (no Pause button)');
  assert.ok(findButtonsByText(dom.document.body, /Start Focus/).length > 0, 'Timer must return to stopped Start Focus state');
  assert.ok(
    findElementWithText(dom.document.body, /This habit was removed, timer stopped/),
    'Must show "This habit was removed, timer stopped"'
  );
  assert.deepEqual(completionCalls, [], 'Must NOT complete Habit A or Habit B');

  // Verify the complete button stays disabled until user/idle picks another habit
  const completeNowBtn = dom.document.body.querySelector('button[title="No saved habit selected"]');
  assert.ok(completeNowBtn?.disabled, 'Habit B must NOT be auto-selected while removed notice stops the run');
});

test('Blocker 1 (component): FocusTimerModal completes habit A when normal countdown finishes without switching target', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const { mod } = await loadComponentTestBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);

  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const activeIntervals = new Map();
  let nextIntervalId = 1;
  globalThis.setInterval = (fn) => {
    const id = nextIntervalId++;
    activeIntervals.set(id, fn);
    return id;
  };
  globalThis.clearInterval = (id) => {
    activeIntervals.delete(id);
  };

  t.after(async () => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    await act(async () => {
      root.unmount();
    });
    restoreGlobals();
  });

  const habitA = { id: 'hab-a', habit_name: 'Habit A', category: 'Health', target_frequency: 'Daily', timer_duration: 1, status: 'active' };
  const habitB = { id: 'hab-b', habit_name: 'Habit B', category: 'Mind', target_frequency: 'Daily', timer_duration: 1, status: 'active' };
  const completed = [];

  await act(async () => {
    root.render(
      React.createElement(mod.FocusTimerModal, {
        open: true,
        onClose: () => {},
        habits: [habitA, habitB],
        tracking: [],
        onCompleteHabit: async (h) => {
          completed.push(h.id);
          return { ok: true, snapshot: { habitId: h.id } };
        },
      })
    );
  });

  await act(async () => {
    findButtonsByText(dom.document.body, /Start Focus/)[0].click();
  });

  // Tick all 60 seconds down to expiry cleanly
  for (let s = 0; s < 60; s += 1) {
    await act(async () => {
      for (const fn of Array.from(activeIntervals.values())) {
        fn();
      }
    });
  }

  assert.deepEqual(completed, ['hab-a'], 'Normal run must complete Habit A only');
  assert.ok(
    findElementWithText(dom.document.body, /Timer complete! Auto-marked "Habit A" as done\./),
    'Completion banner must confirm Habit A'
  );
});

test('Blocker 2 (component): Goals preserves Quick Log -1 and milestone tick when delayed pre-tick GET arrives during pending PUT, across screen, cache, and reload', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const { mod } = await loadComponentTestBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  mod.clearSharedDataStore();
  mod.__resetOfflineDbForTests();
  globalThis.__TEST_AUTH_STATE__ = {
    user: { id: 'user-race-1' },
    session: { access_token: 'tok-race-1', user: { id: 'user-race-1' } },
  };

  let dbGoals = [
    {
      id: 'g1',
      user_id: 'user-race-1',
      goal_name: 'Target Weight',
      goal_type: 'Target',
      start_value: 100,
      target_value: 70,
      current_value: 80,
      unit: 'kg',
      status: 'In Progress',
      target_date: '2026-12-31',
      start_date: '2026-12-01',
    },
  ];
  let dbMilestones = [
    { id: 'm1', user_id: 'user-race-1', goal_id: 'g1', title: 'Step 1', completed: false },
  ];

  let holdNextGoalsGet = false;
  let releaseDelayedGet = null;
  let releaseGoalPut = null;
  let releaseMsPut = null;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).startsWith('/api/goals')) {
      if (method === 'GET') {
        const snap = JSON.parse(JSON.stringify(dbGoals));
        if (holdNextGoalsGet) {
          holdNextGoalsGet = false;
          await new Promise((r) => { releaseDelayedGet = r; });
        }
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => snap };
      }
      if (method === 'PUT') {
        await new Promise((r) => { releaseGoalPut = r; });
        dbGoals = dbGoals.map((g) => (g.id === body.id ? { ...g, ...body } : g));
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => dbGoals.find((g) => g.id === body.id) };
      }
    }
    if (String(url).startsWith('/api/milestones')) {
      if (method === 'GET') {
        const snap = JSON.parse(JSON.stringify(dbMilestones));
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => snap };
      }
      if (method === 'PUT') {
        await new Promise((r) => { releaseMsPut = r; });
        dbMilestones = dbMilestones.map((m) => (m.id === body.id ? { ...m, completed: body.completed } : m));
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => dbMilestones.find((m) => m.id === body.id) };
      }
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };

  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  let root = createRoot(container);

  t.after(async () => {
    globalThis.fetch = realFetch;
    delete globalThis.__TEST_AUTH_STATE__;
    await act(async () => {
      root.unmount();
    });
    mod.__resetOfflineDbForTests();
    mod.clearSharedDataStore();
    restoreGlobals();
  });

  await act(async () => {
    root.render(React.createElement(mod.Goals));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  assert.ok(findElementWithText(dom.document.body, /80 \/ 70 kg/), 'Initial goal starts at 80 / 70 kg');

  // 1. Trigger a pre-tick GET (returns stale 80 / 70 kg) and hold it in flight
  holdNextGoalsGet = true;
  await act(async () => {
    dom.window.dispatchEvent(new dom.MiniEvent('habittracker-stats-updated', { detail: { source: 'external' } }));
    await new Promise((r) => setTimeout(r, 10));
  });

  // 2. While GET is pending, user starts Quick Log -1 AND immediately ticks milestone m1 (both PUTs stay pending!)
  const subtractBtn = dom.document.body.querySelector('button[aria-label="Subtract 1"]');
  const msBtn = dom.document.body.querySelector('button[aria-label*="Step 1"]');
  assert.ok(subtractBtn && msBtn);

  await act(async () => {
    subtractBtn.click();
    msBtn.click();
    await new Promise((r) => setTimeout(r, 10));
  });

  assert.ok(findElementWithText(dom.document.body, /79 \/ 70 kg/), 'Optimistic Quick Log -1 displays 79 immediately');
  assert.equal(dom.document.body.querySelector('button[aria-label*="Step 1"]')?.getAttribute('aria-pressed'), 'true');

  // 3. Release the delayed pre-tick GET (with stale current_value: 80!) WHILE BOTH PUTs ARE STILL PENDING
  assert.ok(releaseDelayedGet, 'Delayed GET handle must exist');
  await act(async () => {
    releaseDelayedGet();
    await new Promise((r) => setTimeout(r, 20));
  });

  // Value and tick must NOT revert on screen or in IndexedDB cache!
  assert.ok(findElementWithText(dom.document.body, /79 \/ 70 kg/), 'Delayed pre-tick GET must NOT revert screen back to 80 while PUT is pending');
  assert.equal(dom.document.body.querySelector('button[aria-label*="Step 1"]')?.getAttribute('aria-pressed'), 'true');
  const cachedMid = await mod.getCachedData('user-race-1', 'goals');
  assert.notEqual(cachedMid?.[0]?.current_value, undefined);

  // 4. Now release both pending PUTs and wait for writes + cache persistence
  await act(async () => {
    releaseGoalPut?.();
    releaseMsPut?.();
    await new Promise((r) => setTimeout(r, 25));
  });

  assert.ok(findElementWithText(dom.document.body, /79 \/ 70 kg/), 'Screen keeps 79 / 70 kg after PUTs resolve');
  assert.ok(findElementWithText(dom.document.body, /1\/1/), 'Screen keeps 1/1 milestone after PUTs resolve');

  const cachedGoalsAfter = await mod.getCachedData('user-race-1', 'goals');
  const cachedMsAfter = await mod.getCachedData('user-race-1', 'milestones');
  assert.equal(cachedGoalsAfter?.[0]?.current_value, 79, 'IndexedDB cache must hold 79');
  assert.equal(cachedMsAfter?.[0]?.completed, true, 'IndexedDB cache must hold milestone completed=true');

  // 5. Simulate page reload (unmount & remount fresh Goals component)
  await act(async () => {
    root.unmount();
  });
  root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(mod.Goals));
    await new Promise((r) => setTimeout(r, 25));
  });

  assert.ok(findElementWithText(dom.document.body, /79 \/ 70 kg/), 'After reload screen still shows 79 / 70 kg');
  assert.equal(dom.document.body.querySelector('button[aria-label*="Step 1"]')?.getAttribute('aria-pressed'), 'true');
  assert.ok(findElementWithText(dom.document.body, /1\/1/), 'After reload screen still shows 1/1');
});

test('Blocker 2 (component): Goals rolls back only the failed PUT row while keeping sibling goal and milestone intact, and guards GET landing mid-save even with matching epoch', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const { mod } = await loadComponentTestBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  mod.clearSharedDataStore();
  mod.__resetOfflineDbForTests();
  globalThis.__TEST_AUTH_STATE__ = {
    user: { id: 'user-race-2' },
    session: { access_token: 'tok-race-2', user: { id: 'user-race-2' } },
  };

  let dbGoals = [
    { id: 'g1', goal_name: 'Goal One', goal_type: 'Target', start_value: 100, target_value: 70, current_value: 80, unit: 'kg', status: 'In Progress' },
    { id: 'g2', goal_name: 'Goal Two', goal_type: 'Target', start_value: 0, target_value: 10, current_value: 5, unit: 'pages', status: 'In Progress' },
  ];
  let dbMilestones = [
    { id: 'm1', goal_id: 'g1', title: 'First Step', completed: false },
  ];

  let holdMidSaveGet = false;
  let releaseMidSaveGet = null;
  let releaseFailPut = null;

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).startsWith('/api/goals')) {
      if (method === 'GET') {
        const snap = JSON.parse(JSON.stringify(dbGoals));
        if (holdMidSaveGet) {
          holdMidSaveGet = false;
          await new Promise((r) => { releaseMidSaveGet = r; });
        }
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => snap };
      }
      if (method === 'PUT') {
        if (body.id === 'g1') {
          await new Promise((r) => { releaseFailPut = r; });
          return { ok: false, status: 500, headers: { get: () => null }, json: async () => ({ error: 'Forced g1 failure' }) };
        }
        dbGoals = dbGoals.map((g) => (g.id === body.id ? { ...g, ...body } : g));
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => dbGoals.find((g) => g.id === body.id) };
      }
    }
    if (String(url).startsWith('/api/milestones')) {
      if (method === 'GET') {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => JSON.parse(JSON.stringify(dbMilestones)) };
      }
      if (method === 'PUT') {
        dbMilestones = dbMilestones.map((m) => (m.id === body.id ? { ...m, completed: body.completed } : m));
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => dbMilestones.find((m) => m.id === body.id) };
      }
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };

  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);

  t.after(async () => {
    globalThis.fetch = realFetch;
    delete globalThis.__TEST_AUTH_STATE__;
    await act(async () => {
      root.unmount();
    });
    mod.__resetOfflineDbForTests();
    mod.clearSharedDataStore();
    restoreGlobals();
  });

  await act(async () => {
    root.render(React.createElement(mod.Goals));
    await new Promise((r) => setTimeout(r, 20));
  });

  const subBtns = dom.document.body.querySelectorAll('button[aria-label="Subtract 1"]');
  const msBtn = dom.document.body.querySelector('button[aria-label*="First Step"]');

  // 1. Start g1 Quick Log -1 (will stay pending then fail 500), update g2 -1 (succeeds to 4), and tick m1 (succeeds to true)
  await act(async () => {
    subBtns[0].click();
    subBtns[1].click();
    msBtn.click();
    await new Promise((r) => setTimeout(r, 15));
  });

  // 2. Start a concurrent GET WHILE g1 PUT is STILL PENDING (startGoalsSeq matches currentGoalsSeq)
  holdMidSaveGet = true;
  await act(async () => {
    dom.window.dispatchEvent(new dom.MiniEvent('habittracker-stats-updated', { detail: { source: 'external' } }));
    await new Promise((r) => setTimeout(r, 10));
  });
  await act(async () => {
    releaseMidSaveGet?.();
    await new Promise((r) => setTimeout(r, 20));
  });

  // g1 must still show optimistic 79 while g1 PUT is pending (per-row pending set blocks GET overwrite even when epoch matches)
  assert.ok(findElementWithText(dom.document.body, /79 \/ 70 kg/), 'Pending row g1 must not revert to 80 before PUT resolves');

  // 3. Now fail g1's PUT -> ONLY g1 rolls back to 80 / 70 kg; g2 stays 4 / 10 pages & m1 stays checked!
  await act(async () => {
    releaseFailPut?.();
    await new Promise((r) => setTimeout(r, 25));
  });

  assert.ok(findElementWithText(dom.document.body, /80 \/ 70 kg/), 'Failed PUT row g1 rolls back to 80 / 70 kg');
  assert.ok(findElementWithText(dom.document.body, /4 \/ 10 pages/), 'Sibling row g2 stays at 4 / 10 pages');
  assert.equal(dom.document.body.querySelector('button[aria-label*="First Step"]')?.getAttribute('aria-pressed'), 'true');
});

test('Blocker 2 (component): Goals re-checks fetch sequence, mutation epochs, and owner after IndexedDB offline cache await before writing state or cache', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const { mod } = await loadComponentTestBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  mod.clearSharedDataStore();
  mod.__resetOfflineDbForTests();

  // Pre-seed IndexedDB cache for user-owner-a AND make getCachedData pause momentarily via spy
  await mod.saveCachedData('user-owner-a', 'goals', [
    { id: 'g-cached', goal_name: 'Stale Cached A', goal_type: 'Target', start_value: 0, target_value: 10, current_value: 1, unit: 'u', status: 'In Progress' },
  ]);
  await mod.saveCachedData('user-owner-a', 'milestones', []);

  let goalsFetchCount = 0;
  let liveValue = 5;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    if (String(url).startsWith('/api/goals')) {
      if (method === 'PUT') {
        liveValue = body.current_value;
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: 'g-live', goal_name: 'Live Goal A', goal_type: 'Target', start_value: 0, target_value: 10, current_value: liveValue, unit: 'u', status: 'In Progress' }),
        };
      }
      goalsFetchCount += 1;
      if (goalsFetchCount === 1) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => [
            { id: 'g-live', goal_name: 'Live Goal A', goal_type: 'Target', start_value: 0, target_value: 10, current_value: liveValue, unit: 'u', status: 'In Progress' },
          ],
        };
      }
      // Subsequent fetches drop offline (reject) -> trigger catch -> await IndexedDB getCachedData
      throw new Error('Network offline');
    }
    if (String(url).startsWith('/api/milestones')) {
      if (goalsFetchCount === 1) {
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => [] };
      }
      throw new Error('Network offline');
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
  };

  globalThis.__TEST_AUTH_STATE__ = {
    user: { id: 'user-owner-a' },
    session: { access_token: 'tok-a', user: { id: 'user-owner-a' } },
  };

  const container = dom.document.createElement('div');
  dom.document.body.appendChild(container);
  const root = createRoot(container);

  t.after(async () => {
    globalThis.fetch = realFetch;
    delete globalThis.__TEST_AUTH_STATE__;
    await act(async () => {
      root.unmount();
    });
    mod.__resetOfflineDbForTests();
    mod.clearSharedDataStore();
    restoreGlobals();
  });

  await act(async () => {
    root.render(React.createElement(mod.Goals));
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.ok(findElementWithText(dom.document.body, /5 \/ 10 u/));

  // Case A: While suspended at `await getCachedData(...)`, perform a Quick Log +1 (bumping mutation epoch)
  const releasePausedIdb = dom.pauseIdbReads();
  await act(async () => {
    dom.window.dispatchEvent(new dom.MiniEvent('habittracker-stats-updated', { detail: { source: 'external' } }));
    await new Promise((r) => setTimeout(r, 15));
  });
  // Mutate Live Goal A to 6 while IndexedDB getCachedData() is still awaiting!
  await act(async () => {
    dom.document.body.querySelector('button[aria-label="Add 1"]').click();
    await new Promise((r) => setTimeout(r, 10));
  });
  // Release paused IDB read now; post-await epoch guard must ignore stale cached payload
  await act(async () => {
    releasePausedIdb();
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.ok(findElementWithText(dom.document.body, /6 \/ 10 u/), 'Post-await epoch check must keep 6 / 10 u');
  assert.equal(Boolean(findElementWithText(dom.document.body, /Stale Cached A/)), false);

  // Case B: Switch owner while suspended at `await getCachedData(...)`
  await mod.saveCachedData('user-owner-a', 'goals', [
    { id: 'g-cached', goal_name: 'Stale Cached A', goal_type: 'Target', start_value: 0, target_value: 10, current_value: 1, unit: 'u', status: 'In Progress' },
  ]);
  const releaseOwnerIdb = dom.pauseIdbReads();
  await act(async () => {
    dom.window.dispatchEvent(new dom.MiniEvent('habittracker-stats-updated', { detail: { source: 'external' } }));
    await new Promise((r) => setTimeout(r, 15));
  });
  // Render component as owner-b while owner-a's getCachedData await is still pending
  await act(async () => {
    globalThis.__TEST_AUTH_STATE__ = {
      user: { id: 'user-owner-b' },
      session: { access_token: 'tok-b', user: { id: 'user-owner-b' } },
    };
    root.render(React.createElement(mod.Goals));
  });
  // Now resolve the paused IndexedDB read; owner check after await must discard user-owner-a cache
  await act(async () => {
    releaseOwnerIdb();
    await new Promise((r) => setTimeout(r, 25));
  });

  assert.equal(
    Boolean(findElementWithText(dom.document.body, /Stale Cached A/)),
    false,
    'After owner switch during IndexedDB await, prior user cached data must NOT be applied to state'
  );
});
