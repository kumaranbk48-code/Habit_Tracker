import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as habitEligibility from '../src/lib/habitEligibility.js';

const ROOT = process.cwd();

test('G6: computeSeasonEndDate yields exact inclusive +30/+60/+90 day durations (start + days - 1)', () => {
  assert.equal(typeof habitEligibility.computeSeasonEndDate, 'function');

  const cases = [
    { start: '2026-12-01', days: 30, expectedEnd: '2026-12-30' },
    { start: '2026-12-01', days: 60, expectedEnd: '2027-01-29' },
    { start: '2026-12-01', days: 90, expectedEnd: '2027-02-28' },
    { start: '2024-01-01', days: 90, expectedEnd: '2024-03-30' }, // leap year inclusive check
  ];

  for (const { start, days, expectedEnd } of cases) {
    const endDate = habitEligibility.computeSeasonEndDate(start, days);
    assert.equal(endDate, expectedEnd, `${start} + ${days}d inclusive should end on ${expectedEnd}`);
    const state = habitEligibility.computeSeasonDayState({ start_date: start, end_date: endDate }, start);
    assert.equal(state.totalDays, days, `Season ${start}..${endDate} must show ${days} totalDays`);
  }

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'SeasonManagerModal.jsx'), 'utf8');
  assert.ok(modalSrc.includes('computeSeasonEndDate('), 'SeasonManagerModal.jsx must use computeSeasonEndDate');
  assert.equal(modalSrc.includes('addDaysToStr('), false, 'SeasonManagerModal.jsx must not keep off-by-one addDaysToStr');

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');
  assert.ok(dashSrc.includes('computeSeasonEndDate('), 'Dashboard.jsx handleStartNextSeason must use computeSeasonEndDate');
});
