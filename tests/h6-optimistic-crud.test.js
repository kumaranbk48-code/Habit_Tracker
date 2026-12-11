import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('H6: optimistic CRUD state helpers insert saved items immediately on POST resolve without waiting for a 2nd GET and roll back on failure', async () => {
  const {
    createOptimisticTempItem,
    reconcileSavedItem,
    rollbackOptimisticTempItem,
    rollbackOptimisticEdit,
    upsertSavedJourneyInDashboard,
  } = await import('../src/lib/optimisticCrud.js');

  // 1. Optimistic goal / habit / milestone create flow: zero GET calls needed after POST
  const initialGoals = [{ id: 'g-old', goal_name: 'Old Goal', status: 'Pending' }];
  const { nextList: withTemp, tempId } = createOptimisticTempItem(initialGoals, {
    goal_name: 'Run 10k',
    status: 'Pending',
  }, 'temp_goal');

  assert.equal(withTemp.length, 2);
  assert.equal(withTemp[0].id, tempId);
  assert.equal(withTemp[0].goal_name, 'Run 10k');

  // POST resolves with real server row -> replaces tempId without any GET
  const serverSavedGoal = { id: 'g-server-42', goal_name: 'Run 10k', status: 'Pending' };
  const afterPost = reconcileSavedItem(withTemp, tempId, serverSavedGoal);
  assert.equal(afterPost.length, 2);
  assert.equal(afterPost[0].id, 'g-server-42');
  assert.equal(afterPost.some((g) => g.id === tempId), false);

  // Failure rolls back only the temp item
  const rolledBack = rollbackOptimisticTempItem(withTemp, tempId);
  assert.deepEqual(rolledBack, initialGoals);

  // Edit rollback restores original item without touching concurrent items
  const original = { id: 'g-old', goal_name: 'Old Goal', status: 'Pending' };
  const editedList = [{ id: 'g-old', goal_name: 'Edited Name', status: 'In Progress' }, serverSavedGoal];
  const revertedList = rollbackOptimisticEdit(editedList, original);
  assert.equal(revertedList[0].goal_name, 'Old Goal');
  assert.equal(revertedList[1].id, 'g-server-42');

  // Journey create inserts returned journey right into dashboard state
  const dashState = { journeys: [{ id: 'j1', title: 'Existing' }], stats: { totalActiveDays: 1 } };
  const updatedDash = upsertSavedJourneyInDashboard(dashState, { id: 'j2', title: 'New Path' });
  assert.equal(updatedDash.journeys.length, 2);
  assert.equal(updatedDash.journeys[0].id, 'j2');
});

test('H6: Goals, Habits, Reminders, LearningHubDashboard, and LearningJourneyDetail implement optimistic updates and failure rollback toasts', () => {
  const goalsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Goals.jsx'), 'utf8');
  const habitsSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Habits.jsx'), 'utf8');
  const remindersSrc = fs.readFileSync(path.join(ROOT, 'src/pages/Reminders.jsx'), 'utf8');
  const learningHubSrc = fs.readFileSync(path.join(ROOT, 'src/pages/LearningHubDashboard.jsx'), 'utf8');
  const learningDetailSrc = fs.readFileSync(path.join(ROOT, 'src/pages/LearningJourneyDetail.jsx'), 'utf8');

  // Goals.jsx create & edit & milestone add/tick
  assert.ok(goalsSrc.includes('reconcileSavedItem'), 'Goals.jsx must immediately insert saved goal/milestone from POST response');
  assert.ok(goalsSrc.includes('rollbackOptimisticTempItem'), 'Goals.jsx must roll back failed goal/milestone creation');
  assert.ok(goalsSrc.includes('rollbackMilestone'), 'Goals.jsx must roll back failed milestone tick');

  // Habits.jsx create / edit / delete
  assert.ok(habitsSrc.includes('reconcileSavedItem'), 'Habits.jsx must immediately insert saved habit from POST response');
  assert.ok(habitsSrc.includes('rollbackOptimisticTempItem'), 'Habits.jsx must roll back failed habit creation');
  assert.ok(habitsSrc.includes('restoreHabit'), 'Habits.jsx must roll back failed habit delete');

  // Reminders.jsx create / edit / toggle
  assert.ok(remindersSrc.includes('savedData?.id && !editing'), 'Reminders.jsx must replace temp id on create');
  assert.ok(remindersSrc.includes('formFieldsToRestore'), 'Reminders.jsx must roll back failed reminder edit');
  assert.ok(remindersSrc.includes('originalStatus'), 'Reminders.jsx must roll back failed reminder toggle');

  // LearningHubDashboard.jsx journey create & task complete
  assert.ok(learningHubSrc.includes('upsertSavedJourneyInDashboard'), 'LearningHubDashboard must insert saved journey immediately after POST');
  assert.ok(learningHubSrc.includes('prevTodaysFocus'), 'LearningHubDashboard handleCompleteTask must roll back on failure');

  // LearningJourneyDetail.jsx task tick
  assert.ok(learningDetailSrc.includes('rollbackTask'), 'LearningJourneyDetail must roll back failed task tick');
});
