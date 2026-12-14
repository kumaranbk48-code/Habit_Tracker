import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchSharedJson, invalidateSharedCache, clearSharedDataStore, seedSharedCacheEntry } from '../src/lib/sharedDataStore.js';
import { computeGoalProgress } from '../src/lib/completionProgress.js';
import { createTimerCompletionSnapshot, isTimerUndoStale } from '../src/lib/timerUndo.js';

const ROOT = process.cwd();

test('Item 1: FocusTimerModal filters optimistic/temp habits, reconciles disappeared IDs, and never renders Not due today ()', () => {
  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/FocusTimerModal.jsx'), 'utf8');

  assert.match(modalSrc, /isPersistedTimerHabit/);
  assert.ok(
    modalSrc.includes("startsWith('temp_')") && modalSrc.includes('_optimistic'),
    'FocusTimerModal must exclude optimistic temp_habit_ entries'
  );
  assert.ok(
    modalSrc.includes('currentSelectionValid') && modalSrc.includes("setSelectedHabitId('')"),
    'FocusTimerModal must reconcile disappeared selections instead of checking only !selectedHabitId'
  );
  assert.equal(
    modalSrc.includes(": ''})`"),
    false,
    'FocusTimerModal must never produce empty schedule fallback "Not due today ()"'
  );
  assert.ok(
    modalSrc.includes('Saving new habit...') && modalSrc.includes('No saved habits available yet.'),
    'FocusTimerModal must render explicit pending and empty states when zero persisted habits exist'
  );
  assert.ok(
    modalSrc.includes('!isActiveHabitDueToday || completingHabit'),
    'FocusTimerModal must keep real off-schedule habit completions disabled'
  );
});

test('Item 2: invalidateSharedCache evicts in-flight pre-mutation promises so subsequent Goals reads cannot reuse stale GETs', async () => {
  clearSharedDataStore();

  let resolveInitialFetch;
  const initialGetPromise = new Promise((resolve) => {
    resolveInitialFetch = resolve;
  });

  let callNum = 0;
  const mockFetch = async () => {
    callNum += 1;
    if (callNum === 1) {
      return initialGetPromise;
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 'g1', current_value: 79, status: 'In Progress' }],
    };
  };

  const opts = { accessToken: 'tok-u1', userId: 'u1', fetchImpl: mockFetch };

  // 1. Mount triggers initial slow GET /api/goals
  const staleFlight = fetchSharedJson('/api/goals', opts);

  // 2. Quick Log / Milestone mutation happens before initial GET settles -> invalidates shared cache + in-flight map
  invalidateSharedCache('/api/goals');

  // 3. Subsequent forced/normal read MUST start a fresh GET instead of latching onto staleFlight
  const freshPromise = fetchSharedJson('/api/goals', opts);
  const freshResult = await freshPromise;
  assert.equal(callNum, 2, 'Post-mutation fetchSharedJson must not reuse invalidated in-flight request');
  assert.equal(freshResult.data[0].current_value, 79);

  // 4. Stale in-flight GET finally resolves with pre-mutation value 80: responseCache must NOT be poisoned
  resolveInitialFetch({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => [{ id: 'g1', current_value: 80, status: 'In Progress' }],
  });
  await staleFlight;

  const afterCached = await fetchSharedJson('/api/goals', opts);
  assert.equal(afterCached.data[0].current_value, 79, 'Late pre-mutation GET must not overwrite newer cached value');
});

test('Item 2: seedSharedCacheEntry + Goals.jsx sequence/row-merge guards protect 79 + ticked milestone from stale GETs and partial rollback', () => {
  clearSharedDataStore();
  seedSharedCacheEntry('/api/goals', [{ id: 'g1', current_value: 79, status: 'In Progress' }], {
    userId: 'u1',
    accessToken: 'tok-u1',
  });

  const goalsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Goals.jsx'), 'utf8');
  assert.ok(goalsSrc.includes('goalsMutationSeqRef'), 'Goals.jsx must track goal mutation epochs');
  assert.ok(goalsSrc.includes('milestonesMutationSeqRef'), 'Goals.jsx must track milestone mutation epochs');
  assert.ok(goalsSrc.includes('goalOpSeqRef') && goalsSrc.includes('milestoneOpSeqRef'), 'Goals.jsx must isolate rapid per-row ops');
  assert.ok(
    goalsSrc.includes('canApplyGoals = goalsMutationSeqRef.current === startGoalsSeq') &&
      goalsSrc.includes('canApplyMilestones = milestonesMutationSeqRef.current === startMilestonesSeq'),
    'fetchGoals must reject stale pre-mutation responses and skip cache writes'
  );
  assert.ok(
    goalsSrc.includes('applyGoalsUpdate') && goalsSrc.includes('applyMilestonesUpdate'),
    'Mutations must merge by row using latest ref/state instead of closing over stale render arrays'
  );
  assert.ok(
    goalsSrc.includes("source: 'goals'") && goalsSrc.includes("if (e?.detail?.source === 'goals') return"),
    'Goals self-emitted completion events must not trigger unforced stale refetches'
  );
});

