import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { calculateCategoryStreaks, checkNewBadges } from '../src/hooks/useGamification.js';

const ROOT = process.cwd();

test('F11: Profile.jsx uses calculateCategoryStreaks (same as Dashboard) instead of dividing currentStreak', () => {
  const profileSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Profile.jsx'), 'utf8');
  const dashboardSrc = fs.readFileSync(path.join(ROOT, 'src', 'pages', 'Dashboard.jsx'), 'utf8');

  assert.ok(
    dashboardSrc.includes('calculateCategoryStreaks'),
    'Dashboard.jsx must use calculateCategoryStreaks'
  );
  assert.ok(
    profileSrc.includes('calculateCategoryStreaks'),
    'Profile.jsx must import and use calculateCategoryStreaks'
  );
  assert.equal(
    /dashStats\?\.currentStreak\s*\|\|\s*0\)\s*\/\s*7/.test(profileSrc),
    false,
    'Profile.jsx must not approximate weeklyStreak by dividing currentStreak by 7'
  );
  assert.equal(
    /dashStats\?\.currentStreak\s*\|\|\s*0\)\s*\/\s*30/.test(profileSrc),
    false,
    'Profile.jsx must not approximate monthlyStreak by dividing currentStreak by 30'
  );
});

test('F11: calculateCategoryStreaks yields real weekly/monthly streaks & badges independent of currentStreak length', () => {
  const today = new Date();
  const y = today.getFullYear();
  const m = today.getMonth();
  const ym = (offset) => {
    const total = y * 12 + m - offset;
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}-05`;
  };
  const thisSun = new Date(today);
  thisSun.setDate(today.getDate() - today.getDay());
  const lastSun = new Date(thisSun);
  lastSun.setDate(thisSun.getDate() - 7);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const habits = [
    { id: 'w1', target_frequency: 'Weekly', days_of_week: ['Sun'], status: 'active' },
    { id: 'm1', target_frequency: 'Monthly', day_of_month: 5, status: 'active' },
  ];
  const tracking = [
    { habit_id: 'w1', status: true, completion_date: fmt(thisSun) },
    { habit_id: 'w1', status: true, completion_date: fmt(lastSun) },
    { habit_id: 'm1', status: true, completion_date: ym(0) },
    { habit_id: 'm1', status: true, completion_date: ym(1) },
    { habit_id: 'm1', status: true, completion_date: ym(2) },
  ];

  const streaks = calculateCategoryStreaks(habits, tracking);
  assert.equal(streaks.weeklyStreak, 2);
  assert.equal(streaks.monthlyStreak, 3);

  const newly = checkNewBadges({ currentStreak: 1, ...streaks }, []);
  assert.ok(newly.includes('weekly_bronze'));
  assert.ok(newly.includes('monthly_silver'));
});
