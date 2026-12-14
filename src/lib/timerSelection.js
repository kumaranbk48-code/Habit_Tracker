/**
 * Pure selection and reconciliation helpers for FocusTimerModal.
 * Ensures optimistic `temp_habit_*` entries are never selected or submitted.
 */

export function isPersistedTimerHabit(habit) {
  return Boolean(habit?.id) && !habit._optimistic && !String(habit.id).startsWith('temp_');
}

export function reconcileTimerHabitSelection(habits = [], selectedHabitId = '') {
  const list = Array.isArray(habits) ? habits : [];
  const selectableHabits = list.filter(isPersistedTimerHabit);
  const hasPendingHabits = list.some((h) => h && !isPersistedTimerHabit(h));
  const currentSelectionValid =
    Boolean(selectedHabitId) && selectableHabits.some((h) => h.id === selectedHabitId);

  if (currentSelectionValid) {
    return {
      selectableHabits,
      hasPendingHabits,
      nextSelectedHabitId: selectedHabitId,
      selectionChanged: false,
      nextHabit: selectableHabits.find((h) => h.id === selectedHabitId) || null,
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
    };
  }

  return {
    selectableHabits,
    hasPendingHabits,
    nextSelectedHabitId: '',
    selectionChanged: selectedHabitId !== '',
    nextHabit: null,
  };
}
