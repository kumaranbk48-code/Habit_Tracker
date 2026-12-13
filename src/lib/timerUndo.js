/**
 * Shared helpers for Focus Timer habit completion snapshots and exact Undo restoration.
 * Ensures numeric habits restore their exact pre-timer quantity_completed (e.g., 1 L -> 3.5 L -> 1 L)
 * instead of resetting to 0, attaches tracking row ID + row_version for atomic conditional Undo,
 * and ensures failures or 409 conflicts only touch that single row without clobbering unrelated edits.
 */

export function createTimerCompletionSnapshot(habit, previousRecord, appliedRecord, fallbackDate) {
  const isQuantity = habit?.tracking_type === 'quantity';
  const completionDate = previousRecord?.completion_date || appliedRecord?.completion_date || fallbackDate;
  const trackingId = appliedRecord?.id ?? previousRecord?.id ?? null;
  const rowVersion =
    appliedRecord?.row_version !== undefined && appliedRecord?.row_version !== null
      ? Number(appliedRecord.row_version)
      : null;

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
    ...(trackingId !== null ? { id: trackingId } : {}),
    ...(rowVersion !== null && Number.isFinite(rowVersion) ? { row_version: rowVersion } : {}),
  };

  return {
    habitId: habit?.id,
    ...(trackingId !== null ? { trackingId } : {}),
    ...(rowVersion !== null && Number.isFinite(rowVersion) ? { rowVersion } : {}),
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

  const expectedTrackingId = snapshotOrRecord.trackingId ?? applied.id ?? null;
  if (expectedTrackingId && currentRecord?.id && currentRecord.id !== expectedTrackingId) {
    return true;
  }

  const expectedVersion = snapshotOrRecord.rowVersion ?? applied.row_version ?? null;
  if (
    expectedVersion !== null &&
    expectedVersion !== undefined &&
    currentRecord?.row_version !== undefined &&
    currentRecord?.row_version !== null &&
    Number(currentRecord.row_version) !== Number(expectedVersion)
  ) {
    return true;
  }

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
  const trackingId = snapshotOrRecord?.trackingId ?? snapshotOrRecord?.applied?.id ?? null;
  const rawVersion = snapshotOrRecord?.rowVersion ?? snapshotOrRecord?.applied?.row_version ?? null;
  const hasVersionMetadata = trackingId != null || (rawVersion !== null && rawVersion !== undefined);

  const versionFields = hasVersionMetadata
    ? {
        undo_timer: true,
        tracking_id: trackingId,
        expected_row_version: rawVersion !== null && rawVersion !== undefined ? Number(rawVersion) : null,
      }
    : {};

  if (isQuantity) {
    const restoreQty = Number(prior.quantity_completed) || 0;
    return {
      habit_id: habit.id,
      completion_date: completionDate,
      status: Boolean(prior.status),
      action: 'set',
      amount: restoreQty,
      quantity_completed: restoreQty,
      ...versionFields,
    };
  }

  return {
    habit_id: habit.id,
    completion_date: completionDate,
    status: Boolean(prior.status),
    ...versionFields,
  };
}

function rowMatchesHabitAndDate(row, habitId, dateStr, matchDate = false) {
  if (!row || row.habit_id !== habitId) return false;
  if (!matchDate || !dateStr) return true;
  return row.completion_date === dateStr;
}

export function patchSingleTrackingRow(list, habitId, dateStr, patch, options = {}) {
  const { matchDate = false } = options || {};
  const arr = Array.isArray(list) ? list : [];
  let found = false;
  const next = arr.map((row) => {
    if (!rowMatchesHabitAndDate(row, habitId, dateStr, matchDate)) return row;
    found = true;
    return { ...row, ...patch };
  });
  if (!found && patch && patch.habit_id) {
    next.push({ ...patch });
  }
  return next;
}

export function rollbackSingleTrackingRow(list, habitId, dateStr, preRow, options = {}) {
  const { matchDate = false } = options || {};
  const arr = Array.isArray(list) ? list : [];
  if (preRow) {
    let restored = false;
    const next = arr.map((row) => {
      if (!rowMatchesHabitAndDate(row, habitId, dateStr, matchDate)) return row;
      restored = true;
      return { ...preRow };
    });
    return restored ? next : [...next, { ...preRow }];
  }
  return arr.filter((row) => !rowMatchesHabitAndDate(row, habitId, dateStr, matchDate));
}
