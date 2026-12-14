import { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import Modal from '../components/Modal';
import ConfirmDialog from '../components/ConfirmDialog';
import Toast from '../components/Toast';
import {
  Plus, Check, Calendar, AlertCircle, PartyPopper, Sun, Sunset, Moon, CalendarDays, CalendarRange,
  Sparkles, BookOpen, Palette, Clock, Search, LayoutGrid, ListFilter, Play, RotateCcw, Flame, Bell, X
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useConfetti } from '../hooks/useConfetti';
import QuantityTracker from '../components/QuantityTracker';
import HabitGroupTable from '../components/HabitGroupTable';
import HabitTemplatesModal from '../components/HabitTemplatesModal';
import AIPromptModal from '../components/AIPromptModal';
import FocusTimerModal from '../components/FocusTimerModal';
import CustomSelect from '../components/CustomSelect';
import SeasonManagerModal from '../components/SeasonManagerModal';
import SeasonReviewModal from '../components/SeasonReviewModal';
import HabizLoader from '../components/HabizLoader';
import HorizontalPillBar from '../components/HorizontalPillBar';
import { saveCachedData, getCachedData, enqueueOfflineAction } from '../lib/offlineDb';
import { Capacitor } from '@capacitor/core';
import { getOnlineStatus } from '../lib/networkStatus';
import { useRefreshOnConnectivity } from '../hooks/useNetworkStatus';
import { cancelRemindersForEntity } from '../lib/cancelEntityReminders';
import { fetchSharedJson, invalidateSharedCache } from '../lib/sharedDataStore';
import {
  createOptimisticTempItem,
  reconcileSavedItem,
  rollbackOptimisticTempItem,
  rollbackOptimisticEdit,
} from '../lib/optimisticCrud';
import { computeHabitProgressSummary, formatTodayCounts } from '../lib/habitProgress';
import {
  createTimerCompletionSnapshot,
  buildTimerUndoRequest,
  isTimerUndoStale,
  patchSingleTrackingRow,
  rollbackSingleTrackingRow,
} from '../lib/timerUndo';
import {
  SCHEDULE_WEEKDAY_OPTIONS,
  addCalendarDaysYMD,
  matchesHabitScheduleOnDate,
  getPendingScheduleChange,
  resolveHabitScheduleForDate,
  formatHabitScheduleLabel,
} from '../lib/habitEligibility';
import {
  buildHabitEditFormState,
  buildHabitSubmitPayloads,
} from '../lib/habitScheduleForm';
import {
  MAX_HABIT_NAME_LENGTH,
  getMaxQuantityForUnit,
  validateHabitName,
  validateQuantityAmount,
} from '../lib/inputLimits';

const PRESET_COLORS = ['#3d7a75', '#6b8e6a', '#c99a52', '#b3574f', '#7570ab', '#b6708f', '#4a95a3', '#6b7785'];

const PRESET_COLOR_NAMES = {
  '#3d7a75': 'Teal',
  '#6b8e6a': 'Sage Green',
  '#c99a52': 'Warm Amber',
  '#b3574f': 'Terracotta Red',
  '#7570ab': 'Indigo Violet',
  '#b6708f': 'Muted Rose',
  '#4a95a3': 'Ocean Cyan',
  '#6b7785': 'Slate Gray',
};

const isOldBlue = (c) => !c || ['#3b82f6', '#2563eb', '#1d4ed8', '#60a5fa', '#93c5fd', '#1e40af', '#1e3a8a', '#0075ff', '#38bdf8', '#0284c7'].includes(String(c).toLowerCase().trim());
const getHabitColor = (h) => (!h?.color || isOldBlue(h.color)) ? '#3d7a75' : h.color;

const CATEGORY_BADGES = {
  Health: 'bg-[#e3f3ee] text-[#2f6b5c] dark:bg-[#1c3a32] dark:text-[#7fd1b9] border border-[#e3f3ee] dark:border-[#1c3a32]',
  Fitness: 'bg-[#f5ecdb] text-[#8a5a24] dark:bg-[#3a2c14] dark:text-[#dcb579] border border-[#f5ecdb] dark:border-[#3a2c14]',
  Learning: 'bg-[#eae7f5] text-[#4b4a8a] dark:bg-[#232042] dark:text-[#b0aee0] border border-[#eae7f5] dark:border-[#232042]',
  Productivity: 'bg-[#e4ecf5] text-[#2f5378] dark:bg-[#182a40] dark:text-[#8fb4d9] border border-[#e4ecf5] dark:border-[#182a40]',
  Mindfulness: 'bg-[#e2f0ef] text-[#2c6560] dark:bg-[#14302e] dark:text-[#7cc3bb] border border-[#e2f0ef] dark:border-[#14302e]',
  Other: 'bg-[#f1f3f5] text-[#4b5563] dark:bg-[#2a343d] dark:text-[#cbd5e1] border border-[#f1f3f5] dark:border-[#2a343d]',
};

export default function Habits() {
  const { session, user } = useAuth();
  const navigate = useNavigate();
  const [habits, setHabits] = useState([]);
  const [archivedHabits, setArchivedHabits] = useState([]);
  const [tracking, setTracking] = useState([]);
  const trackingRef = useRef([]);
  useEffect(() => {
    trackingRef.current = tracking;
  }, [tracking]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [focusModalOpen, setFocusModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [toast, setToast] = useState(null);
  const [formLoading, setFormLoading] = useState(false);
  const fetchSeqRef = useRef(0);
  const prevHabitStatusRef = useRef(null);
  const [poppingHabit, setPoppingHabit] = useState(null);
  const [deleteConfirmHabit, setDeleteConfirmHabit] = useState(null);

  // Filters & Layout View state
  const [activeRoutine, setActiveRoutine] = useState('All');
  const [viewMode, setViewMode] = useState('grid'); // 'grid' | 'grouped'
  const [searchQuery, setSearchQuery] = useState(() => {
    return new URLSearchParams(window.location.search).get('search') || '';
  });

  // Keep search synchronized with URL parameters
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('search') || '';
    if (q) setSearchQuery(q);
  }, []);

  // Feature 3: Seasons state
  const [activeSeason, setActiveSeason] = useState(null);
  const [seasonManagerOpen, setSeasonManagerOpen] = useState(false);
  const [seasonReviewOpen, setSeasonReviewOpen] = useState(false);
  const [seasonReviewData, setSeasonReviewData] = useState(null);

  const [form, setForm] = useState({
    habit_name: '',
    category: 'Health',
    target_frequency: 'Daily',
    scheduled_weekday: '',
    day_of_month: '',
    tracking_type: 'boolean',
    target_quantity: '',
    unit: '',
    time_of_day: 'anytime',
    color: '#3d7a75',
    timer_duration: '',
  });
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [editScheduleMeta, setEditScheduleMeta] = useState({
    pendingSchedule: null,
    isLegacyUnsetWeekly: false,
    isLegacyUnsetMonthly: false,
    legacyDaysPreview: null,
  });

  const today = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const { firePerfectDay, fireSmall } = useConfetti();

  const fetchData = useCallback(async (opts = false) => {
    if (!session) return;
    const force = opts === true || opts?.force === true;
    const seq = ++fetchSeqRef.current;
    setFetchError('');
    try {
      const accessToken = session.access_token;
      const userId = user?.id || null;
      const [habitsRes, trackingRes, seasonsRes] = await Promise.all([
        fetchSharedJson('/api/habits?includeArchived=true', { accessToken, userId, force }),
        fetchSharedJson(`/api/tracking?date=${today}`, { accessToken, userId, force }),
        fetchSharedJson('/api/seasons', { accessToken, userId, force }).catch(() => null),
      ]);
      if (seq !== fetchSeqRef.current) return;
      if (!habitsRes.ok || !trackingRes.ok) {
        const errData = !habitsRes.ok ? habitsRes.errorData : trackingRes.errorData;
        if (seq === fetchSeqRef.current) {
          setFetchError(errData?.error || 'Failed to load data. Please refresh.');
        }
        return;
      }
      const habitsData = habitsRes.data;
      const trackingData = trackingRes.data;
      const seasonsData = (seasonsRes && seasonsRes.ok) ? seasonsRes.data : null;

      if (seq !== fetchSeqRef.current) return;

      const allFetched = Array.isArray(habitsData) ? habitsData : [];
      const h = allFetched.filter((item) => !item.archived_at);
      const archived = allFetched.filter((item) => Boolean(item.archived_at));
      const t = Array.isArray(trackingData) ? trackingData : [];
      const statusMap = new Map(h.map((item) => [item.id, item.status || 'active']));
      const prevMap = prevHabitStatusRef.current;
      let anyStatusChanged = false;
      if (prevMap instanceof Map) {
        for (const [hid, st] of statusMap.entries()) {
          if (prevMap.has(hid) && prevMap.get(hid) !== st) {
            anyStatusChanged = true;
            break;
          }
        }
      }
      prevHabitStatusRef.current = statusMap;

      setHabits(h);
      setArchivedHabits(archived);
      setTracking(t);
      setActiveSeason(seasonsData?.activeSeason || null);

      if (user?.id) {
        saveCachedData(user.id, 'habits', h);
        saveCachedData(user.id, 'archived_habits', archived);
        saveCachedData(user.id, 'tracking', t, today);
        if (seasonsData) saveCachedData(user.id, 'seasons', seasonsData);
        if (anyStatusChanged) {
          const cachedRems = await getCachedData(user.id, 'reminders').catch(() => null);
          if (Array.isArray(cachedRems)) {
            const patched = cachedRems.map((r) =>
              r?.habit_id && statusMap.has(r.habit_id)
                ? { ...r, habits: { ...(r.habits || {}), status: statusMap.get(r.habit_id) } }
                : r
            );
            saveCachedData(user.id, 'reminders', patched).catch(() => {});
          }
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        }
      }
    } catch (err) {
      if (seq !== fetchSeqRef.current) return;
      console.warn('[Habits] Network error, reading cached habits from IndexedDB:', err);
      if (user?.id) {
        try {
          const [cachedHabits, cachedArchivedHabits, cachedTracking, cachedSeasons] = await Promise.all([
            getCachedData(user.id, 'habits'),
            getCachedData(user.id, 'archived_habits'),
            getCachedData(user.id, 'tracking', today),
            getCachedData(user.id, 'seasons'),
          ]);
          if (seq !== fetchSeqRef.current) return;
          if (cachedHabits) {
            const h = (Array.isArray(cachedHabits) ? cachedHabits : []).filter((item) => !item.archived_at);
            const arch = Array.isArray(cachedArchivedHabits) ? cachedArchivedHabits : [];
            const t = Array.isArray(cachedTracking) ? cachedTracking : [];
            setHabits(h);
            setArchivedHabits(arch);
            setTracking(t);
            setActiveSeason(cachedSeasons?.activeSeason || null);
            setFetchError('');
            return;
          }
        } catch (cacheErr) {
          console.warn('[Habits] Failed to load offline cache:', cacheErr);
        }
      }
      if (seq === fetchSeqRef.current) {
        setFetchError('Offline — viewing cached habits.');
      }
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [session, user?.id, today]);

  const handleTogglePause = async (habit) => {
    if (!getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to pause or resume habits.',
        type: 'error',
      });
      return;
    }

    const newStatus = habit.status === 'paused' ? 'active' : 'paused';
    try {
      const res = await fetch('/api/seasons', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          action: 'toggle_habit',
          habit_id: habit.id,
          status: newStatus,
        }),
      });
      if (res.ok) {
        const nextHabits = habits.map((h) => (h.id === habit.id ? { ...h, status: newStatus } : h));
        setHabits((prev) => prev.map((h) => h.id === habit.id ? { ...h, status: newStatus } : h));
        if (prevHabitStatusRef.current instanceof Map) {
          prevHabitStatusRef.current.set(habit.id, newStatus);
        }
        if (user?.id) {
          saveCachedData(user.id, 'habits', nextHabits);
          const cachedRems = await getCachedData(user.id, 'reminders').catch(() => null);
          if (Array.isArray(cachedRems)) {
            const patched = cachedRems.map((r) =>
              r?.habit_id === habit.id
                ? { ...r, habits: { ...(r.habits || {}), status: newStatus } }
                : r
            );
            await saveCachedData(user.id, 'reminders', patched).catch(() => {});
          }
        }
        if (newStatus === 'paused') {
          await cancelRemindersForEntity({
            targetType: 'habit',
            entityId: habit.id,
            session,
            removeFromCache: false,
          });
        }
        setToast({
          message: newStatus === 'paused' ? `Paused "${habit.habit_name}" (streaks protected).` : `Resumed "${habit.habit_name}".`,
          type: 'success',
        });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        invalidateSharedCache('/api/habits');
        fetchData(true);
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to update habit status.', type: 'error' });
      }
    } catch {
      setToast({ message: 'Failed to update habit status.', type: 'error' });
    }
  };

  const handleOpenSeasonReview = async (seasonId) => {
    const sId = seasonId || activeSeason?.id;
    if (!sId || !session) return;
    try {
      const res = await fetch(`/api/seasons?action=review&id=${sId}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (res.ok) {
        const reviewJson = await res.json();
        setSeasonReviewData(reviewJson);
        setSeasonReviewOpen(true);
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to load season review.', type: 'error' });
      }
    } catch (err) {
      console.warn('Failed to load season review:', err);
    }
  };

  const handleDeleteSeasonFromReview = async (seasonId) => {
    if (!session || !seasonId) return;
    try {
      const res = await fetch('/api/seasons', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({ id: seasonId }),
      });
      if (res.ok) {
        setSeasonReviewOpen(false);
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        fetchData();
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete season.', type: 'error' });
      }
    } catch (err) {
      console.warn('Failed to delete season from review:', err);
    }
  };

  useEffect(() => {
    if (session) fetchData();
  }, [session, fetchData]);

  useRefreshOnConnectivity(fetchData, { enabled: Boolean(session), ignoreSource: 'habits', delayMs: 150 });

  const openAdd = () => {
    setEditing(null);
    setScheduleDirty(true);
    setEditScheduleMeta({
      pendingSchedule: null,
      isLegacyUnsetWeekly: false,
      isLegacyUnsetMonthly: false,
      legacyDaysPreview: null,
    });
    setForm({
      habit_name: '',
      category: 'Health',
      target_frequency: 'Daily',
      scheduled_weekday: '',
      day_of_month: '',
      tracking_type: 'boolean',
      target_quantity: '',
      unit: '',
      time_of_day: 'anytime',
      color: '#3d7a75',
      timer_duration: '',
    });
    setModalOpen(true);
  };

  const openEdit = (habit) => {
    const state = buildHabitEditFormState(habit, today);
    setEditing(habit);
    setScheduleDirty(false);
    setEditScheduleMeta({
      pendingSchedule: state.pendingSchedule,
      isLegacyUnsetWeekly: state.isLegacyUnsetWeekly,
      isLegacyUnsetMonthly: state.isLegacyUnsetMonthly,
      legacyDaysPreview: state.legacyDaysPreview,
    });
    setForm(state.form);
    setModalOpen(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (formLoading) return;

    const nameCheck = validateHabitName(form.habit_name);
    if (!nameCheck.valid) {
      setToast({ message: `Habit name must be 1–${MAX_HABIT_NAME_LENGTH} characters.`, type: 'error' });
      return;
    }

    if (form.tracking_type === 'quantity') {
      if (!form.target_quantity || Number(form.target_quantity) <= 0) {
        setToast({ message: 'Please enter a target amount greater than 0.', type: 'error' });
        return;
      }
      if (!form.unit?.trim()) {
        setToast({ message: 'Please enter a unit (e.g. liters, pages, minutes).', type: 'error' });
        return;
      }
      const qtyCheck = validateQuantityAmount(form.target_quantity, form.unit.trim());
      if (!qtyCheck.valid) {
        setToast({ message: qtyCheck.error, type: 'error' });
        return;
      }
    }

    const plan = buildHabitSubmitPayloads({
      form,
      editingHabit: editing,
      scheduleDirty,
      todayYMD: today,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (!plan.valid) {
      setToast({ message: plan.error, type: 'error' });
      return;
    }

    setFormLoading(true);
    const originalHabit = editing ? habits.find((h) => h.id === editing.id) : null;
    let tempHabitId = null;
    const { apiPayload, optimisticPatch } = plan;

    // Apply optimistic create/edit immediately so the list reflects changes without delay
    if (editing) {
      setHabits((prev) => prev.map((h) => (h.id === editing.id ? { ...h, ...optimisticPatch } : h)));
    } else {
      const draftHabit = {
        ...optimisticPatch,
        status: 'active',
        created_at: new Date().toISOString(),
      };
      const { nextList, tempId } = createOptimisticTempItem(habits, draftHabit, 'temp_habit');
      tempHabitId = tempId;
      setHabits(nextList);
    }
    setModalOpen(false);

    try {
      const method = editing ? 'PUT' : 'POST';
      const body = editing ? { ...apiPayload, id: editing.id } : apiPayload;
      const res = await fetch('/api/habits', {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const savedHabit = await res.json().catch(() => null);
        if (savedHabit?.id) {
          setHabits((current) => {
            const nextList = reconcileSavedItem(current, editing ? editing.id : tempHabitId, savedHabit);
            if (user?.id) saveCachedData(user.id, 'habits', nextList);
            return nextList;
          });
        }
        setToast({ message: editing ? 'Habit updated!' : 'Habit created! 🎯', type: 'success' });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        invalidateSharedCache('/api/habits');
        fetchData(true);
      } else {
        if (originalHabit) {
          setHabits((current) => rollbackOptimisticEdit(current, originalHabit));
        } else if (tempHabitId) {
          setHabits((current) => rollbackOptimisticTempItem(current, tempHabitId));
        }
        fetchData(true);
        const e = await res.json().catch(() => ({}));
        setToast({ message: e.error || 'Something went wrong — please try again.', type: 'error' });
      }
    } catch {
      if (originalHabit) {
        setHabits((current) => rollbackOptimisticEdit(current, originalHabit));
      } else if (tempHabitId) {
        setHabits((current) => rollbackOptimisticTempItem(current, tempHabitId));
      }
      fetchData(true);
      setToast({ message: 'Network error — check your connection.', type: 'error' });
    } finally {
      setFormLoading(false);
    }
  };

  const handleDelete = async (id, { confirmed = false } = {}) => {
    if (!confirmed) {
      const target = habits.find((h) => h.id === id);
      if (!target) return;
      setDeleteConfirmHabit(target);
      return;
    }

    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const deletedHabit = habits.find((h) => h.id === id);
    const nextHabits = habits.filter((h) => h.id !== id);
    const archiveEntry = deletedHabit
      ? { ...deletedHabit, archived_at: new Date().toISOString() }
      : null;

    // Optimistic removal for immediate UI feedback (while keeping today's archived-today progress intact)
    setHabits((prev) => prev.filter((h) => h.id !== id));
    if (archiveEntry) {
      setArchivedHabits((prev) => [...prev.filter((h) => h.id !== id), archiveEntry]);
    }

    // Kill alarms, snoozes & cached reminders BEFORE sending DELETE
    await cancelRemindersForEntity({ targetType: 'habit', entityId: id, session });

    const restoreHabit = () => {
      if (deletedHabit) {
        setHabits((current) => (current.some((h) => h.id === id) ? current : [...current, deletedHabit]));
        setArchivedHabits((current) => current.filter((h) => h.id !== id));
      }
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    const persistArchivedHabitCache = async () => {
      if (!user?.id) return;
      saveCachedData(user.id, 'habits', nextHabits);
      if (archiveEntry) {
        const existingArchived = await getCachedData(user.id, 'archived_habits').catch(() => null);
        const list = Array.isArray(existingArchived) ? existingArchived.filter((item) => item?.id !== id) : [];
        saveCachedData(user.id, 'archived_habits', [...list, archiveEntry]).catch(() => {});
      }
    };

    try {
      const res = await fetch('/api/habits', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ id }),
      });
      if (res.ok) {
        await persistArchivedHabitCache();
        setToast({ message: 'Habit deleted', type: 'success' });
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        invalidateSharedCache('/api/habits');
        fetchData(true);
      } else {
        restoreHabit();
        const e = await res.json().catch(() => ({}));
        setToast({ message: e.error || 'Failed to delete.', type: 'error' });
      }
    } catch {
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_HABIT', { id });
        if (queuedId) {
          await persistArchivedHabitCache();
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Habit deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreHabit();
      setToast({ message: 'Network error.', type: 'error' });
    }
  };

  const toggleHabit = async (habitId) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const targetHabit = habits.find((h) => h.id === habitId);
    if (targetHabit?.status === 'paused' || targetHabit?.archived_at) {
      setToast({ message: 'This habit is paused. Resume it before logging completions.', type: 'error' });
      return;
    }

    const previousTracking = [...tracking];
    const existing = tracking.find((t) => t.habit_id === habitId);
    const newStatus = existing ? !existing.status : true;

    if (newStatus && targetHabit && !matchesHabitScheduleOnDate(targetHabit, today)) {
      setToast({
        message: `Not due today (${formatHabitScheduleLabel(targetHabit, today)}).`,
        type: 'error',
      });
      return;
    }

    setPoppingHabit(habitId);
    setTimeout(() => setPoppingHabit(null), 400);

    // Instant optimistic update
    let updatedTracking;
    if (existing) {
      updatedTracking = tracking.map((t) => t.habit_id === habitId ? { ...t, status: newStatus } : t);
    } else {
      updatedTracking = [...tracking, { habit_id: habitId, completion_date: today, status: newStatus, quantity_completed: 0 }];
    }
    setTracking(updatedTracking);

    const { isPerfectDay: achievedPerfect } = computeHabitProgressSummary(habits, updatedTracking, { today, todayYMD: today, archivedHabits });

    if (newStatus) {
      if (achievedPerfect) {
        firePerfectDay();
      } else {
        fireSmall();
      }
    }

    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ habit_id: habitId, completion_date: today, status: newStatus }),
      });
      if (res.ok) {
        const saved = await res.json();
        setTracking((prev) => {
          const updated = prev.map((t) => t.habit_id === habitId ? { ...t, ...saved } : t);
          if (user?.id) saveCachedData(user.id, 'tracking', updated, today);
          return updated;
        });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        if (newStatus) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        }
      } else {
        const errJson = await res.json().catch(() => ({}));
        setTracking(previousTracking);
        setToast({ message: errJson.error || 'Could not save habit status. Reverted change.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        setTracking(previousTracking);
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'TRACK_HABIT', { habit_id: habitId, completion_date: today, status: newStatus });
        if (queuedId) {
          await saveCachedData(user.id, 'tracking', updatedTracking, today);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        if (newStatus) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        }
      } else {
        setTracking(previousTracking);
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
    }
  };

  const handleLogQuantity = async (habitId, amount, reset = false) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const previousTracking = [...tracking];
    const habit = habits.find((h) => h.id === habitId);
    if (habit?.status === 'paused' || habit?.archived_at) {
      setToast({ message: 'This habit is paused. Resume it before logging completions.', type: 'error' });
      return;
    }

    if (!matchesHabitScheduleOnDate(habit, today)) {
      setToast({
        message: `Not due today (${formatHabitScheduleLabel(habit, today)}).`,
        type: 'error',
      });
      return;
    }
    const existing = tracking.find((t) => t.habit_id === habitId);
    if (!reset && habit && !matchesHabitScheduleOnDate(habit, today)) {
      setToast({
        message: `Not due today (${formatHabitScheduleLabel(habit, today)}).`,
        type: 'error',
      });
      return;
    }
    const oldQty = existing?.quantity_completed || 0;
    const newQty = reset ? 0 : Math.max(0, oldQty + Number(amount));
    if (!reset) {
      const qtyCheck = validateQuantityAmount(newQty, habit?.unit || '');
      if (!qtyCheck.valid) {
        setToast({ message: qtyCheck.error, type: 'error' });
        return;
      }
    }
    const target = Number(habit?.target_quantity) || 1;
    const newStatus = newQty >= target;

    // Instant optimistic update
    let updatedTracking;
    if (existing) {
      updatedTracking = tracking.map((t) => t.habit_id === habitId ? { ...t, quantity_completed: newQty, status: newStatus } : t);
    } else {
      updatedTracking = [...tracking, { habit_id: habitId, completion_date: today, status: newStatus, quantity_completed: newQty }];
    }
    setTracking(updatedTracking);

    const wasComplete = existing?.status === true;
    if (!wasComplete && newStatus) {
      const { isPerfectDay: achievedPerfect } = computeHabitProgressSummary(habits, updatedTracking, { today, todayYMD: today, archivedHabits });
      if (achievedPerfect) {
        firePerfectDay();
      } else {
        fireSmall();
      }
    }

    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          habit_id: habitId,
          completion_date: today,
          action: 'set',
          amount: newQty,
          quantity_completed: newQty,
        }),
      });
      if (res.ok) {
        const saved = await res.json();
        setTracking((prev) => {
          const updated = prev.map((t) => t.habit_id === habitId ? { ...t, ...saved } : t);
          if (user?.id) saveCachedData(user.id, 'tracking', updated, today);
          return updated;
        });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        if (newStatus) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        }
      } else {
        const errJson = await res.json().catch(() => ({}));
        setTracking(previousTracking);
        setToast({ message: errJson.error || 'Failed to update progress. Reverted.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        setTracking(previousTracking);
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'TRACK_HABIT', {
          habit_id: habitId,
          completion_date: today,
          action: 'set',
          amount: newQty,
          quantity_completed: newQty,
          status: newStatus,
        });
        if (queuedId) {
          await saveCachedData(user.id, 'tracking', updatedTracking, today);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        if (newStatus) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: habitId, date: today }
          }));
        }
      } else {
        setTracking(previousTracking);
        setToast({ message: 'Could not save offline changes.', type: 'error' });
      }
    }
  };

  const handleCompleteFromTimer = async (habit, options = {}) => {
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      const offlineMsg = 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.';
      setToast({ message: offlineMsg, type: 'error' });
      return { ok: false, error: offlineMsg };
    }

    if (habit?.status === 'paused' || habit?.archived_at) {
      const msg = 'This habit is paused. Resume it before logging completions.';
      setToast({ message: msg, type: 'error' });
      return { ok: false, error: msg };
    }

    if (!matchesHabitScheduleOnDate(habit, today)) {
      const msg = `Not due today (${formatHabitScheduleLabel(habit, today)}).`;
      setToast({ message: msg, type: 'error' });
      return { ok: false, error: msg };
    }

    const currentTracking = trackingRef.current || [];
    const existing = currentTracking.find((t) => t.habit_id === habit.id);
    if (existing?.status === true) {
      setToast({
        message: `"${habit.habit_name}" was already marked complete today!`,
        type: 'success',
      });
      return { ok: false, alreadyDone: true };
    }

    const previousState = existing ? { ...existing } : null;
    const isQuantity = habit.tracking_type === 'quantity';
    const targetQty = Number(habit.target_quantity) || 1;
    const oldQty = existing?.quantity_completed || 0;
    const newQty = isQuantity ? oldQty + targetQty : 1;

    // Optimistic single-row update
    let optimisticList = [];
    setTracking((prev) => {
      optimisticList = patchSingleTrackingRow(prev, habit.id, today, {
        habit_id: habit.id,
        completion_date: today,
        status: true,
        quantity_completed: newQty,
      });
      return optimisticList;
    });

    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          habit_id: habit.id,
          completion_date: today,
          status: true,
          completion_source: options?.source || 'timer',
          action: isQuantity ? 'set' : undefined,
          amount: isQuantity ? newQty : undefined,
          quantity_completed: isQuantity ? newQty : undefined,
        }),
      });

      if (res.ok) {
        const saved = await res.json().catch(() => null);
        const appliedRecord = (saved && saved.habit_id)
          ? saved
          : { habit_id: habit.id, completion_date: today, status: true, quantity_completed: newQty };
        setTracking((prev) => {
          const nextList = patchSingleTrackingRow(prev, habit.id, today, appliedRecord);
          if (user?.id) saveCachedData(user.id, 'tracking', nextList, today);
          return nextList;
        });

        fireSmall();
        const snapshot = createTimerCompletionSnapshot(habit, previousState, appliedRecord, today);
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
        if (appliedRecord.status === true) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: appliedRecord.habit_id || habit.id, date: appliedRecord.completion_date || today }
          }));
        }
        setToast({
          message: `Auto-marked "${habit.habit_name}" as done!`,
          type: 'success',
          actionLabel: 'Undo',
          timerSnapshot: snapshot,
          onAction: () => handleUndoHabit(habit, snapshot),
        });
        return { ok: true, snapshot, saved: appliedRecord };
      } else {
        setTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState));
        const errJson = await res.json().catch(() => ({}));
        const errMsg = errJson.error || 'Failed to auto-complete habit from timer.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }
    } catch {
      if (!isNative) {
        setTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState));
        const offlineMsg = 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.';
        setToast({ message: offlineMsg, type: 'error' });
        return { ok: false, error: offlineMsg };
      }

      let queuedId = null;
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'TRACK_HABIT', {
          habit_id: habit.id,
          completion_date: today,
          status: true,
          completion_source: 'timer',
          action: isQuantity ? 'set' : undefined,
          amount: isQuantity ? newQty : undefined,
          quantity_completed: isQuantity ? newQty : undefined,
        });
        if (queuedId) {
          await saveCachedData(user.id, 'tracking', optimisticList, today);
        }
      }

      if (queuedId) {
        fireSmall();
        const snapshot = {
          ...createTimerCompletionSnapshot(habit, previousState, {
            habit_id: habit.id,
            completion_date: today,
            status: true,
            quantity_completed: newQty,
          }, today),
          offline: true,
        };
        setToast({ message: 'Saved offline. Progress will sync when reconnected.', type: 'info' });
        return { ok: true, offline: true, snapshot };
      } else {
        setTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState));
        const errMsg = 'Could not save offline changes.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }
    }
  };

  // Automatically retire any page timer-Undo toast once the underlying check-in is modified/reset
  useEffect(() => {
    const snap = toast?.timerSnapshot;
    if (!snap) return;
    const habit = habits.find((h) => h.id === snap.habitId);
    if (!habit) {
      setToast(null);
      return;
    }
    const targetDate = snap.applied?.completion_date || today;
    const currentRecord = tracking.find(
      (t) => t.habit_id === habit.id && (!t.completion_date || t.completion_date === targetDate)
    ) || null;
    if (isTimerUndoStale(habit, currentRecord, snap)) {
      setToast(null);
    }
  }, [toast, habits, tracking, today]);

  const handleUndoHabit = async (habit, snapshotOrPrev = null, options = {}) => {
    const fromModal = Boolean(options?.fromModal);
    const currentList = trackingRef.current || [];
    const currentRecord = currentList.find((t) => t.habit_id === habit.id) || null;
    if (!snapshotOrPrev?.offline && (!snapshotOrPrev?.trackingId || snapshotOrPrev?.rowVersion === undefined || snapshotOrPrev?.rowVersion === null)) {
      const missingVerMsg = 'Cannot undo timer completion safely without row version metadata. Please refresh or apply the row_version migration.';
      if (fromModal) {
        setToast((prev) => (prev?.timerSnapshot ? null : prev));
      } else {
        setToast({ message: missingVerMsg, type: 'error' });
      }
      return { ok: false, error: missingVerMsg };
    }
    if (isTimerUndoStale(habit, currentRecord, snapshotOrPrev)) {
      const staleMsg = 'Check-in was modified after timer completed; leaving newer edit untouched.';
      if (fromModal) {
        setToast((prev) => (prev?.timerSnapshot ? null : prev));
      } else {
        setToast({ message: staleMsg, type: 'info' });
      }
      return { ok: false, stale: true, error: staleMsg };
    }

    const undoBody = buildTimerUndoRequest(habit, snapshotOrPrev, today);
    const targetDate = undoBody.completion_date || today;
    const restoreStatus = Boolean(undoBody.status);
    const restoreQty = habit.tracking_type === 'quantity' ? (Number(undoBody.quantity_completed) || 0) : 0;
    const preUndoRow = currentRecord ? { ...currentRecord } : null;

    // Optimistic single-row revert (never replaces unrelated habits' edits)
    setTracking((prev) =>
      patchSingleTrackingRow(prev, habit.id, targetDate, {
        status: restoreStatus,
        quantity_completed: restoreQty,
      })
    );

    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(undoBody),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        if (res.status === 409) {
          const serverRow = errJson.currentRecord || null;
          setTracking((prev) => {
            const nextList = serverRow
              ? patchSingleTrackingRow(prev, habit.id, targetDate, serverRow)
              : rollbackSingleTrackingRow(prev, habit.id, targetDate, null);
            if (user?.id) saveCachedData(user.id, 'tracking', nextList, today);
            return nextList;
          });
          const conflictMsg = errJson.error || 'This check-in was updated elsewhere; showing saved value.';
          if (fromModal) {
            setToast((prev) => (prev?.timerSnapshot ? null : prev));
          } else {
            setToast({ message: conflictMsg, type: 'info' });
          }
          return { ok: false, conflict: true, currentRecord: serverRow, error: conflictMsg };
        }
        setTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, targetDate, preUndoRow));
        const errMsg = errJson.error || 'Could not undo timer completion.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }

      const saved = await res.json().catch(() => null);
      setTracking((prev) => {
        const patch = (saved && saved.habit_id)
          ? saved
          : { status: restoreStatus, quantity_completed: restoreQty };
        const nextList = patchSingleTrackingRow(prev, habit.id, targetDate, patch);
        if (user?.id) saveCachedData(user.id, 'tracking', nextList, today);
        return nextList;
      });
      window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'habits' } }));
      if (!restoreStatus) {
        window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
          detail: { targetType: 'habit', entityId: habit.id, date: targetDate },
        }));
      }
      setToast({ message: `Reverted "${habit.habit_name}".`, type: 'info' });
      return { ok: true, saved };
    } catch (err) {
      setTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, targetDate, preUndoRow));
      console.warn('[Habits] Undo error:', err);
      setToast({ message: 'Failed to undo timer completion. Restored current state.', type: 'error' });
      return { ok: false, error: err?.message || 'Network error' };
    }
  };

  const getQuantity = (habitId) => tracking.find((t) => t.habit_id === habitId)?.quantity_completed || 0;
  const isCompleted = (habitId) => tracking.find((t) => t.habit_id === habitId)?.status === true;

  const {
    activeHabits,
    pausedHabits,
    possibleCount,
    completedCount,
    percent: progressPercent,
    isPerfectDay: perfectDay,
    hasZeroActive,
  } = computeHabitProgressSummary(habits, tracking, { today, todayYMD: today, archivedHabits });
  const todayBannerCounts = formatTodayCounts(completedCount, possibleCount);
  const categories = ['Health', 'Fitness', 'Learning', 'Productivity', 'Mindfulness', 'Other'];
  const frequencies = ['Daily', 'Weekly', 'Monthly'];

  // Filtered Habits by Routine Window & Search
  const filteredHabits = habits.filter((h) => {
    const matchesSearch = h.habit_name?.toLowerCase().includes(searchQuery.toLowerCase());
    if (!matchesSearch) return false;
    if (activeRoutine === 'Paused') return h.status === 'paused';
    // If not searching and not explicitly on Paused tab, keep paused habits hidden from daily routines
    if (h.status === 'paused' && activeRoutine !== 'Paused' && !searchQuery) return false;
    if (activeRoutine === 'All') return true;
    return (h.time_of_day || 'anytime') === activeRoutine.toLowerCase();
  });

  const dailyHabits = filteredHabits.filter((h) => {
    const eff = resolveHabitScheduleForDate(h, today);
    return !eff.unset_frequency_with_days && eff.target_frequency !== 'Weekly' && eff.target_frequency !== 'Monthly';
  });
  const weeklyHabits = filteredHabits.filter((h) => {
    const eff = resolveHabitScheduleForDate(h, today);
    return eff.unset_frequency_with_days || eff.target_frequency === 'Weekly';
  });
  const monthlyHabits = filteredHabits.filter((h) => {
    const eff = resolveHabitScheduleForDate(h, today);
    return !eff.unset_frequency_with_days && eff.target_frequency === 'Monthly';
  });

  return (
    <div className="space-y-6 page-enter pb-10">
      {/* Header & Main Action Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
              My Habits
            </h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-teal-500/15 text-teal-300 border border-teal-500/25">
              {activeHabits.length} Active
            </span>
            {pausedHabits.length > 0 && (
              <button
                onClick={() => setActiveRoutine('Paused')}
                className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 cursor-pointer"
              >
                {pausedHabits.length} Paused
              </button>
            )}
          </div>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Track daily rituals, focus sessions, and build sustainable long-term streaks.
          </p>
        </div>

        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 w-full sm:w-auto">
          <motion.button
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            onClick={() => setSeasonManagerOpen(true)}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border border-white/[0.06] px-3 py-2 rounded-xl font-semibold text-xs transition-colors cursor-pointer"
          >
            <CalendarRange size={14} className="text-teal-400" /> Seasons
          </motion.button>

          <motion.button
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            onClick={() => setFocusModalOpen(true)}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border border-white/[0.06] px-3 py-2 rounded-xl font-semibold text-xs transition-colors cursor-pointer"
          >
            <Play size={14} className="fill-current text-teal-400" /> Focus Timer
          </motion.button>

          <motion.button
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            onClick={() => setTemplatesOpen(true)}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border border-white/[0.06] px-3 py-2 rounded-xl font-semibold text-xs transition-colors cursor-pointer"
          >
            <Sparkles size={14} className="text-amber-400" /> Templates
          </motion.button>

          <motion.button
            whileHover={{ scale: 1.03 }}
            whileTap={{ scale: 0.97 }}
            onClick={openAdd}
            className="inline-flex items-center justify-center gap-1.5 min-h-[40px] bg-[#178274] hover:bg-[#136c60] text-white px-4 py-2 rounded-xl font-bold text-xs transition-colors shadow-md shadow-teal-950/40 flex-shrink-0 cursor-pointer"
          >
            <Plus size={16} /> New Habit
          </motion.button>
        </div>
      </div>

      {/* Routine Windows & Search Filter Toolbar */}
      <div className="habiz-panel p-3.5 sm:p-4 rounded-2xl flex flex-col md:flex-row md:items-center justify-between gap-3 sm:gap-4 min-w-0">
        {/* Routine Filter Pills */}
        <HorizontalPillBar activeKey={activeRoutine} className="flex-1 min-w-0" innerClassName="gap-1.5">
          {['all', 'morning', 'afternoon', 'evening'].map((time) => {
            const isSelected = activeRoutine.toLowerCase() === time;
            return (
              <button
                key={time}
                data-active={isSelected}
                onClick={() => setActiveRoutine(time === 'all' ? 'All' : time.charAt(0).toUpperCase() + time.slice(1))}
                className={`snap-start relative px-3 py-1.5 min-h-[36px] rounded-xl text-xs font-semibold capitalize transition-colors whitespace-nowrap flex-shrink-0 cursor-pointer ${
                  isSelected
                    ? 'text-teal-300'
                    : 'bg-white/[0.03] text-slate-400 hover:text-white border border-white/[0.05]'
                }`}
              >
                {isSelected && (
                  <motion.div
                    layoutId="activeRoutinePill"
                    className="absolute inset-0 bg-[#153834] text-teal-300 border border-teal-500/35 rounded-xl shadow-xs -z-0"
                    transition={{ type: 'spring', stiffness: 480, damping: 32 }}
                  />
                )}
                <span className="relative z-10">
                  {time === 'morning' ? '🌅 Morning' : time === 'afternoon' ? '☀️ Afternoon' : time === 'evening' ? '🌙 Evening' : 'All Routines'}
                </span>
              </button>
            );
          })}
          {pausedHabits.length > 0 && (
            <button
              data-active={activeRoutine === 'Paused'}
              onClick={() => setActiveRoutine('Paused')}
              className={`snap-start relative px-3 py-1.5 min-h-[36px] rounded-xl text-xs font-semibold transition-colors whitespace-nowrap flex-shrink-0 cursor-pointer ${
                activeRoutine === 'Paused'
                  ? 'text-amber-300'
                  : 'text-amber-400/80 bg-white/[0.03] hover:text-amber-300 border border-white/[0.05]'
              }`}
            >
              {activeRoutine === 'Paused' && (
                <motion.div
                  layoutId="activeRoutinePill"
                  className="absolute inset-0 bg-amber-500/20 border border-amber-500/40 rounded-xl -z-0"
                  transition={{ type: 'spring', stiffness: 480, damping: 32 }}
                />
              )}
              <span className="relative z-10">
                ⏸️ Paused ({pausedHabits.length})
              </span>
            </button>
          )}
        </HorizontalPillBar>

        {/* Search & View Mode Switcher */}
        <div className="flex items-center gap-2 min-w-0">
          <div className="relative flex-1 min-w-0 sm:min-w-[160px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search habits..."
              className="w-full min-h-[38px] pl-8 pr-7 py-1.5 text-xs bg-white/[0.04] border border-white/[0.08] rounded-xl outline-none focus:ring-1 focus:ring-teal-400 text-white placeholder-slate-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  const url = new URL(window.location.href);
                  url.searchParams.delete('search');
                  window.history.replaceState({}, '', url.pathname);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white p-0.5"
                title="Clear search"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="flex bg-white/[0.04] border border-white/[0.06] p-1 rounded-xl flex-shrink-0">
            <button
              onClick={() => setViewMode('grid')}
              className={`w-9 h-8 flex items-center justify-center rounded-lg transition-all cursor-pointer ${
                viewMode === 'grid' ? 'bg-[#178274] text-white shadow-xs' : 'text-slate-400 hover:text-white'
              }`}
              title="Grid Card View"
            >
              <LayoutGrid size={15} />
            </button>
            <button
              onClick={() => setViewMode('grouped')}
              className={`w-9 h-8 flex items-center justify-center rounded-lg transition-all cursor-pointer ${
                viewMode === 'grouped' ? 'bg-[#178274] text-white shadow-xs' : 'text-slate-400 hover:text-white'
              }`}
              title="Table Routine View"
            >
              <ListFilter size={15} />
            </button>
          </div>
        </div>
      </div>

      {/* Active Search Filter Banner */}
      {searchQuery && (
        <div className="flex items-center justify-between p-3 rounded-2xl bg-teal-950/40 border border-teal-500/30 text-xs">
          <div className="flex items-center gap-2 text-slate-200">
            <Search size={14} className="text-teal-400" />
            <span>Showing results for <span className="font-bold text-white">&ldquo;{searchQuery}&rdquo;</span></span>
            <span className="text-slate-400">({filteredHabits.length} {filteredHabits.length === 1 ? 'habit' : 'habits'} found)</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              const url = new URL(window.location.href);
              url.searchParams.delete('search');
              window.history.replaceState({}, '', url.pathname);
            }}
            className="text-xs font-semibold text-teal-300 hover:text-teal-200 underline cursor-pointer"
          >
            Clear Filter
          </button>
        </div>
      )}

      {/* Progress banner */}
      {habits.length > 0 && (
        <div
          className={`p-4 rounded-2xl border transition-all duration-300 ${
            perfectDay
              ? 'shimmer-bg text-white border-transparent shadow-lg'
              : 'habiz-panel'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className={`text-xs sm:text-sm font-semibold ${perfectDay ? 'text-white' : 'text-slate-300'}`}>
              {perfectDay ? (
                <span className="flex items-center gap-2">
                  <PartyPopper size={18} /> Perfect Day Achieved! All routines completed 🎉
                </span>
              ) : hasZeroActive ? (
                "Today's Routine Progress — No active habits"
              ) : (
                `Today's Routine Progress — ${todayBannerCounts.completed} of ${todayBannerCounts.possible} completed`
              )}
            </span>
            <span className={`text-xs sm:text-sm font-bold ${perfectDay ? 'text-white' : 'text-teal-400'}`}>
              {progressPercent}%
            </span>
          </div>
          {!perfectDay && (
            <div className="h-2 bg-white/[0.06] rounded-full overflow-hidden">
              <motion.div
                initial={{ width: 0 }}
                animate={{ width: `${progressPercent}%` }}
                transition={{ duration: 0.6, ease: 'easeOut' }}
                className="h-full bg-gradient-to-r from-[#178274] via-[#2dd4bf] to-[#5eead4] rounded-full"
              />
            </div>
          )}
        </div>
      )}

      {fetchError && (
        <div className="flex items-center gap-3 p-4 bg-red-50 border border-red-100 rounded-2xl">
          <AlertCircle size={18} className="text-red-500 flex-shrink-0" />
          <p className="text-sm text-red-600">{fetchError}</p>
          <button onClick={fetchData} className="ml-auto text-xs font-medium text-red-600 underline">
            Retry
          </button>
        </div>
      )}

      {loading ? (
        <HabizLoader size="md" text="Loading habits..." />
      ) : (
        <>
          {filteredHabits.length === 0 && !fetchError ? (
            <div className="habiz-panel rounded-3xl py-16 text-center">
              <div className="flex flex-col items-center gap-3">
                <div className="w-14 h-14 bg-teal-500/10 border border-teal-500/20 rounded-2xl flex items-center justify-center text-teal-400">
                  <Calendar size={28} />
                </div>
                <h3 className="text-white font-bold text-lg">No habits found</h3>
                <p className="text-slate-400 text-xs sm:text-sm max-w-sm">
                  {searchQuery || activeRoutine !== 'All'
                    ? `No habits match your ${activeRoutine} filter or search query.`
                    : 'Click "New Habit" or choose from Templates to start building your routine.'}
                </p>
                <button
                  onClick={openAdd}
                  className="mt-2 px-4 py-2 bg-[#178274] hover:bg-[#136c60] text-white rounded-xl font-bold text-xs transition-colors cursor-pointer"
                >
                  + Create Habit
                </button>
              </div>
            </div>
          ) : viewMode === 'grid' ? (
            /* Visual Card Grid View */
            <motion.div layout className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 min-w-0">
              <AnimatePresence mode="popLayout">
                {filteredHabits.map((habit) => {
                  const done = isCompleted(habit.id);
                  const quantityDone = getQuantity(habit.id);

                  return (
                    <motion.div
                      layout
                      initial={{ opacity: 0, scale: 0.96 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.96 }}
                      whileHover={{ y: -3 }}
                      transition={{ duration: 0.2 }}
                      key={habit.id}
                      className={`habiz-panel p-4 sm:p-5 rounded-2xl transition-colors duration-200 flex flex-col justify-between group min-w-0 overflow-hidden ${
                        done
                          ? 'border-teal-500/30 bg-gradient-to-b from-teal-950/20 to-transparent'
                          : 'hover:border-white/15'
                      } ${poppingHabit === habit.id ? 'habit-pop' : ''}`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-start justify-between gap-2 mb-3 min-w-0">
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <div
                              className="w-3.5 h-3.5 rounded-full flex-shrink-0"
                              style={{ backgroundColor: getHabitColor(habit) }}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap mb-1">
                                <span className="inline-block px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-white/[0.04] text-slate-300 border border-white/[0.06]">
                                  {habit.category}
                                </span>
                                {habit.status === 'paused' && (
                                  <span className="inline-block px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/25">
                                    ⏸️ Paused
                                  </span>
                                )}
                              </div>
                              <h3 className="font-bold text-white text-base leading-tight break-words">
                                {habit.habit_name}
                              </h3>
                            </div>
                          </div>

                          {habit.time_of_day && habit.time_of_day !== 'anytime' && (
                            <span className="px-2 py-0.5 rounded-md text-[10px] uppercase font-bold bg-white/[0.04] text-slate-400 border border-white/[0.04] flex-shrink-0">
                              {habit.time_of_day}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-3 text-xs text-slate-400 mb-4 flex-wrap">
                          <span className="flex items-center gap-1">
                            <Flame size={13} className="text-amber-400" />
                            {formatHabitScheduleLabel(habit, today)}
                          </span>
                          {(() => {
                            const pendingChange = getPendingScheduleChange(habit, today);
                            return pendingChange ? (
                              <span
                                className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/10 text-amber-300 border border-amber-500/20"
                                title={`Scheduled change starts ${pendingChange.effective_from}`}
                              >
                                Starts {pendingChange.effective_from}: {pendingChange.label}
                              </span>
                            ) : null;
                          })()}
                          {habit.timer_duration && (
                            <span className="flex items-center gap-1 text-teal-400">
                              <Clock size={13} />
                              {habit.timer_duration}m Focus
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Completion Action */}
                      <div className="pt-3 border-t border-white/[0.05] flex flex-wrap items-center justify-between gap-2 min-w-0">
                        {habit.status === 'paused' ? (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-amber-500/10 text-amber-300 border border-amber-500/20">
                            ⏸ Paused
                          </span>
                        ) : !matchesHabitScheduleOnDate(habit, today) ? (
                          habit.tracking_type === 'quantity' ? (
                            quantityDone > 0 ? (
                              <div className="min-w-[104px] flex-1 max-w-full">
                                <QuantityTracker
                                  current={quantityDone}
                                  target={habit.target_quantity}
                                  unit={habit.unit}
                                  disableAdd={true}
                                  onAdd={(amt) => handleLogQuantity(habit.id, amt)}
                                  onReset={() => handleLogQuantity(habit.id, null, true)}
                                />
                              </div>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-white/[0.03] text-slate-400 border border-white/[0.08]"
                                title={`Scheduled: ${formatHabitScheduleLabel(habit, today)}`}
                              >
                                Not due today
                              </span>
                            )
                          ) : done ? (
                            <motion.button
                              whileTap={{ scale: 0.92 }}
                              onClick={() => toggleHabit(habit.id)}
                              className="flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 rounded-xl text-xs font-bold transition-colors duration-200 border cursor-pointer min-w-0 max-w-full bg-[#178274] border-teal-500 text-white shadow-md shadow-teal-950/40"
                              title="Undo existing check-in"
                            >
                              <Check size={15} className="flex-shrink-0 text-white" />
                              <span className="truncate">Completed ✓</span>
                            </motion.button>
                          ) : (
                            <span
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-white/[0.03] text-slate-400 border border-white/[0.08]"
                              title={`Scheduled: ${formatHabitScheduleLabel(habit, today)}`}
                            >
                              Not due today
                            </span>
                          )
                        ) : habit.tracking_type === 'quantity' ? (
                          <div className="min-w-[104px] flex-1 max-w-full">
                            <QuantityTracker
                              current={quantityDone}
                              target={habit.target_quantity}
                              unit={habit.unit}
                              onAdd={(amt) => handleLogQuantity(habit.id, amt)}
                              onReset={() => handleLogQuantity(habit.id, null, true)}
                            />
                          </div>
                        ) : (
                          <motion.button
                            whileTap={{ scale: 0.92 }}
                            onClick={() => toggleHabit(habit.id)}
                            className={`flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 rounded-xl text-xs font-bold transition-colors duration-200 border cursor-pointer min-w-0 max-w-full ${
                              done
                                ? 'bg-[#178274] border-teal-500 text-white shadow-md shadow-teal-950/40'
                                : 'bg-white/[0.03] hover:bg-[#178274]/20 border-white/[0.08] text-slate-300 hover:text-white hover:border-teal-500/40'
                            }`}
                          >
                            <Check size={15} className={`flex-shrink-0 ${done ? 'text-white' : 'text-slate-400'}`} />
                            <span className="truncate">{done ? 'Completed ✓' : 'Mark Done'}</span>
                          </motion.button>
                        )}

                        <div className="flex flex-wrap items-center justify-end gap-1 ml-auto">
                          <button
                            type="button"
                            onClick={() => handleTogglePause(habit)}
                            className={`px-2.5 py-1 text-xs font-semibold rounded-lg transition-colors cursor-pointer flex items-center gap-1 ${
                              habit.status === 'paused'
                                ? 'text-teal-300 bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/30 shadow-xs'
                                : 'text-slate-400 hover:text-amber-300 hover:bg-white/[0.04]'
                            }`}
                            title={habit.status === 'paused' ? 'Resume habit' : 'Pause habit for season'}
                          >
                            {habit.status === 'paused' ? '▶ Resume' : 'Pause'}
                          </button>
                          <button
                            onClick={() => navigate('/reminders', { state: { openAdd: true, prefillType: 'habit', prefillId: habit.id } })}
                            className="w-9 h-9 flex items-center justify-center text-slate-400 hover:text-teal-300 hover:bg-white/[0.05] rounded-lg transition-colors cursor-pointer"
                            title="Set Reminder"
                            aria-label={`Set Reminder for ${habit.habit_name}`}
                          >
                            <Bell size={15} />
                          </button>
                          <button
                            onClick={() => openEdit(habit)}
                            className="min-h-[36px] px-2.5 py-1 text-xs text-slate-400 hover:text-white hover:bg-white/[0.05] rounded-lg transition-colors cursor-pointer"
                            title="Edit Habit"
                            aria-label={`Edit ${habit.habit_name}`}
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => handleDelete(habit.id)}
                            className="min-h-[36px] px-2.5 py-1 text-xs text-slate-400 hover:text-red-400 hover:bg-red-500/10 rounded-lg transition-colors cursor-pointer"
                            title="Delete Habit"
                            aria-label={`Delete ${habit.habit_name}`}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </motion.div>
          ) : (
            /* Table Routine View */
            <>
              <HabitGroupTable
                title="Daily Habits"
                icon={Sun}
                habits={dailyHabits}
                poppingHabit={poppingHabit}
                today={today}
                isCompleted={isCompleted}
                getQuantity={getQuantity}
                onToggle={toggleHabit}
                onLogQuantity={handleLogQuantity}
                onEdit={openEdit}
                onDelete={handleDelete}
              />
              <HabitGroupTable
                title="Weekly Habits"
                icon={CalendarDays}
                habits={weeklyHabits}
                poppingHabit={poppingHabit}
                today={today}
                isCompleted={isCompleted}
                getQuantity={getQuantity}
                onToggle={toggleHabit}
                onLogQuantity={handleLogQuantity}
                onEdit={openEdit}
                onDelete={handleDelete}
              />
              <HabitGroupTable
                title="Monthly Habits"
                icon={CalendarRange}
                habits={monthlyHabits}
                poppingHabit={poppingHabit}
                today={today}
                isCompleted={isCompleted}
                getQuantity={getQuantity}
                onToggle={toggleHabit}
                onLogQuantity={handleLogQuantity}
                onEdit={openEdit}
                onDelete={handleDelete}
              />
            </>
          )}
        </>
      )}

      {/* Add / Edit Modal */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? 'Edit Habit' : 'Add New Habit'}>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300">Habit Name</label>
              <span className="text-[10px] text-slate-400 font-mono">{(form.habit_name || '').length}/{MAX_HABIT_NAME_LENGTH}</span>
            </div>
            <input
              required
              maxLength={MAX_HABIT_NAME_LENGTH}
              value={form.habit_name}
              onChange={(e) => setForm({ ...form, habit_name: e.target.value.slice(0, MAX_HABIT_NAME_LENGTH) })}
              className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-sm dark:bg-slate-800 dark:text-slate-100"
              placeholder="e.g. Morning Exercise or Read 20 Pages"
            />
          </div>

          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
            <div className="min-w-0">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Category</label>
              <CustomSelect
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              >
                {categories.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </CustomSelect>
            </div>
            <div className="min-w-0">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Routine Time</label>
              <CustomSelect
                value={form.time_of_day || 'anytime'}
                onChange={(e) => setForm({ ...form, time_of_day: e.target.value })}
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="anytime">Anytime</option>
                <option value="morning">Morning 🌅</option>
                <option value="afternoon">Afternoon ☀️</option>
                <option value="evening">Evening 🌙</option>
              </CustomSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
            <div className="min-w-0">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Frequency</label>
              <CustomSelect
                value={form.target_frequency}
                onChange={(e) => {
                  const nextFreq = e.target.value;
                  setScheduleDirty(true);
                  setForm((prev) => ({
                    ...prev,
                    target_frequency: nextFreq,
                    scheduled_weekday: nextFreq === 'Weekly' ? prev.scheduled_weekday : '',
                    day_of_month: nextFreq === 'Monthly' ? prev.day_of_month : '',
                  }));
                }}
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              >
                {frequencies.map((f) => (
                  <option key={f} value={f}>{f}</option>
                ))}
              </CustomSelect>
            </div>
            <div className="min-w-0">
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Focus Timer (Mins)</label>
              <input
                type="number"
                min="1"
                max="180"
                value={form.timer_duration || ''}
                onChange={(e) => setForm({ ...form, timer_duration: e.target.value })}
                placeholder="e.g. 25"
                className="w-full min-h-[42px] px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              />
            </div>
          </div>

          {form.target_frequency === 'Weekly' && (
            <div className="min-w-0">
              <label htmlFor="habit-weekday-select" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Scheduled Weekday <span className="text-rose-400">*</span>
              </label>
              <CustomSelect
                id="habit-weekday-select"
                name="scheduled_weekday"
                required={!editing || scheduleDirty}
                value={form.scheduled_weekday}
                onChange={(e) => {
                  setScheduleDirty(true);
                  setForm({ ...form, scheduled_weekday: e.target.value });
                }}
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="">
                  {editing && !scheduleDirty && editScheduleMeta.legacyDaysPreview
                    ? `Keep legacy (${editScheduleMeta.legacyDaysPreview.join(', ')})`
                    : 'Choose weekday...'}
                </option>
                {SCHEDULE_WEEKDAY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>{opt.label}</option>
                ))}
              </CustomSelect>
              {editing && !scheduleDirty && editScheduleMeta.isLegacyUnsetWeekly && (
                <p className="mt-1 text-[11px] text-amber-400">
                  Effective legacy default: Monday. Metadata edits leave your saved schedule intact.
                </p>
              )}
              {editing && !scheduleDirty && editScheduleMeta.legacyDaysPreview && (
                <p className="mt-1 text-[11px] text-amber-400">
                  Legacy schedule ({editScheduleMeta.legacyDaysPreview.join(', ')}) stays intact unless you pick a new weekday.
                </p>
              )}
            </div>
          )}

          {form.target_frequency === 'Monthly' && (
            <div className="min-w-0">
              <label htmlFor="habit-monthday-select" className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                Day of Month (1–31) <span className="text-rose-400">*</span>
              </label>
              <CustomSelect
                id="habit-monthday-select"
                name="day_of_month"
                required={!editing || scheduleDirty}
                value={form.day_of_month}
                onChange={(e) => {
                  setScheduleDirty(true);
                  setForm({ ...form, day_of_month: e.target.value });
                }}
                className="w-full px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
              >
                <option value="">Choose day (1–31)...</option>
                {Array.from({ length: 31 }, (_, i) => i + 1).map((dayNum) => (
                  <option key={dayNum} value={String(dayNum)}>Day {dayNum}</option>
                ))}
              </CustomSelect>
              <p className="mt-1 text-[11px] text-slate-400">
                Shorter months use the last day of the month (e.g. 31st falls on Feb 28 or Feb 29).
              </p>
              {editing && !scheduleDirty && editScheduleMeta.isLegacyUnsetMonthly && (
                <p className="mt-0.5 text-[11px] text-amber-400">
                  Effective legacy default: Day 1. Metadata edits leave your saved schedule intact.
                </p>
              )}
            </div>
          )}

          {editing && (scheduleDirty || editScheduleMeta.pendingSchedule) && (
            <p className="text-[11px] text-teal-400 bg-teal-500/10 border border-teal-500/20 rounded-xl px-3 py-2">
              {scheduleDirty
                ? `Schedule changes start tomorrow (${addCalendarDaysYMD(today, 1)}); today keeps your current schedule.`
                : `Scheduled change starts ${editScheduleMeta.pendingSchedule.effective_from}: ${editScheduleMeta.pendingSchedule.label}.`}
            </p>
          )}

          {/* Color Palette Selector */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-400 uppercase tracking-wider mb-2">Accent Color</label>
            <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Accent Color">
              {PRESET_COLORS.map((c) => {
                const colorName = PRESET_COLOR_NAMES[c] || c;
                const isSelected = form.color === c;
                return (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setForm({ ...form, color: c })}
                    aria-label={`Select ${colorName} accent color`}
                    aria-pressed={isSelected}
                    title={colorName}
                    className={`w-8 h-8 rounded-full transition-transform cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#5fae9e] ${
                      isSelected ? 'scale-115 ring-2 ring-offset-2 ring-[#3d7a75]' : 'hover:scale-110'
                    }`}
                    style={{ backgroundColor: c }}
                  />
                );
              })}
            </div>
          </div>

          {/* Evaluation Type */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Evaluation Type</label>
            <div className="flex flex-wrap sm:flex-nowrap bg-slate-100 dark:bg-slate-800 rounded-xl p-1 gap-1">
              <button
                type="button"
                onClick={() => setForm({ ...form, tracking_type: 'boolean' })}
                className={`flex-1 min-w-[130px] py-2 px-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  form.tracking_type === 'boolean'
                    ? 'bg-white dark:bg-slate-700 shadow-xs text-[#3d7a75] dark:text-[#5fae9e]'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Simple (Done/Not Done)
              </button>
              <button
                type="button"
                onClick={() => setForm({ ...form, tracking_type: 'quantity' })}
                className={`flex-1 min-w-[130px] py-2 px-2 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  form.tracking_type === 'quantity'
                    ? 'bg-white dark:bg-slate-700 shadow-xs text-[#3d7a75] dark:text-[#5fae9e]'
                    : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                Numeric (e.g. liters, pages)
              </button>
            </div>
          </div>

          {form.tracking_type === 'quantity' && (
            <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Target Amount</label>
                <input
                  type="number"
                  step="any"
                  min="0.01"
                  max={getMaxQuantityForUnit(form.unit)}
                  required
                  value={form.target_quantity}
                  onChange={(e) => setForm({ ...form, target_quantity: e.target.value })}
                  className="w-full min-h-[42px] px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
                  placeholder="e.g. 3"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">Unit</label>
                <input
                  required
                  value={form.unit}
                  onChange={(e) => setForm({ ...form, unit: e.target.value })}
                  className="w-full min-h-[42px] px-3 py-2 border border-slate-200 dark:border-slate-600 rounded-xl focus:ring-2 focus:ring-[#3d7a75] outline-none text-xs dark:bg-slate-800 dark:text-slate-100"
                  placeholder="e.g. liters, pages"
                />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-slate-100 dark:border-slate-700">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="min-h-[42px] px-4 py-2 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-100 rounded-xl transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={formLoading}
              className="min-h-[42px] px-5 py-2 text-xs font-bold text-white bg-[#178274] hover:bg-[#136c60] rounded-xl transition-all shadow-md shadow-teal-950/40 disabled:opacity-60 flex items-center gap-2 cursor-pointer"
            >
              {formLoading && <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
              {formLoading ? 'Saving...' : editing ? 'Update Habit' : 'Save Habit'}
            </button>
          </div>
        </form>
      </Modal>

      <HabitTemplatesModal
        open={templatesOpen}
        onClose={() => setTemplatesOpen(false)}
        existingHabits={habits}
        onAddHabit={async (habitObj) => {
          if (!session) return;
          const { nextList, tempId } = createOptimisticTempItem(
            habits,
            { ...habitObj, status: 'active', created_at: new Date().toISOString() },
            'temp_tpl_habit'
          );
          setHabits(nextList);
          try {
            const res = await fetch('/api/habits', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
              body: JSON.stringify(habitObj),
            });
            if (res.ok) {
              const savedHabit = await res.json().catch(() => null);
              if (savedHabit?.id) {
                setHabits((current) => reconcileSavedItem(current, tempId, savedHabit));
              }
              setToast({ message: `Added "${habitObj.habit_name}"! 🎯`, type: 'success' });
              invalidateSharedCache('/api/habits');
              fetchData(true);
            } else {
              setHabits((current) => rollbackOptimisticTempItem(current, tempId));
              const err = await res.json().catch(() => ({}));
              setToast({ message: err.error || 'Failed to add habit.', type: 'error' });
            }
          } catch {
            setHabits((current) => rollbackOptimisticTempItem(current, tempId));
            setToast({ message: 'Network error.', type: 'error' });
          }
        }}
        onAddPack={async (habitsArray, packTitle) => {
          if (!session || !habitsArray?.length) return;
          try {
            for (const h of habitsArray) {
              await fetch('/api/habits', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                body: JSON.stringify(h),
              });
            }
            setToast({ message: `Added ${habitsArray.length} habits from ${packTitle}! 🎯`, type: 'success' });
            await fetchData(true);
          } catch {
            setToast({ message: 'Network error.', type: 'error' });
          }
        }}
      />

      <AIPromptModal
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        habits={habits}
        trackingLogs={tracking}
        onAddHabits={async (newHabits) => {
          for (const h of newHabits) {
            await fetch('/api/habits', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
              body: JSON.stringify(h),
            });
          }
          fetchData();
        }}
      />

      <FocusTimerModal
        open={focusModalOpen}
        onClose={() => setFocusModalOpen(false)}
        habits={activeHabits}
        tracking={tracking}
        onCompleteHabit={(habit, options) => handleCompleteFromTimer(habit, options)}
        onUndoHabit={(habit, snapshot, options) => handleUndoHabit(habit, snapshot, options)}
      />

      {/* Season Manager Modal */}
      <SeasonManagerModal
        isOpen={seasonManagerOpen}
        onClose={() => setSeasonManagerOpen(false)}
        activeSeason={activeSeason}
        allHabits={habits}
        session={session}
        onSeasonUpdated={async () => {
          invalidateSharedCache('/api/seasons');
          invalidateSharedCache('/api/habits');
          await fetchData(true);
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        }}
        onOpenReview={handleOpenSeasonReview}
      />

      {/* Season Review Modal */}
      <SeasonReviewModal
        isOpen={seasonReviewOpen}
        onClose={() => setSeasonReviewOpen(false)}
        reviewData={seasonReviewData}
        onStartNextSeason={() => {
          setSeasonReviewOpen(false);
          setSeasonManagerOpen(true);
        }}
        onDeleteSeason={handleDeleteSeasonFromReview}
      />

      <ConfirmDialog
        open={Boolean(deleteConfirmHabit)}
        title={`Delete "${deleteConfirmHabit?.habit_name || 'Habit'}"?`}
        message="The habit leaves your list and its reminders stop. Your past days stay: calendar, heatmap, reports, streaks and XP keep everything you already did."
        cancelLabel="Cancel"
        confirmLabel="Delete habit"
        destructive
        onClose={() => setDeleteConfirmHabit(null)}
        onConfirm={() => {
          const targetId = deleteConfirmHabit?.id;
          setDeleteConfirmHabit(null);
          if (targetId) handleDelete(targetId, { confirmed: true });
        }}
      />

      {toast && (
        <Toast
          message={toast.message}
          type={toast.type}
          actionLabel={toast.actionLabel}
          onAction={toast.onAction}
          onClose={() => setToast(null)}
        />
      )}
    </div>
  );
}
