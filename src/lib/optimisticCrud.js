/**
 * Pure state-transition helpers for immediate optimistic CRUD updates and
 * targeted failure rollbacks across Goals, Habits, Milestones, and Learning.
 */

export function createOptimisticTempItem(list = [], draft = {}, prefix = 'temp', { append = false } = {}) {
  const tempId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const tempItem = {
    ...draft,
    id: tempId,
    _optimistic: true,
  };
  const base = Array.isArray(list) ? list : [];
  const nextList = append ? [...base, tempItem] : [tempItem, ...base];
  return { nextList, tempId, tempItem };
}

export function reconcileSavedItem(list = [], targetId, savedItem = null) {
  const base = Array.isArray(list) ? list : [];
  if (!savedItem) return base;
  const resolved = { ...savedItem };
  if ('_optimistic' in resolved) {
    delete resolved._optimistic;
  }
  const hasMatch = base.some((item) => item && (item.id === targetId || (resolved.id && item.id === resolved.id)));
  if (!hasMatch) {
    return [resolved, ...base];
  }
  const mapped = [];
  const seenIds = new Set();
  for (const item of base) {
    if (!item) continue;
    if (item.id === targetId || (resolved.id && item.id === resolved.id)) {
      const merged = item.id === targetId ? { ...item, ...resolved, id: resolved.id || item.id } : item;
      if ('_optimistic' in merged) delete merged._optimistic;
      const finalId = merged.id;
      if (!seenIds.has(finalId)) {
        seenIds.add(finalId);
        mapped.push(merged);
      }
    } else if (!seenIds.has(item.id)) {
      seenIds.add(item.id);
      mapped.push(item);
    }
  }
  return mapped;
}

export function rollbackOptimisticTempItem(list = [], tempId) {
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && item.id !== tempId);
}

export function rollbackOptimisticEdit(list = [], originalItem = null) {
  if (!Array.isArray(list)) return [];
  if (!originalItem?.id) return list;
  return list.map((item) => (item && item.id === originalItem.id ? { ...originalItem } : item));
}

export function upsertSavedJourneyInDashboard(prevData = {}, savedJourney = null) {
  const base = prevData && typeof prevData === 'object' ? prevData : {};
  if (!savedJourney?.id) return base;
  const prevJourneys = Array.isArray(base.journeys) ? base.journeys : [];
  const nextJourneys = [savedJourney, ...prevJourneys.filter((j) => j && j.id !== savedJourney.id)];
  return {
    ...base,
    journeys: nextJourneys,
    continueJourney: base.continueJourney || savedJourney,
  };
}
