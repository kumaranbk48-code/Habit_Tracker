import { useEffect, useState, useCallback, useRef } from 'react';
import { useAuth } from '../contexts/AuthContext';
import Modal from '../components/Modal';
import ConfirmDialog from '../components/ConfirmDialog';
import Toast from '../components/Toast';
import GoalCard from '../components/GoalCard';
import CustomSelect from '../components/CustomSelect';
import CustomDatePicker from '../components/CustomDatePicker';
import {
  Plus, Target, AlertCircle, Search, Filter, Layers, Activity, Flame, ShieldAlert, Sparkles,
  X
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useConfetti } from '../hooks/useConfetti';
import HabizLoader from '../components/HabizLoader';
import HorizontalPillBar from '../components/HorizontalPillBar';
import { saveCachedData, getCachedData, enqueueOfflineAction } from '../lib/offlineDb';
import { updateCachedGoalDone, updateCachedMilestoneDone } from '../lib/goalReminderActions';
import { cancelRemindersForEntity } from '../lib/cancelEntityReminders';
import { fetchSharedJson, invalidateSharedCache, seedSharedCacheEntry } from '../lib/sharedDataStore';
import {
  createOptimisticTempItem,
  reconcileSavedItem,
  rollbackOptimisticTempItem,
  rollbackOptimisticEdit,
} from '../lib/optimisticCrud';
import { Capacitor } from '@capacitor/core';
import { getOnlineStatus } from '../lib/networkStatus';
import { resolveGoalProgressUpdate, hasGoalNumericTarget } from '../lib/goalProgressUtils';
import { computeGoalProgress, computeOverallGoalProgress } from '../lib/completionProgress';
import {
  incrementPendingRow,
  decrementPendingRow,
  bumpRowEpoch,
  captureRowEpochSnapshot,
  resolveFetchApplicationMask,
  canCommitCachedOfflineFallback,
  mergeUpdatedGoalRow,
} from '../lib/goalsRaceUtils';
import { formatLocalYMD } from '../lib/goalReminderUtils';

function getLocalGoalsMeta(userId) {
  if (!userId) return {};
  try {
    return JSON.parse(localStorage.getItem(`habit_tracker_goals_meta_${userId}`) || '{}');
  } catch {
    return {};
  }
}

function saveLocalGoalsMeta(meta, userId) {
  if (!userId) return;
  try {
    localStorage.setItem(`habit_tracker_goals_meta_${userId}`, JSON.stringify(meta));
  } catch {}
}

