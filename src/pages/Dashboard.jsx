import { useEffect, useState, useCallback, useRef, lazy, Suspense } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import {
  ListChecks, CheckCircle2, Clock, Flame, Trophy, TrendingUp, AlertCircle, RefreshCw,
  Activity, Timer, Sparkles, Sun, Moon, Sunset, Plus, Check, Share2, Star, Zap,
  ChevronRight, ArrowRight, GraduationCap, Target, Award, Shield, Play, Pause, ShieldCheck, Link2, Loader2
} from 'lucide-react';
import HabitHeatmap       from '../components/HabitHeatmap';
import StreakCounter      from '../components/StreakCounter';
import MilestoneToast, { isMilestone } from '../components/MilestoneToast';
import XPLevelBar          from '../components/XPLevelBar';
import DailyQuoteCard      from '../components/DailyQuoteCard';
import Modal                from '../components/Modal';
import Toast               from '../components/Toast';
import SeasonBar           from '../components/SeasonBar';

const DashboardWeeklyChart = lazy(() => import('../components/DashboardWeeklyChart'));
const FocusTimerModal = lazy(() => import('../components/FocusTimerModal'));
const AIPromptModal = lazy(() => import('../components/AIPromptModal'));
const ShareCard = lazy(() => import('../components/ShareCard'));
const SeasonManagerModal = lazy(() => import('../components/SeasonManagerModal'));
const SeasonReviewModal = lazy(() => import('../components/SeasonReviewModal'));
const PausedHabitsModal = lazy(() => import('../components/PausedHabitsModal'));
import { useConfetti } from '../hooks/useConfetti';
import { calculateXP, checkNewBadges, calculateCategoryStreaks, computeOptimisticStreak, computeOptimisticLongestStreak } from '../hooks/useGamification';
import { calculateOverallHabitStrength, getStrengthBadge } from '../lib/habitStrength';
import { fetchAllPaginated } from '../lib/fetchAllPages';
import { fetchSharedJson } from '../lib/sharedDataStore';
import { useAppStats } from '../contexts/AppStatsContext';
import { saveCachedData, getCachedData, enqueueOfflineAction } from '../lib/offlineDb';
import { Capacitor } from '@capacitor/core';
import { getOnlineStatus } from '../lib/networkStatus';
import { useRefreshOnConnectivity } from '../hooks/useNetworkStatus';
import { motion, AnimatePresence } from 'framer-motion';
import { formatLocalYMD } from '../lib/goalReminderUtils';
import { formatTodayCounts } from '../lib/habitProgress';
import {
  createTimerCompletionSnapshot,
  buildTimerUndoRequest,
  isTimerUndoStale,
  patchSingleTrackingRow,
  rollbackSingleTrackingRow,
} from '../lib/timerUndo';
import {
  computeDayHabitStats,
  calculateCappedPercent,
  computeSeasonDayState,
  computeSeasonEndDate,
  computeWeeklyCompletionSummary,
  formatWeeklyDeltaLabel,
  matchesHabitScheduleOnDate,
  formatHabitScheduleLabel,
} from '../lib/habitEligibility';

