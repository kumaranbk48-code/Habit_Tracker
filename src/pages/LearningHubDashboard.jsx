import { useEffect, useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import TodaysFocusCard from '../components/learning/TodaysFocusCard';
import LearningOnboardingModal from '../components/learning/LearningOnboardingModal';
import CreateJourneyModal from '../components/learning/CreateJourneyModal';
import ConfirmDialog from '../components/ConfirmDialog';
import Toast from '../components/Toast';
import ContextualInfo from '../components/learning/ContextualInfo';
import {
  Compass, Plus, Sparkles, Flame, CheckCircle2, BookOpen, Layers,
  ArrowRight, HelpCircle, AlertCircle, PlayCircle, Clock, Calendar, BarChart2, Trash2,
  Search, X
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import HabizLoader from '../components/HabizLoader';
import HorizontalPillBar from '../components/HorizontalPillBar';
import { saveCachedData, getCachedData, enqueueOfflineAction } from '../lib/offlineDb';
import { useRefreshOnConnectivity } from '../hooks/useNetworkStatus';
import { LEARNING_FILTER_CATEGORIES, matchesLearningCategory } from '../constants/learningCategories';
import { computeJourneyProgress } from '../lib/completionProgress';
import { Capacitor } from '@capacitor/core';
import { getOnlineStatus } from '../lib/networkStatus';
import { cancelRemindersForEntity } from '../lib/cancelEntityReminders';
import { upsertSavedJourneyInDashboard } from '../lib/optimisticCrud';

export default function LearningHubDashboard() {
  const { session, user } = useAuth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [deleteConfirmJourney, setDeleteConfirmJourney] = useState(null);
  const [data, setData] = useState({
    db_configured: true,
    journeys: [],
    continueJourney: null,
    todaysFocus: [],
    stats: { streak: 0, totalActiveDays: 0, topicsCompleted: 0, tasksCompleted: 0, activeJourneysCount: 0 }
  });

  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [toast, setToast] = useState(null);
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [searchTopic, setSearchTopic] = useState('');
  const initialLoadDone = useRef(false);

  const fetchDashboardData = useCallback(async (silent = false) => {
    if (!session) {
      setLoading(false);
      return;
    }
    // Only show full loading spinner on initial mount; keep background refetches seamless
    if (!silent && !initialLoadDone.current) {
      setLoading(true);
    }
    setFetchError('');
    try {
      const res = await fetch('/api/learning?action=dashboard', {
        headers: { Authorization: `Bearer ${session.access_token}` }
      });
      if (res.ok) {
        const json = await res.json();
        setData(json);
        if (user?.id) {
          saveCachedData(user.id, 'learning_hub', json);
        }
        // Show onboarding only once when user first visits and has no journeys
        try {
          const hasSeen = localStorage.getItem('has_seen_learning_onboarding');
          if (!hasSeen) {
            if (!json.journeys || json.journeys.length === 0) {
              setOnboardingOpen(true);
            }
            // Mark as seen immediately so it never pops up again on subsequent visits or refreshes
            localStorage.setItem('has_seen_learning_onboarding', 'true');
          }
        } catch (e) {
          console.error('Error accessing localStorage:', e);
        }
        return Boolean(json.db_configured);
      } else {
        setFetchError('Failed to load Learning Hub data');
        return false;
      }
    } catch (err) {
      console.warn('[LearningHub] Network error, reading cached journeys from IndexedDB:', err);
      if (user?.id) {
        try {
          const cached = await getCachedData(user.id, 'learning_hub');
          if (cached) {
            setData(cached);
            setFetchError('');
            return true;
          }
        } catch (cacheErr) {
          console.warn('[LearningHub] Cache error:', cacheErr);
        }
      }
      setFetchError('Offline — viewing cached learning paths');
      return false;
    } finally {
      initialLoadDone.current = true;
      setLoading(false);
    }
  }, [session, user?.id]);

  useEffect(() => {
    if (session) {
      fetchDashboardData();
    } else {
      setLoading(false);
    }
  }, [session, fetchDashboardData]);

  useEffect(() => {
    const handleRefreshEvent = () => {
      if (session) fetchDashboardData(true);
    };
    window.addEventListener('habittracker-stats-updated', handleRefreshEvent);
    window.addEventListener('habittracker-entity-completed', handleRefreshEvent);
    window.addEventListener('habittracker-entity-uncompleted', handleRefreshEvent);
    return () => {
      window.removeEventListener('habittracker-stats-updated', handleRefreshEvent);
      window.removeEventListener('habittracker-entity-completed', handleRefreshEvent);
      window.removeEventListener('habittracker-entity-uncompleted', handleRefreshEvent);
    };
  }, [session, fetchDashboardData]);

  useRefreshOnConnectivity(fetchDashboardData, { enabled: Boolean(session), delayMs: 250 });

  const handleCreateJourney = async (journeyData) => {
    if (!session) throw new Error('Not signed in');
    setFetchError('');

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    };
    if (journeyData?.client_request_id) {
      headers['X-Client-Idempotency-Key'] = journeyData.client_request_id;
    }

    const res = await fetch('/api/learning?action=create_journey', {
      method: 'POST',
      headers,
      body: JSON.stringify(journeyData),
    });

    if (res.ok) {
      const result = await res.json();
      if (result.journey) {
        setData((prev) => {
          const updated = upsertSavedJourneyInDashboard(prev, result.journey);
          if (user?.id) saveCachedData(user.id, 'learning_hub', updated);
          return updated;
        });
      }
      if (result.journey?.id) {
        navigate(`/learning/journey/${result.journey.id}`);
      }
      fetchDashboardData(true);
      return result;
    } else {
      // Fallback duplicate prevention: on 5xx check if journey actually persisted in last 2 minutes
      const err = await res.json().catch(() => ({}));
      if (res.status >= 500 && journeyData?.title?.trim()) {
        try {
          const checkRes = await fetch('/api/learning?action=dashboard', {
            headers: { Authorization: `Bearer ${session.access_token}` },
          });
          if (checkRes.ok) {
            const dash = await checkRes.json();
            const twoMinAgo = Date.now() - 2 * 60 * 1000;
            const matched = (dash?.journeys || []).find(
              (j) =>
                j?.title?.trim() === journeyData.title.trim() &&
                j?.created_at &&
                new Date(j.created_at).getTime() >= twoMinAgo
            );
            if (matched) {
              setData(dash);
              navigate(`/learning/journey/${matched.id}`);
              return { journey: matched, recovered: true };
            }
          } else {
            console.warn('Duplicate-check dashboard fetch failed:', checkRes.status);
          }
        } catch {}
      }

      const msg = err.error || 'Failed to create journey';
      setFetchError(msg);
      throw new Error(msg);
    }
  };

  const handleCompleteTask = async (taskId) => {
    if (!session) return;
    const prevTodaysFocus = data?.todaysFocus || [];
    // Optimistically remove from today's focus to prevent reload flicker
    setData(prev => ({
      ...prev,
      todaysFocus: (prev.todaysFocus || []).filter(t => t.id !== taskId)
    }));
    try {
      const res = await fetch('/api/learning?action=toggle_task', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: taskId, completed: true })
      });
      if (res.ok) {
        fetchDashboardData(true);
      } else {
        setData(prev => ({ ...prev, todaysFocus: prevTodaysFocus }));
        const err = await res.json().catch(() => ({}));
        setToast({ message: err.error || 'Failed to complete task. Reverted.', type: 'error' });
      }
    } catch (err) {
      console.error('Failed to complete task:', err);
      setData(prev => ({ ...prev, todaysFocus: prevTodaysFocus }));
      setToast({ message: 'Network error — failed to complete task.', type: 'error' });
    }
  };

  const executeDeleteJourney = async (journeyId) => {
    if (!session) return;
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setFetchError('You are offline. Connect to the internet to delete a learning journey.');
      return;
    }

    const deletedJourney = (data.journeys || []).find(j => j.id === journeyId);
    const originalIndex = (data.journeys || []).findIndex(j => j.id === journeyId);
    let topicIds = Array.isArray(deletedJourney?.topics) ? deletedJourney.topics.map((t) => t.id) : [];
    if (topicIds.length === 0 && user?.id) {
      const cachedDetail = await getCachedData(user.id, 'learning_journey', journeyId).catch(() => null);
      if (Array.isArray(cachedDetail?.topics)) {
        topicIds = cachedDetail.topics.map((t) => t.id);
      }
    }

    const nextJourneys = (data?.journeys || []).filter((j) => j.id !== journeyId);
    // Optimistic UI update: immediately remove from local journeys state
    setData(prev => ({
      ...prev,
      journeys: (prev?.journeys || []).filter(j => j.id !== journeyId)
    }));

    // Kill alarms & snoozes for this journey and all its topics BEFORE DELETE request
    await cancelRemindersForEntity({
      targetType: 'learning_journey',
      entityId: journeyId,
      topicIds,
      session,
    });

    const restoreJourney = (currentJourneys) => {
      if (!deletedJourney) return currentJourneys;
      if (currentJourneys.some(j => j.id === journeyId)) return currentJourneys;
      const next = [...currentJourneys];
      if (originalIndex >= 0 && originalIndex <= next.length) {
        next.splice(originalIndex, 0, deletedJourney);
      } else {
        next.push(deletedJourney);
      }
      return next;
    };

    try {
      const res = await fetch('/api/learning', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: journeyId, type: 'journey' })
      });
      if (res.ok) {
        if (user?.id) {
          saveCachedData(user.id, 'learning_hub', { ...data, journeys: nextJourneys });
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'learning' } }));
        fetchDashboardData(true);
      } else {
        setData(prev => ({
          ...prev,
          journeys: restoreJourney(prev?.journeys || [])
        }));
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        const err = await res.json().catch(() => ({}));
        setFetchError(err.error || 'Failed to delete journey');
      }
    } catch (err) {
      console.error('Failed to delete journey:', err);
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_JOURNEY', { id: journeyId, type: 'journey' });
        if (queuedId) {
          await saveCachedData(user.id, 'learning_hub', { ...data, journeys: nextJourneys });
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          return;
        }
      }
      setData(prev => ({
        ...prev,
        journeys: restoreJourney(prev?.journeys || [])
      }));
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      setFetchError('Network error — failed to delete journey');
    }
  };

  const handleDeleteJourney = (e, journeyId) => {
    e.stopPropagation();
    if (!session) return;
    const target = (data?.journeys || []).find((j) => j.id === journeyId);
    setDeleteConfirmJourney(target || { id: journeyId, title: 'Learning Journey' });
  };

  const handleCloseOnboarding = () => {
    try {
      localStorage.setItem('has_seen_learning_onboarding', 'true');
    } catch (err) {
      console.error('Error saving onboarding state:', err);
    }
    setOnboardingOpen(false);
  };

  const handleStartCreateFromOnboarding = () => {
    try {
      localStorage.setItem('has_seen_learning_onboarding', 'true');
    } catch (err) {
      console.error('Error saving onboarding state:', err);
    }
    setOnboardingOpen(false);
    setCreateModalOpen(true);
  };

  if (loading) {
    return <HabizLoader size="lg" text="Preparing your Learning Space..." />;
  }

  const { journeys, continueJourney, todaysFocus, stats } = data;

  const featuredJourney = continueJourney || journeys?.[0] || null;

  const trimmedSearch = searchTopic.trim().toLowerCase();
  const filteredJourneys = (journeys || []).filter(j => {
    const matchesCat = matchesLearningCategory(j.category, selectedCategory);
    const matchesSearch = !trimmedSearch ||
      j.title?.toLowerCase().includes(trimmedSearch) ||
      j.category?.toLowerCase().includes(trimmedSearch);
    return matchesCat && matchesSearch;
  });

  return (
    <div className="space-y-7 page-enter pb-12">
      {/* ── SECTION 1: HEADER (Matching Reference) ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Your Learning Space
          </h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            You create the path. We help you complete it.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden md:inline text-xs font-semibold text-teal-300 bg-teal-950/70 border border-teal-500/25 px-3 py-1.5 rounded-full">
            Smarter today, Stronger tomorrow.
          </span>
          <button
            onClick={() => setCreateModalOpen(true)}
            className="w-full sm:w-auto min-h-[42px] flex items-center justify-center gap-1.5 text-xs font-bold bg-[#178274] hover:bg-[#136c60] text-white px-4 py-2.5 rounded-xl shadow-lg shadow-teal-950/40 transition-all cursor-pointer"
          >
            <Plus size={16} /> New Journey
          </button>
        </div>
      </div>

      {fetchError && (
        <div className="p-4 bg-red-950/40 border border-red-800/60 rounded-2xl text-xs text-red-300">
          {fetchError}
        </div>
      )}

      {/* ── SECTION 2: HERO CONTINUE LEARNING (Matching Reference with 3D Laptop Art) ── */}
      <div className="habiz-panel p-4 sm:p-8 rounded-3xl relative overflow-hidden">
        {/* Subtle background glow */}
        <div className="absolute right-0 top-0 bottom-0 w-full sm:w-1/2 opacity-35 sm:opacity-50 pointer-events-none bg-cover bg-center mix-blend-screen"
          style={{
            backgroundImage: 'url(/assets/learning-art.jpg)',
            maskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.7) 40%, black 100%)',
            WebkitMaskImage: 'linear-gradient(to right, transparent 0%, rgba(0,0,0,0.7) 40%, black 100%)',
          }}
        />

        {featuredJourney ? (
          <div className="relative z-10 max-w-xl space-y-4">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-teal-400 bg-teal-950/70 border border-teal-500/30 px-2.5 py-0.5 rounded-full">
                Continue Learning
              </span>
              <span className="text-xs text-slate-400">• {featuredJourney.category || 'Self-Paced'}</span>
            </div>

            <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight leading-snug">
              {featuredJourney.title}
            </h2>

            {featuredJourney.current_topic && featuredJourney.current_topic !== 'No topic added yet' && (
              <div className="text-xs text-slate-300 flex items-center gap-2">
                <span className="text-slate-400">Current Focus:</span>
                <span className="font-semibold text-white bg-white/[0.08] px-2.5 py-1 rounded-lg">
                  {featuredJourney.current_topic}
                </span>
              </div>
            )}

            {/* Progress Bar & Continue CTA */}
            {(() => {
              const featPct = computeJourneyProgress(featuredJourney).pct;
              return (
                <div className="pt-2 max-w-md space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-400 font-medium">{featuredJourney.category || 'Self-Paced'}</span>
                    <span className="font-bold text-teal-300">{featPct}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-teal-400 rounded-full transition-all duration-500"
                      style={{ width: `${featPct}%` }}
                    />
                  </div>
                </div>
              );
            })()}

            <div className="pt-2">
              <motion.button
                whileHover={{ scale: 1.03 }}
                whileTap={{ scale: 0.97 }}
                onClick={() => navigate(`/learning/journey/${featuredJourney.id}`)}
                className="inline-flex items-center gap-2 text-xs font-bold bg-[#178274] hover:bg-[#136c60] text-white px-5 py-2.5 rounded-xl shadow-lg transition-colors cursor-pointer"
              >
                <span>Continue</span>
                <ArrowRight size={14} />
              </motion.button>
            </div>
          </div>
        ) : (
          <div className="relative z-10 max-w-xl space-y-4">
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-teal-400 bg-teal-950/70 border border-teal-500/30 px-2.5 py-0.5 rounded-full">
                Learning Hub
              </span>
            </div>

            <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight leading-snug">
              Start Your Learning Journey
            </h2>

            <p className="text-xs sm:text-sm text-slate-300">
              No journeys yet. Start your first learning journey.
            </p>

            <div className="pt-2">
              <motion.button
                whileHover={{ scale: 1.03 }}
                whileTap={{ scale: 0.97 }}
                onClick={() => setCreateModalOpen(true)}
                className="inline-flex items-center gap-2 text-xs font-bold bg-[#178274] hover:bg-[#136c60] text-white px-5 py-2.5 rounded-xl shadow-lg transition-colors cursor-pointer"
              >
                <span>Create Journey</span>
                <ArrowRight size={14} />
              </motion.button>
            </div>
          </div>
        )}
      </div>

      {/* ── SECTION 3: CATEGORY PILLS & TOPIC SEARCH (Matching Reference) ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 min-w-0">
        <HorizontalPillBar activeKey={selectedCategory} className="flex-1 min-w-0" innerClassName="gap-1.5">
          {LEARNING_FILTER_CATEGORIES.map(cat => {
            const isSelected = selectedCategory === cat;
            return (
              <button
                key={cat}
                data-active={isSelected}
                onClick={() => setSelectedCategory(cat)}
                className={`snap-start relative px-3 py-1.5 min-h-[36px] text-xs font-semibold rounded-xl transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${
                  isSelected
                    ? 'text-teal-300'
                    : 'bg-white/[0.03] text-slate-400 hover:text-white border border-white/[0.05]'
                }`}
              >
                {isSelected && (
                  <motion.div
                    layoutId="activeLearningCategoryPill"
                    className="absolute inset-0 bg-[#153834] border border-teal-500/35 rounded-xl shadow-xs -z-0"
                    transition={{ type: 'spring', stiffness: 500, damping: 35 }}
                  />
                )}
                <span className="relative z-10">{cat}</span>
              </button>
            );
          })}
        </HorizontalPillBar>

        <div className="relative min-w-0">
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input
            type="text"
            value={searchTopic}
            onChange={(e) => setSearchTopic(e.target.value)}
            placeholder="Search journeys..."
            className="w-full min-h-[38px] sm:w-56 pl-8 pr-7 py-1.5 text-xs rounded-xl bg-black/30 border border-white/[0.08] text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-teal-500/50 transition-all"
          />
          {searchTopic && (
            <button
              type="button"
              onClick={() => setSearchTopic('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white transition-colors cursor-pointer"
              title="Clear search"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* ── SECTION 4: MY LEARNING JOURNEYS ── */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="text-base font-bold text-white">My Learning Journeys</h3>
          <span className="text-xs text-slate-400">
            {filteredJourneys.length} {filteredJourneys.length === 1 ? 'Journey' : 'Journeys'}
          </span>
        </div>

        {filteredJourneys.length === 0 ? (
          <div className="habiz-panel p-8 text-center rounded-3xl space-y-3">
            <BookOpen size={28} className="mx-auto text-teal-400/70" />
            <h4 className="text-sm font-bold text-white">
              {trimmedSearch ? `No journeys matching "${searchTopic}"` : 'Start your first learning roadmap'}
            </h4>
            <p className="text-xs text-slate-400 max-w-sm mx-auto">
              {trimmedSearch ? 'Try a different keyword or category filter.' : 'Track courses, skills, and books with structured milestones and study habit check-ins.'}
            </p>
            {trimmedSearch ? (
              <button
                type="button"
                onClick={() => { setSearchTopic(''); setSelectedCategory('All'); }}
                className="text-xs font-semibold text-teal-300 hover:underline cursor-pointer"
              >
                Clear search filter
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setCreateModalOpen(true)}
                className="text-xs font-bold text-teal-300 bg-teal-950/70 border border-teal-500/30 px-4 py-2 rounded-xl hover:bg-teal-900 transition-colors"
              >
                + Create Learning Journey
              </button>
            )}
          </div>
        ) : (
          <motion.div layout className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <AnimatePresence mode="popLayout">
              {filteredJourneys.map(j => {
                const jPct = computeJourneyProgress(j).pct;
                return (
                <motion.div
                  layout
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  whileHover={{ y: -3 }}
                  transition={{ duration: 0.2 }}
                  key={j.id}
                  onClick={() => navigate(`/learning/journey/${j.id}`)}
                  className="habiz-panel habiz-panel-interactive p-4 sm:p-5 rounded-3xl cursor-pointer flex flex-col justify-between space-y-4 group min-w-0"
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="w-10 h-10 rounded-xl bg-teal-500/15 border border-teal-500/25 text-teal-300 flex items-center justify-center flex-shrink-0">
                        <BookOpen size={18} />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[10px] font-semibold px-2.5 py-0.5 rounded-full bg-teal-950/60 text-teal-300 border border-teal-500/25">
                          {j.category || 'Learning'}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => handleDeleteJourney(e, j.id)}
                          className="w-9 h-9 flex items-center justify-center text-slate-500 hover:text-red-400 rounded-lg hover:bg-red-500/10 transition-colors cursor-pointer"
                          title="Delete journey"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>

                    <div>
                      <h4 className="text-sm font-bold text-white group-hover:text-teal-200 transition-colors truncate">
                        {j.title}
                      </h4>
                      <p className="text-xs text-slate-400 mt-0.5 truncate">
                        {j.current_topic ? `Topic: ${j.current_topic}` : j.personal_goal || 'Self-paced mastery'}
                      </p>
                    </div>
                  </div>

                  <div className="space-y-2 pt-2 border-t border-white/[0.04]">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-400">{j.topics_count ?? 0} {(j.topics_count ?? 0) === 1 ? 'topic' : 'topics'}</span>
                      <span className="font-bold text-teal-300">{jPct}%</span>
                    </div>
                    <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-teal-400 rounded-full transition-all duration-300"
                        style={{ width: `${jPct}%` }}
                      />
                    </div>
                  </div>
                </motion.div>
                );
              })}
            </AnimatePresence>
          </motion.div>
        )}
      </div>



      {/* ── SECTION 6: TODAY'S FOCUS & CONSISTENCY ── */}
      {todaysFocus?.length > 0 && (
        <TodaysFocusCard
          focusItems={todaysFocus}
          onCompleteTask={handleCompleteTask}
          onOpenJourney={(id) => navigate(`/learning/journey/${id}`)}
        />
      )}

      {/* Consistency Stats */}
      <div className="habiz-panel p-4 sm:p-6 rounded-3xl">
        <div className="flex items-center gap-2 mb-4">
          <Flame className="text-amber-400 fire-bounce" size={18} />
          <h3 className="font-bold text-white text-base">Learning Consistency</h3>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="p-3.5 bg-amber-500/10 border border-amber-500/20 rounded-2xl text-center">
            <div className="text-2xl font-black text-amber-300">{stats?.streak ?? 0}</div>
            <div className="text-xs text-slate-400 mt-0.5">Day Streak</div>
          </div>
          <div className="p-3.5 bg-sky-500/10 border border-sky-500/20 rounded-2xl text-center">
            <div className="text-2xl font-black text-sky-300">{stats?.totalActiveDays ?? 0}</div>
            <div className="text-xs text-slate-400 mt-0.5">{(stats?.totalActiveDays ?? 0) === 1 ? 'Active Day' : 'Active Days'}</div>
          </div>
          <div className="p-3.5 bg-indigo-500/10 border border-indigo-500/20 rounded-2xl text-center">
            <div className="text-2xl font-black text-indigo-300">{stats?.topicsCompleted ?? 0}</div>
            <div className="text-xs text-slate-400 mt-0.5">Topics Completed</div>
          </div>
          <div className="p-3.5 bg-teal-500/10 border border-teal-500/20 rounded-2xl text-center">
            <div className="text-2xl font-black text-teal-300">{stats?.tasksCompleted ?? 0}</div>
            <div className="text-xs text-slate-400 mt-0.5">Tasks Completed</div>
          </div>
        </div>
      </div>

      {/* MODALS */}
      <LearningOnboardingModal
        isOpen={onboardingOpen}
        onClose={handleCloseOnboarding}
        onStartCreate={handleStartCreateFromOnboarding}
      />

      <CreateJourneyModal
        isOpen={createModalOpen}
        onClose={() => setCreateModalOpen(false)}
        onCreate={handleCreateJourney}
      />

      <ConfirmDialog
        open={Boolean(deleteConfirmJourney)}
        title={`Delete "${deleteConfirmJourney?.title || 'Learning Journey'}"?`}
        message="Are you sure you want to delete this learning journey, all its topics, and any linked reminders?"
        cancelLabel="Cancel"
        confirmLabel="Delete Journey"
        destructive
        onClose={() => setDeleteConfirmJourney(null)}
        onConfirm={() => {
          const targetId = deleteConfirmJourney?.id;
          setDeleteConfirmJourney(null);
          if (targetId) executeDeleteJourney(targetId);
        }}
      />
      {toast && <Toast {...toast} onClose={() => setToast(null)} />}
    </div>
  );
}
