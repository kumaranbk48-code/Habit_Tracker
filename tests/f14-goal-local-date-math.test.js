import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('F14: GoalCard/goalProgressUtils parses YYYY-MM-DD start_date & target_date as local calendar dates across timezones', () => {
  // In America/New_York (UTC-5), Dec 5 at 21:00 EST = Dec 6 02:00 UTC.
  // With old new Date('YYYY-MM-DD'), '2026-12-06' parses as Dec 5 19:00 EST (wrongly in the past -> daysLeft = 0 instead of 1).
  const nyOutput = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { computeGoalPaceMetrics, parseGoalDateLocal } from './src/lib/goalProgressUtils.js';

        const parsed = parseGoalDateLocal('2026-12-06');
        assert.equal(parsed.getFullYear(), 2026);
        assert.equal(parsed.getMonth(), 11);
        assert.equal(parsed.getDate(), 6);
        assert.equal(parsed.getHours(), 0);

        const dec5NightNY = new Date('2026-12-05T21:00:00-05:00');
        const paceDec6 = computeGoalPaceMetrics(
          { start_value: 0, current_value: 5, target_value: 10, start_date: '2026-12-01', target_date: '2026-12-06' },
          dec5NightNY
        );
        assert.equal(paceDec6.daysLeft, 1, 'Dec 5 21:00 EST -> Dec 6 is 1 calendar day left');

        const paceDec7 = computeGoalPaceMetrics(
          { start_value: 0, current_value: 4, target_value: 10, start_date: '2026-12-01', target_date: '2026-12-07' },
          dec5NightNY
        );
        assert.equal(paceDec7.daysLeft, 2, 'Dec 5 21:00 EST -> Dec 7 is 2 calendar days left');
        assert.equal(paceDec7.dailyNeeded, '3.0');
      `,
    ],
    { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' }
  );
  void nyOutput;

  // In Asia/Kolkata (UTC+5:30), Dec 6 at 01:00 AM IST = Dec 5 19:30 UTC.
  // Dec 6 target_date must be 0 days left (due today!), not 1 day left!
  const istOutput = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { computeGoalPaceMetrics } from './src/lib/goalProgressUtils.js';

        const dec6EarlyIST = new Date('2026-12-06T01:00:00+05:30');
        const paceDueToday = computeGoalPaceMetrics(
          { start_value: 0, current_value: 5, target_value: 10, start_date: '2026-12-06', target_date: '2026-12-06' },
          dec6EarlyIST
        );
        assert.equal(paceDueToday.daysLeft, 0, 'Dec 6 01:00 AM IST -> Dec 6 target is today (0 days left)');

        const dec6MidIST = new Date('2026-12-06T12:00:00+05:30');
        const paceDec11 = computeGoalPaceMetrics(
          { start_value: 0, current_value: 5, target_value: 10, start_date: '2026-12-01', target_date: '2026-12-11' },
          dec6MidIST
        );
        assert.equal(paceDec11.daysLeft, 5);
        assert.equal(paceDec11.expectedPaceVal, 5);
        assert.equal(paceDec11.isAhead, true);
      `,
    ],
    { env: { ...process.env, TZ: 'Asia/Kolkata' }, encoding: 'utf8' }
  );
  void istOutput;
});
