import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as gamification from '../src/hooks/useGamification.js';

const ROOT = process.cwd();

test('F17: Dashboard optimistic streak advances prior streak on first completion today and does not under-count', () => {
  assert.equal(typeof gamification.computeOptimisticStreak, 'function');

  const prior5Days = [
    { habit_id: 'h1', completion_date: '2026-12-04', status: true },
    { habit_id: 'h1', completion_date: '2026-12-05', status: true },
    { habit_id: 'h1', completion_date: '2026-12-06', status: true },
    { habit_id: 'h1', completion_date: '2026-12-07', status: true },
    { habit_id: 'h1', completion_date: '2026-12-08', status: true },
  ];
  const withFirstToday = [...prior5Days, { habit_id: 'h1', completion_date: '2026-12-09', status: true }];
  const withSecondToday = [...withFirstToday, { habit_id: 'h2', completion_date: '2026-12-09', status: true }];

  // First completion today on top of active 5-day streak must give 6 (not stay 5)
  assert.equal(
    gamification.computeOptimisticStreak(prior5Days, withFirstToday, { currentStreak: 5 }, '2026-12-09'),
    6
  );

  // Even if client tracking wasn't hydrated yet, stats.currentStreak=5 + first today must still give 6
  assert.equal(
    gamification.computeOptimisticStreak([], [{ habit_id: 'h1', completion_date: '2026-12-09', status: true }], { currentStreak: 5 }, '2026-12-09'),
    6
  );

  // Second completion on the same day keeps 6 (no double-count to 7)
  assert.equal(
    gamification.computeOptimisticStreak(withFirstToday, withSecondToday, { currentStreak: 6 }, '2026-12-09'),
    6
  );

  // Reverting only completion today restores 5
  assert.equal(
    gamification.computeOptimisticStreak(withFirstToday, prior5Days, { currentStreak: 6 }, '2026-12-09'),
    5
  );

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.ok(dashSrc.includes('computeOptimisticStreak'), 'Dashboard.jsx must use computeOptimisticStreak');
  assert.equal(
    dashSrc.includes('Math.max(stats.currentStreak, 1)'),
    false,
    'Dashboard.jsx must not pin currentStreak with Math.max(stats.currentStreak, 1)'
  );
});

test('F17: Dashboard shows Strength 0-100 without truncation on 360px, XPLevelBar includes +50 Perfect Day, and Reports Custom clears stale data on tab switch', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.equal(
    dashSrc.includes('(overallStrength / 100).toFixed(1)'),
    false,
    'Dashboard.jsx must not divide overallStrength by 100'
  );
  assert.match(dashSrc, /\{overallStrength\}/, 'Dashboard.jsx must display overallStrength on 0-100 scale');

  // At 360px hero card labels must wrap cleanly instead of cutting off via `truncate`
  assert.equal(
    dashSrc.includes('transition-colors truncate">Today\'s Habits</div>'),
    false,
    'Hero Today\'s Habits label must not truncate into "Today\'s H..."'
  );
  assert.equal(
    dashSrc.includes('font-medium truncate">Strength • {strengthBadge.label}</div>'),
    false,
    'Hero Strength label must not truncate into "Strength • For..."'
  );

  const xpSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'XPLevelBar.jsx'), 'utf8');
  assert.ok(xpSrc.includes('+50 XP'), 'XPLevelBar.jsx must display +50 XP bonus');
  assert.ok(xpSrc.includes('Perfect Day'), 'XPLevelBar.jsx must display Perfect Day label');

  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Reports.jsx'), 'utf8');
  assert.match(
    reportsSrc,
    /onClick=\{\(\)\s*=>\s*\{[\s\S]*?setData\(null\);[\s\S]*?setLoading\(true\);[\s\S]*?setReportType\(t\.id\)/,
    'Switching period tab (including Custom) must clear stale data and enter loading immediately'
  );
  assert.match(reportsSrc, /AbortController|fetchSeqRef/, 'Reports.jsx must guard against stale out-of-order responses');
});