const StatCard = ({ label, value, icon: Icon, colorClass, bgClass, children, onClick }) => (
  <motion.div
    whileHover={{ y: -3 }}
    transition={{ duration: 0.2 }}
    onClick={onClick}
    className={`bg-white dark:bg-[#1a2129] rounded-2xl p-5 shadow-sm border border-[#e2e8ec] dark:border-[#2a343d] transition-shadow duration-200 hover:shadow-md ${
      onClick ? 'cursor-pointer hover:border-[#3d7a75]/40' : ''
    }`}
  >
    <div className="flex items-center justify-between mb-3">
      <p className="text-sm font-medium text-slate-500 dark:text-slate-400">{label}</p>
      <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${bgClass}`}>
        <Icon size={18} className={colorClass} />
      </div>
    </div>
    {children || <p className="text-3xl font-bold text-slate-900 dark:text-slate-100">{value}</p>}
    {onClick && <p className="text-[10px] text-[#3d7a75] dark:text-[#5fae9e] font-medium mt-1.5">Tap to view →</p>}
  </motion.div>
);

export default function Dashboard() {
  const { session, user, signOut } = useAuth();
  const { stats: sharedStats, refreshing: statsRefreshing, setStatsData } = useAppStats();
  const navigate = useNavigate();
  const [stats,      setStats]      = useState(null);
  const [heatmap,    setHeatmap]    = useState({ data: {}, totalHabits: 0 });
  const [loading,    setLoading]    = useState(true);
  const [fetchError, setFetchError] = useState('');
  const [degradedSections, setDegradedSections] = useState([]);
  const [heatmapUnavailable, setHeatmapUnavailable] = useState(false);
  const [usingCachedOfflineData, setUsingCachedOfflineData] = useState(false);
  const [milestone,  setMilestone]  = useState(null);
  const [unlockedIds,   setUnlockedIds]   = useState([]);
  const [newlyUnlocked, setNewlyUnlocked] = useState([]);
  const [badgesLoaded,  setBadgesLoaded]  = useState(false);
  const [categoryStreaks, setCategoryStreaks] = useState({ dailyStreak: 0, weeklyStreak: 0, monthlyStreak: 0 });

  // Phase 3: full lists
  const [habitsList,  setHabitsList]  = useState([]);
  const [allHabitsList, setAllHabitsList] = useState([]);
  const [allTracking, setAllTracking] = useState([]);
  const allTrackingRef = useRef([]);
  useEffect(() => {
    allTrackingRef.current = allTracking;
  }, [allTracking]);
  const [goalsList,   setGoalsList]   = useState([]);
  const [milestonesList, setMilestonesList] = useState([]);
  const [listModal,   setListModal]   = useState(null);
  const [listModalTab, setListModalTab] = useState('all');
  
  // Phase 6 extensions: modals
  const [timerOpen, setTimerOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [streakOpen, setStreakOpen] = useState(false);
  const [toast, setToast] = useState(null);

  // Feature 3: Seasons & Paused habits state
  const [activeSeason, setActiveSeason] = useState(null);
  const [seasonsList, setSeasonsList] = useState([]);
  const [seasonManagerOpen, setSeasonManagerOpen] = useState(false);
  const [seasonReviewOpen, setSeasonReviewOpen] = useState(false);
  const [seasonReviewData, setSeasonReviewData] = useState(null);
  const [pausedHabitsOpen, setPausedHabitsOpen] = useState(false);
  const [prefilledSeasonData, setPrefilledSeasonData] = useState(null);

  const prevStreak = useRef(null);
  const { fireMilestone, firePerfectDay, fireSmall } = useConfetti();

  const displayName = user?.user_metadata?.full_name
    || user?.email?.split('@')[0] || 'User';

  const fetchAchievements = useCallback(async () => {
    if (!session) return [];
    try {
      const res = await fetch('/api/achievements', {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) return [];
      return (await res.json()).map(a => a.badge_id);
    } catch { return []; }
  }, [session]);

  const saveNewBadges = useCallback(async (ids) => {
    if (!session || !ids.length) return;
    try {
      await fetch('/api/achievements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ badge_ids: ids }),
      });
    } catch {}
  }, [session]);

  const fetchAll = useCallback(async (opts = false) => {
    if (!session) return;
    const force = opts === true || opts?.force === true;
    setFetchError('');
    try {
      const accessToken = session.access_token;
      const userId = user?.id || null;
      const authHeaders = { headers: { Authorization: `Bearer ${accessToken}` } };
      const trackingWindowEnd = formatLocalYMD(new Date());
      const trackingStartDt = new Date();
      trackingStartDt.setDate(trackingStartDt.getDate() - 400);
      const trackingWindowStart = formatLocalYMD(trackingStartDt);
      const [statsRes, heatmapRes, habitsRes, trackingRes, goalsRes, milestonesRes, seasonsRes, earned] = await Promise.all([
        fetchSharedJson('/api/dashboard', { accessToken, userId, force }),
        fetch('/api/heatmap', authHeaders),
        fetchAllPaginated('/api/habits?includeArchived=true', authHeaders),
        fetchAllPaginated(`/api/tracking?fromDate=${trackingWindowStart}&toDate=${trackingWindowEnd}`, authHeaders),
        fetchAllPaginated('/api/goals', authHeaders, fetch, 1000, { shared: true, accessToken, userId, force }),
        fetchSharedJson('/api/milestones', { accessToken, userId, force }),
        fetch('/api/seasons', authHeaders).catch(() => null),
        fetchAchievements(),
      ]);

      if (!statsRes.ok) {
        setFetchError(statsRes.errorData?.error || 'Failed to load dashboard data.');
        return;
      }

      const statsData = statsRes.data;
      const nextDegraded = [];

      let resolvedHeatmap = null;
      let nextHeatmapUnavailable = false;
      if (heatmapRes.ok) {
        resolvedHeatmap = await heatmapRes.json();
        setHeatmap(resolvedHeatmap);
        setHeatmapUnavailable(false);
        if (user?.id) saveCachedData(user.id, 'heatmap', resolvedHeatmap, '', { verified: true });
      } else {
        nextDegraded.push('heatmap');
        const cachedHm = user?.id ? await getCachedData(user.id, 'heatmap').catch(() => null) : null;
        if (cachedHm && cachedHm.data) {
          setHeatmap(cachedHm);
        } else {
          nextHeatmapUnavailable = true;
        }
        setHeatmapUnavailable(nextHeatmapUnavailable);
      }

      let allHabitsArr = [];
      let liveHabitsArr = [];
      let archivedHabitsArr = [];
      if (habitsRes.ok) {
        allHabitsArr = Array.isArray(habitsRes.data) ? habitsRes.data : [];
        liveHabitsArr = allHabitsArr.filter(h => !h.archived_at);
        archivedHabitsArr = allHabitsArr.filter(h => Boolean(h.archived_at));
        setAllHabitsList(allHabitsArr);
        setHabitsList(liveHabitsArr);
        if (user?.id) {
          saveCachedData(user.id, 'habits', liveHabitsArr, '', { verified: true });
          saveCachedData(user.id, 'archived_habits', archivedHabitsArr, '', { verified: true });
        }
      } else {
        nextDegraded.push('habits');
        const [cachedLive, cachedArch] = user?.id
          ? await Promise.all([
              getCachedData(user.id, 'habits').catch(() => null),
              getCachedData(user.id, 'archived_habits').catch(() => null),
            ])
          : [null, null];
        if (Array.isArray(cachedLive)) {
          liveHabitsArr = cachedLive.filter(h => !h.archived_at);
          archivedHabitsArr = Array.isArray(cachedArch) ? cachedArch : [];
          allHabitsArr = [...liveHabitsArr, ...archivedHabitsArr];
          setAllHabitsList(allHabitsArr);
          setHabitsList(liveHabitsArr);
        }
      }

      let trackingData = [];
      if (trackingRes.ok) {
        trackingData = Array.isArray(trackingRes.data) ? trackingRes.data : [];
        setAllTracking(trackingData);
        if (user?.id) saveCachedData(user.id, 'tracking', trackingData, '', { verified: true });
      } else {
        nextDegraded.push('check-in history');
        const cachedTrk = user?.id ? await getCachedData(user.id, 'tracking').catch(() => null) : null;
        if (Array.isArray(cachedTrk)) {
          trackingData = cachedTrk;
          setAllTracking(cachedTrk);
        }
      }

      if (goalsRes.ok) {
        const goalsData = Array.isArray(goalsRes.data) ? goalsRes.data : [];
        setGoalsList(goalsData);
        if (user?.id) saveCachedData(user.id, 'goals', goalsData, '', { verified: true });
      } else {
        nextDegraded.push('goals');
      }

      if (milestonesRes.ok) {
        const milestonesData = Array.isArray(milestonesRes.data) ? milestonesRes.data : [];
        setMilestonesList(milestonesData);
        if (user?.id) saveCachedData(user.id, 'milestones', milestonesData, '', { verified: true });
      } else {
        nextDegraded.push('milestones');
      }

      if (seasonsRes && seasonsRes.ok) {
        const seasonsData = await seasonsRes.json();
        setActiveSeason(seasonsData?.activeSeason || null);
        setSeasonsList(seasonsData?.seasons || []);
        if (user?.id && seasonsData) saveCachedData(user.id, 'seasons', seasonsData, '', { verified: true });
      } else if (seasonsRes !== null) {
        nextDegraded.push('seasons');
      }

      setStats(statsData);
      if (statsData) setStatsData(statsData);
      if (user?.id && statsData) {
        saveCachedData(user.id, 'dashboard', statsData, '', { verified: true });
      }
      setDegradedSections(nextDegraded);
      setUsingCachedOfflineData(false);

      // Phase 5: Daily/Weekly/Monthly mastery streaks, computed from the same
      // data already fetched above — no extra network calls needed.
      const streaks = calculateCategoryStreaks(
        allHabitsArr,
        Array.isArray(trackingData) ? trackingData : []
      );
      setCategoryStreaks(streaks);

      const newBadges = checkNewBadges({ ...statsData, ...streaks }, earned);
      const allUnlocked = [...earned, ...newBadges];
      setUnlockedIds(allUnlocked);
      if (newBadges.length > 0) {
        setNewlyUnlocked(newBadges);
        await saveNewBadges(newBadges);
      }
      setBadgesLoaded(true);

      const streak = statsData.currentStreak ?? 0;
      prevStreak.current = streak;
    } catch (err) {
      console.warn('[Dashboard] Network fetch failed, falling back to cached offline data:', err);
      if (user?.id) {
        try {
          const [cachedStats, cachedHeatmap, cachedHabits, cachedArchivedHabits, cachedTracking, cachedGoals, cachedMilestones, cachedSeasons] = await Promise.all([
            getCachedData(user.id, 'dashboard'),
            getCachedData(user.id, 'heatmap'),
            getCachedData(user.id, 'habits'),
            getCachedData(user.id, 'archived_habits'),
            getCachedData(user.id, 'tracking'),
            getCachedData(user.id, 'goals'),
            getCachedData(user.id, 'milestones'),
            getCachedData(user.id, 'seasons'),
          ]);

          if (cachedStats || cachedHabits) {
            const liveCached = Array.isArray(cachedHabits) ? cachedHabits.filter(h => !h.archived_at) : [];
            const archCached = Array.isArray(cachedArchivedHabits) ? cachedArchivedHabits : [];
            setStats(cachedStats || null);
            if (cachedHeatmap?.data) {
              setHeatmap(cachedHeatmap);
              setHeatmapUnavailable(false);
            } else {
              setHeatmap({ data: {}, totalHabits: 0 });
              setHeatmapUnavailable(true);
            }
            setAllHabitsList([...liveCached, ...archCached]);
            setHabitsList(liveCached);
            setAllTracking(Array.isArray(cachedTracking) ? cachedTracking : []);
            setGoalsList(Array.isArray(cachedGoals) ? cachedGoals : []);
            setMilestonesList(Array.isArray(cachedMilestones) ? cachedMilestones : []);
            setActiveSeason(cachedSeasons?.activeSeason || null);
            setSeasonsList(cachedSeasons?.seasons || []);
            setUsingCachedOfflineData(true);
            setDegradedSections([]);
            setFetchError('');
            return;
          }
        } catch (cacheErr) {
          console.warn('[Dashboard] Error reading offline cache:', cacheErr);
        }
      }
      setFetchError('Offline — viewing cached information.');
    } finally {
      setLoading(false);
    }
  }, [session, user?.id, fetchAchievements, saveNewBadges, setStatsData]);

  useEffect(() => {
    if (sharedStats) {
      setStats(sharedStats);
    }
  }, [sharedStats]);

  useEffect(() => {
    if (session) fetchAll();
  }, [session, fetchAll]);

  useRefreshOnConnectivity(fetchAll, { enabled: Boolean(session), ignoreSource: 'dashboard', delayMs: 250 });

  const lastCelebrationRef = useRef(0);

  const toggleHabit = async (habit) => {
    if (!session?.access_token) return;

    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const isDone = todayCompletedIds.has(habit.id);
    const newStatus = !isDone;
    if (newStatus && !matchesHabitScheduleOnDate(habit, today)) {
      setToast({
        message: `Not due today (${formatHabitScheduleLabel(habit, today)}).`,
        type: 'error',
      });
      return;
    }

    // Snapshot previous state for rollback
    const prevTracking = [...allTracking];
    const prevStats = stats ? { ...stats } : null;

    // Optimistic local state update (0ms latency)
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
    const existing = allTracking.find(t => t.habit_id === habit.id && t.completion_date === today);
    let nextTracking;
    if (existing) {
      nextTracking = allTracking.map(t =>
        t.habit_id === habit.id && t.completion_date === today
          ? { ...t, status: newStatus, quantity_completed: newStatus ? (habit.target_quantity || 1) : 0 }
          : t
      );
    } else {
      nextTracking = [
        ...allTracking,
        {
          habit_id: habit.id,
          completion_date: today,
          status: newStatus,
          quantity_completed: newStatus ? (habit.target_quantity || 1) : 0,
        },
      ];
    }
    setAllTracking(nextTracking);

    // Optimistic stats update
    if (stats) {
      const delta = newStatus ? 1 : -1;
      const nextCompleted = Math.max(0, (stats.completedToday || 0) + delta);
      const total = possibleTodayCount || stats.totalHabits || activeHabitsList.length || 1;
      const nextCurrentStreak = computeOptimisticStreak(allTracking, nextTracking, stats, today);
      const nextStats = {
        ...stats,
        completedToday: nextCompleted,
        currentStreak: nextCurrentStreak,
        longestStreak: computeOptimisticLongestStreak(allTracking, nextTracking, stats, today, nextCurrentStreak),
        completionPercentage: calculateCappedPercent(nextCompleted, total),
      };
      setStats(nextStats);
      setStatsData(nextStats);
    }

    if (newStatus) {
      const now = Date.now();
      if (now - lastCelebrationRef.current > 1500) {
        lastCelebrationRef.current = now;
        const currentDoneCount = todayCompletedIds.size;
        const totalHabitsCount = possibleTodayCount || stats?.totalHabits || activeHabitsList.length;
        if (totalHabitsCount > 0 && currentDoneCount + 1 >= totalHabitsCount) {
          firePerfectDay();
        } else {
          fireSmall();
        }
      }
    }
    
    const body = {
      habit_id: habit.id,
      completion_date: today,
      status: newStatus,
    };
    
    if (habit.tracking_type === 'quantity') {
      const targetQty = habit.target_quantity || 1;
      const targetVal = newStatus ? targetQty : 0;
      body.action = 'set';
      body.amount = targetVal;
      body.quantity_completed = targetVal;
    }
    
    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify(body),
      });
      
      if (res.ok) {
        const saved = await res.json().catch(() => null);
        if (saved && saved.habit_id) {
          setAllTracking(prev => {
            const has = prev.some(t => t.habit_id === saved.habit_id && t.completion_date === saved.completion_date);
            const updated = has
              ? prev.map(t => (t.habit_id === saved.habit_id && t.completion_date === saved.completion_date ? { ...t, ...saved } : t))
              : [...prev, saved];
            if (user?.id) saveCachedData(user.id, 'tracking', updated);
            return updated;
          });
        }
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
        if (saved?.status === true) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: saved.habit_id, date: saved.completion_date }
          }));
        } else if (saved?.status === false) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: saved.habit_id, date: saved.completion_date }
          }));
        }
      } else {
        // Rollback only on hard server error
        setAllTracking(prevTracking);
        setStats(prevStats);
        setToast({ message: 'Server rejected update. Reverting change.', type: 'error' });
      }
    } catch {
      if (!isNative) {
        setAllTracking(prevTracking);
        setStats(prevStats);
        setToast({
          message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
          type: 'error',
        });
        return;
      }

      let queuedId = null;
      if (user?.id) {
        queuedId = await enqueueOfflineAction(user.id, 'TRACK_HABIT', body);
        if (queuedId) {
          await saveCachedData(user.id, 'tracking', nextTracking);
        }
      }

      if (queuedId) {
        setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        if (newStatus) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: { targetType: 'habit', entityId: habit.id, date: today }
          }));
        } else {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'habit', entityId: habit.id, date: today }
          }));
        }
      } else {
        setAllTracking(prevTracking);
        setStats(prevStats);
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
    const currentTracking = allTrackingRef.current || [];
    const existing = currentTracking.find(t => t.habit_id === habit.id && t.completion_date === today);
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
    const updatedRecord = {
      habit_id: habit.id,
      completion_date: today,
      status: true,
      quantity_completed: newQty,
    };

    const nextTracking = patchSingleTrackingRow(currentTracking, habit.id, today, updatedRecord, { matchDate: true });
    setAllTracking((prev) => patchSingleTrackingRow(prev, habit.id, today, updatedRecord, { matchDate: true }));

    setStats((prevStats) => {
      if (!prevStats) return prevStats;
      const nextCompleted = Math.min(possibleTodayCount || prevStats.totalHabits || activeHabitsList.length, (prevStats.completedToday || 0) + 1);
      const total = possibleTodayCount || prevStats.totalHabits || activeHabitsList.length || 1;
      const nextCurrentStreak = computeOptimisticStreak(currentTracking, nextTracking, prevStats, today);
      return {
        ...prevStats,
        completedToday: nextCompleted,
        currentStreak: nextCurrentStreak,
        longestStreak: computeOptimisticLongestStreak(currentTracking, nextTracking, prevStats, today, nextCurrentStreak),
        completionPercentage: calculateCappedPercent(nextCompleted, total),
      };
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
          : updatedRecord;

        setAllTracking((prev) => {
          const updated = patchSingleTrackingRow(prev, habit.id, today, appliedRecord, { matchDate: true });
          if (user?.id) saveCachedData(user.id, 'tracking', updated);
          return updated;
        });

        fireSmall();
        const snapshot = createTimerCompletionSnapshot(habit, previousState, appliedRecord, today);
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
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
        setAllTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState, { matchDate: true }));
        setStats((prevStats) => {
          if (!prevStats) return prevStats;
          const rolledCompleted = Math.max(0, (prevStats.completedToday || 0) - 1);
          const total = possibleTodayCount || prevStats.totalHabits || activeHabitsList.length || 1;
          return { ...prevStats, completedToday: rolledCompleted, completionPercentage: calculateCappedPercent(rolledCompleted, total) };
        });
        const errJson = await res.json().catch(() => ({}));
        const errMsg = errJson.error || 'Failed to auto-complete habit from timer.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }
    } catch {
      if (!isNative) {
        setAllTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState, { matchDate: true }));
        setStats((prevStats) => {
          if (!prevStats) return prevStats;
          const rolledCompleted = Math.max(0, (prevStats.completedToday || 0) - 1);
          const total = possibleTodayCount || prevStats.totalHabits || activeHabitsList.length || 1;
          return { ...prevStats, completedToday: rolledCompleted, completionPercentage: calculateCappedPercent(rolledCompleted, total) };
        });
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
          await saveCachedData(user.id, 'tracking', nextTracking);
        }
      }

      if (queuedId) {
        fireSmall();
        const snapshot = {
          ...createTimerCompletionSnapshot(habit, previousState, updatedRecord, today),
          offline: true,
        };
        setToast({ message: 'Saved offline. Progress will sync when reconnected.', type: 'info' });
        return { ok: true, offline: true, snapshot };
      } else {
        setAllTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, today, previousState, { matchDate: true }));
        setStats((prevStats) => {
          if (!prevStats) return prevStats;
          const rolledCompleted = Math.max(0, (prevStats.completedToday || 0) - 1);
          const total = possibleTodayCount || prevStats.totalHabits || activeHabitsList.length || 1;
          return { ...prevStats, completedToday: rolledCompleted, completionPercentage: calculateCappedPercent(rolledCompleted, total) };
        });
        const errMsg = 'Could not save offline changes.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }
    }
  };

  // Retire obsolete timer Undo toast on Dashboard if tracking moved past the snapshot
  useEffect(() => {
    const snap = toast?.timerSnapshot;
    if (!snap) return;
    const habit = habitsList.find((h) => h.id === snap.habitId);
    if (!habit) {
      setToast(null);
      return;
    }
    const targetDate = snap.applied?.completion_date || formatLocalYMD();
    const currentRecord = allTracking.find(
      (t) => t.habit_id === habit.id && t.completion_date === targetDate
    ) || null;
    if (isTimerUndoStale(habit, currentRecord, snap)) {
      setToast(null);
    }
  }, [toast, habitsList, allTracking]);

  const handleUndoHabit = async (habit, snapshotOrPrev = null, options = {}) => {
    const fromModal = Boolean(options?.fromModal);
    const currentList = allTrackingRef.current || [];
    const undoBody = buildTimerUndoRequest(habit, snapshotOrPrev, today);
    const targetDate = undoBody.completion_date || today;
    const currentRecord = currentList.find((t) => t.habit_id === habit.id && t.completion_date === targetDate) || null;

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

    const restoreStatus = Boolean(undoBody.status);
    const restoreQty = habit.tracking_type === 'quantity' ? (Number(undoBody.quantity_completed) || 0) : 0;
    const preUndoRow = currentRecord ? { ...currentRecord } : null;

    const nextTrackingOptimistic = patchSingleTrackingRow(
      currentList,
      habit.id,
      targetDate,
      { status: restoreStatus, quantity_completed: restoreQty },
      { matchDate: true }
    );
    setAllTracking((prev) =>
      patchSingleTrackingRow(prev, habit.id, targetDate, { status: restoreStatus, quantity_completed: restoreQty }, { matchDate: true })
    );

    const statusWasCompletedDelta = preUndoRow?.status === true && !restoreStatus ? -1 : 0;
    if (statusWasCompletedDelta !== 0) {
      setStats((prevStats) => {
        if (!prevStats) return prevStats;
        const nextCompleted = Math.max(0, (prevStats.completedToday || 0) + statusWasCompletedDelta);
        const total = prevStats.totalHabits || habitsList.length || 1;
        const nextCurrentStreak = computeOptimisticStreak(currentList, nextTrackingOptimistic, prevStats, today);
        return {
          ...prevStats,
          completedToday: nextCompleted,
          currentStreak: nextCurrentStreak,
          longestStreak: computeOptimisticLongestStreak(currentList, nextTrackingOptimistic, prevStats, today, nextCurrentStreak),
          completionPercentage: calculateCappedPercent(nextCompleted, total),
        };
      });
    }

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
          setAllTracking((prev) => {
            const nextList = serverRow
              ? patchSingleTrackingRow(prev, habit.id, targetDate, serverRow, { matchDate: true })
              : rollbackSingleTrackingRow(prev, habit.id, targetDate, null, { matchDate: true });
            if (user?.id) saveCachedData(user.id, 'tracking', nextList);
            return nextList;
          });
          if (serverRow && Boolean(serverRow.status) !== restoreStatus) {
            window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
          }
          const conflictMsg = errJson.error || 'Check-in changed elsewhere; showing saved value.';
          if (fromModal) {
            setToast((prev) => (prev?.timerSnapshot ? null : prev));
          } else {
            setToast({ message: conflictMsg, type: 'info' });
          }
          return { ok: false, conflict: true, currentRecord: serverRow, error: conflictMsg };
        }
        setAllTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, targetDate, preUndoRow, { matchDate: true }));
        if (statusWasCompletedDelta !== 0) {
          setStats((prevStats) => {
            if (!prevStats) return prevStats;
            const restoredCompleted = Math.min(prevStats.totalHabits || habitsList.length || 1, (prevStats.completedToday || 0) - statusWasCompletedDelta);
            const total = prevStats.totalHabits || habitsList.length || 1;
            return { ...prevStats, completedToday: restoredCompleted, completionPercentage: calculateCappedPercent(restoredCompleted, total) };
          });
        }
        const errMsg = errJson.error || 'Could not undo timer completion.';
        setToast({ message: errMsg, type: 'error' });
        return { ok: false, error: errMsg };
      }

      const saved = await res.json().catch(() => null);
      setAllTracking((prev) => {
        const patch = (saved && saved.habit_id)
          ? saved
          : { status: restoreStatus, quantity_completed: restoreQty };
        const nextList = patchSingleTrackingRow(prev, habit.id, targetDate, patch, { matchDate: true });
        if (user?.id) saveCachedData(user.id, 'tracking', nextList);
        return nextList;
      });
      window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
      if (!restoreStatus) {
        window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
          detail: { targetType: 'habit', entityId: habit.id, date: targetDate },
        }));
      }
      setToast({ message: `Reverted "${habit.habit_name}".`, type: 'info' });
      return { ok: true, saved };
    } catch (err) {
      setAllTracking((prev) => rollbackSingleTrackingRow(prev, habit.id, targetDate, preUndoRow, { matchDate: true }));
      if (statusWasCompletedDelta !== 0) {
        setStats((prevStats) => {
          if (!prevStats) return prevStats;
          const restoredCompleted = Math.min(prevStats.totalHabits || habitsList.length || 1, (prevStats.completedToday || 0) - statusWasCompletedDelta);
          const total = prevStats.totalHabits || habitsList.length || 1;
          return { ...prevStats, completedToday: restoredCompleted, completionPercentage: calculateCappedPercent(restoredCompleted, total) };
        });
      }
      console.warn('[Dashboard] Undo error:', err);
      setToast({ message: 'Failed to undo timer completion. Restored current state.', type: 'error' });
      return { ok: false, error: err?.message || 'Network error' };
    }
  };

  const handleResumeHabit = async (habit) => {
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
          status: 'active',
        }),
      });
      if (res.ok) {
        setHabitsList(prev => prev.map(h => h.id === habit.id ? { ...h, status: 'active' } : h));
        setToast({ message: `Resumed "${habit.habit_name}".`, type: 'success' });
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to resume habit.', type: 'error' });
      }
    } catch {
      setToast({ message: 'Failed to resume habit.', type: 'error' });
    }
  };

  const handleResumeAllPaused = async () => {
    if (!pausedHabitsList.length || !session) return;
    try {
      await Promise.all(
        pausedHabitsList.map(h =>
          fetch('/api/seasons', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${session.access_token}`,
            },
            body: JSON.stringify({
              action: 'toggle_habit',
              habit_id: h.id,
              status: 'active',
            }),
          })
        )
      );
      setHabitsList(prev => prev.map(h => ({ ...h, status: 'active' })));
      setToast({ message: `Resumed all ${pausedHabitsList.length} habits into daily routine!`, type: 'success' });
      window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'dashboard' } }));
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    } catch {
      setToast({ message: 'Failed to resume habits.', type: 'error' });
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

  const handleStartNextSeason = (endedSeason, habitStats = []) => {
    const tom = new Date();
    tom.setDate(tom.getDate() + 1);
    const startStr = formatLocalYMD(tom);
    const duration = endedSeason?.totalDurationDays || 60;
    const endStr = computeSeasonEndDate(startStr, duration);

    const carriedIds = habitStats.map(h => h.id);

    setPrefilledSeasonData({
      name: `Next Chapter (${new Date().toLocaleString('en-US', { month: 'short' })} Sprint)`,
      description: `Follow-up season to ${endedSeason?.name || 'previous term'}.`,
      start_date: startStr,
      end_date: endStr,
      active_habit_ids: carriedIds,
    });
    setSeasonReviewOpen(false);
    setSeasonManagerOpen(true);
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
        fetchAll();
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete season.', type: 'error' });
      }
    } catch (err) {
      console.warn('Failed to delete season from review:', err);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6" role="status" aria-busy="true" aria-label="Loading dashboard">
        <span className="sr-only">Loading dashboard...</span>

        {/* Hero Banner Skeleton */}
        <div className="rounded-3xl bg-gradient-to-r from-[#0b131a] via-[#0e1924] to-[#12222d] border border-white/[0.06] p-4 sm:p-8 shadow-2xl space-y-6 animate-pulse">
          <div className="space-y-3 max-w-xl">
            <div className="h-6 w-40 rounded-full bg-white/[0.06]" />
            <div className="h-9 sm:h-10 w-64 sm:w-80 rounded-xl bg-white/[0.08]" />
            <div className="h-4 w-56 rounded-lg bg-white/[0.05]" />
            <div className="flex flex-wrap gap-2.5 pt-2">
              <div className="h-10 w-36 rounded-2xl bg-teal-500/20" />
              <div className="h-10 w-28 rounded-2xl bg-white/[0.06]" />
              <div className="h-10 w-32 rounded-2xl bg-white/[0.06]" />
            </div>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 sm:gap-4 pt-5 sm:pt-6 border-t border-white/[0.06]">
            {[0, 1, 2, 3].map((idx) => (
              <div key={idx} className="flex items-center gap-3 p-3 rounded-2xl bg-black/35 border border-white/[0.05] h-[68px] sm:h-[74px]">
                <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-white/[0.07] flex-shrink-0" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 w-16 rounded bg-white/[0.08]" />
                  <div className="h-3 w-20 rounded bg-white/[0.05]" />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Two-Column Content Grid Skeleton matching loaded viewport height */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
          <div className="flex flex-col gap-6">
            <div className="habiz-panel p-4 sm:p-7 rounded-3xl min-h-[260px] animate-pulse space-y-4">
              <div className="h-6 w-40 rounded-lg bg-white/[0.08]" />
              <div className="flex items-center gap-5 py-2">
                <div className="w-22 h-22 rounded-full bg-white/[0.06]" />
                <div className="flex-1 space-y-2.5">
                  <div className="h-4 w-36 rounded bg-white/[0.06]" />
                  <div className="h-4 w-28 rounded bg-white/[0.05]" />
                </div>
              </div>
              <div className="h-10 rounded-xl bg-white/[0.03]" />
            </div>
            <div className="habiz-panel p-4 sm:p-6 rounded-3xl min-h-[210px] animate-pulse space-y-4">
              <div className="h-6 w-36 rounded-lg bg-white/[0.08]" />
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="h-24 rounded-2xl bg-white/[0.04]" />
                <div className="h-24 rounded-2xl bg-white/[0.04]" />
                <div className="h-24 rounded-2xl bg-white/[0.04]" />
              </div>
            </div>
            <div className="habiz-panel p-4 sm:p-6 rounded-3xl min-h-[260px] animate-pulse" />
            <div className="habiz-panel p-4 sm:p-6 rounded-3xl min-h-[260px] flex-1 animate-pulse" />
          </div>

          <div className="flex flex-col gap-6">
            <div className="habiz-panel p-5 sm:p-6 rounded-3xl min-h-[220px] animate-pulse space-y-4">
              <div className="h-5 w-36 rounded-lg bg-white/[0.08]" />
              <div className="h-16 rounded-xl bg-white/[0.04]" />
              <div className="h-9 rounded-xl bg-white/[0.03]" />
            </div>
            <div className="habiz-panel p-4 sm:p-7 rounded-3xl min-h-[260px] animate-pulse space-y-4">
              <div className="h-6 w-36 rounded-lg bg-white/[0.08]" />
              <div className="flex items-center gap-5 py-2">
                <div className="w-22 h-22 rounded-full bg-white/[0.06]" />
                <div className="flex-1 space-y-2.5">
                  <div className="h-4 w-32 rounded bg-white/[0.06]" />
                  <div className="h-4 w-40 rounded bg-white/[0.05]" />
                </div>
              </div>
            </div>
            <div className="habiz-panel p-6 sm:p-7 rounded-3xl min-h-[280px] animate-pulse" />
            <div className="habiz-panel p-5 sm:p-8 rounded-3xl min-h-[280px] flex-1 animate-pulse" />
          </div>
        </div>

        {/* Yearly Heatmap Skeleton */}
        <div className="habiz-panel p-4 sm:p-7 rounded-3xl min-h-[230px] animate-pulse" />
      </div>
    );
  }

  if (fetchError) {
    return (
      <div className="space-y-6 pt-6">
        <h1 className="text-2xl font-extrabold text-white tracking-tight">Dashboard</h1>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-5 bg-rose-950/30 border border-rose-900/50 rounded-2xl">
          <div className="flex items-center gap-3">
            <AlertCircle size={22} className="text-rose-400 flex-shrink-0" />
            <div>
              <p className="font-semibold text-rose-200 text-sm">Unable to load dashboard data</p>
              <p className="text-xs text-rose-400/90 mt-0.5">{fetchError}</p>
            </div>
          </div>
          <div className="flex items-center gap-2.5 flex-shrink-0">
            <button
              onClick={() => { setLoading(true); fetchAll(); }}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-white/[0.06] hover:bg-white/[0.1] border border-white/[0.08] text-slate-200 text-xs font-semibold rounded-xl transition-colors cursor-pointer"
            >
              <RefreshCw size={13} /> Retry
            </button>
            <button
              onClick={(e) => signOut?.(e.currentTarget)}
              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold rounded-xl transition-colors shadow-sm cursor-pointer"
            >
              Sign Out & Login
            </button>
          </div>
        </div>
      </div>
    );
  }

  const today = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();

  // Phase 3 & Feature 3: Active vs Paused habits
  const activeSeasonHabitIds = activeSeason?.activeHabitIds || activeSeason?.active_habit_ids || null;
  const activeSeasonSet = (activeSeasonHabitIds && activeSeasonHabitIds.length > 0)
    ? new Set(activeSeasonHabitIds)
    : null;

  const todayStatsSummary = computeDayHabitStats(
    allHabitsList.length > 0 ? allHabitsList : habitsList,
    allTracking,
    today,
    { activeSeasonHabitIds: activeSeasonSet, todayYMD: today }
  );

  const xp = calculateXP(stats);
  const isPerfectDay = (allHabitsList.length > 0 || habitsList.length > 0)
    ? todayStatsSummary.isPerfectDay
    : (stats?.totalHabits > 0 && stats.completedToday >= stats.totalHabits);
  const chartData = (stats?.weeklyData || []).map(d => {
    let name = 'Day';
    try {
      if (d?.date) {
        name = new Date(d.date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short' });
      }
    } catch {}
    return {
      name,
      completed: Number(d?.completed) || 0,
    };
  });
  const goalProgress = stats?.goalProgress ?? 0;
  const circ = 2 * Math.PI * 52;
  const dash = (goalProgress / 100) * circ;

  // Season Chapter progress computation (matching Goal Progress gauge & Starts in N days)
  const seasonState = activeSeason ? computeSeasonDayState(activeSeason, formatLocalYMD()) : null;
  const seasonProgress = seasonState?.progressPct ?? 0;
  const seasonCirc = 2 * Math.PI * 52;
  const seasonDash = (seasonProgress / 100) * seasonCirc;

  const getSeasonDaysLeft = () => {
    if (!activeSeason?.end_date) return null;
    const end = new Date(activeSeason.end_date + 'T00:00:00').getTime();
    const now = new Date(formatLocalYMD() + 'T00:00:00').getTime();
    return Math.max(0, Math.round((end - now) / (1000 * 60 * 60 * 24)));
  };
  const seasonDaysLeft = getSeasonDaysLeft();

  const activeHabitsList = habitsList.filter(h => {
    if (h.status === 'paused') return false;
    if (activeSeasonSet) return activeSeasonSet.has(h.id);
    return true;
  });

  const pausedHabitsList = habitsList.filter(h => {
    if (h.status === 'paused') return true;
    if (activeSeasonSet) return !activeSeasonSet.has(h.id);
    return false;
  });

  const weeklySourceHabits = allHabitsList.length > 0 ? allHabitsList : habitsList;
  const weeklySummary = weeklySourceHabits.length > 0
    ? computeWeeklyCompletionSummary(weeklySourceHabits, allTracking, today)
    : {
        rate: stats?.weeklyCompletionRate ?? 0,
        done: stats?.weeklyCompleted ?? 0,
        possible: stats?.weeklyPossible ?? 0,
        delta: stats?.weeklyDelta ?? null,
      };
  const weeklyCompletionRate = weeklySummary.rate;
  const todayCompletedIds = new Set(
    allTracking.filter(t => t.completion_date === today && t.status === true).map(t => t.habit_id)
  );
  const todayEligibleHabits = todayStatsSummary.eligibleHabits;
  const completedHabitsToday = todayEligibleHabits.filter(h => todayStatsSummary.completedHabitIds.has(h.id));
  const pendingHabitsToday   = todayEligibleHabits.filter(h => !todayStatsSummary.completedHabitIds.has(h.id));
  const doneTodayCount       = todayStatsSummary.completed;
  const possibleTodayCount   = todayStatsSummary.possible;
  const todayCounter         = formatTodayCounts(doneTodayCount, possibleTodayCount);

  // Phase 4: group milestones by goal so each row in the goal list can show
  // its own roadmap progress (e.g. "2/4 milestones").
  const milestonesByGoal = {};
  for (const m of milestonesList) {
    if (!milestonesByGoal[m.goal_id]) milestonesByGoal[m.goal_id] = [];
    milestonesByGoal[m.goal_id].push(m);
  }

  // Habit strength index calculation
  const overallStrength = calculateOverallHabitStrength(activeHabitsList.length > 0 ? activeHabitsList : habitsList, allTracking);
  const strengthBadge = getStrengthBadge(overallStrength);


  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  // Consistency Streak Metrics (Strictly preserving existing calculation logic)
  const currentStreak = Number(stats?.currentStreak) || 0;
  const longestStreak = Math.max(Number(stats?.longestStreak) || 0, currentStreak);

  // Total unique consistency days where at least 1 habit was completed
  const totalConsistencyDays = (() => {
    if (stats?.totalConsistencyDays !== undefined && stats?.totalConsistencyDays !== null) {
      return Number(stats.totalConsistencyDays);
    }
    const uniqueDates = new Set();
    for (const t of allTracking) {
      if (t.status === true && t.completion_date) {
        uniqueDates.add(t.completion_date);
      }
    }
    if ((stats?.completedToday || 0) > 0 && today) {
      uniqueDates.add(today);
    }
    return uniqueDates.size;
  })();

  const getStreakMessage = (streak) => {
    if (streak === 0) return 'Complete at least one habit today to ignite your streak.';
    if (streak === 1) return 'Great start! Complete a habit tomorrow to extend your streak.';
    if (streak < 5) return 'Momentum is building. Every consecutive day strengthens your habits.';
    if (streak < 14) return 'Strong consistency! Your daily habits are becoming second nature.';
    if (streak < 30) return 'Unstoppable discipline. An unbroken chain of dedicated days.';
    return 'Master level continuity. A truly remarkable consistency streak.';
  };

  return (
    <div className="space-y-6 page-enter">
      {milestone && <MilestoneToast streak={milestone} onClose={() => setMilestone(null)} />}

      {(usingCachedOfflineData || degradedSections.length > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
          <span>
            {usingCachedOfflineData
              ? 'Offline mode — showing saved device snapshot.'
              : `Some dashboard sections could not refresh (${degradedSections.join(', ')}).`}
          </span>
          <button
            type="button"
            onClick={() => fetchAll({ force: true })}
            className="inline-flex items-center gap-1.5 font-bold text-amber-300 underline cursor-pointer"
          >
            <RefreshCw size={12} /> Retry
          </button>
        </div>
      )}

      {/* ── 1. Editorial Atmospheric Hero Banner matching reference image ── */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-[#0b131a] via-[#0e1924] to-[#12222d] border border-white/[0.06] p-4 sm:p-8 shadow-2xl">
        {/* Scenic mountain twilight landscape illustration on right */}
        <div
          className="absolute right-0 top-0 bottom-0 w-full sm:w-3/5 opacity-40 sm:opacity-60 pointer-events-none bg-cover bg-right mix-blend-screen"
          style={{
            backgroundImage: 'url(/assets/hero-landscape.jpg)',
            maskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.6) 40%, black 100%)',
            WebkitMaskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.6) 40%, black 100%)',
          }}
        />

        <div className="relative z-10 max-w-xl">
          {/* Top Tag & Quick Status */}
          <div className="flex items-center justify-between gap-3 mb-3">
            <span className="text-[11px] font-semibold tracking-wider text-teal-300 uppercase bg-teal-950/70 border border-teal-500/20 px-3 py-1 rounded-full backdrop-blur-md">
              Better than yesterday
            </span>
            {isPerfectDay && (
              <span className="text-xs font-bold text-amber-300 bg-amber-950/70 border border-amber-500/30 px-3 py-1 rounded-full animate-pulse">
                🎉 Perfect Day!
              </span>
            )}
          </div>

          <h1 className="text-2xl sm:text-3xl md:text-4xl font-extrabold text-white tracking-tight leading-tight">
            {greeting}, {displayName} 🌱
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-2 font-normal leading-relaxed">
            Small steps today, a stronger you tomorrow.
          </p>

          {/* Quick Action Buttons */}
          <div className="flex items-center gap-2.5 mt-5 flex-wrap">
            <button
              onClick={() => setTimerOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 border border-white/[0.08] rounded-xl text-xs font-semibold transition-all cursor-pointer"
            >
              <Timer size={14} className="text-teal-400" /> Focus Timer
            </button>
            <button
              onClick={() => setAiOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 border border-white/[0.08] rounded-xl text-xs font-semibold transition-all cursor-pointer"
            >
              <Sparkles size={14} className="text-teal-400" /> AI Coach
            </button>
            <button
              onClick={() => setStreakOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 border border-white/[0.08] rounded-xl text-xs font-semibold transition-all cursor-pointer"
            >
              <Share2 size={14} className="text-amber-400" /> Share Streak
            </button>
          </div>
        </div>

        {/* Hero Integrated Quick Metrics Bar */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5 sm:gap-4 mt-6 sm:mt-8 pt-5 sm:pt-6 border-t border-white/[0.06] relative z-10">
          {/* 1. Today's Habits Completion Ring */}
          <motion.div
            whileHover={{ y: -2 }}
            transition={{ duration: 0.15 }}
            onClick={() => { setListModalTab('all'); setListModal(true); }}
            className="flex items-center gap-2.5 sm:gap-3.5 p-2.5 sm:p-3 rounded-2xl bg-black/35 border border-white/[0.05] cursor-pointer hover:border-teal-500/40 transition-colors group min-w-0"
          >
            <div className="relative w-10 h-10 sm:w-12 sm:h-12 flex-shrink-0 flex items-center justify-center">
              <svg className="w-full h-full -rotate-90" viewBox="0 0 44 44">
                <circle cx="22" cy="22" r="18" stroke="rgba(255,255,255,0.08)" strokeWidth="4" fill="none" />
                <circle
                  cx="22"
                  cy="22"
                  r="18"
                  stroke="#1bb59c"
                  strokeWidth="4"
                  fill="none"
                  strokeDasharray={`${Math.round((todayCounter.percent / 100) * 113) || 0} 113`}
                  strokeLinecap="round"
                />
              </svg>
              <span className="absolute text-[10px] sm:text-[11px] font-bold text-white">
                {todayCounter.completed}/{todayCounter.possible}
              </span>
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] sm:text-xs font-bold text-white group-hover:text-teal-300 transition-colors leading-tight">Today's Habits</div>
              <div className="text-[10px] text-slate-400 font-medium leading-tight mt-0.5">Completed</div>
            </div>
          </motion.div>

          {/* 2. Current Streak */}
          <motion.div
            whileHover={{ y: -2 }}
            transition={{ duration: 0.15 }}
            onClick={() => setStreakOpen(true)}
            className="flex items-center gap-2 sm:gap-3.5 p-2.5 sm:p-3 rounded-2xl bg-black/35 border border-white/[0.05] cursor-pointer hover:border-amber-500/40 transition-colors group min-w-0"
          >
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-amber-500/15 border border-amber-500/25 flex items-center justify-center text-lg sm:text-xl flex-shrink-0">
              🔥
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-white flex flex-wrap items-center gap-1 group-hover:text-amber-300 transition-colors leading-tight">
                <span>{stats?.currentStreak || 0}</span>
                <span className="text-[10px] text-amber-300 font-semibold">Day Streak</span>
                {statsRefreshing && stats && (
                  <Loader2 size={11} className="animate-spin text-amber-300/80" aria-label="Updating streak" />
                )}
              </div>
              <div className="text-[10px] text-teal-300/90 font-medium leading-tight mt-0.5">
                Best: {longestStreak} {longestStreak === 1 ? 'day' : 'days'}
              </div>
            </div>
          </motion.div>

          {/* 3. XP Points */}
          <motion.div
            whileHover={{ y: -2 }}
            transition={{ duration: 0.15 }}
            className="flex items-center gap-2 sm:gap-3.5 p-2.5 sm:p-3 rounded-2xl bg-black/35 border border-white/[0.05] cursor-default min-w-0"
          >
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-teal-500/15 border border-teal-500/25 flex items-center justify-center text-teal-400 flex-shrink-0">
              <Star size={18} className="fill-teal-400/40" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-white leading-tight flex items-center gap-1.5">
                <span>{xp}</span>
                {statsRefreshing && stats && (
                  <Loader2 size={11} className="animate-spin text-teal-400/80" aria-label="Updating XP" />
                )}
              </div>
              <div className="text-[10px] text-slate-400 font-medium leading-tight mt-0.5">XP • Growing</div>
            </div>
          </motion.div>

          {/* 4. Habit Strength */}
          <motion.div
            whileHover={{ y: -2 }}
            transition={{ duration: 0.15 }}
            className="flex items-center gap-2 sm:gap-3.5 p-2.5 sm:p-3 rounded-2xl bg-black/35 border border-white/[0.05] cursor-default min-w-0"
          >
            <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-xl bg-sky-500/15 border border-sky-500/25 flex items-center justify-center text-sky-400 flex-shrink-0">
              <Zap size={18} className="fill-sky-400/40" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm font-bold text-white leading-tight">{overallStrength}<span className="text-[10px] text-slate-400 font-medium">/100</span></div>
              <div className="text-[10px] text-slate-400 font-medium leading-tight mt-0.5">Strength • {strengthBadge.label}</div>
            </div>
          </motion.div>
        </div>
      </div>

      {/* ── Paused by Season Section (Sleek Full-Width Banner when habits are shelved) ── */}
      {pausedHabitsList.length > 0 && (
        <div className="habiz-panel p-4 sm:p-5 rounded-3xl border-amber-500/20 bg-gradient-to-r from-[#0f1721] via-[#111922] to-[#0a1117] flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-lg">
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-400 flex items-center justify-center flex-shrink-0 shadow-sm">
              <ShieldCheck size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm font-bold text-white">Paused by Season</h2>
                <span className="text-[10px] font-bold text-amber-300 bg-amber-950/70 border border-amber-500/35 px-2 py-0.5 rounded-full">
                  {pausedHabitsList.length} Shelved
                </span>
                <span className="text-[10px] font-medium text-emerald-400 bg-emerald-950/60 border border-emerald-500/30 px-2 py-0.5 rounded-full">
                  🛡️ Streaks 100% Protected
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Temporarily shelved for {activeSeason ? `"${activeSeason.name}"` : 'your current focus'}. Paused days never break your streak momentum.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-stretch sm:self-auto flex-shrink-0">
            <button
              type="button"
              onClick={() => setPausedHabitsOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-slate-200 text-xs font-semibold transition-all cursor-pointer"
            >
              <span>View Shelved ({pausedHabitsList.length})</span>
              <ArrowRight size={13} />
            </button>
            <button
              type="button"
              onClick={handleResumeAllPaused}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-teal-500/15 hover:bg-teal-500/25 border border-teal-500/30 text-teal-300 text-xs font-bold transition-all cursor-pointer"
            >
              <Play size={12} className="fill-current" />
              <span>Resume All</span>
            </button>
          </div>
        </div>
      )}

      {/* ── 2. Two-Column Layout (Harmonious & Perfectly Balanced) ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        {/* ── LEFT COLUMN ── */}
        <div className="flex flex-col gap-6">
          {/* Season Focus Card (Converted from top bar to match Goal Progress Card) */}
          <div className="habiz-panel p-4 sm:p-7 rounded-3xl space-y-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-white">Season Focus</h2>
                {activeSeason ? (
                  <span className="text-[10px] font-bold text-teal-300 bg-teal-950/60 border border-teal-500/25 px-2 py-0.5 rounded-full">
                    Active
                  </span>
                ) : (
                  <span className="text-[10px] font-medium text-slate-400 bg-white/[0.04] border border-white/[0.08] px-2 py-0.5 rounded-full">
                    Off-Season
                  </span>
                )}
              </div>
              <button
                onClick={() => setSeasonManagerOpen(true)}
                className="text-xs font-semibold text-teal-400 hover:text-teal-300 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>{activeSeason ? 'Manage' : '+ Start Season'}</span>
                <ArrowRight size={13} />
              </button>
            </div>

            <div className="flex items-center gap-5 py-1">
              <div className="relative w-22 h-22 flex-shrink-0">
                <svg className="w-full h-full -rotate-90" viewBox="0 0 120 120">
                  <circle cx="60" cy="60" r="52" stroke="rgba(255,255,255,0.06)" strokeWidth="10" fill="none" />
                  <circle
                    cx="60"
                    cy="60"
                    r="52"
                    stroke={activeSeason ? "#1bb59c" : "#64748b"}
                    strokeWidth="10"
                    fill="none"
                    strokeDasharray={`${activeSeason ? seasonDash : 0} ${seasonCirc}`}
                    strokeLinecap="round"
                    className="ring-progress"
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-xl font-bold text-white font-mono">{activeSeason ? `${seasonProgress}%` : '0%'}</span>
                </div>
              </div>

              <div className="space-y-1.5 min-w-0">
                {activeSeason ? (
                  <>
                    <div className="text-xs text-slate-400 truncate">
                      Focus: <span className="text-white font-bold ml-1">{activeSeason.name}</span>
                    </div>
                    <div className="text-xs text-slate-400">
                      Active: <span className="text-teal-400 font-bold ml-1">{activeHabitsList.length}</span>
                      {pausedHabitsList.length > 0 && (
                        <span className="text-slate-400 ml-2">
                          • Shelved: <span className="text-amber-400 font-bold ml-0.5">{pausedHabitsList.length}</span>
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {seasonState && !seasonState.hasStarted && seasonState.daysUntilStart > 0
                        ? `Starts in ${seasonState.daysUntilStart} ${seasonState.daysUntilStart === 1 ? 'day' : 'days'}`
                        : seasonDaysLeft !== null
                        ? `${seasonDaysLeft} days remaining in this chapter`
                        : 'Sprint active'}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-xs text-slate-400">
                      Total Seasons: <span className="text-white font-bold ml-1">{seasonsList.length}</span>
                    </div>
                    <div className="text-xs text-slate-400">
                      Active Habits: <span className="text-teal-400 font-bold ml-1">{activeHabitsList.length}</span>
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Commit to 3–5 core habits with zero streak penalty
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="space-y-2 pt-3.5 border-t border-white/[0.05]">
              {activeSeason && activeHabitsList.length > 0 ? (
                activeHabitsList.slice(0, 3).map(h => (
                  <div key={h.id} className="flex items-center justify-between gap-2 text-xs py-1.5 px-2.5 rounded-xl bg-white/[0.02] border border-white/[0.03] min-w-0">
                    <span className="text-slate-300 truncate min-w-0 flex-1 font-medium">{h.habit_name}</span>
                    <span className="text-teal-400 font-semibold px-2 py-0.5 rounded-md bg-teal-950/60 border border-teal-500/20 text-[10px] flex-shrink-0">
                      {h.category}
                    </span>
                  </div>
                ))
              ) : (
                <div className="flex items-center justify-between text-xs py-1.5 px-2.5 rounded-xl bg-white/[0.02] border border-white/[0.03]">
                  <span className="text-slate-400 font-medium">
                    {activeSeason ? 'No habits assigned to season' : 'No active focus chapter'}
                  </span>
                  <button
                    onClick={() => setSeasonManagerOpen(true)}
                    className="text-teal-400 font-semibold text-[11px] hover:underline cursor-pointer"
                  >
                    {activeSeason ? 'Assign Habits' : '+ Start Now'}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Your Progress Section */}
          <div className="habiz-panel p-4 sm:p-6 rounded-3xl space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white">Your Progress</h2>
              <button
                onClick={() => navigate('/reports')}
                className="text-xs font-semibold text-teal-400 hover:text-teal-300 flex items-center gap-1 transition-colors cursor-pointer"
              >
                <span>View Reports</span>
                <ArrowRight size={13} />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div
                onClick={() => navigate('/habits')}
                className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/[0.05] hover:border-teal-500/30 transition-all cursor-pointer group"
              >
                <div className="text-[11px] text-slate-400 group-hover:text-slate-300 transition-colors">Today's Habits</div>
                <div className="text-xl font-extrabold text-white mt-1">
                  {todayCounter.completed}/{todayCounter.possible}
                </div>
                <div className="text-[10px] text-teal-400 font-semibold mt-0.5 flex items-center gap-1">
                  <span>Completed</span>
                  <ArrowRight size={11} className="opacity-0 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all" />
                </div>
              </div>

              <div
                onClick={() => navigate('/reports')}
                className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/[0.05] hover:border-teal-500/30 transition-all cursor-pointer group"
              >
                <div className="text-[11px] text-slate-400 group-hover:text-slate-300 transition-colors">Weekly Completion</div>
                <div className="text-xl font-extrabold text-white mt-1 flex items-center gap-1.5 flex-wrap">
                  <span>{weeklyCompletionRate}%</span>
                  {statsRefreshing && stats && (
                    <Loader2 size={12} className="animate-spin text-teal-400/80" aria-label="Updating weekly completion" />
                  )}
                  {weeklySummary.delta !== null && weeklySummary.delta !== 0 && (
                    <span className={`text-xs font-normal ${weeklySummary.delta > 0 ? 'text-teal-400' : 'text-rose-400'}`}>
                      {formatWeeklyDeltaLabel(weeklySummary.delta)}
                    </span>
                  )}
                  {weeklySummary.possible > 0 && (
                    <span className="text-[11px] text-slate-400 font-normal">
                      ({weeklySummary.done}/{weeklySummary.possible})
                    </span>
                  )}
                </div>
                <div className="w-full bg-slate-800 h-1.5 rounded-full mt-2 overflow-hidden">
                  <div className="bg-teal-400 h-full rounded-full transition-all duration-500" style={{ width: `${weeklyCompletionRate}%` }} />
                </div>
              </div>

              <div
                onClick={() => setStreakOpen(true)}
                className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/[0.05] hover:border-amber-500/30 transition-all cursor-pointer group"
              >
                <div className="text-[11px] text-slate-400 group-hover:text-slate-300 transition-colors">Current Streak</div>
                <div className="text-xl font-extrabold text-white mt-1 flex items-center gap-1.5">
                  <span>{stats?.currentStreak || 0}</span>
                  <span className="text-xs text-amber-400 font-normal">
                    {(stats?.currentStreak || 0) === 1 ? 'day' : 'days'} 🔥
                  </span>
                  {statsRefreshing && stats && (
                    <Loader2 size={12} className="animate-spin text-amber-300/80" aria-label="Updating streak" />
                  )}
                </div>
                <div className="text-[10px] text-amber-300 font-semibold mt-0.5 flex items-center justify-between gap-2">
                  <span className="text-teal-300/90 font-medium">
                    Best: {longestStreak} {longestStreak === 1 ? 'day' : 'days'}
                  </span>
                  <ArrowRight size={11} className="opacity-0 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all" />
                </div>
              </div>
            </div>
          </div>

          {/* Weekly Performance Bar Chart */}
          <div className="habiz-panel p-4 sm:p-6 rounded-3xl space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm sm:text-base font-bold text-white">Weekly Performance</h2>
              <span className="text-xs text-slate-400 font-medium">Last 7 days</span>
            </div>
            {chartData.length > 0 ? (
              <Suspense fallback={<div className="h-48 rounded-2xl bg-white/[0.02] animate-pulse" />}>
                <DashboardWeeklyChart chartData={chartData} />
              </Suspense>
            ) : (
              <div className="h-48 flex items-center justify-center text-slate-500 text-xs">
                No data yet — start completing habits!
              </div>
            )}
          </div>

          {/* Consistency Streak Card */}
          <div className="habiz-panel p-4 sm:p-6 rounded-3xl relative overflow-hidden space-y-5 flex-1 flex flex-col justify-between">
            {/* A. Header */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold text-slate-400 tracking-[0.16em] uppercase">
                  Consistency
                </span>
              </div>

              {/* Subtle status indicator derived from existing streak data */}
              {currentStreak > 0 ? (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-teal-500/10 border border-teal-500/20 text-teal-300 text-[11px] font-semibold">
                  <span className="w-1.5 h-1.5 rounded-full bg-teal-400 animate-pulse" />
                  <span>Active Streak</span>
                </div>
              ) : (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.03] border border-white/[0.06] text-slate-400 text-[11px] font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-slate-500" />
                  <span>Ready to Start</span>
                </div>
              )}
            </div>

            {/* B. Current Streak — Main Focus */}
            <div className="space-y-2">
              <div className="flex items-baseline gap-3">
                <span className="text-5xl sm:text-6xl font-black tracking-tight text-white leading-none">
                  {currentStreak}
                </span>
                <span className="text-xs sm:text-sm font-bold tracking-wider text-amber-400 uppercase">
                  {currentStreak === 1 ? 'Day Streak' : 'Day Streak'}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-slate-400 font-normal leading-relaxed">
                {getStreakMessage(currentStreak)}
              </p>
            </div>

            {/* Chain / Continuity Visual Element */}
            <div className="pt-1 pb-1">
              <div className="flex items-center justify-between mb-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400">
                  <Link2 size={13} className={currentStreak > 0 ? "text-teal-400" : "text-slate-500"} />
                  <span>Continuity Chain</span>
                </div>
                {currentStreak > 0 ? (
                  <span className="text-[10px] font-semibold text-teal-300 bg-teal-950/60 border border-teal-500/25 px-2.5 py-0.5 rounded-full flex items-center gap-1">
                    <span className="w-1.5 h-1.5 rounded-full bg-teal-400 animate-pulse" />
                    <span>{currentStreak} {currentStreak === 1 ? 'day unbroken' : 'days unbroken'}</span>
                  </span>
                ) : (
                  <span className="text-[10px] font-medium text-slate-500">
                    Complete 1 habit to forge link
                  </span>
                )}
              </div>

              {/* Interlinked Chain Track */}
              <div className="flex items-center w-full">
                {Array.from({ length: 7 }).map((_, idx) => {
                  const isLinked = currentStreak > 0 && idx < Math.min(currentStreak, 7);
                  const isHead = isLinked && idx === Math.min(currentStreak, 7) - 1;
                  const hasConnector = idx < 6;
                  const nextIsLinked = currentStreak > 0 && (idx + 1) < Math.min(currentStreak, 7);

                  return (
                    <div key={idx} className="flex-1 flex items-center">
                      {/* Chain Ring / Node */}
                      <div
                        className={`w-7 h-7 sm:w-8 sm:h-8 rounded-xl flex items-center justify-center transition-all flex-shrink-0 ${
                          isHead
                            ? 'bg-amber-500/20 border-2 border-amber-400 text-amber-300 shadow-[0_0_12px_rgba(245,158,11,0.3)]'
                            : isLinked
                            ? 'bg-teal-500/15 border border-teal-400/50 text-teal-300 shadow-sm'
                            : 'bg-white/[0.02] border border-white/[0.06] text-slate-600'
                        }`}
                        title={isLinked ? `Day ${idx + 1}: Unbroken` : `Day ${idx + 1}: Pending`}
                      >
                        <Link2
                          size={12}
                          className={`transform -rotate-45 ${
                            isHead
                              ? 'text-amber-400 scale-110'
                              : isLinked
                              ? 'text-teal-400'
                              : 'text-slate-600'
                          }`}
                        />
                      </div>

                      {/* Interlocking Bridge / Connector */}
                      {hasConnector && (
                        <div className="flex-1 px-1">
                          <div
                            className={`h-1 rounded-full transition-all ${
                              isLinked && nextIsLinked
                                ? 'bg-gradient-to-r from-teal-400 to-teal-500 shadow-[0_0_6px_rgba(45,212,191,0.4)]'
                                : isHead && currentStreak > 7
                                ? 'bg-gradient-to-r from-teal-400 to-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.4)]'
                                : 'bg-white/[0.06]'
                            }`}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* C. Supporting Metrics — Two-Column Balanced Arrangement */}
            <div className="grid grid-cols-2 gap-3 sm:gap-4 pt-3 border-t border-white/[0.06]">
              {/* 1. Best Streak */}
              <div className="p-3.5 sm:p-4 rounded-2xl bg-white/[0.02] border border-white/[0.05] hover:border-white/[0.1] transition-all">
                <div className="text-[10px] sm:text-[11px] font-bold text-slate-400 tracking-wider uppercase mb-1">
                  Best Streak
                </div>
                <div className="text-xl sm:text-2xl font-black text-white flex items-baseline gap-1">
                  <span>{longestStreak}</span>
                  <span className="text-xs font-semibold text-slate-400">
                    {longestStreak === 1 ? 'day' : 'days'}
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  All-time personal best
                </div>
              </div>

              {/* 2. Total Consistency Days */}
              <div className="p-3.5 sm:p-4 rounded-2xl bg-white/[0.02] border border-white/[0.05] hover:border-white/[0.1] transition-all">
                <div className="text-[10px] sm:text-[11px] font-bold text-slate-400 tracking-wider uppercase mb-1">
                  Total Consistency Days
                </div>
                <div className="text-xl sm:text-2xl font-black text-teal-300 flex items-baseline gap-1">
                  <span>{totalConsistencyDays}</span>
                  <span className="text-xs font-semibold text-teal-400/70">
                    {totalConsistencyDays === 1 ? 'day' : 'days'}
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  Unique days with ≥ 1 habit
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* ── RIGHT COLUMN ── */}
        <div className="flex flex-col gap-6">
          {/* Daily Motivation Quote — top of the column for immediate eye focus */}
          <DailyQuoteCard />

          {/* Goal Progress Card */}
          <div className="habiz-panel p-4 sm:p-7 rounded-3xl space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base sm:text-lg font-bold text-white">Goal Progress</h2>
              <button
                onClick={() => navigate('/goals')}
                className="text-xs font-semibold text-teal-400 hover:text-teal-300 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>View All</span>
                <ArrowRight size={13} />
              </button>
            </div>
            <div className="flex items-center gap-5 py-1">
              <div className="relative w-22 h-22 flex-shrink-0">
                <svg className="w-full h-full -rotate-90" viewBox="0 0 120 120">
                  <circle cx="60" cy="60" r="52" stroke="rgba(255,255,255,0.06)" strokeWidth="10" fill="none" />
                  <circle
                    cx="60"
                    cy="60"
                    r="52"
                    stroke="#1bb59c"
                    strokeWidth="10"
                    fill="none"
                    strokeDasharray={`${dash} ${circ}`}
                    strokeLinecap="round"
                    className="ring-progress"
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-xl font-bold text-white font-mono">{goalProgress}%</span>
                </div>
              </div>
              <div className="space-y-1.5">
                <div className="text-xs text-slate-400 flex items-center gap-1.5">
                  <span>Active Goals:</span>
                  <span className="text-white font-bold">{stats?.activeGoals ?? 0}</span>
                  {statsRefreshing && stats && (
                    <Loader2 size={11} className="animate-spin text-teal-400/80" aria-label="Updating goals" />
                  )}
                </div>
                <div className="text-xs text-slate-400">Completed: <span className="text-teal-400 font-bold ml-1">{stats?.completedGoals ?? 0}</span></div>
                <div className="text-[11px] text-slate-400">
                  {stats?.totalGoals
                    ? `${stats?.completedGoals ?? 0} of ${stats.totalGoals} goals completed`
                    : 'Track your quarterly targets'}
                </div>
              </div>
            </div>

            {goalsList.length > 0 && (
              <div className="space-y-2 pt-3.5 border-t border-white/[0.05]">
                {goalsList.slice(0, 3).map(g => (
                  <div key={g.id} className="flex items-center justify-between gap-2 text-xs py-1.5 px-2.5 rounded-xl bg-white/[0.02] border border-white/[0.03] min-w-0">
                    <span className="text-slate-300 truncate min-w-0 flex-1 font-medium">{g.goal_name}</span>
                    <span className="text-teal-400 font-semibold px-2 py-0.5 rounded-md bg-teal-950/60 border border-teal-500/20 text-[10px] flex-shrink-0">
                      {g.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Level Progress Card */}
          <XPLevelBar xp={xp} />

          {/* Scenic Motivation Card matching reference */}
          <div
            onClick={() => navigate('/learning')}
            className="relative overflow-hidden rounded-3xl p-5 sm:p-8 border border-white/[0.06] shadow-xl cursor-pointer group transition-all flex-1 flex flex-col justify-between min-h-[220px] sm:min-h-[280px]"
            style={{
              backgroundImage: 'url(/assets/nature-card.jpg)',
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }}
          >
            {/* Dark gradient overlay for text readability */}
            <div className="absolute inset-0 bg-gradient-to-t from-[#080d12] via-[#080d12]/65 to-transparent" />

            <div className="relative z-10">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/50 backdrop-blur-md border border-white/10 text-[11px] font-bold text-teal-300">
                ✦ Systems Over Goals
              </span>
            </div>

            <div className="relative z-10 flex flex-col justify-end pt-8">
              <h2 className="text-2xl sm:text-3xl font-black text-white leading-tight">
                Discipline builds<br />
                freedom<br />
                tomorrow.
              </h2>
              <p className="text-xs text-slate-300/80 mt-2 max-w-xs">
                Small consistent habits compound into lifelong mastery.
              </p>
              <div className="mt-4 flex items-center gap-2 text-xs font-bold text-teal-300 group-hover:text-teal-200 transition-colors w-fit px-3.5 py-2 rounded-xl bg-teal-950/70 border border-teal-500/30 backdrop-blur-md">
                <span>Explore Learning Hub</span>
                <ArrowRight size={14} className="group-hover:translate-x-1 transition-transform" />
              </div>
            </div>
          </div>
        </div>
      </div>


      {/* Heatmap */}
      {heatmapUnavailable ? (
        <div className="habiz-panel p-5 sm:p-7 rounded-3xl border border-amber-500/25 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-white">Yearly Activity Heatmap Unavailable</h2>
            <p className="text-xs text-slate-400">Could not load consistency history right now. Existing records are untouched.</p>
          </div>
          <button
            type="button"
            onClick={() => fetchAll({ force: true })}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-xs font-bold cursor-pointer"
          >
            <RefreshCw size={13} /> Retry Heatmap
          </button>
        </div>
      ) : (
        <HabitHeatmap data={heatmap.data} totalHabits={heatmap.totalHabits ?? (possibleTodayCount || habitsList.length || 0)} />
      )}

      {/* Completed / Pending list modal (from clicking a stat card) */}
      <Modal
        open={!!listModal}
        onClose={() => setListModal(null)}
        title="Today's Habits"
      >
        <div className="space-y-3">
          {/* Filter tabs */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 p-1 bg-white/[0.03] border border-white/[0.05] rounded-xl">
            {[
              { id: 'all', label: 'All Habits', count: todayEligibleHabits.length },
              { id: 'pending', label: 'Pending', count: pendingHabitsToday.length },
              { id: 'completed', label: 'Completed', count: completedHabitsToday.length },
            ].map(tab => {
              const active = (listModalTab || 'all') === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setListModalTab(tab.id)}
                  className={`flex-1 min-w-[90px] min-h-[36px] py-1.5 px-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-teal-500/20 text-teal-300 border border-teal-500/30'
                      : 'text-slate-400 hover:text-white'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ${
                    active ? 'bg-teal-500/30 text-teal-200' : 'bg-white/[0.06] text-slate-400'
                  }`}>
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="space-y-2 max-h-80 overflow-y-auto pr-1">
            {((listModalTab === 'completed'
              ? completedHabitsToday
              : listModalTab === 'pending'
              ? pendingHabitsToday
              : todayEligibleHabits)
            ).map((h) => {
              const isDone = todayCompletedIds.has(h.id);
              return (
                <button
                  key={h.id}
                  onClick={() => toggleHabit(h)}
                  className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border transition-all duration-200 cursor-pointer text-left ${
                    isDone
                      ? 'bg-teal-950/20 hover:bg-teal-950/30 border-teal-500/25'
                      : 'bg-white/[0.02] hover:bg-white/[0.05] border-white/[0.06]'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div className={`w-6 h-6 rounded-lg border flex items-center justify-center flex-shrink-0 text-xs font-bold transition-colors ${
                      isDone
                        ? 'bg-[#178274] border-teal-500 text-white shadow-[0_0_8px_rgba(23,130,116,0.4)]'
                        : 'border-white/20 text-transparent hover:border-teal-400'
                    }`}>
                      ✓
                    </div>
                    <span className={`text-xs sm:text-sm font-semibold truncate ${isDone ? 'text-teal-300 line-through opacity-80' : 'text-white'}`}>
                      {h.habit_name}
                      {h.tracking_type === 'quantity' && (
                        <span className="text-[11px] text-slate-400 block mt-0.5 no-underline">
                          Progress: {allTracking.find(t => t.habit_id === h.id && t.completion_date === today)?.quantity_completed || 0} / {h.target_quantity} {h.unit}
                        </span>
                      )}
                    </span>
                  </div>
                  <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-semibold flex-shrink-0 ml-2 ${
                    isDone
                      ? 'bg-teal-500/15 text-teal-300 border border-teal-500/25'
                      : 'bg-white/[0.04] text-slate-400 border border-white/[0.08]'
                  }`}>
                    {h.category}
                  </span>
                </button>
              );
            })}
            {((listModalTab === 'completed' ? completedHabitsToday : listModalTab === 'pending' ? pendingHabitsToday : todayEligibleHabits).length === 0) && (
              <p className="text-xs text-slate-400 text-center py-8">
                {listModalTab === 'completed' ? 'Nothing completed yet today — time to get started!' : 'Everything is done for today! 🎉'}
              </p>
            )}
          </div>
        </div>
      </Modal>

      {/* Focus Timer Modal (lazy-loaded on open) */}
      {timerOpen && (
        <Suspense fallback={null}>
          <FocusTimerModal
            open={timerOpen}
            onClose={() => setTimerOpen(false)}
            habits={activeHabitsList}
            tracking={allTracking.filter(t => t.completion_date === today)}
            onCompleteHabit={(habit, options) => handleCompleteFromTimer(habit, options)}
            onUndoHabit={(habit, snapshot, options) => handleUndoHabit(habit, snapshot, options)}
          />
        </Suspense>
      )}

      {/* AI Assistant Modal (lazy-loaded on open) */}
      {aiOpen && (
        <Suspense fallback={null}>
          <AIPromptModal
            open={aiOpen}
            onClose={() => setAiOpen(false)}
            habits={habitsList}
            trackingLogs={allTracking}
            onAddHabits={async (newHabits) => {
              for (const h of newHabits) {
                await fetch('/api/habits', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                  body: JSON.stringify(h),
                });
              }
              fetchAll();
            }}
          />
        </Suspense>
      )}

      {/* Share Streak Modal (lazy-loaded on open) */}
      {streakOpen && (
        <Suspense fallback={null}>
          <ShareCard
            open={streakOpen}
            onClose={() => setStreakOpen(false)}
            stats={stats}
            displayName={displayName}
          />
        </Suspense>
      )}

      {/* Paused Habits Modal (lazy-loaded on open) */}
      {pausedHabitsOpen && (
        <Suspense fallback={null}>
          <PausedHabitsModal
            isOpen={pausedHabitsOpen}
            onClose={() => setPausedHabitsOpen(false)}
            pausedHabits={pausedHabitsList}
            onResumeHabit={handleResumeHabit}
            onToggleHabit={toggleHabit}
            todayCompletedIds={todayCompletedIds}
          />
        </Suspense>
      )}

      {/* Season Manager Modal (lazy-loaded on open) */}
      {seasonManagerOpen && (
        <Suspense fallback={null}>
          <SeasonManagerModal
            isOpen={seasonManagerOpen}
            onClose={() => { setSeasonManagerOpen(false); setPrefilledSeasonData(null); }}
            activeSeason={activeSeason}
            allHabits={habitsList}
            session={session}
            onSeasonUpdated={async () => {
              await fetchAll();
              window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
            }}
            onOpenReview={handleOpenSeasonReview}
            initialCreateData={prefilledSeasonData}
          />
        </Suspense>
      )}

      {/* Season Review Modal (lazy-loaded on open) */}
      {seasonReviewOpen && (
        <Suspense fallback={null}>
          <SeasonReviewModal
            isOpen={seasonReviewOpen}
            onClose={() => setSeasonReviewOpen(false)}
            reviewData={seasonReviewData}
            onStartNextSeason={handleStartNextSeason}
            onDeleteSeason={handleDeleteSeasonFromReview}
          />
        </Suspense>
      )}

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
