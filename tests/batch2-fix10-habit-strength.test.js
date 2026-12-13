import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateHabitStrength, calculateOverallHabitStrength } from '../src/lib/habitStrength.js';

test('FIX 10: calculateHabitStrength skips unscheduled, pre-creation, and post-archive days while keeping 30/30 daily at 92', () => {
  const refDate = new Date(2026, 11, 13, 12, 0, 0); // Sun Dec 13, 2026 (local)

  // 1. Weekly habit (due Mondays) completed on each of its last 4 due days scores >= 80
  // Window: Nov 14 .. Dec 13, 2026 -> 4 Mondays: Nov 16, Nov 23, Nov 30, Dec 7
  const weeklyHabit = {
    id: 'h-weekly',
    status: 'active',
    target_frequency: 'Weekly',
    scheduled_weekday: 'Mon',
    created_at: '2026-10-01T00:00:00',
    archived_at: null,
  };
  const weeklyAllDone = [
    { habit_id: 'h-weekly', completion_date: '2026-11-16', status: true },
    { habit_id: 'h-weekly', completion_date: '2026-11-23', status: true },
    { habit_id: 'h-weekly', completion_date: '2026-11-30', status: true },
    { habit_id: 'h-weekly', completion_date: '2026-12-07', status: true },
  ];
  const scoreWeeklyAll = calculateHabitStrength(weeklyHabit, weeklyAllDone, 30, refDate);
  assert.ok(scoreWeeklyAll >= 80, `Weekly habit 4/4 due days must score >= 80, got ${scoreWeeklyAll}`);

  // 2. Same weekly habit with 2 missed due days scores lower
  const weeklyHalfMissed = [
    { habit_id: 'h-weekly', completion_date: '2026-11-30', status: true },
    { habit_id: 'h-weekly', completion_date: '2026-12-07', status: true },
  ];
  const scoreWeeklyHalf = calculateHabitStrength(weeklyHabit, weeklyHalfMissed, 30, refDate);
  assert.ok(scoreWeeklyHalf < scoreWeeklyAll, `Expected 2 missed due days (${scoreWeeklyHalf}) < 4/4 (${scoreWeeklyAll})`);
  assert.ok(scoreWeeklyHalf > 0);

  // 3. Daily habit at 30 of 30 is unchanged at 92
  const dailyHabit = {
    id: 'h-daily',
    status: 'active',
    target_frequency: 'Daily',
    created_at: '2026-10-01T00:00:00',
    archived_at: null,
  };
  const daily30Logs = [];
  for (let i = 0; i < 30; i++) {
    const d = new Date(2026, 11, 13 - i);
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    daily30Logs.push({ habit_id: 'h-daily', completion_date: ymd, status: true });
  }
  assert.equal(calculateHabitStrength(dailyHabit, daily30Logs, 30, refDate), 92);

  // 4. Habit created 5 days ago is scored on those 5 days only (5/5 completed -> matches full consistency, NOT 25 missed days)
  const newHabit = {
    id: 'h-new5',
    status: 'active',
    target_frequency: 'Daily',
    created_at: '2026-12-09T00:00:00', // Dec 9, 10, 11, 12, 13 = 5 days
    archived_at: null,
  };
  const new5Logs = ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'].map((d) => ({
    habit_id: 'h-new5',
    completion_date: d,
    status: true,
  }));
  const newScore = calculateHabitStrength(newHabit, new5Logs, 30, refDate);
  assert.equal(newScore, 92, `New habit 5/5 since creation must score 92 on its 5 days only, got ${newScore}`);

  // If archived 5 days after start, post-archive days are skipped too (not decayed as misses)
  const archivedHabit = {
    id: 'h-arch',
    status: 'active',
    target_frequency: 'Daily',
    created_at: '2026-12-01T00:00:00',
    archived_at: '2026-12-05T12:00:00', // Dec 1..5 = 5 active days; Dec 6..13 skipped
  };
  const archLogs = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'].map((d) => ({
    habit_id: 'h-arch',
    completion_date: d,
    status: true,
  }));
  assert.equal(calculateHabitStrength(archivedHabit, archLogs, 30, refDate), 92);

  // calculateOverallHabitStrength passes full habit objects (including weekly schedule)
  const overall = calculateOverallHabitStrength([weeklyHabit, dailyHabit], [...weeklyAllDone, ...daily30Logs], 30, refDate);
  assert.equal(overall, 92);
});
