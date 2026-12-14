import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  countActiveTargets,
  getFirstActiveTargetId,
  isJourneyCompleted,
  resolveModeForReminderTarget,
} from '../src/lib/reminderPickerUtils.js';
import { buildTrailing365MonthsData } from '../src/lib/heatmapUtils.js';
import { formatGoalValueRange } from '../src/lib/goalProgressUtils.js';

const ROOT = process.cwd();

test('Item 6: Reminder mode/target helpers keep undated Roadmaps in Recurring Routine with custom-date route and explain completed targets', () => {
  const undatedRoadmap = { id: 'j-undated', title: 'DSA', status: 'In Progress', target_date: null };
  const datedRoadmap = { id: 'j-dated', title: 'React', status: 'In Progress', target_date: '2026-12-30' };
  const completedRoadmap = { id: 'j-done', title: 'CSS', status: 'Completed', target_date: '2026-12-01' };

  // Undated roadmap opens in Recurring Routine (scheduled) with clean deadline fields
  const initUndated = resolveModeForReminderTarget({
    targetType: 'learning_journey',
    target: undatedRoadmap,
    todayYMD: '2026-12-13',
  });
  assert.deepEqual(initUndated, {
    reminder_mode: 'scheduled',
    use_custom_date: false,
    remind_on_date: '',
    days_before_deadline: 0,
  });

  // Choosing Deadline Alert on undated roadmap routes explicitly through custom date
  const deadlineOnUndated = resolveModeForReminderTarget({
    targetType: 'learning_journey',
    target: undatedRoadmap,
    requestedMode: 'deadline_proximity',
    todayYMD: '2026-12-13',
  });
  assert.deepEqual(deadlineOnUndated, {
    reminder_mode: 'deadline_proximity',
    use_custom_date: true,
    remind_on_date: '2026-12-13',
    days_before_deadline: 0,
  });

  // Switching back to Recurring Routine clears leftover custom date / days_before_deadline
  const backToScheduled = resolveModeForReminderTarget({
    targetType: 'learning_journey',
    target: datedRoadmap,
    requestedMode: 'scheduled',
    todayYMD: '2026-12-13',
    existingRemindOnDate: '2026-12-20',
    existingDaysBeforeDeadline: 3,
  });
  assert.deepEqual(backToScheduled, {
    reminder_mode: 'scheduled',
    use_custom_date: false,
    remind_on_date: '',
    days_before_deadline: 0,
  });

  // Dated roadmap Deadline Alert reopens with saved relative offset intact
  const reopenDated = resolveModeForReminderTarget({
    targetType: 'learning_journey',
    target: datedRoadmap,
    requestedMode: 'deadline_proximity',
    todayYMD: '2026-12-13',
    existingDaysBeforeDeadline: 3,
  });
  assert.deepEqual(reopenDated, {
    reminder_mode: 'deadline_proximity',
    use_custom_date: false,
    remind_on_date: '',
    days_before_deadline: 3,
  });

  // All completed roadmaps -> 0 active targets & '' id
  assert.equal(countActiveTargets([completedRoadmap], isJourneyCompleted), 0);
  assert.equal(getFirstActiveTargetId([completedRoadmap], isJourneyCompleted), '');
  // Sole active roadmap selected regardless of order
  assert.equal(getFirstActiveTargetId([completedRoadmap, undatedRoadmap], isJourneyCompleted), 'j-undated');

  const remSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  assert.ok(remSrc.includes('Whole goal • completes goal'), 'Whole-goal card must say completes goal');
  assert.ok(!remSrc.includes('Whole goal • acknowledges today'), 'Outdated acknowledges today subtitle must be removed');
  assert.ok(remSrc.includes('userSelectedTargetRef'), 'Auto-select effect must not override manual target selection');
  assert.ok(
    remSrc.includes('All learning roadmaps are completed and cannot be selected for new reminders'),
    'Reminders modal must explain when all roadmaps are completed'
  );
});

test('Item 7: Dashboard Goal Progress subtitle reports completed goal count without ambiguous overall completion label', () => {
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  assert.ok(!dashSrc.includes('overall completion'), 'Dashboard must not print "overall completion" under the goal progress ring');
  assert.ok(
    dashSrc.includes("${stats?.completedGoals ?? 0} of ${stats.totalGoals} goals completed"),
    'Dashboard must show explicit X of Y goals completed subtitle'
  );
  assert.ok(dashSrc.includes('Track your quarterly targets'), 'Zero-goals fallback copy preserved');
});

