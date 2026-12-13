import { useState, useEffect, useRef } from 'react';
import Modal from './Modal';
import ConfirmDialog from './ConfirmDialog';
import { cancelRemindersForEntity } from '../lib/cancelEntityReminders';
import { getOnlineStatus } from '../lib/networkStatus';
import { formatLocalYMD } from '../lib/goalReminderUtils';
import { computeSeasonDayState, computeSeasonEndDate } from '../lib/habitEligibility';
import {
  createInitialSeasonDraftState,
  createEditSeasonDraftState,
  createBlankNewSeasonDraftState,
  applyUserDraftEdit,
  reconcileSeasonModalAsyncUpdate,
} from '../lib/seasonDraft';
import {
  Calendar, Check, Plus, Pause, Play, Award, Sparkles, AlertCircle,
  Clock, ArrowRight, History, CheckCircle2, Trash2, Edit3, ShieldCheck
} from 'lucide-react';

export default function SeasonManagerModal({
  isOpen,
  onClose,
  activeSeason,
  allHabits = [],
  session,
  onSeasonUpdated,
  onOpenReview,
  initialCreateData = null,
}) {
  const [seasonsList, setSeasonsList] = useState([]);
  const [fetching, setFetching] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [selectedActiveSeasonId, setSelectedActiveSeasonId] = useState(null);
  const [confirmState, setConfirmState] = useState(null);

  const todayStr = formatLocalYMD();
  const [draft, setDraft] = useState(() =>
    createInitialSeasonDraftState({
      todayStr,
      allHabits,
      activeSeason,
      seasonsList: [],
      initialCreateData,
    })
  );
  const {
    tab,
    formName,
    formDesc,
    formStartDate,
    formEndDate,
    selectedHabitIds,
    isEditingExisting,
    editingSeasonId,
  } = draft;
  const setTab = (nextTab) =>
    setDraft((prev) => ({ ...prev, tab: nextTab, explicitTabChosen: true }));
  const draftSessionKeyRef = useRef(null);

  // Fetch all seasons from server
  const fetchAllSeasons = async () => {
    if (!session) return;
    setFetching(true);
    try {
      const res = await fetch('/api/seasons', {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (res.ok) {
        const json = await res.json();
        setSeasonsList(json.seasons || []);
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err.error || 'Failed to fetch seasons');
      }
    } catch (err) {
      console.warn('Failed to fetch seasons:', err);
    } finally {
      setFetching(false);
    }
  };

  useEffect(() => {
    if (!isOpen) {
      draftSessionKeyRef.current = null;
      return;
    }
    const templateKey = initialCreateData
      ? `tpl:${initialCreateData.name || ''}:${initialCreateData.start_date || ''}:${initialCreateData.end_date || ''}`
      : 'default';
    if (draftSessionKeyRef.current !== templateKey) {
      draftSessionKeyRef.current = templateKey;
      setErrorMsg('');
      setDraft(
        createInitialSeasonDraftState({
          todayStr,
          allHabits,
          activeSeason,
          seasonsList,
          initialCreateData,
        })
      );
    }
  }, [isOpen, initialCreateData]);

  useEffect(() => {
    if (isOpen) {
      fetchAllSeasons();
    }
  }, [isOpen]);

  // Gently sync initial empty habit defaults / server active tab ONLY when draft is completely untouched
  useEffect(() => {
    if (!isOpen) return;
    setDraft((prev) =>
      reconcileSeasonModalAsyncUpdate(prev, {
        allHabits,
        activeSeason,
        seasonsList,
      })
    );
  }, [isOpen, activeSeason, allHabits, seasonsList]);

  const handleToggleHabitSelection = (habitId) => {
    setDraft((prev) => {
      const exists = prev.selectedHabitIds.includes(habitId);
      const nextIds = exists
        ? prev.selectedHabitIds.filter((id) => id !== habitId)
        : [...prev.selectedHabitIds, habitId];
      return applyUserDraftEdit(prev, { selectedHabitIds: nextIds });
    });
  };

  const handleSetDuration = (days) => {
    setDraft((prev) => {
      const base = prev.formStartDate || todayStr;
      return applyUserDraftEdit(prev, {
        formEndDate: computeSeasonEndDate(base, days),
      });
    });
  };

  // Create or Update Season submit
  const handleSaveSeason = async (e) => {
    e.preventDefault();
    if (!formName.trim()) {
      setErrorMsg('Please enter a season name');
      return;
    }
    if (!formStartDate || !formEndDate) {
      setErrorMsg('Please choose both start and end dates');
      return;
    }
    if (formStartDate > formEndDate) {
      setErrorMsg('Start date cannot be after end date');
      return;
    }
    if (!isEditingExisting && formEndDate < todayStr) {
      setErrorMsg('Season end date cannot be in the past');
      return;
    }

    setLoading(true);
    setErrorMsg('');

    try {
      if (isEditingExisting && editingSeasonId) {
        // Edit season metadata
        const res = await fetch('/api/seasons', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            action: 'edit',
            id: editingSeasonId,
            name: formName,
            description: formDesc,
            start_date: formStartDate,
            end_date: formEndDate,
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to update season');
        }

        // Also update active habits
        await fetch('/api/seasons', {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            action: 'update_habits',
            id: editingSeasonId,
            active_habit_ids: selectedHabitIds,
          }),
        });
      } else {
        // Create new active season
        const res = await fetch('/api/seasons', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            name: formName,
            description: formDesc,
            start_date: formStartDate,
            end_date: formEndDate,
            active_habit_ids: selectedHabitIds,
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || 'Failed to create season');
        }
      }

      const pausedOnSeasonSave = (allHabits || []).filter((h) => !selectedHabitIds.includes(h.id));
      for (const ph of pausedOnSeasonSave) {
        await cancelRemindersForEntity({
          targetType: 'habit',
          entityId: ph.id,
          session,
          removeFromCache: false,
        });
      }
      await fetchAllSeasons();
      if (onSeasonUpdated) await onSeasonUpdated();
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      setDraft((prev) => ({
        ...prev,
        tab: 'active',
        isEditingExisting: false,
        editingSeasonId: null,
        dirty: false,
        explicitTabChosen: true,
      }));
    } catch (err) {
      setErrorMsg(err.message || 'An error occurred. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  // Toggle single habit active/paused directly in active season
  const handleToggleHabitLive = async (habitId, currentStatus) => {
    if (!session) return;
    if (!getOnlineStatus()) {
      setErrorMsg('You are offline. Connect to the internet to pause or resume habits.');
      return;
    }
    const newStatus = currentStatus === 'active' ? 'paused' : 'active';
    setLoading(true);
    try {
      const res = await fetch('/api/seasons', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          action: 'toggle_habit',
          habit_id: habitId,
          status: newStatus,
        }),
      });

      if (res.ok) {
        if (newStatus === 'paused') {
          await cancelRemindersForEntity({
            targetType: 'habit',
            entityId: habitId,
            session,
            removeFromCache: false,
          });
        }
        if (onSeasonUpdated) onSeasonUpdated();
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err.error || 'Failed to toggle habit status');
      }
    } catch (err) {
      console.warn('Failed to toggle habit status:', err);
    } finally {
      setLoading(false);
    }
  };

  // End active season (moves it to Past Seasons) and trigger review
  const executeEndSeason = async (s) => {
    if (!session || !s) return;
    setLoading(true);
    try {
      const res = await fetch('/api/seasons', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          action: 'end_season',
          id: s.id,
        }),
      });

      if (res.ok) {
        await fetchAllSeasons();
        if (onSeasonUpdated) onSeasonUpdated();
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        setTab('past');
        if (onOpenReview) {
          onOpenReview(s.id);
        }
      } else {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err.error || 'Failed to complete season');
      }
    } catch (err) {
      console.warn('Failed to end season:', err);
      setErrorMsg(err.message || 'Failed to end season');
    } finally {
      setLoading(false);
    }
  };

  const handleEndSeason = (targetSeason) => {
    const s = targetSeason || activeSeason || seasonsList.find(item => item.status === 'active');
    if (!session || !s) return;
    setConfirmState({
      type: 'end_season',
      season: s,
      title: `Complete "${s.name}"?`,
      message: `Complete "${s.name}" and move it to Past Seasons?\n\nYou will see a full review of your progress and can launch your next season anytime.`,
      cancelLabel: 'Cancel',
      confirmLabel: 'Complete Season',
      destructive: false,
    });
  };

  // Permanently delete a season (both active or archived)
  const executeDeleteSeason = async (seasonId) => {
    if (!session || !seasonId) return;
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/seasons', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ id: seasonId }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to delete season');
      }

      await fetchAllSeasons();
      if (onSeasonUpdated) onSeasonUpdated();
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));

      if (activeSeason && activeSeason.id === seasonId) {
        setTab('create');
      }
    } catch (err) {
      setErrorMsg(err.message || 'Failed to delete season. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteSeason = (seasonId, seasonName) => {
    if (!session || !seasonId) return;
    setConfirmState({
      type: 'delete_season',
      seasonId,
      title: `Delete "${seasonName || 'this season'}"?`,
      message: `Permanently delete "${seasonName || 'this season'}"?\n\nThis will remove the season record. Any paused habits will be safely reactivated with zero penalty to your streaks.`,
      cancelLabel: 'Cancel',
      confirmLabel: 'Delete Season',
      destructive: true,
    });
  };

  // Reactivate an archived season
  const executeReactivateSeason = async (seasonId) => {
    if (!session || !seasonId) return;
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/seasons', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          action: 'reactivate',
          id: seasonId,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to reactivate season');
      }

      await fetchAllSeasons();
      if (onSeasonUpdated) await onSeasonUpdated();
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      setTab('active');
    } catch (err) {
      setErrorMsg(err.message || 'Failed to reactivate season. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleReactivateSeason = (seasonId, seasonName) => {
    if (!session || !seasonId) return;
    setConfirmState({
      type: 'reactivate_season',
      seasonId,
      title: `Reactivate "${seasonName}"?`,
      message: `Set "${seasonName}" as your current active season?\n\nIts linked habits will be restored to your active daily routine.`,
      cancelLabel: 'Cancel',
      confirmLabel: 'Reactivate',
      destructive: false,
    });
  };

  const startEditMode = (s) => {
    const target = s || activeSeason || seasonsList.find(item => item.status === 'active');
    if (!target) return;
    setDraft(createEditSeasonDraftState({ season: target, allHabits }));
  };

  if (!isOpen) return null;

  const activeHabitsInSeason = allHabits.filter(h => h.status !== 'paused');
  const pausedHabits = allHabits.filter(h => h.status === 'paused');

  const activeSeasons = seasonsList.filter(s => s.status === 'active' && !s.isEndedByDate);
  const effectiveActiveSeasons = activeSeasons.length > 0
    ? activeSeasons
    : (activeSeason && activeSeason.status === 'active' && !activeSeason.isEndedByDate ? [activeSeason] : []);

  const pastSeasons = seasonsList.filter(s => s.status === 'ended' || s.isEndedByDate);

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Season Management" maxWidth="max-w-lg">
      <div className="space-y-4 sm:space-y-5 min-w-0">
        {/* Navigation Tabs */}
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 p-1 bg-slate-100 dark:bg-[#1a2129] rounded-xl border border-slate-200/60 dark:border-slate-800">
          <button
            onClick={() =>
              setDraft((prev) => ({
                ...prev,
                tab: 'active',
                isEditingExisting: false,
                editingSeasonId: null,
                explicitTabChosen: true,
              }))
            }
            className={`flex-1 min-w-[100px] min-h-[38px] py-1.5 px-2.5 sm:px-3 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
              tab === 'active'
                ? 'bg-white dark:bg-[#222b35] text-[#3d7a75] dark:text-[#7fd1b9] shadow-xs'
                : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
            }`}
          >
            <span>Current Season</span>
            {effectiveActiveSeasons.length > 0 && (
              <span className="px-1.5 py-0.2 text-[10px] rounded-full bg-teal-500/20 text-teal-700 dark:text-teal-300 font-bold">
                {effectiveActiveSeasons.length}
              </span>
            )}
          </button>

          <button
            onClick={() => {
              if (!isEditingExisting && tab === 'create') return;
              if (!isEditingExisting) {
                setDraft(createBlankNewSeasonDraftState({ todayStr, allHabits }));
              } else {
                setTab('create');
              }
            }}
            className={`flex-1 min-w-[100px] min-h-[38px] py-1.5 px-2.5 sm:px-3 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
              tab === 'create'
                ? 'bg-white dark:bg-[#222b35] text-[#3d7a75] dark:text-[#7fd1b9] shadow-xs'
                : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
            }`}
          >
            {isEditingExisting ? 'Edit Season' : '+ New Season'}
          </button>

          <button
            onClick={() =>
              setDraft((prev) => ({
                ...prev,
                tab: 'past',
                isEditingExisting: false,
                editingSeasonId: null,
                explicitTabChosen: true,
              }))
            }
            className={`flex-1 min-w-[100px] min-h-[38px] py-1.5 px-2.5 sm:px-3 rounded-lg text-xs font-semibold transition-all flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
              tab === 'past'
                ? 'bg-white dark:bg-[#222b35] text-[#3d7a75] dark:text-[#7fd1b9] shadow-xs'
                : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
            }`}
          >
            <span>Past Seasons</span>
            {pastSeasons.length > 0 && (
              <span className="px-1.5 py-0.2 text-[10px] rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 font-bold">
                {pastSeasons.length}
              </span>
            )}
          </button>
        </div>

        {fetching && seasonsList.length === 0 && (
          <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-400">
            <div className="w-4 h-4 border-2 border-teal-500/30 border-t-teal-400 rounded-full animate-spin" />
            <span>Loading seasons...</span>
          </div>
        )}

        {errorMsg && (
          <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 rounded-xl text-xs text-rose-700 dark:text-rose-300 flex items-center gap-2">
            <AlertCircle size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* ── TAB 1: CURRENT ACTIVE SEASONS VIEW ─────────────────────────────────────── */}
        {tab === 'active' && (
          <div className="space-y-4">
            {effectiveActiveSeasons.length === 0 ? (
              <div className="text-center py-10 px-4 rounded-2xl bg-slate-50 dark:bg-[#161e26] border border-slate-200/60 dark:border-slate-800 space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-teal-500/15 border border-teal-500/30 text-teal-400 flex items-center justify-center mx-auto shadow-sm">
                  <Calendar size={22} />
                </div>
                <h4 className="text-sm font-bold text-slate-800 dark:text-slate-200">No Active Seasons Running</h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto leading-relaxed">
                  Start a new season to commit to focus habits and protect streaks on non-active routines.
                </p>
                <button
                  type="button"
                  onClick={() => setDraft(createBlankNewSeasonDraftState({ todayStr, allHabits }))}
                  className="px-4 py-2 rounded-xl text-xs font-bold bg-[#3d7a75] text-white hover:bg-[#2f5f5b] transition-all cursor-pointer shadow-md inline-flex items-center gap-1.5"
                >
                  <Plus size={14} />
                  <span>Start New Season</span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    Active &amp; In-Progress Seasons ({effectiveActiveSeasons.length})
                  </h4>
                  <span className="text-[11px] text-slate-400">
                    Ongoing terms displayed on your daily routine
                  </span>
                </div>

                {effectiveActiveSeasons.map((season) => {
                  const seasonState = computeSeasonDayState(season, todayStr);
                  const { totalDays, dayNumber, progressPct, hasStarted, daysUntilStart } = seasonState;
                  const isReadyToComplete = todayStr >= season.end_date;

                  return (
                    <div
                      key={season.id}
                      className="p-5 rounded-2xl bg-gradient-to-r from-[#eaf4f2] to-[#e1efec] dark:from-[#182927] dark:to-[#142321] border border-[#3d7a75]/30 shadow-xs space-y-4"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap mb-1">
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#3d7a75] text-white text-[10px] font-bold uppercase tracking-wider">
                              Active Season
                            </span>
                            {isReadyToComplete && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-600 dark:text-amber-300 border border-amber-500/30">
                                Concluded • Ready to Complete
                              </span>
                            )}
                          </div>
                          <h3 className="text-lg font-bold text-slate-900 dark:text-slate-100 truncate">
                            {season.name}
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {season.start_date} → {season.end_date} ({totalDays} Days)
                          </p>
                          {season.description && (
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 italic line-clamp-2">
                              &quot;{season.description}&quot;
                            </p>
                          )}
                        </div>

                        <div className="text-left sm:text-right flex-shrink-0">
                          <span className="text-base font-extrabold text-[#3d7a75] dark:text-[#7fd1b9]">
                            {!hasStarted
                              ? `Starts in ${daysUntilStart} ${daysUntilStart === 1 ? 'day' : 'days'}`
                              : <>Day {dayNumber} <span className="text-xs font-normal text-slate-400">/ {totalDays}</span></>}
                          </span>
                          <div className="w-36 h-2 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden mt-1 sm:ml-auto">
                            <div
                              className="h-full bg-[#3d7a75] rounded-full transition-all duration-300"
                              style={{ width: `${progressPct}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      {/* Action buttons per season */}
                      <div className="flex items-center justify-between flex-wrap gap-2 pt-2 border-t border-[#3d7a75]/15">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => startEditMode(season)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#1a2129] text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                          >
                            <Edit3 size={13} />
                            <span>Edit Dates &amp; Habits</span>
                          </button>
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleDeleteSeason(season.id, season.name)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/60 dark:bg-rose-950/20 text-rose-600 dark:text-rose-400 text-xs font-semibold hover:bg-rose-100 dark:hover:bg-rose-900/40 transition-colors cursor-pointer"
                            title="Permanently remove this season"
                          >
                            <Trash2 size={13} />
                            <span>Delete</span>
                          </button>

                          <button
                            type="button"
                            disabled={loading}
                            onClick={() => handleEndSeason(season)}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 disabled:opacity-50 text-slate-950 text-xs font-bold transition-all shadow-sm cursor-pointer"
                          >
                            <Award size={13} />
                            <span>{loading ? 'Ending...' : 'End Season & Move to Past'}</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* Habits Breakdown for Active Seasons */}
                <div className="pt-2">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Active Habits in Daily Routine ({activeHabitsInSeason.length})
                    </h4>
                    <span className="text-[11px] text-slate-400">
                      Appear on your daily dashboard
                    </span>
                  </div>

                  <div className="space-y-2">
                    {activeHabitsInSeason.map(h => (
                      <div
                        key={h.id}
                        className="flex items-center justify-between p-3 rounded-xl bg-white dark:bg-[#1c242c] border border-slate-200/80 dark:border-slate-700/60 shadow-xs"
                      >
                        <div className="flex items-center gap-2.5">
                          <div
                            className="w-3 h-3 rounded-full flex-shrink-0"
                            style={{ backgroundColor: h.color || '#3d7a75' }}
                          />
                          <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                            {h.habit_name}
                          </span>
                          <span className="text-[10px] text-slate-400 font-medium">
                            ({h.category})
                          </span>
                        </div>

                        <button
                          onClick={() => handleToggleHabitLive(h.id, 'active')}
                          title="Pause habit for this season"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium text-slate-500 hover:text-amber-700 hover:bg-amber-50 dark:hover:bg-amber-950/30 transition-colors cursor-pointer"
                        >
                          <Pause size={12} />
                          <span>Pause</span>
                        </button>
                      </div>
                    ))}

                    {activeHabitsInSeason.length === 0 && (
                      <p className="text-xs text-slate-400 italic py-2">
                        No active habits selected.
                      </p>
                    )}
                  </div>
                </div>

                {/* Paused Habits List */}
                {pausedHabits.length > 0 && (
                  <div className="pt-2">
                    <div className="flex items-center justify-between mb-2">
                      <h4 className="text-xs font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                        Paused Habits ({pausedHabits.length})
                      </h4>
                      <span className="text-[11px] text-slate-400 flex items-center gap-1">
                        <ShieldCheck size={12} className="text-[#3d7a75]" />
                        <span>Streaks protected</span>
                      </span>
                    </div>

                    <div className="space-y-2">
                      {pausedHabits.map(h => (
                        <div
                          key={h.id}
                          className="flex items-center justify-between p-3 rounded-xl bg-slate-50 dark:bg-[#182028] border border-slate-200/50 dark:border-slate-800 opacity-80 hover:opacity-100 transition-opacity"
                        >
                          <div className="flex items-center gap-2.5">
                            <div className="w-3 h-3 rounded-full bg-slate-300 dark:bg-slate-600 flex-shrink-0" />
                            <span className="text-xs font-medium text-slate-600 dark:text-slate-400 line-through">
                              {h.habit_name}
                            </span>
                          </div>

                          <button
                            onClick={() => handleToggleHabitLive(h.id, 'paused')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold text-[#3d7a75] dark:text-[#7fd1b9] hover:bg-[#e2f0ef] dark:hover:bg-[#14302e] transition-colors cursor-pointer"
                          >
                            <Play size={12} />
                            <span>Resume</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── TAB 2: CREATE / EDIT SEASON FORM ─────────────────────────────── */}
        {tab === 'create' && (
          <form onSubmit={handleSaveSeason} className="space-y-4">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Season Name *
              </label>
              <input
                type="text"
                value={formName}
                onChange={e => setDraft((prev) => applyUserDraftEdit(prev, { formName: e.target.value }))}
                placeholder="e.g. Q1 Exam Term, Spring Running Focus, Deep Coding Quarter"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#1f2730] text-xs font-medium focus:ring-2 focus:ring-[#3d7a75] focus:outline-hidden"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Description / Term Intention (Optional)
              </label>
              <input
                type="text"
                value={formDesc}
                onChange={e => setDraft((prev) => applyUserDraftEdit(prev, { formDesc: e.target.value }))}
                placeholder="What is your main intention for this season?"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#1f2730] text-xs font-medium focus:ring-2 focus:ring-[#3d7a75] focus:outline-hidden"
              />
            </div>

            {/* Date Range & Duration Pickers */}
            <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
              <div className="min-w-0">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Start Date
                </label>
                <input
                  type="date"
                  value={formStartDate}
                  onChange={e => setDraft((prev) => applyUserDraftEdit(prev, { formStartDate: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#1f2730] text-xs font-medium focus:ring-2 focus:ring-[#3d7a75] focus:outline-hidden"
                  required
                />
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  End Date
                </label>
                <input
                  type="date"
                  value={formEndDate}
                  onChange={e => setDraft((prev) => applyUserDraftEdit(prev, { formEndDate: e.target.value }))}
                  className="w-full min-h-[42px] px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#1f2730] text-xs font-medium focus:ring-2 focus:ring-[#3d7a75] focus:outline-hidden"
                  required
                />
              </div>
            </div>

            {/* Quick duration presets */}
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <span className="text-[11px] text-slate-400 font-medium">Quick duration:</span>
              {[
                { label: '30 Days', days: 30 },
                { label: '60 Days', days: 60 },
                { label: 'Quarter (90d)', days: 90 },
              ].map(preset => (
                <button
                  key={preset.days}
                  type="button"
                  onClick={() => handleSetDuration(preset.days)}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 transition-colors"
                >
                  +{preset.label}
                </button>
              ))}
            </div>

            {/* Habit Selection Section */}
            <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-700">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-slate-800 dark:text-slate-200">
                    Pick Active Habits for this Season
                  </h4>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Unselected habits will be paused with streaks 100% protected.
                  </p>
                </div>

                <div className="flex items-center gap-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setDraft((prev) => applyUserDraftEdit(prev, { selectedHabitIds: allHabits.map(h => h.id) }))}
                    className="text-[#3d7a75] dark:text-[#7fd1b9] font-medium hover:underline text-[11px]"
                  >
                    Select All
                  </button>
                  <span className="text-slate-300">•</span>
                  <button
                    type="button"
                    onClick={() => setDraft((prev) => applyUserDraftEdit(prev, { selectedHabitIds: [] }))}
                    className="text-slate-500 font-medium hover:underline text-[11px]"
                  >
                    Clear
                  </button>
                </div>
              </div>

              <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
                {allHabits.map(habit => {
                  const isSelected = selectedHabitIds.includes(habit.id);
                  return (
                    <div
                      key={habit.id}
                      onClick={() => handleToggleHabitSelection(habit.id)}
                      className={`flex items-center justify-between p-3 rounded-xl border text-xs cursor-pointer transition-all ${
                        isSelected
                          ? 'bg-[#eaf4f2] dark:bg-[#182927] border-[#3d7a75]/40 text-slate-900 dark:text-slate-100'
                          : 'bg-white dark:bg-[#1a2129] border-slate-200 dark:border-slate-700/60 text-slate-500 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800'
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <div
                          className={`w-4 h-4 rounded-md flex items-center justify-center text-[10px] font-bold ${
                            isSelected ? 'bg-[#3d7a75] text-white' : 'border border-slate-300 dark:border-slate-600'
                          }`}
                        >
                          {isSelected && '✓'}
                        </div>
                        <span className="font-semibold">{habit.habit_name}</span>
                        <span className="text-[10px] text-slate-400">({habit.category})</span>
                      </div>

                      <span className="text-[10px] font-medium">
                        {isSelected ? 'Active' : 'Will be paused'}
                      </span>
                    </div>
                  );
                })}

                {allHabits.length === 0 && (
                  <p className="text-xs text-slate-400 py-3 italic text-center">
                    No habits created yet. You can create habits anytime from the Habits page.
                  </p>
                )}
              </div>
            </div>

            {/* Gentle Protection Callout */}
            <div className="p-3 bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/40 rounded-xl text-[11px] text-emerald-800 dark:text-emerald-300 flex items-center gap-2.5">
              <ShieldCheck size={16} className="text-emerald-600 flex-shrink-0" />
              <span>
                Zero penalty: Habits not in this season are shelved gently. Their streaks and history are kept intact until you resume them.
              </span>
            </div>

            {/* Submit button */}
            <div className="pt-2 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[42px] px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="min-h-[42px] px-5 py-2 rounded-xl text-xs font-bold bg-[#3d7a75] hover:bg-[#2f5f5b] text-white shadow-md shadow-[#3d7a75]/20 transition-all active:scale-95 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                {loading ? 'Saving...' : isEditingExisting ? 'Save Changes' : 'Launch Season'}
              </button>
            </div>
          </form>
        )}

        {/* ── TAB 3: PAST SEASONS (COMPLETED SEASONS ONLY) ────────────────── */}
        {tab === 'past' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Completed &amp; Archived Seasons
              </h4>
              <span className="text-[11px] text-slate-400">
                {pastSeasons.length} completed
              </span>
            </div>

            <div className="space-y-2.5 max-h-72 overflow-y-auto pr-1">
              {pastSeasons.map(s => (
                <div
                  key={s.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-white dark:bg-[#1c242c] border border-slate-200 dark:border-slate-700/60 shadow-xs hover:border-slate-300 dark:hover:border-slate-600 transition-colors"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h5 className="text-xs font-bold text-slate-800 dark:text-slate-200 truncate">
                        {s.name}
                      </h5>
                      <span className="px-2 py-0.5 rounded-full text-[9px] font-bold bg-amber-500/10 text-amber-600 dark:text-amber-300 border border-amber-500/25 uppercase tracking-wider">
                        Completed
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
                      <Calendar size={12} />
                      <span>{s.start_date} → {s.end_date}</span>
                      {s.actual_end_date && s.actual_end_date < s.end_date && (
                        <span className="text-[10px] font-semibold text-teal-600 dark:text-teal-300">
                          • Ended early {s.actual_end_date}
                        </span>
                      )}
                    </p>
                    {s.description && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 line-clamp-1 italic">
                        &quot;{s.description}&quot;
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 flex-shrink-0 self-end sm:self-auto">
                    <button
                      type="button"
                      onClick={() => handleReactivateSeason(s.id, s.name)}
                      title="Set as your active season"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-teal-700 bg-teal-50 hover:bg-teal-100 dark:text-teal-300 dark:bg-teal-950/40 dark:hover:bg-teal-900/60 transition-colors cursor-pointer"
                    >
                      <Play size={11} className="fill-current" />
                      <span>Reactivate</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        if (onOpenReview) onOpenReview(s.id);
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-[#eaf4f2] text-[#3d7a75] dark:bg-[#14302e] dark:text-[#7fd1b9] hover:bg-[#d8ece9] dark:hover:bg-[#1a3d3a] transition-colors cursor-pointer"
                    >
                      <Award size={13} />
                      <span>View Review</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => handleDeleteSeason(s.id, s.name)}
                      title="Permanently delete this archived season"
                      className="inline-flex items-center justify-center p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}

              {pastSeasons.length === 0 && (
                <div className="text-center py-8 text-slate-400 text-xs italic">
                  No completed seasons yet. Once a term finishes, its review and reflections will be archived here.
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title}
        message={confirmState?.message}
        cancelLabel={confirmState?.cancelLabel || 'Cancel'}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        destructive={Boolean(confirmState?.destructive)}
        loading={loading}
        onClose={() => setConfirmState(null)}
        onConfirm={() => {
          const pending = confirmState;
          setConfirmState(null);
          if (pending?.type === 'end_season') {
            executeEndSeason(pending.season);
          } else if (pending?.type === 'delete_season') {
            executeDeleteSeason(pending.seasonId);
          } else if (pending?.type === 'reactivate_season') {
            executeReactivateSeason(pending.seasonId);
          }
        }}
      />
    </Modal>
  );
}
