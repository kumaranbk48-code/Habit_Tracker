import { useEffect, useState, useCallback } from 'react';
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
import { resolveGoalProgressUpdate } from '../lib/goalProgressUtils';
import { computeGoalProgress } from '../lib/completionProgress';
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

  const fetchGoals = useCallback(async (opts = false) => {
    if (!session) return;
    const force = opts === true || opts?.force === true;
    setFetchError('');
    try {
      const accessToken = session.access_token;
      const userId = user?.id || null;
      const [goalsRes, milestonesRes] = await Promise.all([
        fetchSharedJson('/api/goals', { accessToken, userId, force }),
        fetchSharedJson('/api/milestones', { accessToken, userId, force }),
      ]);
      if (!goalsRes.ok) {
        setFetchError(goalsRes.errorData?.error || 'Failed to load goals. Please refresh.');
        return;
      }
      const data = goalsRes.data;
      const milestonesData = milestonesRes.ok ? milestonesRes.data : [];

      const localMeta = getLocalGoalsMeta(user?.id);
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

      setGoals(enrichedGoals);
      setMilestones(Array.isArray(milestonesData) ? milestonesData : []);

      if (user?.id) {
        saveCachedData(user.id, 'goals', enrichedGoals);
        saveCachedData(user.id, 'milestones', milestonesData);
      }
    } catch (err) {
      console.warn('[Goals] Network error, reading cached goals from IndexedDB:', err);
      if (user?.id) {
        try {
          const [cachedGoals, cachedMilestones] = await Promise.all([
            getCachedData(user.id, 'goals'),
            getCachedData(user.id, 'milestones'),
          ]);
          if (cachedGoals) {
            setGoals(Array.isArray(cachedGoals) ? cachedGoals : []);
            setMilestones(Array.isArray(cachedMilestones) ? cachedMilestones : []);
            setFetchError('');
            return;
          }
        } catch (cacheErr) {
          console.warn('[Goals] Failed to read cache:', cacheErr);
        }
      }
      setFetchError('Offline — viewing cached goals.');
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
      if (session) fetchGoals();
    };
    const handleEntityChanged = () => {
      if (session) fetchGoals();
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

    if (editing) {
      setGoals((prev) => prev.map((g) => (g.id === editing.id ? { ...g, ...cleanForm } : g)));
    } else {
      const { nextList, tempId } = createOptimisticTempItem(goals, {
        ...cleanForm,
        created_at: new Date().toISOString(),
      }, 'temp_goal');
      tempGoalId = tempId;
      setGoals(nextList);
      if (activeFilter !== 'All' && activeFilter !== form.goal_type) {
        setActiveFilter(form.goal_type);
      }
    }
    setModalOpen(false);

    try {
      const body = editing ? { ...cleanForm, id: editing.id } : cleanForm;
      const res = await fetch('/api/goals', {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const savedData = await res.json().catch(() => ({}));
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
          const localMeta = getLocalGoalsMeta(user?.id);
          localMeta[goalId] = metaEntry;
          saveLocalGoalsMeta(localMeta, user?.id);
        }
        const mergedSaved = {
          ...cleanForm,
          ...(savedData || {}),
          ...metaEntry,
          ...(goalId ? { id: goalId } : {}),
        };
        setGoals((current) => {
          const updatedList = reconcileSavedItem(current, editing ? editing.id : tempGoalId, mergedSaved);
          if (user?.id) {
            saveCachedData(user.id, 'goals', updatedList);
            seedSharedCacheEntry('/api/goals', updatedList, { userId: user.id, accessToken: session.access_token });
          }
          return updatedList;
        });
        setToast({ message: editing ? 'Goal updated!' : 'Goal created! 🎯', type: 'success' });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        invalidateSharedCache('/api/goals');
        fetchGoals({ force: true });
      } else {
        if (editing) {
          setGoals((current) => rollbackOptimisticEdit(current, originalGoal));
        } else if (tempGoalId) {
          setGoals((current) => rollbackOptimisticTempItem(current, tempGoalId));
        }
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Something went wrong — please try again.', type: 'error' });
      }
    } catch {
      if (editing) {
        setGoals((current) => rollbackOptimisticEdit(current, originalGoal));
      } else if (tempGoalId) {
        setGoals((current) => rollbackOptimisticTempItem(current, tempGoalId));
      }
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      setFormLoading(false);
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

    const deletedGoal = goals.find((g) => g.id === id);
    const goalMilestoneIds = milestones.filter((m) => m.goal_id === id).map((m) => m.id);
    const nextGoals = goals.filter((g) => g.id !== id);
    const nextMilestones = milestones.filter((m) => m.goal_id !== id);
    setGoals(nextGoals);
    setMilestones(nextMilestones);

    await cancelRemindersForEntity({
      targetType: 'goal',
      entityId: id,
      milestoneIds: goalMilestoneIds,
      session,
    });

    const restoreGoal = () => {
      if (deletedGoal) {
        setGoals((prev) => (prev.some((g) => g.id === id) ? prev : [...prev, deletedGoal]));
      }
      setMilestones((prev) => {
        const missing = milestones.filter((m) => m.goal_id === id && !prev.some((p) => p.id === m.id));
        return missing.length ? [...prev, ...missing] : prev;
      });
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    try {
      const res = await fetch('/api/goals', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        const localMeta = getLocalGoalsMeta(user?.id);
        if (localMeta[id]) {
          delete localMeta[id];
          saveLocalGoalsMeta(localMeta, user?.id);
        }
        if (user?.id) {
          saveCachedData(user.id, 'goals', nextGoals);
          saveCachedData(user.id, 'milestones', nextMilestones);
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        setToast({ message: 'Goal deleted', type: 'success' });
        fetchGoals({ force: true });
      } else {
        restoreGoal();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to delete goal.', type: 'error' });
      }
    } catch {
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_GOAL', { id });
        if (queuedId) {
          await saveCachedData(user.id, 'goals', nextGoals);
          await saveCachedData(user.id, 'milestones', nextMilestones);
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Goal deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreGoal();
      setToast({ message: 'Network error — check your connection.', type: 'error' });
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

    const targetGoal = goals.find((g) => g.id === id);
    if (!targetGoal) return;
    const { needsConfirm, nextStatus: newStatus } = resolveGoalProgressUpdate({
      goal: targetGoal,
      newValue,
      confirmedReopen: Boolean(options?.confirmedReopen),
      milestones: milestonesByGoal[id] || [],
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

    // Instant optimistic update
    setGoals((prev) => prev.map((g) => g.id === id ? { ...g, current_value: Number(newValue), status: newStatus } : g));

    const localMeta = getLocalGoalsMeta(user?.id);
    if (localMeta[id]) {
      localMeta[id].current_value = Number(newValue);
      saveLocalGoalsMeta(localMeta, user?.id);
    }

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
        if (isCompleted && targetGoal?.status !== 'Completed') {
          fireMilestone();
          setToast({ message: 'Goal Reached! 🎉 Excellent job!', type: 'success' });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (isCompleted) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id }
          }));
        }
        if (user?.id) {
          saveCachedData(user.id, 'goals', goals.map((g) => g.id === id ? { ...g, current_value: Number(newValue), status: newStatus } : g));
        }
      } else {
        // Rollback on server rejection
        setGoals((prev) => prev.map((g) => g.id === id ? { ...g, current_value: targetGoal.current_value, status: targetGoal.status } : g));
      }
    } catch {
      if (!isNative) {
        setGoals((prev) => prev.map((g) => g.id === id ? { ...g, current_value: targetGoal.current_value, status: targetGoal.status } : g));
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      const updatedGoals = goals.map((g) => g.id === id ? { ...g, current_value: Number(newValue), status: newStatus } : g);
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'UPDATE_GOAL', {
          id,
          goal_name: targetGoal?.goal_name,
          current_value: Number(newValue),
          status: newStatus,
        });
        if (queuedId) {
          await saveCachedData(user.id, 'goals', updatedGoals);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Progress will sync when reconnected.', type: 'info' });
        if (isCompleted) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id }
          }));
        }
      } else {
        setGoals((prev) => prev.map((g) => g.id === id ? { ...g, current_value: targetGoal.current_value, status: targetGoal.status } : g));
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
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

    const targetGoal = goals.find((g) => g.id === id);
    if (!targetGoal) return;
    const newStatus = undo ? 'In Progress' : 'Completed';
    const hasQuantityTarget = !undo && targetGoal.target_value !== null && targetGoal.target_value !== undefined && Number(targetGoal.target_value) > 0;
    const optimisticCurrentValue = hasQuantityTarget ? targetGoal.target_value : targetGoal.current_value;
    const prevMilestones = milestones;
    const goalMilestoneIds = milestones.filter((m) => m.goal_id === id && !m.completed).map((m) => m.id);

    // Instant optimistic update (parent goal + child milestones + quantity target)
    const nextGoals = goals.map((g) => (g.id === id ? { ...g, status: newStatus, current_value: optimisticCurrentValue } : g));
    const nextMilestones = !undo
      ? milestones.map((m) => (m.goal_id === id ? { ...m, completed: true } : m))
      : milestones;
    setGoals(nextGoals);
    if (!undo) {
      setMilestones(nextMilestones);
    }

    const rollbackOptimistic = () => {
      setGoals((prev) => prev.map((g) => (g.id === id ? { ...g, status: targetGoal.status, current_value: targetGoal.current_value } : g)));
      if (!undo) setMilestones(prevMilestones);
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
        const syncedGoals = goals.map((g) =>
          g.id === id
            ? {
                ...g,
                status: updatedGoal?.status || newStatus,
                ...(updatedGoal?.current_value !== undefined
                  ? { current_value: updatedGoal.current_value }
                  : { current_value: optimisticCurrentValue }),
              }
            : g
        );
        setGoals(syncedGoals);

        if (!undo) {
          fireMilestone();
          setToast({ message: 'Goal Completed! 🎉 Great work!', type: 'success' });
        } else {
          setToast({ message: 'Goal reverted to In Progress.', type: 'success' });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (!undo) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, cascadedEntityIds: updatedGoal?.cascaded_milestone_ids || goalMilestoneIds }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id }
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        if (user?.id) {
          saveCachedData(user.id, 'goals', syncedGoals);
          if (!undo) saveCachedData(user.id, 'milestones', nextMilestones);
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
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'UPDATE_GOAL', {
          id,
          goal_name: targetGoal.goal_name,
          status: newStatus,
        });
        if (queuedId) {
          await updateCachedGoalDone(user.id, id, newStatus);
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
    }
  };

  const handleToggleHold = async (id, currentStatus) => {
    const targetGoal = goals.find((g) => g.id === id);
    if (!targetGoal) return;
    const isHold = currentStatus === 'On Hold' || targetGoal.status === 'On Hold';
    const newStatus = isHold ? 'In Progress' : 'On Hold';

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
        setToast({
          message: isHold ? 'Goal resumed! Back in progress.' : 'Goal placed on hold.',
          type: 'success',
        });
        fetchGoals({ force: true });
      } else {
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to update goal status.', type: 'error' });
      }
    } catch {
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    }
  };

  const handleAddMilestone = async (goal_id, title, options = {}) => {
    const targetGoal = goals.find((g) => g.id === goal_id);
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

    const { nextList: nextOptimisticMs, tempId: tempMsId } = createOptimisticTempItem(
      milestones,
      { goal_id, title: String(title || '').trim(), completed: false },
      'temp_ms',
      { append: true }
    );
    setMilestones(nextOptimisticMs);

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
        setMilestones((current) => {
          const updatedMs = reconcileSavedItem(current, tempMsId, savedMs);
          if (user?.id) {
            saveCachedData(user.id, 'milestones', updatedMs);
            seedSharedCacheEntry('/api/milestones', updatedMs, { userId: user.id, accessToken: session.access_token });
          }
          return updatedMs;
        });
        if (savedMs?.goal_status) {
          setGoals((current) =>
            current.map((g) => (g.id === goal_id ? { ...g, status: savedMs.goal_status } : g))
          );
        }
        invalidateSharedCache('/api/milestones');
        invalidateSharedCache('/api/goals');
        fetchGoals({ force: true });
        return true;
      } else {
        setMilestones((current) => rollbackOptimisticTempItem(current, tempMsId));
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
      setMilestones((current) => rollbackOptimisticTempItem(current, tempMsId));
      setToast({ message: 'Network error — check your connection.', type: 'error' });
      return false;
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

    const originalGoal = goals.find((g) => g.id === goal_id);
    const nextMilestones = milestones.map((m) => (m.id === id ? { ...m, completed } : m));
    const goalMilestonesNext = nextMilestones.filter((m) => m.goal_id === goal_id);
    const goalProgressNext = originalGoal && goalMilestonesNext.length > 0
      ? computeGoalProgress(originalGoal, goalMilestonesNext)
      : null;
    const derivedStatus = goalProgressNext ? goalProgressNext.status : originalGoal?.status;
    const willComplete = derivedStatus === 'Completed' && originalGoal?.status !== 'Completed';
    const nextGoals = derivedStatus
      ? goals.map((g) => (g.id === goal_id ? { ...g, status: derivedStatus } : g))
      : goals;

    // Instant optimistic update for milestones + parent goal status
    setMilestones(nextMilestones);
    if (derivedStatus) setGoals(nextGoals);

    const rollbackMilestone = () => {
      setMilestones((prev) => prev.map((m) => (m.id === id ? { ...m, completed: !completed } : m)));
      if (originalGoal) {
        setGoals((prev) => prev.map((g) => (g.id === goal_id ? { ...g, status: originalGoal.status } : g)));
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
        const finalStatus = resJson?.goal_status || derivedStatus;
        const syncedGoals = finalStatus
          ? goals.map((g) => (g.id === goal_id ? { ...g, status: finalStatus } : g))
          : goals;
        if (finalStatus) setGoals(syncedGoals);

        if (willComplete) {
          fireMilestone();
          setToast({ message: 'Goal completed! 🎉 All milestones done.', type: 'success' });
        }
        if (user?.id) {
          saveCachedData(user.id, 'milestones', nextMilestones);
          saveCachedData(user.id, 'goals', syncedGoals);
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        if (completed) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'goal', entityId: id, ...(finalStatus === 'Completed' ? { goalId: goal_id } : {}) }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'goal', entityId: id, ...(originalGoal?.status === 'Completed' || finalStatus !== 'Completed' ? { goalId: goal_id } : {}) }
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
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'UPDATE_MILESTONE', {
          id,
          goal_id,
          completed: Boolean(completed),
        });
        if (queuedId) {
          await updateCachedMilestoneDone(user.id, id, completed, goal_id);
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

    const deletedMilestone = milestones.find((m) => m.id === id);
    const nextMilestones = milestones.filter((m) => m.id !== id);
    // Optimistic UI update for immediate removal
    setMilestones(nextMilestones);

    // Kill milestone reminder alarms & snoozes BEFORE sending DELETE
    await cancelRemindersForEntity({ targetType: 'milestone', entityId: id, session });

    const restoreMilestone = () => {
      setMilestones((current) => (deletedMilestone && !current.some((m) => m.id === id) ? [...current, deletedMilestone] : current));
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    try {
      const res = await fetch('/api/milestones', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        if (user?.id) {
          saveCachedData(user.id, 'milestones', nextMilestones);
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'goals' } }));
        setToast({ message: 'Milestone deleted', type: 'success' });
        fetchGoals({ force: true });
      } else {
        restoreMilestone();
        const e = await res.json().catch(() => ({}));
        setToast({ message: e.error || 'Failed to delete milestone.', type: 'error' });
      }
    } catch {
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_MILESTONE', { id });
        if (queuedId) {
          await saveCachedData(user.id, 'milestones', nextMilestones);
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Milestone deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreMilestone();
      setToast({ message: 'Network error — check your connection.', type: 'error' });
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

  // Calculate overall goal completion percentage for the inspiration gauge
  const totalGoalItems = goals.length;
  const completedGoalsCount = counts.Completed;
  const overallGoalPercent = totalGoalItems > 0 ? Math.round((completedGoalsCount / totalGoalItems) * 100) : 0;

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
