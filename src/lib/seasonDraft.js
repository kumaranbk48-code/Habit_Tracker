import { computeSeasonEndDate } from './habitEligibility.js';

/** Build initial draft state once when SeasonManagerModal opens or receives a new template. */
export function createInitialSeasonDraftState({
  todayStr,
  allHabits = [],
  activeSeason = null,
  seasonsList = [],
  initialCreateData = null,
} = {}) {
  const defaultHabits = (allHabits || []).map((h) => h.id);
  if (initialCreateData) {
    const start = initialCreateData.start_date || todayStr;
    return {
      tab: 'create',
      formName: initialCreateData.name || '',
      formDesc: initialCreateData.description || '',
      formStartDate: start,
      formEndDate: initialCreateData.end_date || computeSeasonEndDate(start, 60),
      selectedHabitIds: initialCreateData.active_habit_ids || [],
      isEditingExisting: false,
      editingSeasonId: null,
      dirty: false,
      hasTemplate: true,
      explicitTabChosen: true,
      hasSyncedEmptyHabits: defaultHabits.length > 0,
    };
  }

  const hasActiveSeason =
    Boolean(activeSeason && activeSeason.status === 'active' && !activeSeason.isEndedByDate) ||
    (seasonsList || []).some((s) => s.status === 'active' && !s.isEndedByDate);

  return {
    tab: hasActiveSeason ? 'active' : 'create',
    formName: '',
    formDesc: '',
    formStartDate: todayStr,
    formEndDate: computeSeasonEndDate(todayStr, 60),
    selectedHabitIds: defaultHabits,
    isEditingExisting: false,
    editingSeasonId: null,
    dirty: false,
    hasTemplate: false,
    explicitTabChosen: false,
    hasSyncedEmptyHabits: defaultHabits.length > 0,
  };
}

/** Build draft state for editing an existing season without resetting on subsequent refreshes. */
export function createEditSeasonDraftState({ season, allHabits = [] } = {}) {
  if (!season) return null;
  const activeIds =
    season.activeHabitIds ||
    season.active_habit_ids ||
    (allHabits || []).filter((h) => h.status !== 'paused').map((h) => h.id);
  return {
    tab: 'create',
    formName: season.name || '',
    formDesc: season.description || '',
    formStartDate: season.start_date || '',
    formEndDate: season.end_date || '',
    selectedHabitIds: activeIds,
    isEditingExisting: true,
    editingSeasonId: season.id,
    dirty: false,
    hasTemplate: false,
    explicitTabChosen: true,
    hasSyncedEmptyHabits: true,
  };
}

/** Build fresh draft state when user clicks "+ New Season" tab manually. */
export function createBlankNewSeasonDraftState({ todayStr, allHabits = [] } = {}) {
  return {
    tab: 'create',
    formName: '',
    formDesc: '',
    formStartDate: todayStr,
    formEndDate: computeSeasonEndDate(todayStr, 60),
    selectedHabitIds: (allHabits || []).filter((h) => h.status !== 'paused').map((h) => h.id),
    isEditingExisting: false,
    editingSeasonId: null,
    dirty: false,
    hasTemplate: false,
    explicitTabChosen: true,
    hasSyncedEmptyHabits: (allHabits || []).length > 0,
  };
}

/** Record user edits in the modal draft and lock it against async list/habit resets. */
export function applyUserDraftEdit(draft, patch = {}) {
  if (!draft) return draft;
  return {
    ...draft,
    ...patch,
    dirty: true,
  };
}

/** Reconcile async seasonsList or allHabits arrival without clobbering edited or active drafts. */
export function reconcileSeasonModalAsyncUpdate(
  currentDraft,
  { allHabits = [], activeSeason = null, seasonsList = [] } = {}
) {
  if (!currentDraft) return currentDraft;

  // Never overwrite any form or tab once the user has touched inputs, picked +30/+60/+90,
  // selected habits, chosen a tab, opened a template, or started editing a record.
  if (
    currentDraft.dirty ||
    currentDraft.isEditingExisting ||
    currentDraft.hasTemplate ||
    currentDraft.explicitTabChosen
  ) {
    return currentDraft;
  }

  const serverHasActiveSeason =
    Boolean(activeSeason && activeSeason.status === 'active' && !activeSeason.isEndedByDate) ||
    (seasonsList || []).some((s) => s.status === 'active' && !s.isEndedByDate);

  let next = currentDraft;
  if (currentDraft.tab === 'create' && serverHasActiveSeason) {
    next = { ...next, tab: 'active' };
  }

  // Only populate default habit picks once if allHabits finished loading after mount
  // while the draft was completely untouched and initially had zero habits.
  if (!currentDraft.hasSyncedEmptyHabits && (allHabits || []).length > 0) {
    next = {
      ...next,
      selectedHabitIds: allHabits.map((h) => h.id),
      hasSyncedEmptyHabits: true,
    };
  }

  return next;
}