test('Item 8: HabitHeatmap builds trailing 365 local calendar dates ending today inclusive, oldest-to-newest left-to-right', () => {
  // 1. Standard year: Dec 13, 2026 -> Dec 14, 2025 through Dec 13, 2026
  const buckets2026 = buildTrailing365MonthsData(new Date(2026, 11, 13));
  const allDates2026 = buckets2026.flatMap((m) => m.weeks.flat().filter(Boolean));
  assert.equal(allDates2026.length, 365, 'Must contain exactly 365 days');
  assert.equal(allDates2026[0], '2025-12-14', 'First cell on Dec 13, 2026 must be Dec 14, 2025');
  assert.equal(allDates2026[allDates2026.length - 1], '2026-12-13', 'Last cell must be today Dec 13, 2026');
  // Verify strictly ascending chronological order & no future dates
  for (let i = 1; i < allDates2026.length; i++) {
    assert.ok(allDates2026[i] > allDates2026[i - 1], `Expected chronological order at index ${i}`);
  }
  assert.equal(buckets2026[0].label, "Dec '25");
  assert.equal(buckets2026[buckets2026.length - 1].label, 'Dec');

  // 2. Leap year window: Dec 13, 2024 -> includes 2024-02-29 cleanly, spans 365 days ending 2024-12-13
  const bucketsLeap = buildTrailing365MonthsData(new Date(2024, 11, 13));
  const allDatesLeap = bucketsLeap.flatMap((m) => m.weeks.flat().filter(Boolean));
  assert.equal(allDatesLeap.length, 365);
  assert.equal(allDatesLeap[0], '2023-12-15');
  assert.equal(allDatesLeap[allDatesLeap.length - 1], '2024-12-13');
  assert.ok(allDatesLeap.includes('2024-02-29'), 'Leap day Feb 29, 2024 must be included');

  // 3. Year boundary: Jan 1, 2026 -> 2025-01-02 through 2026-01-01
  const bucketsJan1 = buildTrailing365MonthsData(new Date(2026, 0, 1));
  const allDatesJan1 = bucketsJan1.flatMap((m) => m.weeks.flat().filter(Boolean));
  assert.equal(allDatesJan1.length, 365);
  assert.equal(allDatesJan1[0], '2025-01-02');
  assert.equal(allDatesJan1[allDatesJan1.length - 1], '2026-01-01');

  const heatmapSrc = fs.readFileSync(path.join(ROOT, 'src/components/HabitHeatmap.jsx'), 'utf8');
  assert.ok(!heatmapSrc.includes('.reverse()'), 'HabitHeatmap must render months chronologically without reversing');
  assert.ok(heatmapSrc.includes('scrollContainerRef') && heatmapSrc.includes('data-today='), 'Narrow viewports keep today cell easy to reach');
});

test('Item 9: TopBar and PWAInstallBanner keep mobile controls concise, accessible, and unwrapped/untruncated', () => {
  const topBarSrc = fs.readFileSync(path.join(ROOT, 'src/components/TopBar.jsx'), 'utf8');
  const bannerSrc = fs.readFileSync(path.join(ROOT, 'src/components/PWAInstallBanner.jsx'), 'utf8');

  assert.ok(topBarSrc.includes('aria-label="Search habits"'), 'Search button needs explicit accessible name');
  assert.ok(topBarSrc.includes('<span className="sm:hidden font-medium">Search</span>'), 'Mobile button renders concise Search label instead of clipped "Search Habits..."');
  assert.ok(!topBarSrc.includes('w-24 '), 'Remove overly tight w-24 clipping width on mobile');

  assert.ok(!bannerSrc.includes('truncate'), 'Install banner description must wrap instead of truncating with ellipsis');
  assert.ok(bannerSrc.includes('break-words'), 'Install banner text allows clean word wrap at narrow widths');
  assert.ok(bannerSrc.includes('aria-label="Dismiss banner"'), 'Dismiss button stays accessible');
});

test('Item 10: Heading, goal unit placement (with currency preservation), and singular/plural counts across 0, 1, 2', () => {
  assert.equal(formatGoalValueRange(80, 70, 'kg'), '80 / 70 kg');
  assert.equal(formatGoalValueRange(2.5, 4, 'L'), '2.5 / 4 L');
  assert.equal(formatGoalValueRange(80, 70, '$'), '$80 / 70');
  assert.equal(formatGoalValueRange(80, 70, 'INR'), 'INR 80 / 70');
  assert.equal(formatGoalValueRange(80, 70, ''), '80 / 70');

  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');
  assert.ok(dashSrc.includes('Discipline builds<br />'), 'Dashboard heading must say "Discipline builds freedom tomorrow."');
  assert.ok(
    dashSrc.includes("(stats?.currentStreak || 0) === 1 ? 'day' : 'days'"),
    'Dashboard current streak card must singularize 1 day vs 0/2 days'
  );

  const reportsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reports.jsx'), 'utf8');
  assert.ok(reportsSrc.includes("=== 1 ? 'day' : 'days'"), 'Reports summary count handles singular/plural day');
  assert.ok(reportsSrc.includes("=== 1 ? 'day analyzed' : 'days analyzed'"), 'Reports card handles 1 day analyzed vs 0/2 days analyzed');
  assert.ok(reportsSrc.includes("=== 1 ? 'Goal Tracked' : 'Goals Tracked'"), 'Reports goal table handles 1 Goal Tracked vs 0/2 Goals Tracked');

  const learningSrc = fs.readFileSync(path.join(ROOT, 'src/pages/LearningHubDashboard.jsx'), 'utf8');
  assert.ok(learningSrc.includes("=== 1 ? 'Active Day' : 'Active Days'"), 'Learning Hub handles 1 Active Day vs 0/2 Active Days');

  const profileSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Profile.jsx'), 'utf8');
  assert.ok(profileSrc.includes("streak === 1 ? 'day' : 'days'"));
  assert.ok(profileSrc.includes("longestStreak === 1 ? 'day' : 'days'"));
  assert.ok(profileSrc.includes("totalCompletions === 1 ? 'ritual' : 'rituals'"));
});
