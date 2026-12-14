/**
 * Pure selection and reconciliation helpers for FocusTimerModal.
 * Ensures optimistic `temp_habit_*` entries are never selected or submitted,
 * locks the target during a running session, and stops on removal/pause/archive.
 */

export function isPersistedTimerHabit(habit) {
  return Boolean(habit?.id) && !habit._optimistic && !String(habit.id).startsWith('temp_');
}

export function isActiveTimerHabit(habit) {
  return isPersistedTimerHabit(habit) && habit.status !== 'paused' && !habit.archived_at;
}

export function reconcileTimerHabitSelection(habits = [], selectedHabitId = '', options = {}) {
  const { isRunning = false, holdAfterRemoval = false } = options || {};
  const list = Array.isArray(habits) ? habits : [];
  const selectableHabits = list.filter(isActiveTimerHabit);
  const hasPendingHabits = list.some((h) => h && !isPersistedTimerHabit(h));
  const currentSelectionValid =
    Boolean(selectedHabitId) && selectableHabits.some((h) => h.id === selectedHabitId);

  if (isRunning) {
    if (selectedHabitId && !currentSelectionValid) {
      return {
        selectableHabits,
        hasPendingHabits,
        nextSelectedHabitId: '',
        selectionChanged: true,
        nextHabit: null,
        removedWhileRunning: true,
      };
    }
    return {
      selectableHabits,
      hasPendingHabits,
      nextSelectedHabitId: selectedHabitId,
      selectionChanged: false,
      nextHabit: currentSelectionValid
        ? selectableHabits.find((h) => h.id === selectedHabitId) || null
        : null,
      removedWhileRunning: false,
    };
  }

  if (holdAfterRemoval) {
    return {
      selectableHabits,
      hasPendingHabits,
      nextSelectedHabitId: selectedHabitId,
      selectionChanged: false,
      nextHabit: null,
      removedWhileRunning: false,
    };
  }

  if (currentSelectionValid) {
    return {
      selectableHabits,
      hasPendingHabits,
      nextSelectedHabitId: selectedHabitId,
      selectionChanged: false,
      nextHabit: selectableHabits.find((h) => h.id === selectedHabitId) || null,
      removedWhileRunning: false,
    };
  }

  if (selectableHabits.length > 0) {
    const nextHabit = selectableHabits[0];
    return {
      selectableHabits,
      hasPendingHabits,
      nextSelectedHabitId: nextHabit.id,
      selectionChanged: selectedHabitId !== nextHabit.id,
      nextHabit,
      removedWhileRunning: false,
    };
  }

  return {
    selectableHabits,
    hasPendingHabits,
    nextSelectedHabitId: '',
    selectionChanged: selectedHabitId !== '',
    nextHabit: null,
    removedWhileRunning: false,
  };
}
