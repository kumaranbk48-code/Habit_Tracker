import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('H9 Reports.jsx clears stale data on tab, preset, arrow navigation, custom dates, and render guard', () => {
  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reports.jsx'), 'utf8');

  assert.match(
    reportsSrc,
    /weekPresets\.map[\s\S]*?clearReportForChange\(|weekPresets\.map[\s\S]*?setData\(null\);\s*setLoading\(true\);/,
    'Selecting a week preset must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /monthPresets\.map[\s\S]*?clearReportForChange\(|monthPresets\.map[\s\S]*?setData\(null\);\s*setLoading\(true\);/,
    'Selecting a month preset must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /const handlePrevPeriod = \(\) => \{[\s\S]*?(?:clearReportForChange\(|setData\(null\))/,
    'Navigating to previous period must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /const handleNextPeriod = \(\) => \{[\s\S]*?(?:clearReportForChange\(|setData\(null\))/,
    'Navigating to next period must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /value=\{customStart\}[\s\S]*?onChange=\{\(e\) => \{[\s\S]*?(?:clearReportForChange\(|setData\(null\))/,
    'Changing customStart date must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /value=\{customEnd\}[\s\S]*?onChange=\{\(e\) => \{[\s\S]*?(?:clearReportForChange\(|setData\(null\))/,
    'Changing customEnd date must clear stale report data immediately'
  );
  assert.match(
    reportsSrc,
    /\{loading \|\| \(!data && !fetchError\) \? \(\s*<HabizLoader/,
    'Reports.jsx must keep showing HabizLoader whenever loading or awaiting first data without error'
  );
});

test('H9 runSequencedReportFetch clears stale data and discards outdated slow responses', async () => {
  const { runSequencedReportFetch } = await import('../src/lib/reportFetch.js');

  let state = {
    data: { overallRate: 72, label: 'Previous Month' },
    loading: false,
    fetchError: 'old error',
  };
  const fetchSeqRef = { current: 0 };
  const abortCtrlRef = { current: null };

  const setData = (v) => { state.data = v; };
  const setLoading = (v) => { state.loading = v; };
  const setFetchError = (v) => { state.fetchError = v; };

  let resolveMonthly;
  let capturedMonthlySignal;
  const fetchCalls = [];

  // Start slow Monthly request (#1)
  const req1 = runSequencedReportFetch({
    url: '/api/reports?type=monthly',
    token: 'tok',
    fetchSeqRef,
    abortCtrlRef,
    setData,
    setLoading,
    setFetchError,
    fetchImpl: (url, opts) => {
      fetchCalls.push({ url, signal: opts.signal });
      capturedMonthlySignal = opts.signal;
      return new Promise((resolve) => {
        resolveMonthly = resolve;
      });
    },
  });

  // Immediately clears stale data and shows loading
  assert.equal(state.data, null, 'stale data cleared before request 1 resolves');
  assert.equal(state.loading, true);
  assert.equal(state.fetchError, '');
  assert.equal(capturedMonthlySignal.aborted, false);

  // User switches to Custom (#2) while Monthly (#1) is still slow/pending
  const req2 = runSequencedReportFetch({
    url: '/api/reports?type=custom',
    token: 'tok',
    fetchSeqRef,
    abortCtrlRef,
    setData,
    setLoading,
    setFetchError,
    fetchImpl: async (url, opts) => {
      fetchCalls.push({ url, signal: opts.signal });
      return {
        ok: true,
        json: async () => ({ overallRate: 100, label: 'Custom Range' }),
      };
    },
  });

  assert.equal(capturedMonthlySignal.aborted, true, 'Switching to Custom must abort in-flight Monthly request');

  await req2;
  assert.deepEqual(state.data, { overallRate: 100, label: 'Custom Range' });
  assert.equal(state.loading, false);
  assert.equal(state.fetchError, '');

  // Now the late/stale Monthly response finishes resolving anyway — must be ignored
  resolveMonthly({
    ok: true,
    json: async () => ({ overallRate: 15, label: 'Stale Monthly' }),
  });
  await req1;

  assert.deepEqual(state.data, { overallRate: 100, label: 'Custom Range' }, 'Stale response must not overwrite Custom data');
  assert.equal(state.loading, false);
  assert.equal(fetchCalls.length, 2);
});