export default function Goals() {
  const { session, user } = useAuth();
  const [goals, setGoals] = useState([]);
  const [milestones, setMilestones] = useState([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [partialError, setPartialError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [toast, setToast] = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [formLoading, setFormLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState('All');

  const [form, setForm] = useState({
    goal_name: '',
    target_date: formatLocalYMD(new Date(Date.now() + 30 * 86400000)),
    status: 'Pending',
    goal_type: 'Target',
    start_value: '',
    current_value: '',
    target_value: '',
    unit: '',
    start_date: formatLocalYMD(),
    bad_habit: false,
  });

  const { fireMilestone } = useConfetti();

  const goalsRef = useRef([]);
  const milestonesRef = useRef([]);
  const ownerIdRef = useRef(user?.id || null);
  const fetchSeqRef = useRef(0);
  const goalsMutationSeqRef = useRef(0);
  const milestonesMutationSeqRef = useRef(0);
  const goalOpSeqRef = useRef({});
  const milestoneOpSeqRef = useRef({});
  const pendingGoalIdsRef = useRef(new Map());
  const pendingMilestoneIdsRef = useRef(new Map());
  const goalRowEpochRef = useRef({});
  const milestoneRowEpochRef = useRef({});

  useEffect(() => {
    ownerIdRef.current = user?.id || null;
  }, [user?.id]);

  useEffect(() => {
    goalsRef.current = goals;
  }, [goals]);

  useEffect(() => {
    milestonesRef.current = milestones;
  }, [milestones]);

  const applyGoalsUpdate = useCallback((transform) => {
    const nextSnapshot = transform(goalsRef.current);
    goalsRef.current = nextSnapshot;
    setGoals((prev) => {
      const nextState = transform(prev);
      goalsRef.current = nextState;
      return nextState;
    });
    return nextSnapshot;
  }, []);

  const applyMilestonesUpdate = useCallback((transform) => {
    const nextSnapshot = transform(milestonesRef.current);
    milestonesRef.current = nextSnapshot;
    setMilestones((prev) => {
      const nextState = transform(prev);
      milestonesRef.current = nextState;
      return nextState;
    });
    return nextSnapshot;
  }, []);

  const fetchGoals = useCallback(async (opts = false) => {
    if (!session) return;
    const force = opts === true || opts?.force === true;
    if (force) {
      invalidateSharedCache('/api/goals');
      invalidateSharedCache('/api/milestones');
    }
    const fetchId = ++fetchSeqRef.current;
    const startOwnerId = user?.id || null;
    const startGoalsSeq = goalsMutationSeqRef.current;
    const startMilestonesSeq = milestonesMutationSeqRef.current;
    const startGoalRowEpochs = captureRowEpochSnapshot(goalRowEpochRef.current);
    const startMilestoneRowEpochs = captureRowEpochSnapshot(milestoneRowEpochRef.current);

    setFetchError('');
    setPartialError('');
    try {
      const accessToken = session.access_token;
      const userId = startOwnerId;
      const [goalsRes, milestonesRes] = await Promise.all([
        fetchSharedJson('/api/goals', { accessToken, userId, force }),
        fetchSharedJson('/api/milestones', { accessToken, userId, force }),
      ]);
      if (fetchId !== fetchSeqRef.current || ownerIdRef.current !== startOwnerId) {
        return;
      }
      if (!goalsRes.ok) {
        setFetchError(goalsRes.errorData?.error || 'Failed to load goals. Please refresh.');
        return;
      }
      const data = goalsRes.data;
      const milestonesOk = Boolean(milestonesRes?.ok);
      if (!milestonesOk) {
        setPartialError('Milestones could not be refreshed — showing last saved data.');
      }
      const milestonesData = milestonesOk ? milestonesRes.data : null;

      const localMeta = getLocalGoalsMeta(startOwnerId);
      const rawGoals = Array.isArray(data) ? data : [];
      const enrichedGoals = rawGoals.map((g) => {
        const meta = localMeta[g.id] || {};
        return {
          ...g,
          goal_type: meta.goal_type || g.goal_type || 'Target',
          target_value: meta.target_value !== undefined ? meta.target_value : (g.target_value !== undefined && g.target_value !== null ? g.target_value : null),
          current_value: meta.current_value !== undefined ? meta.current_value : (g.current_value !== undefined && g.current_value !== null ? g.current_value : 0),
          start_value: meta.start_value !== undefined ? meta.start_value : (g.start_value !== undefined && g.start_value !== null ? g.start_value : 0),
          unit: meta.unit !== undefined ? meta.unit : (g.unit || ''),
          start_date: meta.start_date || g.start_date || (g.created_at ? formatLocalYMD(new Date(g.created_at)) : formatLocalYMD()),
          bad_habit: meta.bad_habit !== undefined ? meta.bad_habit : (g.bad_habit !== undefined ? g.bad_habit : false),
        };
      });

      // Never let a pre-mutation GET or read landing during a pending save overwrite state or cache
      const { canApplyGoals, canApplyMilestones } = resolveFetchApplicationMask({
        startGoalsSeq,
        currentGoalsSeq: goalsMutationSeqRef.current,
        startMilestonesSeq,
        currentMilestonesSeq: milestonesMutationSeqRef.current,
        startFetchId: fetchId,
        currentFetchId: fetchSeqRef.current,
        startOwnerId,
        currentOwnerId: ownerIdRef.current,
        fetchedGoals: enrichedGoals,
        currentGoals: goalsRef.current,
        pendingGoalIds: pendingGoalIdsRef.current,
        startGoalRowEpochs,
        currentGoalRowEpochs: goalRowEpochRef.current,
        fetchedMilestones: milestonesData,
        currentMilestones: milestonesRef.current,
        pendingMilestoneIds: pendingMilestoneIdsRef.current,
        startMilestoneRowEpochs,
        currentMilestoneRowEpochs: milestoneRowEpochRef.current,
      });

      if (canApplyGoals && ownerIdRef.current === startOwnerId) {
        goalsRef.current = enrichedGoals;
        setGoals(enrichedGoals);
        if (startOwnerId && pendingGoalIdsRef.current.size === 0) {
          saveCachedData(startOwnerId, 'goals', enrichedGoals, '', { verified: true });
        }
      }
      if (canApplyMilestones && Array.isArray(milestonesData) && ownerIdRef.current === startOwnerId) {
        const nextMs = milestonesData;
        milestonesRef.current = nextMs;
        setMilestones(nextMs);
        if (startOwnerId && pendingMilestoneIdsRef.current.size === 0) {
          saveCachedData(startOwnerId, 'milestones', nextMs, '', { verified: true });
        }
      }
    } catch (err) {
      const canFallbackBeforeAwait = canCommitCachedOfflineFallback({
        fetchId,
        currentFetchId: fetchSeqRef.current,
        startOwnerId,
        currentOwnerId: ownerIdRef.current,
        startGoalsSeq,
        currentGoalsSeq: goalsMutationSeqRef.current,
        startMilestonesSeq,
        currentMilestonesSeq: milestonesMutationSeqRef.current,
        pendingGoalIds: pendingGoalIdsRef.current,
        pendingMilestoneIds: pendingMilestoneIdsRef.current,
        startGoalRowEpochs,
        currentGoalRowEpochs: goalRowEpochRef.current,
        startMilestoneRowEpochs,
        currentMilestoneRowEpochs: milestoneRowEpochRef.current,
      });
      if (!canFallbackBeforeAwait) {
        return;
      }
      console.warn('[Goals] Network error, reading cached goals from IndexedDB:', err);
      if (startOwnerId) {
        try {
          const [cachedGoals, cachedMilestones] = await Promise.all([
            getCachedData(startOwnerId, 'goals'),
            getCachedData(startOwnerId, 'milestones'),
          ]);
          // Re-check fetch sequence, mutation epochs, pending row sets, and owner AFTER IndexedDB await
          const canCommitAfterAwait = canCommitCachedOfflineFallback({
            fetchId,
            currentFetchId: fetchSeqRef.current,
            startOwnerId,
            currentOwnerId: ownerIdRef.current,
            startGoalsSeq,
            currentGoalsSeq: goalsMutationSeqRef.current,
            startMilestonesSeq,
            currentMilestonesSeq: milestonesMutationSeqRef.current,
            pendingGoalIds: pendingGoalIdsRef.current,
            pendingMilestoneIds: pendingMilestoneIdsRef.current,
            startGoalRowEpochs,
            currentGoalRowEpochs: goalRowEpochRef.current,
            startMilestoneRowEpochs,
            currentMilestoneRowEpochs: milestoneRowEpochRef.current,
          });
          if (!canCommitAfterAwait) {
            return;
          }
          if (cachedGoals) {
            const safeGoals = Array.isArray(cachedGoals) ? cachedGoals : [];
            const safeMs = Array.isArray(cachedMilestones) ? cachedMilestones : [];
            goalsRef.current = safeGoals;
            milestonesRef.current = safeMs;
            setGoals(safeGoals);
            setMilestones(safeMs);
            setFetchError('');
            return;
          }
        } catch (cacheErr) {
          console.warn('[Goals] Failed to read cache:', cacheErr);
        }
      }
      if (fetchId === fetchSeqRef.current && ownerIdRef.current === startOwnerId) {
        setFetchError('Offline — viewing cached goals.');
      }
    } finally {
      setLoading(false);
    }
  }, [session, user?.id]);

  useEffect(() => {
    if (session) fetchGoals();
  }, [session, fetchGoals]);

  useEffect(() => {
    const handleStatsUpdated = (e) => {
      if (e?.detail?.source === 'goals') return;
      if (session) fetchGoals({ force: true });
    };
    const handleEntityChanged = (e) => {
      if (e?.detail?.source === 'goals') return;
      if (session) fetchGoals({ force: true });
    };
    window.addEventListener('habittracker-stats-updated', handleStatsUpdated);
    window.addEventListener('habittracker-entity-completed', handleEntityChanged);
    window.addEventListener('habittracker-entity-uncompleted', handleEntityChanged);
    return () => {
      window.removeEventListener('habittracker-stats-updated', handleStatsUpdated);
      window.removeEventListener('habittracker-entity-completed', handleEntityChanged);
      window.removeEventListener('habittracker-entity-uncompleted', handleEntityChanged);
    };
  }, [session, fetchGoals]);

  const openAdd = (typeOverride) => {
    setEditing(null);
    const defaultGenre = (typeof typeOverride === 'string' && typeOverride) 
      || (['Target', 'Project', 'Average', 'Habit'].includes(activeFilter) ? activeFilter : 'Target');
    setForm({
      goal_name: '',
      target_date: formatLocalYMD(new Date(Date.now() + 30 * 86400000)),
      status: 'Pending',
      goal_type: defaultGenre,
      start_value: '',
      current_value: '',
      target_value: '',
      unit: '',
      start_date: formatLocalYMD(),
      bad_habit: false,
    });
    setModalOpen(true);
  };

  const openEdit = (goal) => {
    setEditing(goal);
    setForm({
      goal_name: goal.goal_name,
      target_date: goal.target_date || '',
      status: goal.status || 'Pending',
      goal_type: goal.goal_type || 'Target',
      start_value: goal.start_value !== null && goal.start_value !== undefined ? goal.start_value : '',
      current_value: goal.current_value !== null && goal.current_value !== undefined ? goal.current_value : '',
      target_value: goal.target_value !== null && goal.target_value !== undefined ? goal.target_value : '',
      unit: goal.unit || '',
      start_date: goal.start_date || (goal.created_at ? formatLocalYMD(new Date(goal.created_at)) : formatLocalYMD()),
      bad_habit: Boolean(goal.bad_habit),
    });
    setModalOpen(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (formLoading) return;
    setFormLoading(true);

    const method = editing ? 'PUT' : 'POST';
    const hasQty = form.target_value !== '' && form.target_value !== null && form.target_value !== undefined && !isNaN(Number(form.target_value)) && (Number(form.target_value) > 0 || (Number(form.start_value) || 0) > Number(form.target_value));
    const cleanForm = {
      ...form,
      target_value: hasQty ? Number(form.target_value) : null,
      current_value: hasQty ? (Number(form.current_value) || 0) : 0,
      start_value: hasQty ? (Number(form.start_value) || 0) : 0,
      unit: hasQty ? (form.unit?.trim() || '') : '',
    };
    const originalGoal = editing ? goals.find((g) => g.id === editing.id) : null;
    let tempGoalId = null;
    const opOwnerId = user?.id || null;

    if (editing) {
      applyGoalsUpdate((prev) => prev.map((g) => (g.id === editing.id ? { ...g, ...cleanForm } : g)));
    } else {
      applyGoalsUpdate((prev) => {
        const { nextList, tempId } = createOptimisticTempItem(prev, {
          ...cleanForm,
          created_at: new Date().toISOString(),
        }, 'temp_goal');
        tempGoalId = tempId;
        return nextList;
      });
      if (activeFilter !== 'All' && activeFilter !== form.goal_type) {
        setActiveFilter(form.goal_type);
      }
    }
    const pendingGoalKey = editing?.id || tempGoalId;
    goalsMutationSeqRef.current += 1;
    if (pendingGoalKey) {
      incrementPendingRow(pendingGoalIdsRef.current, pendingGoalKey);
      bumpRowEpoch(goalRowEpochRef.current, pendingGoalKey);
    }
    invalidateSharedCache('/api/goals');
    setModalOpen(false);

    let submitSuccess = false;
    try {
      const body = editing ? { ...cleanForm, id: editing.id } : cleanForm;
      const res = await fetch('/api/goals', {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        submitSuccess = true;
        const savedData = await res.json().catch(() => ({}));
        if (ownerIdRef.current !== opOwnerId) return;
        const goalId = savedData?.id || editing?.id;
        const metaEntry = {
          goal_type: form.goal_type || 'Target',
          target_value: hasQty ? Number(form.target_value) : null,
          current_value: hasQty ? (Number(form.current_value) || 0) : 0,
          start_value: hasQty ? (Number(form.start_value) || 0) : 0,
          unit: hasQty ? (form.unit?.trim() || '') : '',
          start_date: form.start_date,
          bad_habit: Boolean(form.bad_habit),
        };
        if (goalId) {
          const localMeta = getLocalGoalsMeta(opOwnerId);
          localMeta[goalId] = metaEntry;
          saveLocalGoalsMeta(localMeta, opOwnerId);
          bumpRowEpoch(goalRowEpochRef.current, goalId);
        }
        const mergedSaved = {
          ...cleanForm,
          ...(savedData || {}),
          ...metaEntry,
          ...(goalId ? { id: goalId } : {}),
        };
        const reconciledGoals = applyGoalsUpdate((current) =>
          reconcileSavedItem(current, editing ? editing.id : tempGoalId, mergedSaved)
        );
        goalsMutationSeqRef.current += 1;
        invalidateSharedCache('/api/goals');
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'goals', reconciledGoals);
          seedSharedCacheEntry('/api/goals', reconciledGoals, { userId: opOwnerId, accessToken: session.access_token });
        }
        setToast({ message: editing ? 'Goal updated!' : 'Goal created! 🎯', type: 'success' });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
      } else {
        if (editing) {
          applyGoalsUpdate((current) => rollbackOptimisticEdit(current, originalGoal));
        } else if (tempGoalId) {
          applyGoalsUpdate((current) => rollbackOptimisticTempItem(current, tempGoalId));
        }
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Something went wrong — please try again.', type: 'error' });
      }
    } catch {
      if (editing) {
        applyGoalsUpdate((current) => rollbackOptimisticEdit(current, originalGoal));
      } else if (tempGoalId) {
        applyGoalsUpdate((current) => rollbackOptimisticTempItem(current, tempGoalId));
      }
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      if (pendingGoalKey) {
        decrementPendingRow(pendingGoalIdsRef.current, pendingGoalKey);
        bumpRowEpoch(goalRowEpochRef.current, pendingGoalKey);
      }
      setFormLoading(false);
      if (submitSuccess) {
        fetchGoals({ force: true });
      }
    }
  };

  const executeDeleteGoal = async (id) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const opOwnerId = user?.id || null;
    const deletedGoal = goalsRef.current.find((g) => g.id === id);
    const goalMilestoneIds = milestonesRef.current.filter((m) => m.goal_id === id).map((m) => m.id);
    goalsMutationSeqRef.current += 1;
    milestonesMutationSeqRef.current += 1;
    incrementPendingRow(pendingGoalIdsRef.current, id);
    bumpRowEpoch(goalRowEpochRef.current, id);
    for (const msId of goalMilestoneIds) {
      incrementPendingRow(pendingMilestoneIdsRef.current, msId);
      bumpRowEpoch(milestoneRowEpochRef.current, msId);
    }
    invalidateSharedCache('/api/goals');
    invalidateSharedCache('/api/milestones');

    const nextGoals = applyGoalsUpdate((prev) => prev.filter((g) => g.id !== id));
    const nextMilestones = applyMilestonesUpdate((prev) => prev.filter((m) => m.goal_id !== id));

    await cancelRemindersForEntity({
      targetType: 'goal',
      entityId: id,
      milestoneIds: goalMilestoneIds,
      session,
    });

    const restoreGoal = () => {
      if (ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(goalRowEpochRef.current, id);
      if (deletedGoal) {
        applyGoalsUpdate((prev) => (prev.some((g) => g.id === id) ? prev : [...prev, deletedGoal]));
      }
      applyMilestonesUpdate((prev) => {
        const missing = milestonesRef.current.filter((m) => m.goal_id === id && !prev.some((p) => p.id === m.id));
        return missing.length ? [...prev, ...missing] : prev;
      });
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    let deleteOk = false;
    try {
      const res = await fetch('/api/goals', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        deleteOk = true;
        const localMeta = getLocalGoalsMeta(opOwnerId);
        if (localMeta[id]) {
          delete localMeta[id];
          saveLocalGoalsMeta(localMeta, opOwnerId);
        }
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'goals', nextGoals);
          saveCachedData(opOwnerId, 'milestones', nextMilestones);
          seedSharedCacheEntry('/api/goals', nextGoals, { userId: opOwnerId, accessToken: session.access_token });
          seedSharedCacheEntry('/api/milestones', nextMilestones, { userId: opOwnerId, accessToken: session.access_token });
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        setToast({ message: 'Goal deleted', type: 'success' });
      } else {
        restoreGoal();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to delete goal.', type: 'error' });
      }
    } catch {
      if (isNative && opOwnerId && ownerIdRef.current === opOwnerId) {
        const queuedId = await enqueueOfflineAction(opOwnerId, 'DELETE_GOAL', { id });
        if (queuedId) {
          await saveCachedData(opOwnerId, 'goals', nextGoals);
          await saveCachedData(opOwnerId, 'milestones', nextMilestones);
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Goal deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreGoal();
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      decrementPendingRow(pendingGoalIdsRef.current, id);
      bumpRowEpoch(goalRowEpochRef.current, id);
      for (const msId of goalMilestoneIds) {
        decrementPendingRow(pendingMilestoneIdsRef.current, msId);
        bumpRowEpoch(milestoneRowEpochRef.current, msId);
      }
      if (deleteOk) {
        fetchGoals({ force: true });
      }
    }
  };

  const handleDelete = (id) => {
    const target = goals.find((g) => g.id === id);
    setConfirmState({
      type: 'delete_goal',
      goalId: id,
      title: `Delete "${target?.goal_name || 'Goal'}"?`,
      message: 'This removes the goal, its milestones, and any linked goal reminders.',
      cancelLabel: 'Cancel',
      confirmLabel: 'Delete Goal',
      destructive: true,
    });
  };

  const handleUpdateProgress = async (id, newValue, options = {}) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const targetGoal = goalsRef.current.find((g) => g.id === id);
    if (!targetGoal) return;
    const currentGoalMilestones = milestonesRef.current.filter((m) => m.goal_id === id);
    const { needsConfirm, nextStatus: newStatus } = resolveGoalProgressUpdate({
      goal: targetGoal,
      newValue,
      confirmedReopen: Boolean(options?.confirmedReopen),
      milestones: currentGoalMilestones,
    });

    if (needsConfirm) {
      setConfirmState({
        type: 'reopen_goal',
        goalId: id,
        newValue,
        title: 'Reopen Completed Goal?',
        message: 'This will reopen the goal as In Progress. Continue?',
        cancelLabel: 'Cancel',
        confirmLabel: 'Reopen',
        destructive: false,
      });
      return;
    }

    const isCompleted = newStatus === 'Completed';
    const opOwnerId = user?.id || null;
    const nextOpId = (goalOpSeqRef.current[id] || 0) + 1;
    goalOpSeqRef.current[id] = nextOpId;
    goalsMutationSeqRef.current += 1;
    incrementPendingRow(pendingGoalIdsRef.current, id);
    bumpRowEpoch(goalRowEpochRef.current, id);
    const msSeqAtStart = milestonesMutationSeqRef.current;
    invalidateSharedCache('/api/goals');

    const prevCurrentValue = targetGoal.current_value;
    const prevHadLocalMeta = Boolean(getLocalGoalsMeta(opOwnerId)[id]);

    // Instant optimistic update on this single row using latest state
    applyGoalsUpdate((prev) =>
      prev.map((g) => (g.id === id ? { ...g, current_value: Number(newValue), status: newStatus } : g))
    );

    const localMeta = getLocalGoalsMeta(opOwnerId);
    if (localMeta[id]) {
      localMeta[id].current_value = Number(newValue);
      saveLocalGoalsMeta(localMeta, opOwnerId);
    }

    const rollbackProgressRow = () => {
      if (goalOpSeqRef.current[id] !== nextOpId || ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(goalRowEpochRef.current, id);
      goalsMutationSeqRef.current += 1;
      if (prevHadLocalMeta) {
        const revertMeta = getLocalGoalsMeta(opOwnerId);
        if (revertMeta[id]) {
          revertMeta[id].current_value = prevCurrentValue;
          saveLocalGoalsMeta(revertMeta, opOwnerId);
        }
      }
      const rolledBackGoals = applyGoalsUpdate((prev) =>
        prev.map((g) => {
          if (g.id !== id) return g;
          const revertedRow = { ...g, current_value: prevCurrentValue };
          const msForGoal = milestonesRef.current.filter((m) => m.goal_id === id);
          const recomputedStatus = revertedRow.status === 'On Hold'
            ? 'On Hold'
            : (msForGoal.length > 0 || hasGoalNumericTarget(revertedRow)
                ? computeGoalProgress(revertedRow, msForGoal).status
                : targetGoal.status);
          return { ...revertedRow, status: recomputedStatus };
        })
      );
      if (opOwnerId) {
        saveCachedData(opOwnerId, 'goals', rolledBackGoals);
        seedSharedCacheEntry('/api/goals', rolledBackGoals, { userId: opOwnerId, accessToken: session.access_token });
      }
    };

    try {
      const res = await fetch('/api/goals', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          id,
          goal_name: targetGoal?.goal_name,
          target_date: targetGoal?.target_date,
          goal_type: targetGoal?.goal_type || 'Target',
          current_value: newValue,
          status: newStatus
        }),
      });
      if (res.ok) {
        const savedGoal = await res.json().catch(() => null);
        if (goalOpSeqRef.current[id] !== nextOpId || ownerIdRef.current !== opOwnerId) {
          return;
        }
        const appliedValue = savedGoal?.current_value !== undefined && savedGoal?.current_value !== null
          ? Number(savedGoal.current_value)
          : Number(newValue);
        const msChangedConcurrently = milestonesMutationSeqRef.current !== msSeqAtStart;
        const mergedGoals = applyGoalsUpdate((prev) =>
          mergeUpdatedGoalRow(prev, id, savedGoal, appliedValue, milestonesRef.current, {
            fallbackStatus: newStatus,
            msChangedConcurrently,
          })
        );
        goalsMutationSeqRef.current += 1;
        bumpRowEpoch(goalRowEpochRef.current, id);
        invalidateSharedCache('/api/goals');
        if (isCompleted && targetGoal?.status !== 'Completed') {
          fireMilestone();
          setToast({ message: 'Goal Reached! 🎉 Excellent job!', type: 'success' });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (isCompleted) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, source: 'goals' }
          }));
        }
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'goals', mergedGoals);
          seedSharedCacheEntry('/api/goals', mergedGoals, { userId: opOwnerId, accessToken: session.access_token });
        }
      } else {
        rollbackProgressRow();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to update progress.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        rollbackProgressRow();
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      const updatedGoals = goalsRef.current;
      if (opOwnerId && ownerIdRef.current === opOwnerId) {
        queuedId = await enqueueOfflineAction(opOwnerId, 'UPDATE_GOAL', {
          id,
          goal_name: targetGoal?.goal_name,
          current_value: Number(newValue),
          status: newStatus,
        });
        if (queuedId) {
          await saveCachedData(opOwnerId, 'goals', updatedGoals);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Progress will sync when reconnected.', type: 'info' });
        if (isCompleted) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, source: 'goals' }
          }));
        }
      } else {
        rollbackProgressRow();
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
    } finally {
      decrementPendingRow(pendingGoalIdsRef.current, id);
    }
  };

  const handleMarkComplete = async (id, undo = false) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const targetGoal = goalsRef.current.find((g) => g.id === id);
    if (!targetGoal) return;
    const newStatus = undo ? 'In Progress' : 'Completed';
    const hasQuantityTarget = !undo && targetGoal.target_value !== null && targetGoal.target_value !== undefined && Number(targetGoal.target_value) > 0;
    const optimisticCurrentValue = hasQuantityTarget ? targetGoal.target_value : targetGoal.current_value;
    const opOwnerId = user?.id || null;
    const goalMilestoneIds = milestonesRef.current.filter((m) => m.goal_id === id && !m.completed).map((m) => m.id);
    const newlyCompletedMsSet = new Set(goalMilestoneIds);

    goalsMutationSeqRef.current += 1;
    if (!undo) milestonesMutationSeqRef.current += 1;
    incrementPendingRow(pendingGoalIdsRef.current, id);
    bumpRowEpoch(goalRowEpochRef.current, id);
    if (!undo) {
      for (const msId of goalMilestoneIds) {
        incrementPendingRow(pendingMilestoneIdsRef.current, msId);
        bumpRowEpoch(milestoneRowEpochRef.current, msId);
      }
    }
    invalidateSharedCache('/api/goals');
    if (!undo) invalidateSharedCache('/api/milestones');

    // Instant optimistic update (parent goal + child milestones + quantity target)
    applyGoalsUpdate((prev) =>
      prev.map((g) => (g.id === id ? { ...g, status: newStatus, current_value: optimisticCurrentValue } : g))
    );
    if (!undo) {
      applyMilestonesUpdate((prev) => prev.map((m) => (m.goal_id === id ? { ...m, completed: true } : m)));
    }

    const rollbackOptimistic = () => {
      if (ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(goalRowEpochRef.current, id);
      goalsMutationSeqRef.current += 1;
      const revertedGoals = applyGoalsUpdate((prev) =>
        prev.map((g) => (g.id === id ? { ...g, status: targetGoal.status, current_value: targetGoal.current_value } : g))
      );
      if (!undo) {
        milestonesMutationSeqRef.current += 1;
        for (const msId of newlyCompletedMsSet) {
          bumpRowEpoch(milestoneRowEpochRef.current, msId);
        }
        const revertedMs = applyMilestonesUpdate((prev) =>
          prev.map((m) => (m.goal_id === id && newlyCompletedMsSet.has(m.id) ? { ...m, completed: false } : m))
        );
        if (opOwnerId) saveCachedData(opOwnerId, 'milestones', revertedMs);
      }
      if (opOwnerId) saveCachedData(opOwnerId, 'goals', revertedGoals);
    };

    try {
      const res = await fetch('/api/goals', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          id,
          goal_name: targetGoal.goal_name,
          target_date: targetGoal.target_date,
          goal_type: targetGoal.goal_type || 'Target',
          status: newStatus,
        }),
      });
      if (res.ok) {
        const updatedGoal = await res.json().catch(() => null);
        if (ownerIdRef.current !== opOwnerId) return;
        const syncedGoals = applyGoalsUpdate((prev) =>
          prev.map((g) =>
            g.id === id
              ? {
                  ...g,
                  status: updatedGoal?.status || newStatus,
                  ...(updatedGoal?.current_value !== undefined
                    ? { current_value: updatedGoal.current_value }
                    : { current_value: optimisticCurrentValue }),
                }
              : g
          )
        );
        goalsMutationSeqRef.current += 1;
        bumpRowEpoch(goalRowEpochRef.current, id);
        if (!undo) {
          milestonesMutationSeqRef.current += 1;
          for (const msId of goalMilestoneIds) {
            bumpRowEpoch(milestoneRowEpochRef.current, msId);
          }
        }
        invalidateSharedCache('/api/goals');
        if (!undo) invalidateSharedCache('/api/milestones');

        if (!undo) {
          fireMilestone();
          setToast({ message: 'Goal Completed! 🎉 Great work!', type: 'success' });
        } else {
          setToast({ message: 'Goal reverted to In Progress.', type: 'success' });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (!undo) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, source: 'goals', cascadedEntityIds: updatedGoal?.cascaded_milestone_ids || goalMilestoneIds }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id, source: 'goals' }
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'goals', syncedGoals);
          seedSharedCacheEntry('/api/goals', syncedGoals, { userId: opOwnerId, accessToken: session.access_token });
          if (!undo) {
            saveCachedData(opOwnerId, 'milestones', milestonesRef.current);
            seedSharedCacheEntry('/api/milestones', milestonesRef.current, { userId: opOwnerId, accessToken: session.access_token });
          }
        }
      } else {
        rollbackOptimistic();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to update goal.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        rollbackOptimistic();
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      if (opOwnerId && ownerIdRef.current === opOwnerId) {
        queuedId = await enqueueOfflineAction(opOwnerId, 'UPDATE_GOAL', {
          id,
          goal_name: targetGoal.goal_name,
          status: newStatus,
        });
        if (queuedId) {
          await updateCachedGoalDone(opOwnerId, id, newStatus);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        if (!undo) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, cascadedEntityIds: goalMilestoneIds }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id }
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      } else {
        rollbackOptimistic();
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
    } finally {
      decrementPendingRow(pendingGoalIdsRef.current, id);
      if (!undo) {
        for (const msId of goalMilestoneIds) {
          decrementPendingRow(pendingMilestoneIdsRef.current, msId);
        }
      }
    }
  };

  const handleToggleHold = async (id, currentStatus) => {
    const targetGoal = goalsRef.current.find((g) => g.id === id);
    if (!targetGoal) return;
    const isHold = currentStatus === 'On Hold' || targetGoal.status === 'On Hold';
    const nextGoalMilestones = milestonesRef.current.filter((m) => m.goal_id === id);
    const resumedStatus = nextGoalMilestones.length > 0
      ? computeGoalProgress({ ...targetGoal, status: 'In Progress' }, nextGoalMilestones).status
      : 'In Progress';
    const newStatus = isHold ? resumedStatus : 'On Hold';
    const opOwnerId = user?.id || null;
    const nextOpId = (goalOpSeqRef.current[id] || 0) + 1;
    goalOpSeqRef.current[id] = nextOpId;
    goalsMutationSeqRef.current += 1;
    incrementPendingRow(pendingGoalIdsRef.current, id);
    bumpRowEpoch(goalRowEpochRef.current, id);
    invalidateSharedCache('/api/goals');

    const prevStatus = targetGoal.status;
    applyGoalsUpdate((prev) => prev.map((g) => (g.id === id ? { ...g, status: newStatus } : g)));

    const rollbackHoldRow = () => {
      if (goalOpSeqRef.current[id] !== nextOpId || ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(goalRowEpochRef.current, id);
      goalsMutationSeqRef.current += 1;
      const rolledBack = applyGoalsUpdate((prev) => prev.map((g) => (g.id === id ? { ...g, status: prevStatus } : g)));
      if (opOwnerId) {
        saveCachedData(opOwnerId, 'goals', rolledBack);
        seedSharedCacheEntry('/api/goals', rolledBack, { userId: opOwnerId, accessToken: session.access_token });
      }
    };

    try {
      const res = await fetch('/api/goals', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          id,
          goal_name: targetGoal.goal_name,
          target_date: targetGoal.target_date,
          goal_type: targetGoal.goal_type || 'Target',
          status: newStatus,
        }),
      });
      if (res.ok) {
        const updatedGoal = await res.json().catch(() => null);
        if (goalOpSeqRef.current[id] !== nextOpId || ownerIdRef.current !== opOwnerId) return;
        const mergedGoals = applyGoalsUpdate((prev) =>
          prev.map((g) => (g.id === id ? { ...g, ...(updatedGoal || {}), status: updatedGoal?.status || newStatus } : g))
        );
        goalsMutationSeqRef.current += 1;
        bumpRowEpoch(goalRowEpochRef.current, id);
        invalidateSharedCache('/api/goals');
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'goals', mergedGoals);
          seedSharedCacheEntry('/api/goals', mergedGoals, { userId: opOwnerId, accessToken: session.access_token });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        setToast({
          message: isHold ? 'Goal resumed! Back in progress.' : 'Goal placed on hold.',
          type: 'success',
        });
      } else {
        rollbackHoldRow();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to update goal status.', type: 'error' });
      }
    } catch {
      rollbackHoldRow();
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      decrementPendingRow(pendingGoalIdsRef.current, id);
    }
  };

  const handleAddMilestone = async (goal_id, title, options = {}) => {
    const targetGoal = goalsRef.current.find((g) => g.id === goal_id);
    if (targetGoal?.status === 'Completed' && !options?.confirmedReopen) {
      setConfirmState({
        type: 'add_milestone_completed',
        goalId: goal_id,
        title,
        titleText: 'Reopen Completed Goal?',
        message: 'Adding a new milestone will reopen this completed goal as In Progress. Continue?',
        cancelLabel: 'Cancel',
        confirmLabel: 'Add & Reopen',
        destructive: false,
      });
      return false;
    }

    const opOwnerId = user?.id || null;
    milestonesMutationSeqRef.current += 1;
    goalsMutationSeqRef.current += 1;
    incrementPendingRow(pendingGoalIdsRef.current, goal_id);
    bumpRowEpoch(goalRowEpochRef.current, goal_id);
    invalidateSharedCache('/api/milestones');
    invalidateSharedCache('/api/goals');

    let tempMsId = null;
    applyMilestonesUpdate((prev) => {
      const { nextList, tempId } = createOptimisticTempItem(
        prev,
        { goal_id, title: String(title || '').trim(), completed: false },
        'temp_ms',
        { append: true }
      );
      tempMsId = tempId;
      return nextList;
    });
    if (tempMsId) {
      incrementPendingRow(pendingMilestoneIdsRef.current, tempMsId);
      bumpRowEpoch(milestoneRowEpochRef.current, tempMsId);
    }

    try {
      const res = await fetch('/api/milestones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          goal_id,
          title,
          ...(options?.confirmedReopen ? { reopen_confirmed: true } : {}),
        }),
      });
      if (res.ok) {
        const savedMs = await res.json().catch(() => ({}));
        if (ownerIdRef.current !== opOwnerId) return false;
        const updatedMs = applyMilestonesUpdate((current) => reconcileSavedItem(current, tempMsId, savedMs));
        milestonesMutationSeqRef.current += 1;
        if (savedMs?.id) bumpRowEpoch(milestoneRowEpochRef.current, savedMs.id);
        invalidateSharedCache('/api/milestones');
        if (savedMs?.goal_status) {
          const updatedGoals = applyGoalsUpdate((current) =>
            current.map((g) => (g.id === goal_id ? { ...g, status: savedMs.goal_status } : g))
          );
          goalsMutationSeqRef.current += 1;
          bumpRowEpoch(goalRowEpochRef.current, goal_id);
          invalidateSharedCache('/api/goals');
          if (opOwnerId && ownerIdRef.current === opOwnerId) {
            saveCachedData(opOwnerId, 'goals', updatedGoals);
            seedSharedCacheEntry('/api/goals', updatedGoals, { userId: opOwnerId, accessToken: session.access_token });
          }
        }
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'milestones', updatedMs);
          seedSharedCacheEntry('/api/milestones', updatedMs, { userId: opOwnerId, accessToken: session.access_token });
        }
        return true;
      } else {
        applyMilestonesUpdate((current) => rollbackOptimisticTempItem(current, tempMsId));
        const e = await res.json().catch(() => ({}));
        if (res.status === 409 && e?.requires_confirm && !options?.confirmedReopen) {
          setConfirmState({
            type: 'add_milestone_completed',
            goalId: goal_id,
            title,
            titleText: 'Reopen Completed Goal?',
            message: 'Adding a new milestone will reopen this completed goal as In Progress. Continue?',
            cancelLabel: 'Cancel',
            confirmLabel: 'Add & Reopen',
            destructive: false,
          });
          return false;
        }
        setToast({ message: e.error || 'Failed to add milestone.', type: 'error' });
        return false;
      }
    } catch {
      applyMilestonesUpdate((current) => rollbackOptimisticTempItem(current, tempMsId));
      setToast({ message: 'Network error — check your connection.', type: 'error' });
      return false;
    } finally {
      decrementPendingRow(pendingGoalIdsRef.current, goal_id);
      if (tempMsId) {
        decrementPendingRow(pendingMilestoneIdsRef.current, tempMsId);
        bumpRowEpoch(milestoneRowEpochRef.current, tempMsId);
      }
    }
  };

  const handleToggleMilestone = async (id, completed, goal_id) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const opOwnerId = user?.id || null;
    const existingMs = milestonesRef.current.find((m) => m.id === id);
    const previousCompleted = existingMs ? Boolean(existingMs.completed) : !completed;
    const originalGoal = goalsRef.current.find((g) => g.id === goal_id);
    const previousGoalStatus = originalGoal?.status;

    const nextMsOpId = (milestoneOpSeqRef.current[id] || 0) + 1;
    milestoneOpSeqRef.current[id] = nextMsOpId;
    milestonesMutationSeqRef.current += 1;
    goalsMutationSeqRef.current += 1;
    incrementPendingRow(pendingMilestoneIdsRef.current, id);
    incrementPendingRow(pendingGoalIdsRef.current, goal_id);
    bumpRowEpoch(milestoneRowEpochRef.current, id);
    bumpRowEpoch(goalRowEpochRef.current, goal_id);
    invalidateSharedCache('/api/milestones');
    invalidateSharedCache('/api/goals');

    const updatedMilestonesOptimistic = applyMilestonesUpdate((prev) =>
      prev.map((m) => (m.id === id ? { ...m, completed } : m))
    );
    const goalMilestonesNext = updatedMilestonesOptimistic.filter((m) => m.goal_id === goal_id);
    const latestGoal = goalsRef.current.find((g) => g.id === goal_id) || originalGoal;
    const goalProgressNext = latestGoal && goalMilestonesNext.length > 0
      ? computeGoalProgress(latestGoal, goalMilestonesNext)
      : null;
    const derivedStatus = goalProgressNext ? goalProgressNext.status : latestGoal?.status;
    const willComplete = derivedStatus === 'Completed' && latestGoal?.status !== 'Completed';

    if (derivedStatus) {
      applyGoalsUpdate((prev) =>
        prev.map((g) => (g.id === goal_id && g.status !== 'On Hold' ? { ...g, status: derivedStatus } : g))
      );
    }

    const rollbackMilestone = () => {
      if (milestoneOpSeqRef.current[id] !== nextMsOpId || ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(milestoneRowEpochRef.current, id);
      bumpRowEpoch(goalRowEpochRef.current, goal_id);
      milestonesMutationSeqRef.current += 1;
      goalsMutationSeqRef.current += 1;
      const revertedMilestones = applyMilestonesUpdate((prev) =>
        prev.map((m) => (m.id === id ? { ...m, completed: previousCompleted } : m))
      );
      let revertedGoals = goalsRef.current;
      if (originalGoal) {
        const msForGoal = revertedMilestones.filter((m) => m.goal_id === goal_id);
        revertedGoals = applyGoalsUpdate((prev) =>
          prev.map((g) => {
            if (g.id !== goal_id || g.status === 'On Hold') return g;
            const recomputed = msForGoal.length > 0
              ? computeGoalProgress(g, msForGoal).status
              : previousGoalStatus;
            return { ...g, status: recomputed };
          })
        );
      }
      if (opOwnerId) {
        saveCachedData(opOwnerId, 'milestones', revertedMilestones);
        saveCachedData(opOwnerId, 'goals', revertedGoals);
        seedSharedCacheEntry('/api/milestones', revertedMilestones, { userId: opOwnerId, accessToken: session.access_token });
        seedSharedCacheEntry('/api/goals', revertedGoals, { userId: opOwnerId, accessToken: session.access_token });
      }
    };

    try {
      const res = await fetch('/api/milestones', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id, completed }),
      });
      if (res.ok) {
        const resJson = await res.json().catch(() => ({}));
        if (milestoneOpSeqRef.current[id] !== nextMsOpId || ownerIdRef.current !== opOwnerId) {
          return;
        }
        const mergedMilestones = applyMilestonesUpdate((prev) =>
          prev.map((m) => (m.id === id ? { ...m, ...(resJson && resJson.id ? resJson : {}), completed } : m))
        );
        const msForGoalNow = mergedMilestones.filter((m) => m.goal_id === goal_id);
        const finalStatus = resJson?.goal_status || (goalsRef.current.find((g) => g.id === goal_id)
          ? computeGoalProgress(goalsRef.current.find((g) => g.id === goal_id), msForGoalNow).status
          : derivedStatus);

        const syncedGoals = finalStatus
          ? applyGoalsUpdate((prev) =>
              prev.map((g) => (g.id === goal_id && g.status !== 'On Hold' ? { ...g, status: finalStatus } : g))
            )
          : goalsRef.current;

        milestonesMutationSeqRef.current += 1;
        goalsMutationSeqRef.current += 1;
        bumpRowEpoch(milestoneRowEpochRef.current, id);
        bumpRowEpoch(goalRowEpochRef.current, goal_id);
        invalidateSharedCache('/api/milestones');
        invalidateSharedCache('/api/goals');

        if (willComplete) {
          fireMilestone();
          setToast({ message: 'Goal completed! 🎉 All milestones done.', type: 'success' });
        }
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'milestones', mergedMilestones);
          saveCachedData(opOwnerId, 'goals', syncedGoals);
          seedSharedCacheEntry('/api/milestones', mergedMilestones, { userId: opOwnerId, accessToken: session.access_token });
          seedSharedCacheEntry('/api/goals', syncedGoals, { userId: opOwnerId, accessToken: session.access_token });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (completed) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, source: 'goals', ...(finalStatus === 'Completed' ? { goalId: goal_id } : {}) }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id, source: 'goals', ...(originalGoal?.status === 'Completed' || finalStatus !== 'Completed' ? { goalId: goal_id } : {}) }
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      } else {
        rollbackMilestone();
        const e = await res.json().catch(() => ({}));
        setToast({ message: e.error || 'Failed to update milestone.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        rollbackMilestone();
        setToast({ message: 'Network error — check your connection.', type: 'error' });
        return;
      }

      let queuedId = null;
      if (opOwnerId && ownerIdRef.current === opOwnerId) {
        queuedId = await enqueueOfflineAction(opOwnerId, 'UPDATE_MILESTONE', {
          id,
          goal_id,
          completed: Boolean(completed),
        });
        if (queuedId) {
          await updateCachedMilestoneDone(opOwnerId, id, completed, goal_id);
        }
      }
      if (queuedId) {
        setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        if (completed) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, ...(willComplete ? { goalId: goal_id } : {}) }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id, ...(originalGoal?.status === 'Completed' ? { goalId: goal_id } : {}) }
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      } else {
        rollbackMilestone();
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
    } finally {
      decrementPendingRow(pendingMilestoneIdsRef.current, id);
      decrementPendingRow(pendingGoalIdsRef.current, goal_id);
    }
  };

  const executeDeleteMilestone = async (id) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const opOwnerId = user?.id || null;
    const deletedMilestone = milestonesRef.current.find((m) => m.id === id);
    const parentGoalId = deletedMilestone?.goal_id || null;
    milestonesMutationSeqRef.current += 1;
    goalsMutationSeqRef.current += 1;
    incrementPendingRow(pendingMilestoneIdsRef.current, id);
    bumpRowEpoch(milestoneRowEpochRef.current, id);
    if (parentGoalId) {
      incrementPendingRow(pendingGoalIdsRef.current, parentGoalId);
      bumpRowEpoch(goalRowEpochRef.current, parentGoalId);
    }
    invalidateSharedCache('/api/milestones');
    applyMilestonesUpdate((prev) => prev.filter((m) => m.id !== id));

    // Kill milestone reminder alarms & snoozes BEFORE sending DELETE
    await cancelRemindersForEntity({ targetType: 'milestone', entityId: id, session });

    const restoreMilestone = () => {
      if (ownerIdRef.current !== opOwnerId) return;
      bumpRowEpoch(milestoneRowEpochRef.current, id);
      applyMilestonesUpdate((current) => (deletedMilestone && !current.some((m) => m.id === id) ? [...current, deletedMilestone] : current));
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    let deleteMsOk = false;
    try {
      const res = await fetch('/api/milestones', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        deleteMsOk = true;
        milestonesMutationSeqRef.current += 1;
        bumpRowEpoch(milestoneRowEpochRef.current, id);
        invalidateSharedCache('/api/milestones');
        if (opOwnerId && ownerIdRef.current === opOwnerId) {
          saveCachedData(opOwnerId, 'milestones', milestonesRef.current);
          seedSharedCacheEntry('/api/milestones', milestonesRef.current, { userId: opOwnerId, accessToken: session.access_token });
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        setToast({ message: 'Milestone deleted', type: 'success' });
      } else {
        restoreMilestone();
        const e = await res.json().catch(() => ({}));
        setToast({ message: e.error || 'Failed to delete milestone.', type: 'error' });
      }
    } catch {
      if (isNative && opOwnerId && ownerIdRef.current === opOwnerId) {
        const queuedId = await enqueueOfflineAction(opOwnerId, 'DELETE_MILESTONE', { id });
        if (queuedId) {
          await saveCachedData(opOwnerId, 'milestones', milestonesRef.current);
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Milestone deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreMilestone();
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      decrementPendingRow(pendingMilestoneIdsRef.current, id);
      bumpRowEpoch(milestoneRowEpochRef.current, id);
      if (parentGoalId) {
        decrementPendingRow(pendingGoalIdsRef.current, parentGoalId);
        bumpRowEpoch(goalRowEpochRef.current, parentGoalId);
      }
      if (deleteMsOk) {
        fetchGoals({ force: true });
      }
    }
  };

  const handleDeleteMilestone = (id) => {
    const target = milestones.find((m) => m.id === id);
    setConfirmState({
      type: 'delete_milestone',
      milestoneId: id,
      title: `Delete "${target?.title || 'Milestone'}"?`,
      message: 'This removes the milestone and any reminders attached to it.',
      cancelLabel: 'Cancel',
      confirmLabel: 'Delete',
      destructive: true,
    });
  };

  const milestonesByGoal = {};
  for (const m of milestones) {
    if (!milestonesByGoal[m.goal_id]) milestonesByGoal[m.goal_id] = [];
    milestonesByGoal[m.goal_id].push(m);
  }

  // Filter & Search logic
  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredGoals = goals.filter((g) => {
    if (trimmedQuery) {
      const matchName = g.goal_name?.toLowerCase().includes(trimmedQuery);
      const matchType = g.goal_type?.toLowerCase().includes(trimmedQuery);
      const matchUnit = g.unit?.toLowerCase().includes(trimmedQuery);
      const matchStatus = g.status?.toLowerCase().includes(trimmedQuery);
      if (!matchName && !matchType && !matchUnit && !matchStatus) return false;
    }
    if (activeFilter === 'Active') return g.status !== 'Completed' && g.status !== 'On Hold';
    if (activeFilter === 'Completed') return g.status === 'Completed';
    if (activeFilter === 'On Hold') return g.status === 'On Hold';
    return true;
  });

  const counts = {
    All: goals.length,
    Active: goals.filter((g) => g.status !== 'Completed' && g.status !== 'On Hold').length,
    Completed: goals.filter((g) => g.status === 'Completed').length,
    'On Hold': goals.filter((g) => g.status === 'On Hold').length,
  };

  // Calculate overall goal completion percentage for the inspiration gauge (aligned with Dashboard tile)
  const overallGoalPercent = computeOverallGoalProgress(goals, milestonesByGoal);

  return (
    <div className="space-y-6 page-enter pb-10">
      {/* ── 1. Page Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Goals
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Turn intent into progress.
          </p>
        </div>

        <motion.button
          whileHover={{ scale: 1.03 }}
          whileTap={{ scale: 0.96 }}
          onClick={openAdd}
          className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-2 bg-[#178274] hover:bg-[#136c60] text-white px-4 py-2.5 rounded-xl font-bold text-xs transition-colors shadow-lg shadow-teal-950/40 flex-shrink-0 cursor-pointer"
        >
          <Plus size={16} /> New Goal
        </motion.button>
      </div>

      {/* ── 2. Filter Pills & Search Bar ── */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 min-w-0">
        <HorizontalPillBar activeKey={activeFilter} className="flex-1 min-w-0" innerClassName="gap-1.5">
          {['All', 'Active', 'Completed', 'On Hold'].map((tab) => {
            const isSelected = activeFilter === tab;
            return (
              <button
                key={tab}
                data-active={isSelected}
                onClick={() => setActiveFilter(tab)}
                className={`snap-start relative px-3.5 py-1.5 min-h-[36px] rounded-xl text-xs font-semibold cursor-pointer whitespace-nowrap flex-shrink-0 flex items-center gap-1.5 transition-colors ${
                  isSelected ? 'text-teal-300 font-bold' : 'text-slate-400 hover:text-white'
                }`}
              >
                {isSelected && (
                  <motion.div
                    layoutId="activeFilterPill"
                    className="absolute inset-0 bg-[#153834] border border-teal-500/35 rounded-xl shadow-xs"
                    transition={{ type: 'spring', stiffness: 450, damping: 32 }}
                  />
                )}
                {!isSelected && (
                  <div className="absolute inset-0 bg-white/[0.03] border border-white/[0.05] rounded-xl pointer-events-none" />
                )}
                <span className="relative z-10">{tab}</span>
                <span
                  className={`relative z-10 text-[10px] px-1.5 py-0.5 rounded-full font-bold leading-none transition-colors ${
                    isSelected
                      ? 'bg-teal-500/25 text-teal-200'
                      : 'bg-white/[0.06] text-slate-400'
                  }`}
                >
                  {counts[tab] ?? 0}
                </span>
              </button>
            );
          })}
        </HorizontalPillBar>

        {/* Search */}
        <div className="relative w-full md:w-56 md:min-w-[220px] min-w-0">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search goals..."
            className="w-full min-h-[38px] pl-8 pr-8 py-1.5 text-xs bg-black/30 border border-white/[0.08] rounded-xl outline-none focus:border-teal-500/50 text-slate-100 placeholder:text-slate-500"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white transition-colors cursor-pointer p-0.5"
              title="Clear search"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* ── 3. Inspiration Feature Banner (Matching Reference) ── */}
      <div className="habiz-panel p-4 sm:p-7 rounded-3xl relative overflow-hidden flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 sm:gap-6">
        <div
          className="absolute right-0 top-0 bottom-0 w-full sm:w-1/2 opacity-25 pointer-events-none bg-cover bg-right mix-blend-screen"
          style={{ backgroundImage: 'url(/assets/hero-landscape.jpg)' }}
        />

        <div className="relative z-10 space-y-2">
          <div className="w-10 h-10 rounded-2xl bg-teal-500/15 border border-teal-500/25 text-teal-300 flex items-center justify-center mb-2">
            <Target size={20} />
          </div>
          <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
            Make consistency a lifestyle.
          </h2>
          <p className="text-xs text-slate-400">
            Small steps, big results.
          </p>
        </div>

        {/* Circular Progress Gauge */}
        <div className="relative z-10 flex-shrink-0 flex items-center gap-4">
          <div className="relative w-20 h-20 sm:w-24 sm:h-24 flex items-center justify-center">
            <svg className="w-full h-full -rotate-90" viewBox="0 0 100 100">
              <circle cx="50" cy="50" r="42" stroke="rgba(255,255,255,0.08)" strokeWidth="8" fill="none" />
              <circle
                cx="50"
                cy="50"
                r="42"
                stroke="#1bb59c"
                strokeWidth="8"
                fill="none"
                strokeDasharray={`${(overallGoalPercent / 100) * 264} 264`}
                strokeLinecap="round"
                className="ring-progress"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-lg sm:text-xl font-bold text-white">{overallGoalPercent}%</span>
            </div>
          </div>
        </div>
      </div>

      {fetchError && (
        <div className="flex items-center gap-3 p-4 bg-red-950/40 border border-red-800/60 rounded-2xl">
          <AlertCircle size={18} className="text-red-400 flex-shrink-0" />
          <p className="text-xs text-red-300">{fetchError}</p>
          <button onClick={fetchGoals} className="ml-auto text-xs font-semibold text-red-300 underline">
            Retry
          </button>
        </div>
      )}

      {partialError && !fetchError && (
        <div className="flex items-center gap-3 p-3.5 bg-amber-500/10 border border-amber-500/30 rounded-2xl text-xs text-amber-200">
          <AlertCircle size={16} className="text-amber-400 flex-shrink-0" />
          <span className="flex-1">{partialError}</span>
          <button onClick={() => fetchGoals({ force: true })} className="font-bold text-amber-300 underline cursor-pointer">
            Retry
          </button>
        </div>
      )}

      {/* ── 4. Goals Grid (Career Growth, Health & Fitness, etc.) ── */}
      <div>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-base font-bold text-white">
            {activeFilter === 'All'
              ? 'All Goals'
              : activeFilter === 'Active'
              ? 'Active Goals'
              : activeFilter === 'Completed'
              ? 'Completed Goals'
              : 'Goals On Hold'}
          </h3>
          <span className="text-xs text-slate-400">
            {filteredGoals.length} {filteredGoals.length === 1 ? 'Goal' : 'Goals'}
          </span>
        </div>

        {loading ? (
          <HabizLoader size="md" text="Loading goals..." />
        ) : (
          <AnimatePresence mode="wait">
            {filteredGoals.length === 0 ? (
              <motion.div
                key="empty-state"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                transition={{ duration: 0.2 }}
                className="habiz-panel p-8 text-center rounded-3xl space-y-3"
              >
                <Target size={28} className="mx-auto text-teal-400/70" />
                <h4 className="text-sm font-bold text-white">
                  {searchQuery.trim()
                    ? 'No goals match your search'
                    : activeFilter === 'Completed'
                    ? 'No completed goals yet'
                    : activeFilter === 'On Hold'
                    ? 'No goals currently on hold'
                    : activeFilter === 'Active'
                    ? 'No active goals right now'
                    : 'No goals found'}
                </h4>
                <p className="text-xs text-slate-400 max-w-sm mx-auto">
                  {searchQuery.trim()
                    ? `No goals found matching "${searchQuery.trim()}". Try searching for another keyword or clear search.`
                    : activeFilter === 'Completed'
                    ? 'Goals you finish will appear here. Keep building momentum!'
                    : activeFilter === 'On Hold'
                    ? 'Goals paused or placed on hold will appear here for you to resume anytime.'
                    : 'Set targets for career growth, fitness routines, personal projects, or habits.'}
                </p>
                {searchQuery.trim() ? (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="text-xs font-bold text-teal-300 bg-teal-950/70 border border-teal-500/30 px-4 py-2 rounded-xl hover:bg-teal-900 transition-colors cursor-pointer"
                  >
                    Clear Search
                  </button>
                ) : goals.length === 0 && activeFilter === 'All' ? (
                  <button
                    onClick={openAdd}
                    className="text-xs font-bold text-teal-300 bg-teal-950/70 border border-teal-500/30 px-4 py-2 rounded-xl hover:bg-teal-900 transition-colors cursor-pointer"
                  >
                    + Create Your First Goal
                  </button>
                ) : null}
              </motion.div>
            ) : (
              <motion.div
                key="goals-grid"
                layout
                className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5"
              >
                <AnimatePresence mode="popLayout">
                  {filteredGoals.map((goal) => (
                    <motion.div
                      key={goal.id}
                      layout
                      initial={{ opacity: 0, scale: 0.92, y: 14 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.9, y: 10 }}
                      transition={{ type: 'spring', stiffness: 380, damping: 28 }}
                    >
                      <GoalCard
                        goal={goal}
                        milestones={milestonesByGoal[goal.id] || []}
                        onEdit={openEdit}
                        onDelete={handleDelete}
                        onAddMilestone={handleAddMilestone}
                        onToggleMilestone={handleToggleMilestone}
                        onDeleteMilestone={handleDeleteMilestone}
                        onUpdateProgress={handleUpdateProgress}
                        onMarkComplete={handleMarkComplete}
                        onToggleHold={handleToggleHold}
                      />
                    </motion.div>
                  ))}
                </AnimatePresence>
              </motion.div>
            )}
          </AnimatePresence>
        )}
      </div>

      {/* Add / Edit Goal Modal */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? 'Edit Goal' : 'Add New Tracker Goal'}>
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Tracker Type Selector */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
              Goal Tracker Type
            </label>
            <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2">
              {[
                { type: 'Target', label: 'Target', desc: 'Number by Date (e.g. Save $5k)', icon: Target },
                { type: 'Project', label: 'Project', desc: 'Actions by Date (Roadmap)', icon: Layers },
                { type: 'Average', label: 'Average', desc: 'Repeating Number (Sleep hrs)', icon: Activity },
                { type: 'Habit', label: 'Habit', desc: 'Repeating Action (Streaks)', icon: Flame },
              ].map((t) => {
                const TIcon = t.icon;
                const selected = form.goal_type === t.type;
                return (
                  <button
                    key={t.type}
                    type="button"
                    onClick={() => setForm({ ...form, goal_type: t.type })}
                    className={`p-3 rounded-xl border text-left flex items-start gap-2.5 min-w-0 transition-all cursor-pointer ${
                      selected
                        ? 'border-[#3d7a75] bg-[#e2f0ef] dark:bg-[#14302e] text-[#2c6560] dark:text-[#7cc3bb] shadow-xs'
                        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-slate-300'
                    }`}
                  >
                    <TIcon size={18} className={`flex-shrink-0 ${selected ? 'text-[#3d7a75] dark:text-[#5fae9e]' : 'text-slate-400'}`} />
                    <div className="min-w-0">
                      <p className="text-xs font-bold">{t.label}</p>
                      <p className="text-[10px] text-slate-400 leading-tight mt-0.5">{t.desc}</p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Goal Name</label>
            <input
              required
              value={form.goal_name}
              onChange={(e) => setForm({ ...form, goal_name: e.target.value })}
              className="w-full min-h-[42px] px-3 py-2 text-sm border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none dark:bg-slate-800 dark:text-slate-100"
              placeholder={
                form.goal_type === 'Project'
                  ? 'e.g. Launch Portfolio Website or Complete Redesign'
                  : form.goal_type === 'Habit'
                  ? 'e.g. 30-Day Morning Workout or Daily Reading'
                  : form.goal_type === 'Average'
                  ? 'e.g. Sleep 8 Hours or Study 2 Hours Daily'
                  : 'e.g. Save $8,000 or Pass Certification'
              }
            />
          </div>

          {/* Optional Numeric / Quantity Tracker */}
          <div className="p-3.5 bg-slate-50 dark:bg-slate-700/30 rounded-xl border border-slate-100 dark:border-slate-700 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Target Quantity & Progress <span className="text-slate-400 font-normal">(Optional)</span>
                </label>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {form.goal_type === 'Project'
                    ? 'Project roadmap tracks milestones. Set quantity only if you need numeric tracking.'
                    : form.goal_type === 'Habit'
                    ? 'Track streak days or count. Leave blank if you only want milestone check-ins.'
                    : 'Leave blank if you don’t need a numerical target (removes the quick log counter).'}
                </p>
              </div>
              {form.target_value && (
                <button
                  type="button"
                  onClick={() => setForm({ ...form, target_value: '', start_value: '', current_value: '', unit: '' })}
                  className="text-[11px] text-[#3d7a75] dark:text-[#5fae9e] hover:underline font-medium flex-shrink-0"
                >
                  Clear quantity
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 min-[400px]:grid-cols-3 gap-2.5 sm:gap-3">
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Start Value</label>
                <input
                  type="number"
                  step="any"
                  value={form.start_value}
                  onChange={(e) => setForm({ ...form, start_value: e.target.value })}
                  placeholder="0"
                  className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-600 rounded-lg outline-none focus:ring-2 focus:ring-[#3d7a75] dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Current Value</label>
                <input
                  type="number"
                  step="any"
                  value={form.current_value}
                  onChange={(e) => setForm({ ...form, current_value: e.target.value })}
                  placeholder="0"
                  className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-600 rounded-lg outline-none focus:ring-2 focus:ring-[#3d7a75] dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Target Value</label>
                <input
                  type="number"
                  step="any"
                  value={form.target_value}
                  onChange={(e) => setForm({ ...form, target_value: e.target.value })}
                  placeholder="e.g. 100"
                  className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-600 rounded-lg outline-none focus:ring-2 focus:ring-[#3d7a75] dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Unit Symbol / Label (optional)</label>
              <input
                type="text"
                value={form.unit}
                onChange={(e) => setForm({ ...form, unit: e.target.value })}
                placeholder="e.g. $, kg, hours, books, sessions, days"
                className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border border-slate-200 dark:border-slate-600 rounded-lg outline-none focus:ring-2 focus:ring-[#3d7a75] dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          {/* Dates */}
          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
            <div className="min-w-0">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Start Date</label>
              <CustomDatePicker
                required
                value={form.start_date}
                onChange={(e) => setForm({ ...form, start_date: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
            <div className="min-w-0">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Target Due Date</label>
              <CustomDatePicker
                required
                value={form.target_date}
                onChange={(e) => setForm({ ...form, target_date: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          {/* Status & Bad Habit */}
          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3 items-center">
            <div className="min-w-0">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Status</label>
              <CustomSelect
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
                className="w-full px-3 py-2 text-xs border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="Pending">Pending</option>
                <option value="In Progress">In Progress</option>
                <option value="On Hold">On Hold</option>
                <option value="Completed">Completed</option>
              </CustomSelect>
            </div>

            <div className="pt-1 min-[400px]:pt-4">
              <label className="flex items-center gap-2 cursor-pointer min-h-[38px]">
                <input
                  type="checkbox"
                  checked={form.bad_habit}
                  onChange={(e) => setForm({ ...form, bad_habit: e.target.checked })}
                  className="w-4 h-4 text-[#3d7a75] rounded border-slate-300 focus:ring-[#3d7a75] accent-[#3d7a75] dark:accent-[#5fae9e]"
                />
                <span className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Limit / Bad Habit Goal
                </span>
              </label>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-4 border-t border-slate-100 dark:border-slate-700">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="min-h-[42px] px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={formLoading}
              className="min-h-[42px] px-5 py-2 text-xs font-semibold text-white bg-[#3d7a75] hover:bg-[#2f5f5b] rounded-xl transition-colors disabled:opacity-60 flex items-center gap-2 shadow-sm cursor-pointer"
            >
              {formLoading && <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
              {editing ? 'Update Goal' : 'Create Goal'}
            </button>
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.titleText || confirmState?.title}
        message={confirmState?.message}
        cancelLabel={confirmState?.cancelLabel || 'Cancel'}
        confirmLabel={confirmState?.confirmLabel || 'Confirm'}
        destructive={Boolean(confirmState?.destructive)}
        onClose={() => setConfirmState(null)}
        onConfirm={() => {
          const pending = confirmState;
          setConfirmState(null);
          if (pending?.type === 'reopen_goal') {
            handleUpdateProgress(pending.goalId, pending.newValue, { confirmedReopen: true });
          } else if (pending?.type === 'add_milestone_completed') {
            handleAddMilestone(pending.goalId, pending.title, { confirmedReopen: true });
          } else if (pending?.type === 'delete_goal') {
            executeDeleteGoal(pending.goalId);
          } else if (pending?.type === 'delete_milestone') {
            executeDeleteMilestone(pending.milestoneId);
          }
        }}
      />

      {toast && <Toast message={toast.message} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  );
}
