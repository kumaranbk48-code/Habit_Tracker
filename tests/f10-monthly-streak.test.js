import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { calculateCategoryStreaks } from '../src/hooks/useGamification.js';

const ROOT = process.cwd();

function withMockedLocalClock(year, month1Based, day, fn) {
  const OrigDate = globalThis.Date;
  const fixedTs = new OrigDate(year, month1Based - 1, day, 12, 0, 0).getTime();
  class MockDate extends OrigDate {
    constructor(...args) {
      super(...(args.length === 0 ? [fixedTs] : args));
    }
    static now() {
      return fixedTs;
    }
  }
  globalThis.Date = MockDate;
  try {
    return fn();
  } finally {
    globalThis.Date = OrigDate;
  }
}

test('F10: monthlyStreak uses year/month arithmetic (not setMonth) on 31st-of-month dates', () => {
  const monthlyHabit = { id: 'm1', target_frequency: 'Monthly', day_of_month: 1, status: 'active' };

  withMockedLocalClock(2026, 12, 31, () => {
    // 1. Today Dec 31 with Dec, Nov, Oct done = 3
    const fullRes = calculateCategoryStreaks([monthlyHabit], [
      { habit_id: 'm1', status: true, completion_date: '2026-12-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-11-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-10-01' },
    ]);
    assert.equal(fullRes.monthlyStreak, 3, 'Dec 31 with Dec, Nov, Oct done must equal 3');

    // 2. Today Dec 31 with Nov & Oct done (Dec not done yet) must equal 2, not 0 from setMonth(Nov 31 -> Dec 1)
    const pendingDecRes = calculateCategoryStreaks([monthlyHabit], [
      { habit_id: 'm1', status: true, completion_date: '2026-11-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-10-01' },
    ]);
    assert.equal(pendingDecRes.monthlyStreak, 2, 'Dec 31 with Nov & Oct done must equal 2');

    // 3. Today Dec 31 with Dec & Oct done (Nov skipped!) must equal 1, not 3
    const gapNovRes = calculateCategoryStreaks([monthlyHabit], [
      { habit_id: 'm1', status: true, completion_date: '2026-12-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-10-01' },
    ]);
    assert.equal(gapNovRes.monthlyStreak, 1, 'Dec 31 with Dec & Oct only (Nov missing) must equal 1');
  });

  // 4. Year boundary on Jan 31 -> Dec -> Nov
  withMockedLocalClock(2027, 1, 31, () => {
    const crossYear = calculateCategoryStreaks([monthlyHabit], [
      { habit_id: 'm1', status: true, completion_date: '2027-01-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-12-01' },
      { habit_id: 'm1', status: true, completion_date: '2026-11-01' },
    ]);
    assert.equal(crossYear.monthlyStreak, 3);
  });

  const gamificationSrc = fs.readFileSync(path.join(ROOT, 'src', 'hooks', 'useGamification.js'), 'utf8');
  assert.equal(gamificationSrc.includes('setMonth('), false, 'useGamification.js must not use Date.setMonth');
});
