import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatProfileDaysActiveLabel,
  formatCategoryStreakLabel,
} from '../src/lib/readoutLabels.js';
import { calculateCategoryStreaks } from '../src/hooks/useGamification.js';

const ROOT = process.cwd();

test('Audit Item 8: Profile Daily Mindfulness uses unique active days (totalConsistencyDays), not currentStreak', () => {
  // Real prod audit repro: currentStreak is 1, while dashboard API shows 6 unique active days
  const statsWithGap = { currentStreak: 1, totalConsistencyDays: 6 };
  assert.equal(formatProfileDaysActiveLabel(statsWithGap), '6 Days Active');

  // Singular day handling
  assert.equal(
    formatProfileDaysActiveLabel({ currentStreak: 1, totalConsistencyDays: 1 }),
    '1 Day Active'
  );

  // Zero active days still renders 0 Days Active (never undefined/NaN)
  assert.equal(
    formatProfileDaysActiveLabel({ currentStreak: 0, totalConsistencyDays: 0 }),
    '0 Days Active'
  );

  // Verify Profile.jsx wires formatProfileDaysActiveLabel(dashStats) instead of {streak} Days Active
  const profileSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Profile.jsx'), 'utf8');
  assert.ok(
    profileSrc.includes('formatProfileDaysActiveLabel(dashStats)'),
    'Profile.jsx must render formatProfileDaysActiveLabel(dashStats)'
  );
  assert.equal(
    profileSrc.includes('{streak} Days Active'),
    false,
    'Profile.jsx must not pass currentStreak into Days Active label'
  );
});

test('Audit Item 8: Category mastery streaks use week/month units for Weekly/Monthly and keep day units for Daily, with scheduled-only counts', () => {
  assert.equal(formatCategoryStreakLabel('Daily', 1), '1d streak');
  assert.equal(formatCategoryStreakLabel('Daily', 5), '5d streak');
  assert.equal(formatCategoryStreakLabel('Weekly', 1), '1 week streak');
  assert.equal(formatCategoryStreakLabel('Weekly', 3), '3 weeks streak');
  assert.equal(formatCategoryStreakLabel('Monthly', 1), '1 month streak');
  assert.equal(formatCategoryStreakLabel('Monthly', 2), '2 months streak');
  assert.equal(formatCategoryStreakLabel('Weekly', 0), '');

  // Verify BadgeGrid.jsx delegates to formatCategoryStreakLabel instead of hardcoded `${streakVal}d streak`
  const badgeGridSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'BadgeGrid.jsx'), 'utf8');
  assert.ok(
    badgeGridSrc.includes('formatCategoryStreakLabel(cat, streakVal)'),
    'BadgeGrid.jsx must format category streak with unit-aware helper'
  );
  assert.equal(
    badgeGridSrc.includes('{streakVal}d streak'),
    false,
    'BadgeGrid.jsx must not hardcode d streak for all categories'
  );

  // Verify off-schedule check-ins do not inflate category streaks (Fix 2 integration)
  const habits = [
    { id: 'w1', target_frequency: 'Weekly', days_of_week: [1], status: 'active', created_at: '2026-12-01T00:00:00Z' },
  ];
  const offScheduleTracking = [
    { id: 't-off', habit_id: 'w1', completion_date: '2026-12-13', status: true }, // Sunday (scheduled Monday=[1])
  ];
  const streaksOff = calculateCategoryStreaks(habits, offScheduleTracking);
  assert.equal(streaksOff.weeklyStreak, 0, 'off-schedule check-in must not produce weekly streak');

  // Anchor completed Monday relative to current week so streak test works regardless of run date
  const now = new Date();
  const prevSunday = new Date(now);
  prevSunday.setDate(now.getDate() - now.getDay() - 6); // Monday of previous week
  const y = prevSunday.getFullYear();
  const m = String(prevSunday.getMonth() + 1).padStart(2, '0');
  const d = String(prevSunday.getDate()).padStart(2, '0');
  const prevMondayYMD = `${y}-${m}-${d}`;

  const onScheduleTracking = [
    { id: 't-on', habit_id: 'w1', completion_date: prevMondayYMD, status: true }, // Monday
  ];
  const streaksOn = calculateCategoryStreaks(habits, onScheduleTracking);
  assert.equal(streaksOn.weeklyStreak, 1);
  assert.equal(formatCategoryStreakLabel('Weekly', streaksOn.weeklyStreak), '1 week streak');
});
