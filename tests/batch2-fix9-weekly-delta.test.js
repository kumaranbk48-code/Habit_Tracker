import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as habitEligibility from '../src/lib/habitEligibility.js';

const ROOT = process.cwd();

test('FIX 9: computeWeeklyCompletionSummary compares equal elapsed days against previous week and labels delta in pts', () => {
  // Today = Sunday 2026-12-13 (dayOfWeek = 0 -> 1 elapsed day: Sun Dec 13 only)
  // Previous week = Sun Dec 6..Sat Dec 12.
  // Only Sun Dec 6 has 3/3 = 100% done; Mon..Sat Dec 7..12 have 0 completions (total 3/21 = 14% across full 7 days).
  // Equal-length window MUST compare Sun Dec 13 (1/3 = 33%) against Sun Dec 6 ONLY (3/3 = 100%) -> delta = 33 - 100 = -67 (NOT +19).
  const today = '2026-12-13';
  const habits = [
    { id: 'h1', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z' },
    { id: 'h2', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z' },
    { id: 'h3', status: 'active', target_frequency: 'Daily', created_at: '2026-11-01T00:00:00Z' },
  ];
  const tracking = [
    // Current Sunday (Dec 13): 1 of 3 done = 33%
    { habit_id: 'h1', completion_date: '2026-12-13', status: true },
    // Previous Sunday (Dec 6): all 3 of 3 done = 100% (Mon..Sat Dec 7..12 = 0 done)
    { habit_id: 'h1', completion_date: '2026-12-06', status: true },
    { habit_id: 'h2', completion_date: '2026-12-06', status: true },
    { habit_id: 'h3', completion_date: '2026-12-06', status: true },
  ];

  const sundaySummary = habitEligibility.computeWeeklyCompletionSummary(habits, tracking, today, { timeZone: 'UTC' });
  assert.equal(sundaySummary.done, 1);
  assert.equal(sundaySummary.possible, 3);
  assert.equal(sundaySummary.rate, 33);
  assert.equal(sundaySummary.previousRate, 100, 'Sunday must compare against previous Sunday only (3/3 = 100%), not all 7 days');
  assert.equal(sundaySummary.delta, -67);

  // Also check mid-week Wednesday (4 elapsed days: Sun..Wed) vs prev Sun..Wed only (ignore prev Thu..Sat)
  const wedSummary = habitEligibility.computeWeeklyCompletionSummary(
    habits,
    [
      // This Sun..Wed (2026-12-06..2026-12-09): 3 done out of 12 = 25%
      { habit_id: 'h1', completion_date: '2026-12-06', status: true },
      { habit_id: 'h1', completion_date: '2026-12-07', status: true },
      { habit_id: 'h1', completion_date: '2026-12-08', status: true },
      // Prev Sun..Wed (2026-11-29..2026-12-02): 6 done out of 12 = 50%
      { habit_id: 'h1', completion_date: '2026-11-29', status: true },
      { habit_id: 'h2', completion_date: '2026-11-29', status: true },
      { habit_id: 'h1', completion_date: '2026-11-30', status: true },
      { habit_id: 'h2', completion_date: '2026-11-30', status: true },
      { habit_id: 'h1', completion_date: '2026-12-01', status: true },
      { habit_id: 'h2', completion_date: '2026-12-01', status: true },
      // Prev Thu..Sat (Dec 3..5): 9 completions that MUST NOT pollute the 4-day window
      { habit_id: 'h1', completion_date: '2026-12-03', status: true },
      { habit_id: 'h2', completion_date: '2026-12-03', status: true },
      { habit_id: 'h3', completion_date: '2026-12-03', status: true },
      { habit_id: 'h1', completion_date: '2026-12-04', status: true },
      { habit_id: 'h2', completion_date: '2026-12-04', status: true },
      { habit_id: 'h3', completion_date: '2026-12-04', status: true },
      { habit_id: 'h1', completion_date: '2026-12-05', status: true },
      { habit_id: 'h2', completion_date: '2026-12-05', status: true },
      { habit_id: 'h3', completion_date: '2026-12-05', status: true },
    ],
    '2026-12-09',
    { timeZone: 'UTC' }
  );
  assert.equal(wedSummary.rate, 25);
  assert.equal(wedSummary.previousRate, 50, 'Must compare Sun..Wed vs prev Sun..Wed (6/12 = 50%), ignoring Thu..Sat');
  assert.equal(wedSummary.delta, -25);

  // Label reads "pts", never "%" for percentage-point delta
  assert.equal(typeof habitEligibility.formatWeeklyDeltaLabel, 'function');
  assert.equal(habitEligibility.formatWeeklyDeltaLabel(12), '↑ 12 pts');
  assert.equal(habitEligibility.formatWeeklyDeltaLabel(-67), '↓ 67 pts');
  assert.equal(habitEligibility.formatWeeklyDeltaLabel(0), '');

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.ok(dashSrc.includes('formatWeeklyDeltaLabel(weeklySummary.delta)'), 'Dashboard.jsx must render weeklySummary.delta using formatWeeklyDeltaLabel ("pts")');
});
