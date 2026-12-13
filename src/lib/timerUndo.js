/**
 * Shared helpers for Focus Timer habit completion snapshots and exact Undo restoration.
 * Ensures numeric habits restore their exact pre-timer quantity_completed (e.g., 1 L -> 3.5 L -> 1 L)
 * instead of resetting to 0, and protects newer manual edits from stale timer undos.
 */

export function createTimerCompletionSnapshot(habit, previousRecord, appliedRecord, fallbackDate) {
  const isQuantity = habit?.tracking_type === 'quantity';
  const completionDate = previousRecord?.completion_date || appliedRecord?.completion_date || fallbackDate;

  const prior = previousRecord
    ? {
        hadRecord: true,
        status: Boolean(previousRecord.status),
        quantity_completed: isQuantity ? (Number(previousRecord.quantity_completed) || 0) : (previousRecord.status ? 1 : 0),
        completion_date: completionDate,
      }
    : {
        hadRecord: false,
        status: false,
        quantity_completed: 0,
        completion_date: completionDate,
      };

  const applied = {
    status: appliedRecord?.status !== undefined ? Boolean(appliedRecord.status) : true,
    quantity_completed: isQuantity
      ? (Number(appliedRecord?.quantity_completed) || 0)
      : (appliedRecord?.status === false ? 0 : 1),
    completion_date: appliedRecord?.completion_date || completionDate,
  };

  return {
    habitId: habit?.id,
    prior,
    applied,
  };
}

function getPriorFromSnapshotOrRecord(habit, snapshotOrRecord, fallbackDate) {
  if (snapshotOrRecord && snapshotOrRecord.prior && typeof snapshotOrRecord.prior === 'object') {
    return snapshotOrRecord.prior;
  }
  const isQuantity = habit?.tracking_type === 'quantity';
  if (snapshotOrRecord) {
    return {
      hadRecord: true,
      status: Boolean(snapshotOrRecord.status),
      quantity_completed: isQuantity ? (Number(snapshotOrRecord.quantity_completed) || 0) : (snapshotOrRecord.status ? 1 : 0),
      completion_date: snapshotOrRecord.completion_date || fallbackDate,
    };
  }
  return {
    hadRecord: false,
    status: false,
    quantity_completed: 0,
    completion_date: fallbackDate,
  };
}

export function isTimerUndoStale(habit, currentRecord, snapshotOrRecord) {
  if (!snapshotOrRecord || !snapshotOrRecord.applied) return false;
  const applied = snapshotOrRecord.applied;
  const isQuantity = habit?.tracking_type === 'quantity';

  const currentStatus = Boolean(currentRecord?.status);
  if (currentStatus !== Boolean(applied.status)) {
    return true;
  }
  if (isQuantity) {
    const currentQty = Number(currentRecord?.quantity_completed) || 0;
    const appliedQty = Number(applied.quantity_completed) || 0;
    if (Math.abs(currentQty - appliedQty) > 1e-6) {
      return true;
    }
  }
  return false;
}

export function buildTimerUndoRequest(habit, snapshotOrRecord, fallbackDate) {
  const prior = getPriorFromSnapshotOrRecord(habit, snapshotOrRecord, fallbackDate);
  const completionDate = prior.completion_date || fallbackDate;
  const isQuantity = habit?.tracking_type === 'quantity';

  if (isQuantity) {
    const restoreQty = Number(prior.quantity_completed) || 0;
    return {
      habit_id: habit.id,
      completion_date: completionDate,
      status: Boolean(prior.status),
      action: 'set',
      amount: restoreQty,
      quantity_completed: restoreQty,
    };
  }

  return {
    habit_id: habit.id,
    completion_date: completionDate,
    status: Boolean(prior.status),
  };
}
