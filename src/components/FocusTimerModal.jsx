import { useState, useEffect, useRef } from 'react';
import Modal from './Modal';
import CustomSelect from './CustomSelect';
import { Play, Pause, RotateCcw, CheckCircle, Clock, Volume2, Sparkles, Undo2 } from 'lucide-react';
import { useConfetti } from '../hooks/useConfetti';
import { formatLocalYMD } from '../lib/goalReminderUtils';
import { matchesHabitScheduleOnDate, formatHabitScheduleLabel } from '../lib/habitEligibility';
import { isTimerUndoStale } from '../lib/timerUndo';
import {
  isPersistedTimerHabit,
  isActiveTimerHabit,
  reconcileTimerHabitSelection,
} from '../lib/timerSelection';

export default function FocusTimerModal({
  open,
  onClose,
  habits = [],
  tracking = [],
  onCompleteHabit,
  onUndoHabit
}) {
  const [selectedHabitId, setSelectedHabitId] = useState('');
  const [durationMinutes, setDurationMinutes] = useState(25);
  const [timeLeft, setTimeLeft] = useState(25 * 60);
  const [isRunning, setIsRunning] = useState(false);
  const [mode, setMode] = useState('timer'); // 'timer' | 'stopwatch'
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [autoCompleteBanner, setAutoCompleteBanner] = useState(null);
  const [completingHabit, setCompletingHabit] = useState(false);

  const timerRef = useRef(null);
  const wasOpenRef = useRef(open);
  const { firePerfectDay, fireSmall } = useConfetti();

  const { selectableHabits, hasPendingHabits } = reconcileTimerHabitSelection(habits, selectedHabitId, {
    isRunning,
    holdAfterRemoval: autoCompleteBanner?.type === 'removed',
  });

  // While running, lock selection to active habit; stop immediately if removed/paused/archived.
  // Only follow the saved list once the timer is idle (and not displaying a removed-stop notice).
  useEffect(() => {
    const {
      selectionChanged,
      nextSelectedHabitId,
      nextHabit,
      removedWhileRunning,
    } = reconcileTimerHabitSelection(habits, selectedHabitId, {
      isRunning,
      holdAfterRemoval: autoCompleteBanner?.type === 'removed',
    });

    if (removedWhileRunning) {
      clearInterval(timerRef.current);
      setIsRunning(false);
      setSelectedHabitId('');
      setAutoCompleteBanner({
        habitId: selectedHabitId,
        type: 'removed',
        message: 'This habit was removed, timer stopped',
      });
      return;
    }

    if (!selectionChanged) {
      return;
    }

    if (nextHabit) {
      setSelectedHabitId(nextSelectedHabitId);
      if (!isRunning) {
        const dur = nextHabit.timer_duration || 25;
        setDurationMinutes(dur);
        setTimeLeft(dur * 60);
        setElapsedSeconds(0);
      }
      return;
    }

    setSelectedHabitId('');
    setAutoCompleteBanner((prev) => (prev && prev.type !== 'conflict' && prev.type !== 'removed' ? null : prev));
  }, [habits, selectedHabitId, isRunning, autoCompleteBanner?.type]);

  // Retire stale completion/Undo notices when closing or reopening (without resetting running timer state)
  useEffect(() => {
    if (!open || !wasOpenRef.current) {
      setAutoCompleteBanner(null);
    }
    wasOpenRef.current = open;
  }, [open]);

  // Invalidate active completion/status banner if target habit, local date, or tracking version changed
  useEffect(() => {
    if (!open || !autoCompleteBanner) return;
    if (
      autoCompleteBanner.type === 'conflict' ||
      autoCompleteBanner.type === 'error' ||
      autoCompleteBanner.type === 'removed'
    ) {
      return;
    }

    const todayDate = formatLocalYMD();
    if (autoCompleteBanner.date && autoCompleteBanner.date !== todayDate) {
      setAutoCompleteBanner(null);
      return;
    }

    const persisted = habits.filter(isPersistedTimerHabit);
    const targetHabit = persisted.find((h) => h.id === autoCompleteBanner.habitId);
    if (!targetHabit) {
      setAutoCompleteBanner(null);
      return;
    }

    const isDueToday =
      targetHabit.status !== 'paused' &&
      !targetHabit.archived_at &&
      matchesHabitScheduleOnDate(targetHabit, todayDate);

    if (autoCompleteBanner.type === 'off_schedule') {
      if (isDueToday) {
        setAutoCompleteBanner(null);
      }
      return;
    }

    if (!isDueToday) {
      setAutoCompleteBanner(null);
      return;
    }

    const currentRecord = Array.isArray(tracking)
      ? tracking.find((t) => t.habit_id === targetHabit.id && (!t.completion_date || t.completion_date === todayDate)) || null
      : null;

    if (autoCompleteBanner.type === 'already_done') {
      if (!currentRecord || currentRecord.status !== true) {
        setAutoCompleteBanner(null);
      }
      return;
    }

    if (autoCompleteBanner.type === 'auto') {
      if (autoCompleteBanner.snapshot) {
        if (isTimerUndoStale(targetHabit, currentRecord, autoCompleteBanner.snapshot)) {
          setAutoCompleteBanner(null);
        }
      } else if (!currentRecord || currentRecord.status !== true) {
        setAutoCompleteBanner(null);
      }
    }
  }, [open, autoCompleteBanner, habits, tracking]);

  const handleSelectHabit = (id) => {
    const h = selectableHabits.find((item) => item.id === id);
    if (!h) return;
    setSelectedHabitId(h.id);
    setAutoCompleteBanner(null);
    const dur = h.timer_duration || 25;
    setDurationMinutes(dur);
    setTimeLeft(dur * 60);
    setIsRunning(false);
    setElapsedSeconds(0);
  };

  const handleSetDuration = (mins) => {
    setDurationMinutes(mins);
    setTimeLeft(mins * 60);
    setIsRunning(false);
    setAutoCompleteBanner(null);
  };

  const handleTimerFinished = async (manual = false, explicitHabit = null) => {
    if (completingHabit) return;
    const habit = explicitHabit || selectableHabits.find(h => h.id === selectedHabitId);
    if (!habit || !isActiveTimerHabit(habit)) {
      if (isRunning) {
        clearInterval(timerRef.current);
        setIsRunning(false);
        setSelectedHabitId('');
        setAutoCompleteBanner({
          habitId: selectedHabitId,
          type: 'removed',
          message: 'This habit was removed, timer stopped',
        });
      }
      return;
    }
    const todayDate = formatLocalYMD();
    const isDueToday = matchesHabitScheduleOnDate(habit, todayDate);

    if (!isDueToday) {
      fireSmall();
      setAutoCompleteBanner({
        habitId: habit.id,
        habitName: habit.habit_name,
        scheduleLabel: formatHabitScheduleLabel(habit, todayDate),
        date: todayDate,
        type: 'off_schedule',
      });
      return;
    }

    // Check if habit is already completed today in tracking
    const isAlreadyDone = Array.isArray(tracking) && tracking.some(
      t => t.habit_id === habit.id && t.status === true && (!t.completion_date || t.completion_date === todayDate)
    );

    if (isAlreadyDone) {
      fireSmall();
      setAutoCompleteBanner({
        habitId: habit.id,
        habitName: habit.habit_name,
        date: todayDate,
        type: 'already_done'
      });
      return;
    }

    setCompletingHabit(true);
    try {
      const result = onCompleteHabit
        ? await onCompleteHabit(habit, { source: 'timer', auto: !manual })
        : { ok: true, snapshot: null };

      if (result && result.ok === false) {
        setAutoCompleteBanner({
          habitId: habit.id,
          habitName: habit.habit_name,
          message: result.error || `Could not complete "${habit.habit_name}".`,
          date: todayDate,
          type: 'error',
        });
        return;
      }

      firePerfectDay();
      setAutoCompleteBanner({
        habitId: habit.id,
        habitName: habit.habit_name,
        snapshot: result?.snapshot || null,
        date: todayDate,
        type: 'auto'
      });
    } finally {
      setCompletingHabit(false);
    }
  };

  const latestExpiryRef = useRef({ habits, selectedHabitId, handleTimerFinished });
  useEffect(() => {
    latestExpiryRef.current = { habits, selectedHabitId, handleTimerFinished };
  });

  useEffect(() => {
    if (isRunning) {
      timerRef.current = setInterval(() => {
        if (mode === 'timer') {
          setTimeLeft((prev) => (prev <= 1 ? 0 : prev - 1));
        } else {
          setElapsedSeconds((prev) => prev + 1);
        }
      }, 1000);
    } else {
      clearInterval(timerRef.current);
    }

    return () => clearInterval(timerRef.current);
  }, [isRunning, mode]);

  useEffect(() => {
    if (!isRunning || mode !== 'timer' || timeLeft > 0) return;
    clearInterval(timerRef.current);
    setIsRunning(false);

    const { habits: currentHabits, selectedHabitId: currentId, handleTimerFinished: finishFn } = latestExpiryRef.current;
    const activeList = (Array.isArray(currentHabits) ? currentHabits : []).filter(isActiveTimerHabit);
    const targetHabit = activeList.find((h) => h.id === currentId) || null;
    if (!targetHabit) {
      if (currentId) setSelectedHabitId('');
      setAutoCompleteBanner({
        habitId: currentId,
        type: 'removed',
        message: 'This habit was removed, timer stopped',
      });
      return;
    }
    finishFn(false, targetHabit);
  }, [isRunning, mode, timeLeft]);

  const toggleTimer = () => {
    setIsRunning(!isRunning);
  };

  const resetTimer = () => {
    setIsRunning(false);
    setTimeLeft(durationMinutes * 60);
    setElapsedSeconds(0);
    setAutoCompleteBanner(null);
  };

  const formatTime = (seconds) => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const currentDisplayTime = mode === 'timer' ? formatTime(timeLeft) : formatTime(elapsedSeconds);
  const totalSeconds = durationMinutes * 60;
  const progressPercent = mode === 'timer' 
    ? ((totalSeconds - timeLeft) / totalSeconds) * 100
    : Math.min(100, (elapsedSeconds / totalSeconds) * 100);

  const activeHabit = selectableHabits.find(h => h.id === selectedHabitId) || null;
  const todayDateStr = formatLocalYMD();
  const isActiveHabitDueToday = Boolean(
    activeHabit &&
    activeHabit.status !== 'paused' &&
    !activeHabit.archived_at &&
    matchesHabitScheduleOnDate(activeHabit, todayDateStr)
  );

  return (
    <Modal open={open} onClose={onClose} title="Focus Session & Habit Timer">
      <div className="space-y-6 py-2">
        {/* Habit Selector */}
        <div>
          <label className="block text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2">
            Target Habit
          </label>
          {selectableHabits.length > 0 ? (
            <CustomSelect
              value={selectedHabitId}
              placeholder="Select a habit..."
              onChange={(e) => handleSelectHabit(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-[#f7f9fa] dark:bg-[#14181c] border border-[#e2e8ec] dark:border-[#2a343d] rounded-xl text-sm font-medium text-gray-900 dark:text-gray-100 outline-none focus:ring-2 focus:ring-[#3d7a75]"
            >
              {!selectedHabitId && (
                <option value="" disabled>
                  Select a habit...
                </option>
              )}
              {selectableHabits.map(h => (
                <option key={h.id} value={h.id}>
                  {h.habit_name} ({h.category})
                </option>
              ))}
            </CustomSelect>
          ) : (
            <div
              role="status"
              className="w-full px-3.5 py-2.5 bg-[#f7f9fa] dark:bg-[#14181c] border border-[#e2e8ec] dark:border-[#2a343d] rounded-xl text-sm font-medium text-gray-500 dark:text-gray-400"
            >
              {hasPendingHabits
                ? 'Saving new habit... It will be selected automatically once saved.'
                : 'No saved habits available yet.'}
            </div>
          )}
          {activeHabit && !isActiveHabitDueToday && (
            <p className="mt-1.5 text-[11px] text-amber-600 dark:text-amber-300">
              Not due today ({formatHabitScheduleLabel(activeHabit, todayDateStr)}). Focus session runs without logging completion.
            </p>
          )}
        </div>

        {/* Mode Toggle & Preset Presets */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex bg-[#f1f3f5] dark:bg-[#14181c] p-1 rounded-xl">
            <button
              onClick={() => { setMode('timer'); setIsRunning(false); }}
              className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                mode === 'timer' ? 'bg-white dark:bg-[#1a2129] shadow-sm text-[#3d7a75] dark:text-[#5fae9e]' : 'text-gray-500 dark:text-gray-400'
              }`}
            >
              Countdown
            </button>
            <button
              onClick={() => { setMode('stopwatch'); setIsRunning(false); }}
              className={`min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer ${
                mode === 'stopwatch' ? 'bg-white dark:bg-[#1a2129] shadow-sm text-[#3d7a75] dark:text-[#5fae9e]' : 'text-gray-500 dark:text-gray-400'
              }`}
            >
              Stopwatch
            </button>
          </div>

          {mode === 'timer' && (
            <div className="flex flex-wrap gap-1.5">
              {[5, 15, 25, 45].map(m => (
                <button
                  key={m}
                  onClick={() => handleSetDuration(m)}
                  className={`min-h-[36px] px-3 py-1 text-xs font-medium rounded-lg border transition-colors cursor-pointer ${
                    durationMinutes === m
                      ? 'bg-[#e2f0ef] dark:bg-[#14302e] border-[#3d7a75]/40 text-[#2c6560] dark:text-[#7cc3bb]'
                      : 'border-[#e2e8ec] dark:border-[#2a343d] text-gray-600 dark:text-gray-400 hover:bg-[#f7f9fa] dark:hover:bg-[#14181c]'
                  }`}
                >
                  {m}m
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Circular Timer Visual */}
        <div className="flex flex-col items-center justify-center py-2 sm:py-4">
          <div className="relative w-44 h-44 sm:w-56 sm:h-56 flex items-center justify-center">
            <svg className="w-full h-full -rotate-90" viewBox="0 0 120 120">
              <circle cx="60" cy="60" r="50" stroke="currentColor" strokeWidth="6" className="text-gray-100 dark:text-[#14181c]" fill="none" />
              <circle
                cx="60"
                cy="60"
                r="50"
                stroke="url(#timerGrad)"
                strokeWidth="7"
                fill="none"
                strokeDasharray={2 * Math.PI * 50}
                strokeDashoffset={(2 * Math.PI * 50) * (1 - progressPercent / 100)}
                strokeLinecap="round"
                className="transition-all duration-300"
              />
              <defs>
                <linearGradient id="timerGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#3d7a75" />
                  <stop offset="100%" stopColor="#5fae9e" />
                </linearGradient>
              </defs>
            </svg>

            <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
              <span className="text-4xl font-extrabold font-mono text-gray-900 dark:text-gray-100 tracking-tight">
                {currentDisplayTime}
              </span>
              <span className="text-xs font-medium text-gray-400 dark:text-gray-500 mt-1 flex items-center gap-1">
                <Sparkles size={12} className="text-[#dcb579]" />
                {activeHabit?.habit_name || 'Focus Session'}
              </span>
            </div>
          </div>
        </div>

        {/* Auto-Complete & Undo Notification Banner */}
        {autoCompleteBanner && (
          <div className="animate-fadeIn transition-all">
            {autoCompleteBanner.type === 'auto' ? (
              <div className="p-3.5 rounded-2xl bg-[#e3f3ee] dark:bg-[#1c3a32] border border-[#2f6b5c]/30 dark:border-[#7fd1b9]/30 flex items-center justify-between gap-3 text-xs shadow-sm">
                <div className="flex items-center gap-2 text-[#2f6b5c] dark:text-[#7fd1b9] font-bold">
                  <CheckCircle size={16} />
                  <span>Timer complete! Auto-marked "{autoCompleteBanner.habitName}" as done.</span>
                </div>
                {onUndoHabit && (
                  <button
                    type="button"
                    onClick={async () => {
                      const h = selectableHabits.find(item => item.id === autoCompleteBanner.habitId);
                      const undoRes = h
                        ? await onUndoHabit(h, autoCompleteBanner.snapshot, { fromModal: true })
                        : { ok: false, stale: true, error: 'That habit is no longer available.' };
                      if (undoRes?.stale || undoRes?.conflict) {
                        setAutoCompleteBanner({
                          habitId: autoCompleteBanner.habitId,
                          habitName: autoCompleteBanner.habitName,
                          message: undoRes.error || 'This check-in was modified elsewhere; leaving newer value intact.',
                          type: 'conflict',
                        });
                        return;
                      }
                      if (!undoRes || undoRes.ok !== false) {
                        setAutoCompleteBanner(null);
                      } else if (undoRes.error) {
                        setAutoCompleteBanner({
                          habitId: autoCompleteBanner.habitId,
                          habitName: autoCompleteBanner.habitName,
                          message: undoRes.error,
                          type: 'error',
                        });
                      }
                    }}
                    className="px-2.5 py-1 rounded-lg bg-white dark:bg-[#14181c] text-[#2f6b5c] dark:text-[#7fd1b9] font-extrabold hover:underline shadow-sm cursor-pointer transition-all active:scale-95 flex items-center gap-1"
                  >
                    <Undo2 size={13} />
                    <span>Undo</span>
                  </button>
                )}
              </div>
            ) : autoCompleteBanner.type === 'removed' ? (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300 font-semibold shadow-sm"
              >
                <Sparkles size={16} />
                <span>{autoCompleteBanner.message}</span>
              </div>
            ) : autoCompleteBanner.type === 'conflict' ? (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300 font-semibold shadow-sm"
              >
                <Sparkles size={16} />
                <span>{autoCompleteBanner.message}</span>
              </div>
            ) : autoCompleteBanner.type === 'error' ? (
              <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 flex items-center gap-2 text-xs text-rose-500 dark:text-rose-300 font-semibold shadow-sm">
                <Sparkles size={16} />
                <span>{autoCompleteBanner.message}</span>
              </div>
            ) : autoCompleteBanner.type === 'off_schedule' ? (
              <div className="p-3.5 rounded-2xl bg-slate-100 dark:bg-[#1a2129] border border-slate-200 dark:border-[#2a343d] flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 font-semibold shadow-sm">
                <Sparkles size={16} className="text-amber-500" />
                <span>Timer complete! &ldquo;{autoCompleteBanner.habitName}&rdquo; is not due today ({autoCompleteBanner.scheduleLabel}).</span>
              </div>
            ) : (
              <div className="p-3.5 rounded-2xl bg-slate-100 dark:bg-[#1a2129] border border-slate-200 dark:border-[#2a343d] flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 font-semibold shadow-sm">
                <Sparkles size={16} className="text-amber-500" />
                <span>Timer complete! "{autoCompleteBanner.habitName}" was already completed today.</span>
              </div>
            )}
          </div>
        )}

        {/* Controls */}
        <div className="flex items-center justify-center gap-4">
          <button
            onClick={resetTimer}
            title="Reset"
            className="p-3 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 bg-gray-100 dark:bg-[#14181c] hover:bg-gray-200 dark:hover:bg-[#2a343d] rounded-xl transition-colors cursor-pointer"
          >
            <RotateCcw size={18} />
          </button>

          <button
            onClick={toggleTimer}
            className={`flex items-center gap-2 px-8 py-3.5 rounded-2xl font-semibold text-white shadow-lg transition-all duration-200 hover:scale-105 active:scale-95 cursor-pointer ${
              isRunning
                ? 'bg-amber-600 hover:bg-amber-700 shadow-amber-900/20'
                : 'bg-[#3d7a75] hover:bg-[#2f5f5b] shadow-[#3d7a75]/30'
            }`}
          >
            {isRunning ? <Pause size={20} /> : <Play size={20} className="ml-0.5" />}
            <span>{isRunning ? 'Pause' : 'Start Focus'}</span>
          </button>

          <button
            onClick={() => handleTimerFinished(true)}
            disabled={!isActiveHabitDueToday || completingHabit}
            title={
              !activeHabit
                ? (hasPendingHabits ? 'Waiting for habit save to finish' : 'No saved habit selected')
                : isActiveHabitDueToday
                  ? 'Complete Habit Now'
                  : `Not due today (${formatHabitScheduleLabel(activeHabit, todayDateStr)})`
            }
            className="p-3 text-[#2f6b5c] dark:text-[#7fd1b9] bg-[#e3f3ee] dark:bg-[#1c3a32] hover:bg-[#d5eee5] dark:hover:bg-[#244b41] rounded-xl transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <CheckCircle size={20} />
          </button>
        </div>
      </div>
    </Modal>
  );
}
