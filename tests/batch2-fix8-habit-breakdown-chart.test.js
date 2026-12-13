import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import supabase from '../api/_routes/db-client.js';
import reportsHandler from '../api/_routes/reports.js';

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

function createDbMock(t, state, userId = 'u1', timeZone = 'UTC') {
  t.mock.method(supabase.auth, 'getClaims', async () => ({
    data: { claims: { sub: userId, user_metadata: { timezone: timeZone } } },
    error: null,
  }));

  t.mock.method(supabase, 'from', (table) => {
    const eqFilters = [];
    const inFilters = [];
    const gteFilters = [];
    const lteFilters = [];
    let rangeWindow = null;

    const matches = (row) => {
      for (const [k, v] of eqFilters) if (row[k] !== v) return false;
      for (const [k, vals] of inFilters) if (!vals.includes(row[k])) return false;
      for (const [k, v] of gteFilters) if (String(row[k]) < String(v)) return false;
      for (const [k, v] of lteFilters) if (String(row[k]) > String(v)) return false;
      return true;
    };

    const exec = async () => {
      let result = (state[table] || []).filter(matches).map((r) => ({ ...r }));
      if (rangeWindow) result = result.slice(rangeWindow[0], rangeWindow[1] + 1);
      return { data: result, error: null };
    };

    const chain = {
      select() { return chain; },
      eq(k, v) { eqFilters.push([k, v]); return chain; },
      in(k, vals) { inFilters.push([k, vals]); return chain; },
      gte(k, v) { gteFilters.push([k, v]); return chain; },
      lte(k, v) { lteFilters.push([k, v]); return chain; },
      order() { return chain; },
      range(from, to) { rangeWindow = [from, to]; return chain; },
      then(resolve, reject) { return exec().then(resolve, reject); },
    };
    return chain;
  });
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

function findNode(node, typeName) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, typeName);
      if (hit) return hit;
    }
    return null;
  }
  if (node.type === typeName) return node;
  if (node.props?.children) return findNode(node.props.children, typeName);
  return null;
}

test('FIX 8: Reports API returns descending non-zero habitBreakdown & ReportsBreakdownCharts renders horizontal bars without angle', async (t) => {
  const habits = [
    { id: 'h-zero', user_id: 'u1', habit_name: 'Zero Checkins', category: 'Health', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-one', user_id: 'u1', habit_name: 'One Checkin', category: 'Focus', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
    { id: 'h-four', user_id: 'u1', habit_name: 'Four Checkins', category: 'Fitness', status: 'active', target_frequency: 'Daily', created_at: '2026-12-01T00:00:00Z', archived_at: null },
  ];
  const tracking = [
    { id: 't1', user_id: 'u1', habit_id: 'h-one', completion_date: '2026-12-08', status: true },
    { id: 't2', user_id: 'u1', habit_id: 'h-four', completion_date: '2026-12-06', status: true },
    { id: 't3', user_id: 'u1', habit_id: 'h-four', completion_date: '2026-12-07', status: true },
    { id: 't4', user_id: 'u1', habit_id: 'h-four', completion_date: '2026-12-08', status: true },
    { id: 't5', user_id: 'u1', habit_id: 'h-four', completion_date: '2026-12-09', status: true },
  ];

  createDbMock(t, { habits, habit_tracking: tracking, goals: [] }, 'u1', 'UTC');

  let reportBody;
  await withMockedClock('2026-12-10T12:00:00.000Z', async () => {
    const res = createMockRes();
    await reportsHandler({
      method: 'GET',
      headers: { authorization: 'Bearer tok', 'x-timezone': 'UTC' },
      query: { type: 'weekly' },
    }, res);
    assert.equal(res.statusCode, 200);
    reportBody = res.body;
  });

  // 1. Server habitBreakdown has 2 rows ordered 4 then 1 (habit with 0 omitted from chart data)
  assert.ok(Array.isArray(reportBody.habitBreakdown), 'reports.js must return habitBreakdown');
  assert.deepEqual(
    reportBody.habitBreakdown.map((h) => [h.name, h.count]),
    [['Four Checkins', 4], ['One Checkin', 1]]
  );
  // PDF still has full habitStats including 0-count habit, sorted descending
  assert.deepEqual(
    reportBody.habitStats.map((h) => [h.name, h.count]),
    [['Four Checkins', 4], ['One Checkin', 1], ['Zero Checkins', 0]]
  );

  // 2. Render ReportsBreakdownCharts component cleanly with Recharts stubs and inspect actual props
  const built = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'components', 'ReportsBreakdownCharts.jsx')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [{
      name: 'recharts-stub',
      setup(build) {
        build.onResolve({ filter: /^recharts$/ }, () => ({ path: 'recharts', namespace: 'stub' }));
        build.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (a) => ({ path: a.path, external: true }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `module.exports = {
            BarChart: 'BarChart',
            Bar: 'Bar',
            XAxis: 'XAxis',
            YAxis: 'YAxis',
            Tooltip: 'Tooltip',
            ResponsiveContainer: 'ResponsiveContainer',
            PieChart: 'PieChart',
            Pie: 'Pie',
            Cell: 'Cell',
            Legend: 'Legend',
          };`,
          loader: 'js',
        }));
      },
    }],
  });

  const nodeRequire = createRequire(import.meta.url);
  const jsxRuntime = {
    Fragment: Symbol.for('react.fragment'),
    jsx: (type, props) => ({ type, props: props || {} }),
    jsxs: (type, props) => ({ type, props: props || {} }),
  };
  const mod = { exports: {} };
  const fn = new Function('require', 'exports', 'module', built.outputFiles[0].text);
  fn((id) => (id === 'react/jsx-runtime' ? jsxRuntime : nodeRequire(id)), mod.exports, mod);
  const ReportsBreakdownCharts = mod.exports.default;

  // Pass full habitStats (including zero-checkin habit) to prove component also filters & sorts
  const tree = ReportsBreakdownCharts({ variant: 'bar', habitStats: reportBody.habitStats });
  const barChart = findNode(tree, 'BarChart');
  const xAxis = findNode(tree, 'XAxis');
  const yAxis = findNode(tree, 'YAxis');
  const tooltip = findNode(tree, 'Tooltip');

  assert.ok(barChart, 'BarChart must render');
  assert.equal(barChart.props.layout, 'vertical', 'Habit Breakdown must use horizontal layout="vertical"');
  assert.deepEqual(
    barChart.props.data.map((d) => [d.name, d.count]),
    [['Four Checkins', 4], ['One Checkin', 1]],
    'Chart data must drop zero-checkin habits and sort descending'
  );
  assert.equal(xAxis.props.type, 'number');
  assert.equal(xAxis.props.dataKey, 'count');
  assert.equal(yAxis.props.type, 'category');
  assert.equal(yAxis.props.dataKey, 'name');
  assert.equal(yAxis.props.interval, 0, 'YAxis must render every habit tick (interval=0)');
  assert.equal(yAxis.props.angle, undefined, 'YAxis must not set angle prop');
  assert.equal(xAxis.props.angle, undefined, 'XAxis must not set angle prop');
  assert.ok(yAxis.props.width >= 100 && yAxis.props.width <= 130, 'YAxis width should sit around 110');
  assert.ok(tooltip, 'Tooltip must remain rendered');
});
