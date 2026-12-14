import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import supabase from '../api/_routes/db-client.js';
import goalsHandler from '../api/_routes/goals.js';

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
      this._value = '';
      this.checked = false;
      this.classList = {
        add: () => {},
        remove: () => {},
        contains: () => false,
      };
    }
    get value() {
      return this._value;
    }
    set value(v) {
      this._value = v === null || v === undefined ? '' : String(v);
    }
    get type() {
      const explicit = this.getAttribute('type');
      if (explicit) return explicit.toLowerCase();
      return this.localName === 'input' ? 'text' : '';
    }
    set type(v) {
      this.setAttribute('type', v);
    }
    setAttribute(name, value) {
      const key = String(name).toLowerCase();
      const strVal = String(value);
      this.attributes.set(key, strVal);
      if (key === 'disabled') this.disabled = true;
      if (key === 'value') this._value = strVal;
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
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    click() {
      if (this.disabled) return;
      const evt = new MiniEvent('click', { bubbles: true, cancelable: true });
      this.dispatchEvent(evt);
      if (!evt.defaultPrevented && this.localName === 'button') {
        const btnType = (this.getAttribute('type') || 'submit').toLowerCase();
        if (btnType === 'submit') {
          const form = this.closest('form');
          if (form) {
            form.dispatchEvent(new MiniEvent('submit', { bubbles: true, cancelable: true }));
          }
        }
      }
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
  MiniElement.prototype.oninput = null;
  MiniElement.prototype.onchange = null;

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
      if (/^\.[a-zA-Z0-9_-]+$/.test(s)) {
        return String(el.className || '').split(/\s+/).includes(s.slice(1));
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
      this.oninput = null;
      this.onchange = null;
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

  function createMemoryStorage() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => { map.set(String(k), String(v)); },
      removeItem: (k) => { map.delete(String(k)); },
      clear: () => { map.clear(); },
    };
  }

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

  const cachedMap = new Map();
  const makeIdbReq = (fn) => {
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
    MiniEvent,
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
async function loadBundle() {
  if (!compiledBundlePromise) {
    compiledBundlePromise = (async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'habiz-goals-consistency-'));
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
        export { default as Goals } from ${JSON.stringify(path.join(ROOT, 'src/pages/Goals.jsx'))};
        export { default as GoalCard } from ${JSON.stringify(path.join(ROOT, 'src/components/GoalCard.jsx'))};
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
                    const tagCache = new Map();
                    export const motion = new Proxy({}, {
                      get: (_, tag) => {
                        const key = String(tag);
                        if (!tagCache.has(key)) {
                          const Comp = ({ children, ...rest }) => {
                            const clean = {};
                            for (const [k, v] of Object.entries(rest)) {
                              if (!['initial','animate','exit','transition','whileHover','whileTap','layout','layoutId'].includes(k)) clean[k] = v;
                            }
                            return React.createElement(key, clean, children);
                          };
                          Comp.displayName = 'motion.' + key;
                          tagCache.set(key, Comp);
                        }
                        return tagCache.get(key);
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
      return import(pathToFileURL(outFile).href);
    })();
  }
  return compiledBundlePromise;
}

function createServerGoalsMock(t, state, userId = 'u-goals-overlay') {
  t.mock.method(supabase.auth, 'getUser', async () => ({
    data: { user: { id: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: 'UTC' } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const filters = {};
    const inFilters = {};
    let insertPayload = null;
    let updatePayload = null;
    let wantSingle = false;
    let wantMaybeSingle = false;

    const applyFilters = () => {
      let rows = [...(state[table] || [])];
      for (const [k, v] of Object.entries(filters)) rows = rows.filter((r) => r[k] === v);
      for (const [k, vals] of Object.entries(inFilters)) rows = rows.filter((r) => vals.includes(r[k]));
      return rows;
    };

    const execute = async () => {
      if (insertPayload) {
        const row = { id: `${table}-${state[table].length + 1}`, created_at: new Date().toISOString(), ...insertPayload };
        state[table].push(row);
        return { data: { ...row }, error: null, count: state[table].length };
      }
      if (updatePayload) {
        const matched = applyFilters();
        const updated = [];
        for (const r of matched) {
          Object.assign(r, updatePayload);
          updated.push({ ...r });
        }
        return { data: wantSingle ? (updated[0] || null) : updated, error: null, count: updated.length };
      }
      const matched = applyFilters();
      if (wantSingle || wantMaybeSingle) {
        return { data: matched[0] ? { ...matched[0] } : null, error: null, count: matched.length };
      }
      return { data: matched.map((r) => ({ ...r })), error: null, count: matched.length };
    };

    const builder = {
      select() { return builder; },
      eq(k, v) { filters[k] = v; return builder; },
      in(k, v) { inFilters[k] = v; return builder; },
      order() { return builder; },
      limit() { return execute(); },
      range(from, to) {
        return execute().then((res) => ({
          ...res,
          data: Array.isArray(res.data) ? res.data.slice(from, to + 1) : res.data,
        }));
      },
      insert(payload) { insertPayload = Array.isArray(payload) ? payload[0] : payload; return builder; },
      update(payload) { updatePayload = payload; return builder; },
      single() { wantSingle = true; return execute(); },
      maybeSingle() { wantMaybeSingle = true; return execute(); },
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
    };
    return builder;
  });
}

async function callGoalsApi(url, init = {}) {
  const headers = { ...(init.headers || {}) };
  let capturedStatus = 200;
  let capturedBody = null;
  const capturedHeaders = {};
  const req = {
    method: (init.method || 'GET').toUpperCase(),
    headers: { authorization: headers.Authorization || headers.authorization || 'Bearer tok' },
    query: {},
    body: init.body ? JSON.parse(init.body) : {},
  };
  const res = {
    setHeader(k, v) { capturedHeaders[String(k).toLowerCase()] = v; },
    getHeader(k) { return capturedHeaders[String(k).toLowerCase()] ?? null; },
    status(c) { capturedStatus = c; return this; },
    json(d) { capturedBody = d; return this; },
    end() { return this; },
  };
  await goalsHandler(req, res);
  return {
    ok: capturedStatus >= 200 && capturedStatus < 300,
    status: capturedStatus,
    headers: { get: (k) => capturedHeaders[String(k).toLowerCase()] ?? null },
    json: async () => structuredClone(capturedBody),
  };
}

function findInputByLabel(root, labelRegex) {
  const labels = root.querySelectorAll('label');
  for (const lbl of labels) {
    if (labelRegex.test(lbl.textContent)) {
      const parent = lbl.parentNode;
      const inp = parent?.querySelector?.('input');
      if (inp) return inp;
    }
  }
  return null;
}

function setReactInputValue(dom, inputEl, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(inputEl), 'value')?.set;
  const tracker = inputEl._valueTracker;
  if (tracker) tracker.setValue('__force_prev__');
  if (setter) setter.call(inputEl, String(value));
  else inputEl.value = String(value);
  inputEl.dispatchEvent(new dom.MiniEvent('input', { bubbles: true }));
  inputEl.dispatchEvent(new dom.MiniEvent('change', { bubbles: true }));
}

function findButtonsByText(root, regex) {
  return root.querySelectorAll('button').filter((b) => regex.test(b.textContent));
}

function findElementWithText(root, regex) {
  return root.querySelectorAll('*').find((el) => regex.test(el.textContent));
}

async function runCompletedEditRoundTrip(t, { goalName, initialCurrentInput, targetValue }) {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const mod = await loadBundle();
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');

  const userId = `u-overlay-${initialCurrentInput || 'zero'}`;
  const state = { goals: [], goal_milestones: [], reminders: [] };
  createServerGoalsMock(t, state, userId);

  mod.clearSharedDataStore();
  mod.__resetOfflineDbForTests();
  globalThis.__TEST_AUTH_STATE__ = {
    user: { id: userId },
    session: { access_token: `tok-${userId}`, user: { id: userId } },
  };

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('/api/goals')) {
      return callGoalsApi(url, init);
    }
    if (String(url).startsWith('/api/milestones')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => structuredClone(state.goal_milestones),
      };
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
    await new Promise((r) => setTimeout(r, 25));
  });

  // 1. Open New Goal modal and create goal with target 3 (and blank/0 or non-zero current_value)
  const newBtn = findButtonsByText(dom.document.body, /New Goal/)[0];
  assert.ok(newBtn, 'New Goal button must render');
  await act(async () => {
    newBtn.click();
  });

  const nameInput = findInputByLabel(dom.document.body, /Goal Name/);
  const targetInput = findInputByLabel(dom.document.body, /Target Value/);
  const currentInput = findInputByLabel(dom.document.body, /Current Value/);
  assert.ok(nameInput && targetInput && currentInput, 'Goal form inputs must render');

  await act(async () => {
    setReactInputValue(dom, findInputByLabel(dom.document.body, /Goal Name/), goalName);
  });
  await act(async () => {
    setReactInputValue(dom, findInputByLabel(dom.document.body, /Target Value/), String(targetValue));
  });
  if (initialCurrentInput !== '') {
    await act(async () => {
      setReactInputValue(dom, findInputByLabel(dom.document.body, /Current Value/), String(initialCurrentInput));
    });
  }

  const createSubmitBtn = findButtonsByText(dom.document.body, /Create Goal/)[0];
  assert.ok(createSubmitBtn, 'Create Goal submit button must render');
  await act(async () => {
    createSubmitBtn.click();
    await new Promise((r) => setTimeout(r, 30));
  });

  const expectedInitialCurrent = initialCurrentInput === '' ? 0 : Number(initialCurrentInput);
  assert.equal(state.goals.length, 1, 'Goal must be persisted on server');
  assert.equal(state.goals[0].current_value, expectedInitialCurrent);
  assert.equal(state.goals[0].target_value, targetValue);
  assert.ok(findElementWithText(dom.document.body, new RegExp(`${expectedInitialCurrent} / ${targetValue}`)));

  // 2. Click Mark as Complete
  const markCompleteBtn = findButtonsByText(dom.document.body, /Mark as Complete/)[0];
  assert.ok(markCompleteBtn, 'Mark as Complete button must render');
  await act(async () => {
    markCompleteBtn.click();
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.equal(state.goals[0].status, 'Completed', 'Server status must become Completed');
  assert.equal(state.goals[0].current_value, targetValue, 'Server current_value must raise to target 3');

  // Verify localStorage overlay never stores current_value
  const storedMeta = JSON.parse(dom.window.localStorage.getItem(`habit_tracker_goals_meta_${userId}`) || '{}');
  assert.equal('current_value' in (storedMeta[state.goals[0].id] || {}), false, 'Overlay must NOT store current_value');

  // 3. Reload (unmount, clear in-memory store, and remount fresh Goals page)
  await act(async () => {
    root.unmount();
  });
  mod.clearSharedDataStore();
  root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(mod.Goals));
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.ok(findElementWithText(dom.document.body, new RegExp(`${targetValue} / ${targetValue}`)), 'After reload screen must show 3 / 3');
  assert.ok(findElementWithText(dom.document.body, /Goal Completed!/), 'After reload completed banner must show');
  assert.equal(Boolean(findElementWithText(dom.document.body, /In Progress/)), false, 'Card must NOT show In Progress alongside Goal Completed');

  // 4. Open Edit Goal, verify Current Value field reflects 3, and save without making any edits
  const editBtn = dom.document.body.querySelector('button[title="Edit Goal"]');
  assert.ok(editBtn, 'Edit Goal button must render');
  await act(async () => {
    editBtn.click();
  });

  const editCurrentInput = findInputByLabel(dom.document.body, /Current Value/);
  assert.equal(String(editCurrentInput?.value), String(targetValue), 'Edit form Current Value must prefill 3 from server row');

  const updateSubmitBtn = findButtonsByText(dom.document.body, /Update Goal/)[0];
  assert.ok(updateSubmitBtn, 'Update Goal submit button must render');
  await act(async () => {
    updateSubmitBtn.click();
    await new Promise((r) => setTimeout(r, 30));
  });

  // 5. Assert both server and screen stay 3/3 Completed
  assert.equal(state.goals[0].status, 'Completed', 'Server status must stay Completed after saving Edit unchanged');
  assert.equal(state.goals[0].current_value, targetValue, 'Server current_value must stay 3 after saving Edit unchanged');
  assert.ok(findElementWithText(dom.document.body, new RegExp(`${targetValue} / ${targetValue}`)), 'Screen must stay 3 / 3');
  assert.ok(findElementWithText(dom.document.body, /Goal Completed!/), 'Screen must keep Goal Completed banner');
}

test('Goals overlay + Edit round-trip: target 3 created at 0 -> Mark as Complete -> reload -> Edit save unchanged stays 3/3 Completed', async (t) => {
  await runCompletedEditRoundTrip(t, {
    goalName: 'Read Three Books',
    initialCurrentInput: '',
    targetValue: 3,
  });
});

test('Goals overlay + Edit round-trip: target 3 created with non-zero current_value 1 -> Mark as Complete -> reload -> Edit save unchanged stays 3/3 Completed', async (t) => {
  await runCompletedEditRoundTrip(t, {
    goalName: 'Finish Three Modules',
    initialCurrentInput: '1',
    targetValue: 3,
  });
});

test('GoalCard consistency: status badge and completion banner derive from effectiveStatus and never show both In Progress and Goal Completed', async (t) => {
  const dom = createMiniDomEnvironment();
  const restoreGlobals = dom.installGlobals();
  const mod = await loadBundle();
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

  const mixedGoal = {
    id: 'g-mix-card',
    goal_name: 'Mixed Goal',
    goal_type: 'Target',
    start_value: 0,
    current_value: 1,
    target_value: 3,
    target_date: '2026-12-31',
    status: 'Completed',
  };
  const doneMilestone = [{ id: 'm1', goal_id: 'g-mix-card', title: 'Step 1', completed: true }];

  // 1. Numeric target incomplete with milestones + raw status Completed -> badge AND banner must both reflect In Progress (not Completed!)
  await act(async () => {
    root.render(
      React.createElement(mod.GoalCard, {
        goal: mixedGoal,
        milestones: doneMilestone,
        onEdit: () => {},
        onDelete: () => {},
        onAddMilestone: async () => true,
        onToggleMilestone: () => {},
        onDeleteMilestone: () => {},
        onUpdateProgress: () => {},
        onMarkComplete: () => {},
        onToggleHold: () => {},
      })
    );
  });

  assert.ok(findElementWithText(dom.document.body, /In Progress/), 'Status badge shows In Progress');
  assert.equal(Boolean(findElementWithText(dom.document.body, /Goal Completed!/)), false, 'Completed banner must NOT appear when badge says In Progress');
  assert.ok(findButtonsByText(dom.document.body, /Mark as Complete/).length === 1, 'Mark as Complete button must render when not effectively Completed');

  // 2. Once numeric target is also 3/3, both badge and banner agree on Completed
  await act(async () => {
    root.render(
      React.createElement(mod.GoalCard, {
        goal: { ...mixedGoal, current_value: 3 },
        milestones: doneMilestone,
        onEdit: () => {},
        onDelete: () => {},
        onAddMilestone: async () => true,
        onToggleMilestone: () => {},
        onDeleteMilestone: () => {},
        onUpdateProgress: () => {},
        onMarkComplete: () => {},
        onToggleHold: () => {},
      })
    );
  });

  assert.equal(Boolean(findElementWithText(dom.document.body, /^In Progress$/)), false);
  assert.ok(findElementWithText(dom.document.body, /Goal Completed!/), 'Completed banner shows when effectiveStatus is Completed');
});
