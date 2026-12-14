import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import JourneyTimelineView from '../components/learning/JourneyTimelineView';
import TopicWorkspaceModal from '../components/learning/TopicWorkspaceModal';
import HabitConnectionModal from '../components/learning/HabitConnectionModal';
import ContextualInfo from '../components/learning/ContextualInfo';
import TopicHabitConfirmModal from '../components/learning/TopicHabitConfirmModal';
import ConfirmDialog from '../components/ConfirmDialog';
import Toast from '../components/Toast';
import { useConfetti } from '../hooks/useConfetti';
import {
  ArrowLeft, Plus, Play, Pause, CheckCircle2, Link, FileText, Globe,
  Sliders, Trash2, Edit3, Layers, BookOpen, Sparkles, MoreVertical, Bell
} from 'lucide-react';
import HabizLoader from '../components/HabizLoader';
import { useRefreshOnConnectivity } from '../hooks/useNetworkStatus';
import { Capacitor } from '@capacitor/core';
import { getOnlineStatus } from '../lib/networkStatus';
import { saveCachedData, getCachedData, enqueueOfflineAction } from '../lib/offlineDb';
import { computeTopicProgress, computeJourneyProgress } from '../lib/completionProgress';
import { updateCachedLearningTopicDone, updateCachedTaskToggled } from '../lib/goalReminderActions';
import { cancelRemindersForEntity } from '../lib/cancelEntityReminders';
import { addLearningNote, editLearningNote, deleteLearningNote } from '../lib/learningNotesActions';
import { formatLocalYMD } from '../lib/goalReminderUtils';
import { matchesHabitScheduleOnDate, formatHabitScheduleLabel } from '../lib/habitEligibility';
import {
  resolvePersistedLearningId,
  getTopicActionBlockReason,
  getTaskActionBlockReason,
  reconcileSavedTopicInDetail,
  reconcileSavedTopicSelection,
  mergeDetailWithPendingTopics,
  reconcileSelectedTopicOnRefresh,
  reconcileSavedTaskInTopics,
  reconcileSavedTaskSelection,
  runAddTopicAction,
  runAddTaskAction,
  runAddResourceAction,
} from '../lib/learningPending';