test('Item 3: timerUndo detects reset/cross-tab version changes and modal retires stale banners while surfacing Undo conflicts once', () => {
  const waterHabit = { id: 'h-water', tracking_type: 'quantity', target_quantity: 2.5 };
  const snap = createTimerCompletionSnapshot(
    waterHabit,
    { id: 'tr-1', habit_id: 'h-water', completion_date: '2026-12-13', status: false, quantity_completed: 1, row_version: 2 },
    { id: 'tr-1', habit_id: 'h-water', completion_date: '2026-12-13', status: true, quantity_completed: 3.5, row_version: 3 },
    '2026-12-13'
  );

  assert.equal(isTimerUndoStale(waterHabit, { id: 'tr-1', status: true, quantity_completed: 3.5, row_version: 3 }, snap), false);
  // Progress reset -> stale
  assert.equal(isTimerUndoStale(waterHabit, { id: 'tr-1', status: false, quantity_completed: 0, row_version: 4 }, snap), true);
  // Newer row_version from another tab with same values -> stale
  assert.equal(isTimerUndoStale(waterHabit, { id: 'tr-1', status: true, quantity_completed: 3.5, row_version: 4 }, snap), true);

  const modalSrc = fs.readFileSync(path.join(ROOT, 'src/components/FocusTimerModal.jsx'), 'utf8');
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  const dashSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Dashboard.jsx'), 'utf8');

  assert.ok(
    modalSrc.includes('if (!open || !wasOpenRef.current)') && modalSrc.includes('setAutoCompleteBanner(null)'),
    'FocusTimerModal must clear stale completion/Undo banners on close or reopen'
  );
  assert.ok(
    modalSrc.includes("autoCompleteBanner.type === 'conflict'") && modalSrc.includes('undoRes?.stale || undoRes?.conflict'),
    'FocusTimerModal must replace obsolete Undo with a non-actionable conflict explanation'
  );
  assert.ok(
    habitsSrc.includes('fromModal') && habitsSrc.includes('timerSnapshot: snapshot') &&
      dashSrc.includes('fromModal') && dashSrc.includes('timerSnapshot: snapshot'),
    'Habits.jsx and Dashboard.jsx must retire page timer-Undo toasts when tracking changes and avoid duplicate conflict toasts from modal Undo'
  );
});

test('Item 4: computeGoalProgress gives On Hold precedence over partial/milestone progress and GoalCard renders one Hold/Resume button', () => {
  const heldWithMilestones = { id: 'g-hold', status: 'On Hold', target_value: 70, start_value: 100, current_value: 80 };
  const ms = [
    { id: 'm1', goal_id: 'g-hold', completed: true },
    { id: 'm2', goal_id: 'g-hold', completed: false },
  ];
  const resNumericAndMs = computeGoalProgress(heldWithMilestones, ms);
  assert.equal(resNumericAndMs.status, 'On Hold', 'Saved On Hold status must override In Progress on numeric+milestone goals');

  const resMsOnly = computeGoalProgress({ id: 'g-hold2', status: 'On Hold' }, ms);
  assert.equal(resMsOnly.status, 'On Hold', 'Saved On Hold status must override In Progress on milestone goals');

  const resumedMs = computeGoalProgress({ id: 'g-hold2', status: 'In Progress' }, ms);
  assert.equal(resumedMs.status, 'In Progress', 'Resuming goal with completed milestones restores In Progress with no lost progress');
  assert.equal(resumedMs.done, 1);

  const cardSrc = fs.readFileSync(path.join(ROOT, 'src/components/GoalCard.jsx'), 'utf8');
  assert.equal((cardSrc.match(/onToggleHold\(/g) || []).length, 2, 'GoalCard must have exactly 1 active Put on Hold and 1 Resume Goal trigger');
  assert.ok(!cardSrc.includes('title="Put Goal on Hold"'), 'Header duplicate hold icon button must be removed');
  assert.ok(cardSrc.includes('goal.status !== \'On Hold\' && onToggleHold'), 'Badge row only shows Hold when active');
  assert.ok(cardSrc.includes('Resume Goal'), 'Held card renders single Resume Goal button');
});

test('Item 5: Habits.jsx renders a single Toast component wired with actionLabel and onAction', () => {
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  const toastMatches = habitsSrc.match(/<Toast\b/g) || [];
  assert.equal(toastMatches.length, 1, `Expected 1 <Toast renderer in Habits.jsx, found ${toastMatches.length}`);
  assert.ok(habitsSrc.includes('actionLabel={toast.actionLabel}') && habitsSrc.includes('onAction={toast.onAction}'));
});