export default function LearningJourneyDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { session, user } = useAuth();
  const { fireSmall } = useConfetti();

  const [loading, setLoading] = useState(true);
  const [journeyData, setJourneyData] = useState(null);
  const [selectedTopic, setSelectedTopic] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [topicModalOpen, setTopicModalOpen] = useState(false);
  const [habitModalOpen, setHabitModalOpen] = useState(false);
  const [quickTopicTitle, setQuickTopicTitle] = useState('');
  const [addTopicOpen, setAddTopicOpen] = useState(false);
  const [savingTopic, setSavingTopic] = useState(false);
  const [addTopicError, setAddTopicError] = useState('');
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const [fetchError, setFetchError] = useState('');
  const [isNotFound, setIsNotFound] = useState(false);
  const [usingStaleCache, setUsingStaleCache] = useState(false);
  const [confirmModalData, setConfirmModalData] = useState(null);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [toast, setToast] = useState(null);
  const menuRef = useRef(null);
  const initialLoadDone = useRef(false);
  const tempIdMapRef = useRef(new Map());
  const inFlightKeysRef = useRef(new Set());
  const activeJourneyIdRef = useRef(id);
  const detailEpochRef = useRef(0);

  useEffect(() => {
    activeJourneyIdRef.current = id;
    tempIdMapRef.current.clear();
    inFlightKeysRef.current.clear();
    detailEpochRef.current += 1;
    setSavingTopic(false);
    setAddTopicError('');
  }, [id]);

  const fetchJourneyDetail = useCallback(async (silent = false) => {
    if (!session || !id) {
      setLoading(false);
      return;
    }
    const targetJourneyId = id;
    const startEpoch = detailEpochRef.current;
    // Only show full loading spinner on initial mount; keep background refetches seamless
    if (!silent && !initialLoadDone.current) {
      setLoading(true);
    }
    try {
      const res = await fetch(`/api/learning?action=journey_detail&id=${id}`, {
        headers: { Authorization: `Bearer ${session.access_token}` }
      });
      if (activeJourneyIdRef.current !== targetJourneyId || detailEpochRef.current !== startEpoch) {
        return;
      }
      if (res.ok) {
        const json = await res.json();
        if (activeJourneyIdRef.current !== targetJourneyId || detailEpochRef.current !== startEpoch) {
          return;
        }
        setIsNotFound(false);
        setFetchError('');
        setUsingStaleCache(false);
        setJourneyData((prev) => mergeDetailWithPendingTopics(json, prev));
        if (user?.id) {
          saveCachedData(user.id, 'learning_journey', json, id, { verified: true });
        }
        // If topic modal is open, refresh selected topic reference seamlessly (including temp->server ID mapping)
        setSelectedTopic((prev) => reconcileSelectedTopicOnRefresh(prev, json.topics || [], tempIdMapRef.current));
      } else if (res.status === 404) {
        setIsNotFound(true);
        setUsingStaleCache(false);
        setFetchError('Learning journey not found.');
      } else {
        setIsNotFound(false);
        let restoredFromCache = false;
        if (user?.id) {
          try {
            const cachedDetail = await getCachedData(user.id, 'learning_journey', id);
            if (cachedDetail?.journey) {
              setJourneyData(cachedDetail);
              setUsingStaleCache(true);
              restoredFromCache = true;
            }
          } catch {}
        }
        setFetchError(restoredFromCache ? '' : 'Failed to load learning journey from server.');
      }
    } catch (err) {
      console.error(err);
      setIsNotFound(false);
      if (user?.id) {
        try {
          const cachedDetail = await getCachedData(user.id, 'learning_journey', id);
          if (cachedDetail) {
            setJourneyData(cachedDetail);
            setUsingStaleCache(true);
            setSelectedTopic(prev => {
              if (!prev) return null;
              const fresh = cachedDetail.topics?.find(t => t.id === prev.id);
              return fresh ? { ...fresh, tasks: fresh.tasks || [] } : prev;
            });
            setFetchError('');
            return;
          }
        } catch {}
      }
      setFetchError('Network error — unable to load learning journey.');
    } finally {
      initialLoadDone.current = true;
      setLoading(false);
    }
  }, [session, user?.id, id]);

  useEffect(() => {
    if (session) {
      fetchJourneyDetail();
    } else {
      setLoading(false);
    }
  }, [id, session, fetchJourneyDetail]);

  const refreshJourneySilent = useCallback(() => fetchJourneyDetail(true), [fetchJourneyDetail]);
  useRefreshOnConnectivity(refreshJourneySilent, { enabled: Boolean(session), delayMs: 250 });

  useEffect(() => {
    const handleRefreshEvent = () => {
      if (session) fetchJourneyDetail(true);
    };
    window.addEventListener('habittracker-stats-updated', handleRefreshEvent);
    window.addEventListener('habittracker-entity-completed', handleRefreshEvent);
    window.addEventListener('habittracker-entity-uncompleted', handleRefreshEvent);
    return () => {
      window.removeEventListener('habittracker-stats-updated', handleRefreshEvent);
      window.removeEventListener('habittracker-entity-completed', handleRefreshEvent);
      window.removeEventListener('habittracker-entity-uncompleted', handleRefreshEvent);
    };
  }, [session, fetchJourneyDetail]);
  
  // Close actions dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) {
        setActionsMenuOpen(false);
      }
    };
    if (actionsMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [actionsMenuOpen]);

  const handleOpenTopic = (topic) => {
    setSelectedTopic(topic);
    setTopicModalOpen(true);
  };

  const handleToggleTask = async (rawTaskId, completed) => {
    if (!session) return { ok: false, error: 'Not signed in.' };
    const taskId = resolvePersistedLearningId(rawTaskId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const taskBlock = getTaskActionBlockReason(rawTaskId, knownTopics, tempIdMapRef.current);
    if (taskBlock) {
      setToast({ message: taskBlock.error, type: 'info' });
      return taskBlock;
    }

    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return { ok: false, error: 'Offline' };
    }

    const prevSelectedTopic = selectedTopic;
    const prevJourneyData = journeyData;
    const targetTopic = (journeyData?.topics || []).find((tp) => (tp.tasks || []).some((tk) => tk.id === taskId))
      || (selectedTopic?.tasks?.some((tk) => tk.id === taskId) ? selectedTopic : null);
    if (targetTopic) {
      const topicBlock = getTopicActionBlockReason(targetTopic.id, knownTopics, tempIdMapRef.current);
      if (topicBlock) {
        setToast({ message: topicBlock.error, type: 'info' });
        return topicBlock;
      }
    }
    const prevTopicStatus = targetTopic?.status;
    const prevJourneyStatus = journeyData?.journey?.status;

    const applyTaskPatch = (nextVal) => {
      const updateTopicTasks = (topic) => {
        if (!(topic.tasks || []).some((t) => t.id === taskId)) return topic;
        const nextTasks = (topic.tasks || []).map((t) => (t.id === taskId ? { ...t, completed: nextVal } : t));
        const prog = computeTopicProgress({ ...topic, tasks: nextTasks });
        return { ...topic, tasks: nextTasks, status: prog.status, completion_progress: prog.pct };
      };
      setSelectedTopic((prev) => (prev ? updateTopicTasks(prev) : prev));
      setJourneyData((prev) => {
        if (!prev) return prev;
        const nextTopics = (prev.topics || []).map(updateTopicTasks);
        const jProg = computeJourneyProgress(prev.journey, nextTopics);
        return {
          ...prev,
          topics: nextTopics,
          journey: {
            ...prev.journey,
            status: jProg.status,
            completion_progress: jProg.pct,
          },
        };
      });
    };

    // Optimistic update for immediate checkbox & parent status/percentage response
    applyTaskPatch(completed);

    const rollbackTask = () => {
      setSelectedTopic(prevSelectedTopic);
      setJourneyData(prevJourneyData);
    };

    const emitThresholdEvents = (topicStatusAfter, journeyStatusAfter) => {
      if (!targetTopic) return;
      if (topicStatusAfter === 'Completed' && prevTopicStatus !== 'Completed') {
        window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
          detail: {
            targetType: 'learning_topic',
            entityId: targetTopic.id,
            journeyId: id,
            journeyCompleted: journeyStatusAfter === 'Completed',
          },
        }));
      } else if (topicStatusAfter && topicStatusAfter !== 'Completed' && (prevTopicStatus === 'Completed' || prevJourneyStatus === 'Completed')) {
        window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
          detail: {
            targetType: 'learning_topic',
            entityId: targetTopic.id,
            ...(prevJourneyStatus === 'Completed' && journeyStatusAfter !== 'Completed' ? { journeyId: id } : {}),
          },
        }));
      }
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    try {
      const res = await fetch('/api/learning?action=toggle_task', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: taskId, completed })
      });
      if (res.ok) {
        const resJson = await res.json().catch(() => ({}));
        const nextTopicSt = resJson?.topic_status;
        const nextJourneySt = resJson?.journey_status;
        emitThresholdEvents(nextTopicSt, nextJourneySt);
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'learning' } }));
        if (user?.id) {
          await updateCachedTaskToggled(user.id, taskId, completed, targetTopic?.id || null, id);
        }
        fetchJourneyDetail(true);
      } else {
        rollbackTask();
        const errData = await res.json().catch(() => ({}));
        setToast({ message: errData.error || 'Failed to update sub-task.', type: 'error' });
      }
    } catch (err) {
      console.error('Failed to toggle task:', err);
      if (!isNative) {
        rollbackTask();
        setToast({
          message: 'Network error — check your connection.',
          type: 'error',
        });
        return;
      }

      if (user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'TOGGLE_TASK', { id: taskId, completed: Boolean(completed) });
        if (queuedId) {
          await updateCachedTaskToggled(user.id, taskId, completed, targetTopic?.id || null, id);
          const nextTasks = (targetTopic?.tasks || []).map((t) => (t.id === taskId ? { ...t, completed } : t));
          const topicProg = computeTopicProgress({ ...targetTopic, tasks: nextTasks });
          const nextTopics = (journeyData?.topics || []).map((tp) =>
            tp.id === targetTopic?.id ? { ...tp, tasks: nextTasks, status: topicProg.status, completion_progress: topicProg.pct } : tp
          );
          const jProg = computeJourneyProgress(journeyData?.journey, nextTopics);
          emitThresholdEvents(topicProg.status, jProg.status);
          setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
        } else {
          rollbackTask();
          setToast({ message: 'Could not save offline changes.', type: 'error' });
        }
      } else {
        rollbackTask();
      }
    }

    if (completed && selectedTopic) {
      const allTasks = selectedTopic.tasks || [];
      const willBeAllDone = allTasks.length > 0 && allTasks.every(t => (t.id === taskId ? true : t.completed));
      if (willBeAllDone) {
        checkAndPromptConnectedHabit(selectedTopic);
      }
    }
  };

  const handleAddTask = async (rawTopicId, title) => {
    if (!session || !id) return { ok: false, error: 'Not signed in.' };
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const result = await runAddTaskAction({
      journeyId: id,
      topicId: rawTopicId,
      title,
      session,
      isOnline: getOnlineStatus() || Capacitor.isNativePlatform(),
      journeyTopics: knownTopics,
      tempIdMap: tempIdMapRef.current,
      inFlightKeys: inFlightKeysRef.current,
      getCurrentJourneyId: () => activeJourneyIdRef.current,
      applyOptimisticTask: (resolvedTopicId, newTask) => {
        setSelectedTopic((prev) => {
          if (!prev || prev.id !== resolvedTopicId) return prev;
          return { ...prev, tasks: [...(prev.tasks || []), newTask] };
        });
        setJourneyData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            topics: (prev.topics || []).map((topic) =>
              topic.id === resolvedTopicId
                ? { ...topic, tasks: [...(topic.tasks || []), newTask] }
                : topic
            ),
          };
        });
      },
      reconcileSavedTask: (resolvedTopicId, tempTaskId, savedTask) => {
        detailEpochRef.current += 1;
        setSelectedTopic((prev) =>
          reconcileSavedTaskSelection(prev, resolvedTopicId, tempTaskId, savedTask)
        );
        setJourneyData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            topics: reconcileSavedTaskInTopics(prev.topics || [], resolvedTopicId, tempTaskId, savedTask),
          };
        });
        fetchJourneyDetail(true);
      },
      rollbackTempTask: (resolvedTopicId, tempTaskId) => {
        setSelectedTopic((prev) => {
          if (!prev || prev.id !== resolvedTopicId) return prev;
          return { ...prev, tasks: (prev.tasks || []).filter((t) => t.id !== tempTaskId) };
        });
        setJourneyData((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            topics: (prev.topics || []).map((topic) =>
              topic.id === resolvedTopicId
                ? { ...topic, tasks: (topic.tasks || []).filter((t) => t.id !== tempTaskId) }
                : topic
            ),
          };
        });
      },
    });
    if (!result.ok && !result.aborted && result.error) {
      setToast({ message: result.error, type: result.pending ? 'info' : 'error' });
    }
    return result;
  };

  const handleDeleteTask = async (rawTopicId, rawTaskId) => {
    if (!session || !id) return { ok: false, error: 'Not signed in.' };
    const topicId = resolvePersistedLearningId(rawTopicId, tempIdMapRef.current);
    const taskId = resolvePersistedLearningId(rawTaskId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const block =
      getTopicActionBlockReason(rawTopicId, knownTopics, tempIdMapRef.current) ||
      getTaskActionBlockReason(rawTaskId, knownTopics, tempIdMapRef.current);
    if (block) {
      setToast({ message: block.error, type: 'info' });
      return block;
    }

    const taskToDelete = selectedTopic?.tasks?.find(t => t.id === taskId)
      || journeyData?.topics?.find(tp => tp.id === topicId)?.tasks?.find(t => t.id === taskId);
    // Optimistic update
    setSelectedTopic(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        tasks: (prev.tasks || []).filter(t => t.id !== taskId)
      };
    });
    setJourneyData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        topics: (prev.topics || []).map(topic => ({
          ...topic,
          tasks: (topic.tasks || []).filter(t => t.id !== taskId)
        }))
      };
    });

    try {
      const res = await fetch('/api/learning', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: taskId, type: 'task' })
      });
      if (res.ok) {
        detailEpochRef.current += 1;
        fetchJourneyDetail(true);
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete subtask.', type: 'error' });
        if (taskToDelete) {
          setSelectedTopic(prev => {
            if (!prev || prev.id !== topicId) return prev;
            return {
              ...prev,
              tasks: prev.tasks?.some(t => t.id === taskId) ? prev.tasks : [...(prev.tasks || []), taskToDelete]
            };
          });
          setJourneyData(prev => {
            if (!prev) return prev;
            return {
              ...prev,
              topics: (prev.topics || []).map(topic => (
                topic.id === topicId
                  ? { ...topic, tasks: topic.tasks?.some(t => t.id === taskId) ? topic.tasks : [...(topic.tasks || []), taskToDelete] }
                  : topic
              ))
            };
          });
        }
      }
    } catch (err) {
      console.error('Failed to delete task:', err);
      setToast({ message: 'Network error — failed to delete subtask.', type: 'error' });
      if (taskToDelete) {
        setSelectedTopic(prev => {
          if (!prev || prev.id !== topicId) return prev;
          return {
            ...prev,
            tasks: prev.tasks?.some(t => t.id === taskId) ? prev.tasks : [...(prev.tasks || []), taskToDelete]
          };
        });
        setJourneyData(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            topics: (prev.topics || []).map(topic => (
              topic.id === topicId
                ? { ...topic, tasks: topic.tasks?.some(t => t.id === taskId) ? topic.tasks : [...(topic.tasks || []), taskToDelete] }
                : topic
            ))
          };
        });
      }
    }
  };

  const executeDeleteTopic = async (rawTopicId) => {
    if (!session || !id) return;
    const topicId = resolvePersistedLearningId(rawTopicId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const block = getTopicActionBlockReason(rawTopicId, knownTopics, tempIdMapRef.current);
    if (block) {
      setToast({ message: block.error, type: 'info' });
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

    const deletedTopic = journeyData?.topics?.find(t => t.id === topicId);
    const prevJourneyData = journeyData;
    const nextTopics = (journeyData?.topics || []).filter((t) => t.id !== topicId);
    const jProg = computeJourneyProgress(journeyData?.journey, nextTopics);

    // Optimistic topic deletion & live journey % recalculation
    setJourneyData(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        topics: nextTopics,
        journey: { ...prev.journey, status: jProg.status, completion_progress: jProg.pct },
      };
    });
    if (selectedTopic?.id === topicId) {
      setTopicModalOpen(false);
      setSelectedTopic(null);
    }

    // Kill topic alarms & snoozes BEFORE sending DELETE
    await cancelRemindersForEntity({ targetType: 'learning_topic', entityId: topicId, session });

    const restoreTopic = () => {
      setJourneyData((prev) => {
        if (!prev || !deletedTopic) return prevJourneyData || prev;
        if (prev.topics?.some((t) => t.id === topicId)) return prev;
        return prevJourneyData || { ...prev, topics: [...(prev.topics || []), deletedTopic] };
      });
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
    };

    try {
      const res = await fetch('/api/learning', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: topicId, type: 'topic' })
      });
      if (res.ok) {
        if (user?.id && journeyData) {
          saveCachedData(user.id, 'learning_journey', {
            ...journeyData,
            topics: nextTopics,
            journey: { ...journeyData.journey, status: jProg.status, completion_progress: jProg.pct },
          }, id);
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'learning' } }));
        fetchJourneyDetail(true);
      } else {
        restoreTopic();
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete topic.', type: 'error' });
      }
    } catch (err) {
      console.error('Failed to delete topic:', err);
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_TOPIC', { id: topicId, type: 'topic' });
        if (queuedId) {
          if (journeyData) {
            await saveCachedData(user.id, 'learning_journey', {
              ...journeyData,
              topics: nextTopics,
              journey: { ...journeyData.journey, status: jProg.status, completion_progress: jProg.pct },
            }, id);
          }
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Topic deleted offline. Will sync when reconnected.', type: 'info' });
          return;
        }
      }
      restoreTopic();
      setToast({ message: 'Network error — failed to delete topic.', type: 'error' });
    }
  };

  const handleDeleteTopic = (rawTopicId, skipNativeConfirm = false) => {
    if (!session || !id) return;
    const topicId = resolvePersistedLearningId(rawTopicId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const block = getTopicActionBlockReason(rawTopicId, knownTopics, tempIdMapRef.current);
    if (block) {
      setToast({ message: block.error, type: 'info' });
      return;
    }
    if (skipNativeConfirm) {
      executeDeleteTopic(topicId);
      return;
    }
    const target = journeyData?.topics?.find((t) => t.id === topicId);
    setDeleteConfirm({
      type: 'topic',
      topicId,
      title: `Delete "${target?.title || 'Topic'}"?`,
      message: 'Are you sure you want to delete this topic and all its subtasks?',
      confirmLabel: 'Delete Topic',
    });
  };

  const executeDeleteJourney = async () => {
    if (!session || !id) return;
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return;
    }

    const topicIds = (journeyData?.topics || []).map((t) => t.id).filter(Boolean);
    await cancelRemindersForEntity({
      targetType: 'learning_journey',
      entityId: id,
      topicIds,
      session,
    });

    try {
      const res = await fetch('/api/learning', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id, type: 'journey' })
      });
      if (res.ok) {
        if (user?.id) {
          const cachedHub = await getCachedData(user.id, 'learning_hub').catch(() => null);
          if (cachedHub?.journeys) {
            await saveCachedData(user.id, 'learning_hub', {
              ...cachedHub,
              journeys: cachedHub.journeys.filter((j) => j.id !== id),
            });
          }
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'learning' } }));
        navigate('/learning');
      } else {
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete journey.', type: 'error' });
      }
    } catch (err) {
      console.error('Failed to delete journey:', err);
      if (isNative && user?.id) {
        const queuedId = await enqueueOfflineAction(user.id, 'DELETE_JOURNEY', { id, type: 'journey' });
        if (queuedId) {
          const cachedHub = await getCachedData(user.id, 'learning_hub').catch(() => null);
          if (cachedHub?.journeys) {
            await saveCachedData(user.id, 'learning_hub', {
              ...cachedHub,
              journeys: cachedHub.journeys.filter((j) => j.id !== id),
            });
          }
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          navigate('/learning');
          return;
        }
      }
      window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
      setToast({ message: 'Network error — failed to delete journey.', type: 'error' });
    }
  };

  const handleDeleteJourney = () => {
    if (!session || !id) return;
    setDeleteConfirm({
      type: 'journey',
      title: `Delete "${journeyData?.journey?.title || 'Learning Journey'}"?`,
      message: 'Are you sure you want to delete this entire learning journey? This cannot be undone.',
      confirmLabel: 'Delete Journey',
    });
  };

  const handleDeleteResource = async (resourceId) => {
    if (!session) return;
    try {
      const res = await fetch('/api/learning', {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ id: resourceId, type: 'resource' })
      });
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to delete resource.', type: 'error' });
        return;
      }
      detailEpochRef.current += 1;
      setSelectedTopic((prev) =>
        prev ? { ...prev, resources: (prev.resources || []).filter((r) => r.id !== resourceId) } : prev
      );
      setJourneyData((prev) =>
        prev
          ? {
              ...prev,
              topics: (prev.topics || []).map((t) => ({
                ...t,
                resources: (t.resources || []).filter((r) => r.id !== resourceId),
              })),
            }
          : prev
      );
    } catch (err) {
      console.error('Failed to delete resource:', err);
      setToast({ message: 'Network error — failed to delete resource.', type: 'error' });
    }
    fetchJourneyDetail(true);
  };

  const handleDeleteNote = async (noteId) => {
    const res = await deleteLearningNote({
      journeyId: id,
      noteId,
      session,
      isOnline: getOnlineStatus(),
      currentDetail: journeyData,
    });
    if (!res.ok) {
      setToast({ message: res.error, type: 'error' });
      return res;
    }
    setSelectedTopic((prev) => (prev ? { ...prev, notes: (prev.notes || []).filter((n) => n.id !== noteId) } : prev));
    if (res.nextDetail) setJourneyData(res.nextDetail);
    setToast({ message: 'Note deleted', type: 'success' });
    fetchJourneyDetail(true);
    return res;
  };

  const checkAndPromptConnectedHabit = async (targetTopic) => {
    if (!session || !journeyData || !targetTopic) return;
    const connections = journeyData.habitConnections || [];
    if (!connections.length) return;

    let habit = connections[0]?.habits;
    const habitId = connections[0]?.habit_id;

    if (!habit && habitId) {
      try {
        const hRes = await fetch('/api/habits', {
          headers: { Authorization: `Bearer ${session.access_token}` }
        });
        if (hRes.ok) {
          const habits = await hRes.json();
          habit = habits.find(h => h.id === habitId);
        }
      } catch (err) {
        console.warn('Could not load habits for connection prompt:', err);
      }
    }

    if (!habit || !habit.id) return;

    // Never prompt to check in paused, archived, or off-schedule habits
    const todayDate = formatLocalYMD();
    if (habit.archived_at || habit.status === 'paused' || !matchesHabitScheduleOnDate(habit, todayDate)) {
      return;
    }

    // Check if habit is already completed today
    try {
      const tRes = await fetch(`/api/tracking?date=${todayDate}&habit_id=${habit.id}`, {
        headers: { Authorization: `Bearer ${session.access_token}` }
      });
      if (tRes.ok) {
        const logs = await tRes.json();
        const alreadyDone = Array.isArray(logs) && logs.some(t => t.habit_id === habit.id && t.status === true);
        if (alreadyDone) return;
      }
    } catch {
      // ignore network check error
    }

    setConfirmModalData({ topic: targetTopic, habit });
  };

  const handleConfirmHabitDone = async () => {
    if (!confirmModalData?.habit || !session) return;
    setConfirmLoading(true);

    const habit = confirmModalData.habit;
    const topic = confirmModalData.topic;
    const todayDate = formatLocalYMD();
    if (habit.archived_at || habit.status === 'paused' || !matchesHabitScheduleOnDate(habit, todayDate)) {
      setConfirmLoading(false);
      setConfirmModalData(null);
      setToast({
        message: `Cannot log "${habit.habit_name}" — ${habit.status === 'paused' ? 'habit is paused' : `not due today (${formatHabitScheduleLabel(habit, todayDate)})`}.`,
        type: 'info',
      });
      return;
    }
    const isQuantity = habit.tracking_type === 'quantity';
    const targetQty = Number(habit.target_quantity) || 1;

    try {
      const res = await fetch('/api/tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          habit_id: habit.id,
          completion_date: todayDate,
          status: true,
          completion_source: 'learning',
          completion_ref_id: topic?.id,
          action: isQuantity ? 'add' : undefined,
          amount: isQuantity ? targetQty : undefined
        })
      });

      if (res.ok) {
        fireSmall();
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
          detail: { targetType: 'habit', entityId: habit.id, date: todayDate }
        }));
        setConfirmModalData(null);
        setToast({
          message: `Marked "${habit.habit_name}" as done! 🎯`,
          type: 'success',
          actionLabel: 'Undo',
          onAction: async () => {
            try {
              await fetch('/api/tracking', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${session.access_token}`
                },
                body: JSON.stringify({
                  habit_id: habit.id,
                  completion_date: todayDate,
                  status: false,
                  action: isQuantity ? 'reset' : undefined,
                  amount: 0
                })
              });
              window.dispatchEvent(new CustomEvent('habittracker-stats-updated'));
              window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
                detail: { targetType: 'habit', entityId: habit.id, date: todayDate }
              }));
              setToast({ message: `Reverted "${habit.habit_name}".`, type: 'info' });
            } catch (err) {
              console.warn('[Learning] Undo error:', err);
            }
          }
        });
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to update habit progress.', type: 'error' });
      }
    } catch (err) {
      console.error('[Learning] Confirm habit error:', err);
    } finally {
      setConfirmLoading(false);
    }
  };

  const handleUpdateTopic = async (rawTopicId, payload) => {
    if (!session) return { ok: false, error: 'Not signed in.' };
    const topicId = resolvePersistedLearningId(rawTopicId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const block = getTopicActionBlockReason(rawTopicId, knownTopics, tempIdMapRef.current);
    if (block) {
      setToast({ message: block.error, type: 'info' });
      return block;
    }
    const isNative = Capacitor.isNativePlatform();
    if (!isNative && !getOnlineStatus()) {
      setToast({
        message: 'You are offline. Connect to the internet to use HabiZ in the browser. Install the Android app to use it offline.',
        type: 'error',
      });
      return { ok: false, error: 'Offline' };
    }

    const prevTopic = journeyData?.topics?.find((t) => t.id === topicId) || selectedTopic;
    const wasTopicCompleted = computeTopicProgress(prevTopic).isCompleted;
    const isCompleting = payload?.status === 'Completed';
    const isUncompleting = payload?.status && payload.status !== 'Completed' && wasTopicCompleted;
    const cascadedTaskIds = isCompleting
      ? (prevTopic?.tasks || []).filter((tk) => !tk.completed).map((tk) => tk.id)
      : [];

    // Instant optimistic cascade when marking topic Completed, or clean reset when undoing completion
    if (isCompleting) {
      setSelectedTopic((prev) => {
        if (!prev || prev.id !== topicId) return prev;
        const tasks = (prev.tasks || []).map((tk) => ({ ...tk, completed: true }));
        return { ...prev, status: 'Completed', completion_progress: 100, tasks };
      });
      setJourneyData((prev) => {
        if (!prev) return prev;
        const nextTopics = (prev.topics || []).map((tp) => {
          if (tp.id !== topicId) return tp;
          const tasks = (tp.tasks || []).map((tk) => ({ ...tk, completed: true }));
          return { ...tp, status: 'Completed', completion_progress: 100, tasks };
        });
        const jProg = computeJourneyProgress(prev.journey, nextTopics);
        return {
          ...prev,
          topics: nextTopics,
          journey: { ...prev.journey, status: jProg.status, completion_progress: jProg.pct },
        };
      });
    } else if (isUncompleting) {
      setSelectedTopic((prev) => {
        if (!prev || prev.id !== topicId) return prev;
        const allDone = Array.isArray(prev.tasks) && prev.tasks.length > 0 && prev.tasks.every((tk) => tk.completed);
        const tasks = allDone ? prev.tasks.map((tk) => ({ ...tk, completed: false })) : prev.tasks;
        return {
          ...prev,
          status: payload.status,
          completion_progress: payload.completion_progress !== undefined ? payload.completion_progress : 0,
          tasks,
        };
      });
      setJourneyData((prev) => {
        if (!prev) return prev;
        const nextTopics = (prev.topics || []).map((tp) => {
          if (tp.id !== topicId) return tp;
          const allDone = Array.isArray(tp.tasks) && tp.tasks.length > 0 && tp.tasks.every((tk) => tk.completed);
          const tasks = allDone ? tp.tasks.map((tk) => ({ ...tk, completed: false })) : tp.tasks;
          return {
            ...tp,
            status: payload.status,
            completion_progress: payload.completion_progress !== undefined ? payload.completion_progress : 0,
            tasks,
          };
        });
        const jProg = computeJourneyProgress(prev.journey, nextTopics);
        return {
          ...prev,
          topics: nextTopics,
          journey: { ...prev.journey, status: jProg.status, completion_progress: jProg.pct },
        };
      });
    }

    const requestBody = isUncompleting && payload.completion_progress === undefined
      ? { id: topicId, ...payload, completion_progress: 0 }
      : { id: topicId, ...payload };

    try {
      const res = await fetch('/api/learning?action=update_topic', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify(requestBody)
      });
      if (res.ok) {
        const resJson = await res.json().catch(() => ({}));
        if (user?.id && payload?.status) {
          await updateCachedLearningTopicDone(user.id, topicId, payload.status, { journeyId: id });
        }
        if (isCompleting) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
            detail: {
              targetType: 'learning_topic',
              entityId: topicId,
              journeyId: id,
              journeyCompleted: resJson?.journey_status === 'Completed',
              cascadedEntityIds: resJson?.cascaded_task_ids || cascadedTaskIds,
            },
          }));
        } else if (isUncompleting) {
          window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
            detail: { targetType: 'learning_topic', entityId: topicId, journeyId: id },
          }));
        }
        window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
        window.dispatchEvent(new CustomEvent('habittracker-stats-updated', { detail: { source: 'learning' } }));
        fetchJourneyDetail(true);
      } else {
        const errJson = await res.json().catch(() => ({}));
        setToast({ message: errJson.error || 'Failed to update topic.', type: 'error' });
        fetchJourneyDetail(true);
      }
    } catch (err) {
      console.error('Failed to update topic:', err);
      if (isNative && user?.id && payload?.status) {
        const queued = await enqueueOfflineAction(user.id, 'UPDATE_TOPIC', { id: topicId, status: payload.status });
        if (queued) {
          await updateCachedLearningTopicDone(user.id, topicId, payload.status, { journeyId: id });
          if (isCompleting) {
            window.dispatchEvent(new CustomEvent('habittracker-entity-completed', {
              detail: { targetType: 'learning_topic', entityId: topicId, journeyId: id, cascadedEntityIds: cascadedTaskIds },
            }));
          } else if (isUncompleting) {
            window.dispatchEvent(new CustomEvent('habittracker-entity-uncompleted', {
              detail: { targetType: 'learning_topic', entityId: topicId, journeyId: id },
            }));
          }
          window.dispatchEvent(new CustomEvent('habittracker-reminders-updated'));
          setToast({ message: 'Saved offline. Changes will sync when reconnected.', type: 'info' });
          return;
        }
      }
      setToast({ message: 'Network error — failed to update topic.', type: 'error' });
    }

    if (isCompleting) {
      const targetTopic = prevTopic || { id: topicId, title: 'Topic' };
      checkAndPromptConnectedHabit(targetTopic);
    }
  };

  const handleAddTopic = async (e, overrideTitle = null) => {
    if (e?.preventDefault) e.preventDefault();
    const rawTitle = typeof overrideTitle === 'string' ? overrideTitle : quickTopicTitle;
    const title = rawTitle.trim();
    if (!title || !session || !id || savingTopic) return;

    setAddTopicError('');
    setSavingTopic(true);
    setQuickTopicTitle('');
    setAddTopicOpen(false);

    const result = await runAddTopicAction({
      journeyId: id,
      title,
      session,
      isOnline: getOnlineStatus() || Capacitor.isNativePlatform(),
      tempIdMap: tempIdMapRef.current,
      inFlightKeys: inFlightKeysRef.current,
      getCurrentJourneyId: () => activeJourneyIdRef.current,
      applyOptimisticTopic: (tempTopic) => {
        setJourneyData((prev) => (prev ? { ...prev, topics: [...(prev.topics || []), tempTopic] } : prev));
      },
      reconcileSavedTopic: (tempTopicId, savedTopic) => {
        detailEpochRef.current += 1;
        setJourneyData((prev) => reconcileSavedTopicInDetail(prev, tempTopicId, savedTopic));
        setSelectedTopic((prev) => reconcileSavedTopicSelection(prev, tempTopicId, savedTopic));
        fetchJourneyDetail(true);
      },
      rollbackTempTopic: (tempTopicId) => {
        setJourneyData((prev) =>
          prev ? { ...prev, topics: (prev.topics || []).filter((t) => t.id !== tempTopicId) } : prev
        );
        setSelectedTopic((prev) => {
          if (prev && (prev.id === tempTopicId || prev._tempId === tempTopicId)) {
            setTopicModalOpen(false);
            return null;
          }
          return prev;
        });
      },
    });

    setSavingTopic(false);
    if (!result.ok && !result.aborted && !result.duplicate) {
      const preserved = result.preservedTitle || title;
      setQuickTopicTitle(preserved);
      setAddTopicOpen(true);
      setAddTopicError(result.error || 'Failed to add topic.');
      setToast({
        message: result.error || 'Failed to add topic.',
        type: 'error',
        actionLabel: 'Retry',
        onAction: () => handleAddTopic(null, preserved),
      });
    }
    return result;
  };

  const handleAddResource = async (rawTopicId, title, url, resource_type) => {
    if (!session || !id) return { ok: false, error: 'Not signed in.' };
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const result = await runAddResourceAction({
      journeyId: id,
      topicId: rawTopicId,
      title,
      url,
      resourceType: resource_type,
      session,
      isOnline: getOnlineStatus() || Capacitor.isNativePlatform(),
      journeyTopics: knownTopics,
      tempIdMap: tempIdMapRef.current,
      inFlightKeys: inFlightKeysRef.current,
      getCurrentJourneyId: () => activeJourneyIdRef.current,
      applySavedResource: (resolvedTopicId, savedResource) => {
        detailEpochRef.current += 1;
        setSelectedTopic((prev) =>
          prev && prev.id === resolvedTopicId
            ? { ...prev, resources: [...(prev.resources || []), savedResource] }
            : prev
        );
        setJourneyData((prev) =>
          prev
            ? {
                ...prev,
                topics: (prev.topics || []).map((t) =>
                  t.id === resolvedTopicId
                    ? { ...t, resources: [...(t.resources || []), savedResource] }
                    : t
                ),
              }
            : prev
        );
        fetchJourneyDetail(true);
      },
    });
    if (!result.ok && !result.aborted) {
      setToast({ message: result.error || 'Failed to add resource.', type: result.pending ? 'info' : 'error' });
    } else if (result.ok) {
      setToast({ message: 'Resource saved', type: 'success' });
    }
    return result;
  };

  const handleAddNote = async (rawTopicId, content) => {
    const topicId = resolvePersistedLearningId(rawTopicId, tempIdMapRef.current);
    const knownTopics = [
      ...(journeyData?.topics || []),
      ...(selectedTopic ? [selectedTopic] : []),
    ];
    const block = getTopicActionBlockReason(rawTopicId, knownTopics, tempIdMapRef.current);
    if (block) {
      setToast({ message: block.error, type: 'info' });
      return block;
    }
    const res = await addLearningNote({
      journeyId: id,
      topicId,
      content,
      session,
      isOnline: getOnlineStatus(),
      currentDetail: journeyData,
    });
    if (!res.ok) {
      setToast({ message: res.error, type: 'error' });
      return res;
    }
    detailEpochRef.current += 1;
    setSelectedTopic((prev) =>
      prev && prev.id === topicId
        ? { ...prev, notes: [res.note, ...(prev.notes || [])] }
        : prev
    );
    if (res.nextDetail) setJourneyData(res.nextDetail);
    setToast({ message: 'Note saved', type: 'success' });
    fetchJourneyDetail(true);
    return res;
  };

  const handleEditNote = async (noteId, content) => {
    const res = await editLearningNote({
      journeyId: id,
      noteId,
      content,
      session,
      isOnline: getOnlineStatus(),
      currentDetail: journeyData,
    });
    if (!res.ok) {
      setToast({ message: res.error, type: 'error' });
      return res;
    }
    setSelectedTopic((prev) =>
      prev
        ? { ...prev, notes: (prev.notes || []).map((n) => (n.id === noteId ? { ...n, ...res.note } : n)) }
        : prev
    );
    if (res.nextDetail) setJourneyData(res.nextDetail);
    setToast({ message: 'Note updated', type: 'success' });
    fetchJourneyDetail(true);
    return res;
  };

  const handleConnectHabit = async (journeyId, habitId) => {
    if (!session) return;
    try {
      await fetch('/api/learning?action=connect_habit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ journey_id: journeyId, habit_id: habitId })
      });
    } catch (err) {
      console.error('Failed to connect habit:', err);
    }
    fetchJourneyDetail(true);
  };

  if (loading) {
    return <HabizLoader size="lg" text="Loading Workspace..." />;
  }

  if (isNotFound) {
    return (
      <div className="text-center py-16 space-y-3">
        <h3 className="text-lg font-bold text-gray-900 dark:text-white">Journey Not Found</h3>
        <p className="text-xs text-slate-400">This learning journey does not exist or may have been deleted.</p>
        <button
          onClick={() => navigate('/learning')}
          className="text-xs font-semibold text-[#3d7a75] dark:text-[#5fae9e] hover:underline cursor-pointer"
        >
          Return to Learning Hub
        </button>
      </div>
    );
  }

  if (fetchError || !journeyData || !journeyData.journey) {
    return (
      <div className="text-center py-16 space-y-3">
        <h3 className="text-lg font-bold text-gray-900 dark:text-white">Unable to Load Learning Journey</h3>
        <p className="text-xs text-rose-400">{fetchError || 'Please check your connection and try again.'}</p>
        <div className="flex items-center justify-center gap-4 pt-1">
          <button
            type="button"
            onClick={() => { setLoading(true); fetchJourneyDetail(); }}
            className="px-3.5 py-1.5 rounded-xl bg-[#178274] hover:bg-[#136c60] text-white text-xs font-bold cursor-pointer"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => navigate('/learning')}
            className="text-xs font-semibold text-[#3d7a75] dark:text-[#5fae9e] hover:underline cursor-pointer"
          >
            Return to Learning Hub
          </button>
        </div>
      </div>
    );
  }

  const { journey, phases, unphasedTopics, topics, habitConnections } = journeyData;
  const journeyPct = computeJourneyProgress(journey, topics).pct;

  return (
    <div className="space-y-6 page-enter pb-16">
      {usingStaleCache && (
        <div className="flex items-center justify-between gap-3 p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-200">
          <span>Showing saved offline snapshot — live workspace could not refresh.</span>
          <button
            type="button"
            onClick={() => fetchJourneyDetail()}
            className="font-bold text-amber-300 underline cursor-pointer flex-shrink-0"
          >
            Retry
          </button>
        </div>
      )}
      {/* Back Button */}
      <button
        onClick={() => navigate('/learning')}
        className="flex items-center gap-1.5 text-xs font-semibold text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white transition-colors"
      >
        <ArrowLeft size={16} /> Back to Learning Space
      </button>

      {/* TOP HEADER CARD */}
      <div className="habiz-panel rounded-3xl p-4 sm:p-7 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-teal-500/15 text-teal-300 border border-teal-500/25">
                {journey.category || 'Learning Journey'}
              </span>

              {/* Quick Study Reminder Button */}
              <button
                type="button"
                onClick={() => navigate('/reminders', { state: { openAdd: true, prefillType: 'learning', prefillId: journey.id } })}
                className="flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-1 rounded-full bg-white/[0.04] text-slate-300 border border-white/[0.06] hover:bg-white/[0.08] transition-colors cursor-pointer"
                title="Set Study Schedule or Deadline Reminder"
              >
                <Bell size={13} className="text-teal-400" />
                <span>Study Reminder</span>
              </button>
            </div>

            <h1 className="text-xl sm:text-3xl font-black text-white tracking-tight break-words">
              {journey.title}
            </h1>

            {journey.personal_goal && (
              <p className="text-xs text-teal-300 font-medium flex items-center gap-1 mt-1">
                <Sparkles size={13} className="text-amber-400" /> Goal: {journey.personal_goal}
              </p>
            )}
          </div>

          {/* Three-dot More Actions Menu */}
          <div className="relative self-start" ref={menuRef}>
            <button
              type="button"
              onClick={() => setActionsMenuOpen(prev => !prev)}
              aria-label="More actions"
              title="More actions"
              className={`w-10 h-10 rounded-xl flex items-center justify-center transition-all duration-200 cursor-pointer ${
                actionsMenuOpen
                  ? 'bg-white/[0.1] text-white shadow-xs'
                  : 'text-slate-400 hover:text-white hover:bg-white/[0.05]'
              }`}
            >
              <MoreVertical size={18} />
            </button>

            {actionsMenuOpen && (
              <div className="absolute right-0 mt-2 w-48 rounded-2xl habiz-panel border border-white/[0.08] shadow-2xl p-1.5 z-30 space-y-0.5">
                {/* 1. Add Topic */}
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setAddTopicOpen(true);
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-slate-200 hover:bg-teal-500/15 hover:text-teal-300 transition-all text-left cursor-pointer group"
                >
                  <div className="w-6 h-6 rounded-lg bg-teal-500/15 flex items-center justify-center text-teal-400 group-hover:scale-105 transition-transform">
                    <Plus size={14} />
                  </div>
                  <span>Add Topic</span>
                </button>

                {/* 2. Connect Habit */}
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    setHabitModalOpen(true);
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-slate-200 hover:bg-white/[0.05] transition-all text-left cursor-pointer group"
                >
                  <div className="w-6 h-6 rounded-lg bg-white/[0.05] flex items-center justify-center text-slate-400 group-hover:scale-105 transition-transform">
                    <Link size={14} />
                  </div>
                  <span className="flex-1">Connect Habit</span>
                  {habitConnections && habitConnections.length > 0 && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-teal-500/20 text-teal-300">
                      {habitConnections.length}
                    </span>
                  )}
                </button>

                {/* Divider */}
                <div className="my-1 border-t border-white/[0.06]" />

                {/* 3. Delete Journey (subtle destructive) */}
                <button
                  type="button"
                  onClick={() => {
                    setActionsMenuOpen(false);
                    handleDeleteJourney();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-xs font-medium text-red-400 hover:bg-red-500/10 transition-all text-left cursor-pointer group"
                >
                  <div className="w-6 h-6 rounded-lg bg-red-500/10 flex items-center justify-center text-red-400 group-hover:scale-105 transition-transform">
                    <Trash2 size={14} />
                  </div>
                  <span>Delete Journey</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Overview Dual Progress */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-white/[0.06] text-xs">
          <div>
            <div className="flex items-center justify-between text-slate-400 mb-1">
              <span>Overall Completion Progress</span>
              <span className="font-bold text-teal-300">{journeyPct}%</span>
            </div>
            <div className="w-full h-2 bg-white/[0.05] rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-[#178274] to-[#2dd4bf] rounded-full transition-all duration-300"
                style={{ width: `${journeyPct}%` }}
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between text-gray-500 dark:text-gray-400 mb-1">
              <span>Overall Personal Mastery</span>
              <span className="font-bold text-[#7570ab] dark:text-[#b0aee0]">{journey.understanding_progress}%</span>
            </div>
            <div className="w-full h-2 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
              <div
                className="h-full bg-[#7570ab] dark:bg-[#b0aee0] rounded-full transition-all duration-300"
                style={{ width: `${journey.understanding_progress}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* QUICK ADD TOPIC FORM */}
      {addTopicOpen && (
        <div className="p-3.5 sm:p-4 bg-white dark:bg-gray-800 border border-[#3d7a75]/30 dark:border-[#5fae9e]/30 rounded-2xl space-y-2 animate-fadeIn">
          <div className="flex flex-wrap sm:flex-nowrap gap-2">
            <input
              type="text"
              placeholder="Topic title..."
              value={quickTopicTitle}
              onChange={e => {
                setQuickTopicTitle(e.target.value);
                if (addTopicError) setAddTopicError('');
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddTopic();
                }
              }}
              disabled={savingTopic}
              className="flex-1 min-w-0 min-h-[42px] px-3.5 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-xl text-xs dark:text-white disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => handleAddTopic()}
              disabled={savingTopic || !quickTopicTitle.trim()}
              className="w-full sm:w-auto min-h-[42px] text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] disabled:opacity-50 text-white px-4 py-2 rounded-xl cursor-pointer shadow-xs transition-colors"
            >
              {savingTopic ? 'Saving...' : 'Add Topic'}
            </button>
          </div>
          {addTopicError && (
            <p className="text-xs text-red-500 dark:text-red-400">{addTopicError}</p>
          )}
        </div>
      )}

      {/* JOURNEY ROADMAP VISUALIZATION */}
      <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-3xl p-4 sm:p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-1.5 mb-4">
          <h3 className="font-bold text-gray-900 dark:text-white text-base">Journey Roadmap</h3>
          <span className="text-xs text-gray-400">Click any topic or subtask to mark complete or open workspace</span>
        </div>

        <JourneyTimelineView
          phases={phases}
          unphasedTopics={unphasedTopics}
          topics={topics}
          onSelectTopic={handleOpenTopic}
          onDeleteTopic={handleDeleteTopic}
          onToggleTask={handleToggleTask}
          onDeleteTask={handleDeleteTask}
          onAddTask={handleAddTask}
          onUpdateTopic={handleUpdateTopic}
        />
      </div>

      {/* MODALS */}
      <TopicWorkspaceModal
        isOpen={topicModalOpen}
        onClose={() => setTopicModalOpen(false)}
        topic={selectedTopic}
        journeyId={id}
        onToggleTask={handleToggleTask}
        onAddTask={handleAddTask}
        onDeleteTask={handleDeleteTask}
        onUpdateTopic={handleUpdateTopic}
        onAddResource={handleAddResource}
        onAddNote={handleAddNote}
        onEditNote={handleEditNote}
        onDeleteResource={handleDeleteResource}
        onDeleteNote={handleDeleteNote}
        onDeleteTopic={(topicId) => handleDeleteTopic(topicId, true)}
      />

      <HabitConnectionModal
        isOpen={habitModalOpen}
        onClose={() => setHabitModalOpen(false)}
        journey={journey}
        onConnect={handleConnectHabit}
      />

      {/* Auto-Tracking Topic-to-Habit Confirmation Modal */}
      <TopicHabitConfirmModal
        open={Boolean(confirmModalData)}
        onClose={() => setConfirmModalData(null)}
        topic={confirmModalData?.topic}
        habit={confirmModalData?.habit}
        loading={confirmLoading}
        onConfirm={handleConfirmHabitDone}
      />

      <ConfirmDialog
        open={Boolean(deleteConfirm)}
        title={deleteConfirm?.title}
        message={deleteConfirm?.message}
        cancelLabel="Cancel"
        confirmLabel={deleteConfirm?.confirmLabel || 'Delete'}
        destructive
        onClose={() => setDeleteConfirm(null)}
        onConfirm={() => {
          const pending = deleteConfirm;
          setDeleteConfirm(null);
          if (pending?.type === 'topic' && pending.topicId) {
            executeDeleteTopic(pending.topicId);
          } else if (pending?.type === 'journey') {
            executeDeleteJourney();
          }
        }}
      />

      {/* Undo Toast */}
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
