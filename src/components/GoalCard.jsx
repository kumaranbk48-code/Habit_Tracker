import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Pencil, Trash2, Target, Plus, Minus, Check, X, TrendingUp, TrendingDown,
  Calendar, Layers, Activity, Flame, AlertCircle, ShieldAlert, CheckCircle2, Undo2,
  Bell, PauseCircle, Play
} from 'lucide-react';
import { motion } from 'framer-motion';
import { computeGoalProgress } from '../lib/completionProgress';
import { computeGoalPaceMetrics, formatGoalValueRange } from '../lib/goalProgressUtils';

const statusColors = {
  Pending: 'bg-[#f5ecdb] text-[#8a5a24] dark:bg-[#3a2c14] dark:text-[#dcb579] border border-[#c99a52]/40',
  'In Progress': 'bg-[#e4ecf5] text-[#2f5378] dark:bg-[#182a40] dark:text-[#8fb4d9] border border-[#2f5378]/40',
  Completed: 'bg-[#e3f3ee] text-[#2f6b5c] dark:bg-[#1c3a32] dark:text-[#7fd1b9] border border-[#2f6b5c]/40',
  'On Hold': 'bg-amber-500/15 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 border border-amber-500/30',
};

const goalTypeIcons = {
  Target: Target,
  Project: Layers,
  Average: Activity,
  Habit: Flame,
};

function formatDate(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = dateStr.split('-');
  if (!y || !m || !d) return dateStr;
  return new Date(+y, +m - 1, +d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function GoalCard({
  goal,
  milestones = [],
  onEdit,
  onDelete,
  onAddMilestone,
  onToggleMilestone,
  onDeleteMilestone,
  onUpdateProgress,
  onMarkComplete,
  onToggleHold,
}) {
  const [newTitle, setNewTitle] = useState('');
  const [adding, setAdding] = useState(false);
  const [logValue, setLogValue] = useState('');
  const [showLogInput, setShowLogInput] = useState(false);
  const navigate = useNavigate();

  const goalType = goal.goal_type || 'Target';
  const IconComponent = goalTypeIcons[goalType] || Target;
  const isBadHabit = Boolean(goal.bad_habit);

  const paceMetrics = computeGoalPaceMetrics(goal);
  const {
    hasQuantity,
    currentVal,
    targetVal,
    isAhead,
    daysLeft,
    dailyNeeded,
  } = paceMetrics;
  const unit = goal.unit || '';

  const goalProgress = computeGoalProgress(goal, milestones);
  const pct = goalProgress.pct;
  const effectiveStatus = goal?.status === 'On Hold'
    ? 'On Hold'
    : goalProgress.hasChildren
      ? goalProgress.status
      : (goal.status || 'Pending');
  const isGoalCompleted = goal?.status !== 'On Hold' && (effectiveStatus === 'Completed' || goal.status === 'Completed');

  const handleMilestoneAdd = async () => {
    const title = newTitle.trim();
    if (!title || adding) return;
    setAdding(true);
    const result = await onAddMilestone(goal.id, title);
    if (result !== false) {
      setNewTitle('');
    }
    setAdding(false);
  };

  const handleQuickLog = (delta) => {
    const newVal = Math.max(0, currentVal + delta);
    if (onUpdateProgress) {
      onUpdateProgress(goal.id, newVal);
    }
  };

  const handleCustomLogSubmit = (e) => {
    e.preventDefault();
    const val = parseFloat(logValue);
    if (!isNaN(val) && onUpdateProgress) {
      onUpdateProgress(goal.id, val);
      setShowLogInput(false);
      setLogValue('');
    }
  };

  return (
    <motion.div
      whileHover={{ y: -3, transition: { duration: 0.18 } }}
      className="habiz-panel habiz-panel-interactive rounded-3xl p-4 sm:p-5 shadow-sm hover:shadow-md transition-shadow duration-200 flex flex-col justify-between group min-w-0"
    >
      {/* Header Info */}
      <div className="flex items-start justify-between gap-2 mb-3 min-w-0">
        <div className="flex items-start gap-2.5 sm:gap-3 min-w-0 flex-1">
          <div className={`w-10 h-10 rounded-xl flex items-center justify-center shadow-sm flex-shrink-0 ${
            isBadHabit
              ? 'bg-[#f7e8e6] text-[#8a3a34] dark:bg-[#3a201d] dark:text-[#e2a8a3]'
              : 'bg-[#e4ecf5] text-[#2f5378] dark:bg-[#182a40] dark:text-[#8fb4d9]'
          }`}>
            <IconComponent size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                {goalType}
              </span>
              {isBadHabit && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold bg-[#f7e8e6] text-[#8a3a34] dark:bg-[#3a201d] dark:text-[#e2a8a3] border border-[#b3574f]/40">
                  <ShieldAlert size={10} /> Limit Goal
                </span>
              )}
            </div>
            <h3 className="font-semibold text-slate-800 dark:text-slate-100 text-base leading-tight break-words">
              {goal.goal_name}
            </h3>
          </div>
        </div>

        <div className="flex items-center gap-0.5 sm:gap-1 flex-shrink-0 opacity-85 group-hover:opacity-100 transition-opacity">
          <button
            type="button"
            onClick={() => navigate('/reminders', { state: { openAdd: true, prefillType: 'goal', prefillId: goal.id } })}
            className="w-9 h-9 sm:w-8 sm:h-8 flex items-center justify-center text-slate-400 hover:text-[#3d7a75] dark:hover:text-[#5fae9e] hover:bg-[#eaf4f2] dark:hover:bg-[#1c3733] rounded-lg transition-colors cursor-pointer"
            title="Set Deadline or Check-in Reminder"
          >
            <Bell size={15} />
          </button>
          <button
            type="button"
            onClick={() => onEdit(goal)}
            className="w-9 h-9 sm:w-8 sm:h-8 flex items-center justify-center text-slate-400 hover:text-[#3d7a75] dark:hover:text-[#5fae9e] hover:bg-[#eaf4f2] dark:hover:bg-[#1c3733] rounded-lg transition-colors cursor-pointer"
            title="Edit Goal"
          >
            <Pencil size={15} />
          </button>
          <button
            type="button"
            onClick={() => onDelete(goal.id)}
            className="w-9 h-9 sm:w-8 sm:h-8 flex items-center justify-center text-slate-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] hover:bg-[#fbebeb] dark:hover:bg-[#3a2020] rounded-lg transition-colors cursor-pointer"
            title="Delete Goal"
          >
            <Trash2 size={15} />
          </button>
        </div>
      </div>

      {/* Status & Pace Badge row */}
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${statusColors[effectiveStatus] || 'bg-slate-100 text-slate-600'}`}>
          {effectiveStatus}
        </span>

        {/* Single Hold action on active cards (Resume renders in the On Hold banner below) */}
        {!isGoalCompleted && goal.status !== 'On Hold' && onToggleHold && (
          <button
            type="button"
            onClick={() => onToggleHold(goal.id, goal.status)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold transition-all cursor-pointer bg-slate-100 dark:bg-white/[0.04] text-slate-600 dark:text-slate-400 hover:text-amber-700 dark:hover:text-amber-300 border border-slate-200 dark:border-white/[0.08] hover:border-amber-500/30 hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
            title="Put this goal on hold"
          >
            <PauseCircle size={12} /> Put on Hold
          </button>
        )}

        {goalType === 'Target' && hasQuantity && !isGoalCompleted && pct < 100 && (
          <span className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold ${
            isAhead
              ? 'bg-[#e3f3ee] text-[#2f6b5c] dark:bg-[#1c3a32] dark:text-[#7fd1b9] border border-[#2f6b5c]/40'
              : 'bg-[#f5ecdb] text-[#8a5a24] dark:bg-[#3a2c14] dark:text-[#dcb579] border border-[#c99a52]/40'
          }`}>
            {isAhead ? <TrendingUp size={13} /> : <TrendingDown size={13} />}
            {isAhead ? 'Ahead of Pace' : 'Behind Pace'}
          </span>
        )}

        <div className="ml-auto text-xs text-slate-400 dark:text-slate-500 flex items-center gap-1">
          <Calendar size={13} />
          <span>{formatDate(goal.target_date)}</span>
        </div>
      </div>

      {/* Progress Bar & Numeric Tracker */}
      <div className="space-y-2 mb-4">
        <div className="flex items-center justify-between gap-2 text-xs font-medium">
          <span className="text-slate-500 dark:text-slate-400">
            {milestones.length > 0 && hasQuantity
              ? `${formatGoalValueRange(currentVal, targetVal, unit)} (${goalProgress.numericPct}%) • Milestones ${goalProgress.done}/${goalProgress.total}`
              : milestones.length > 0
              ? `Roadmap Progress (${goalProgress.done}/${goalProgress.total})`
              : hasQuantity
              ? formatGoalValueRange(currentVal, targetVal, unit)
              : goalType === 'Project'
              ? 'Project Roadmap'
              : goalType === 'Habit'
              ? 'Habit Routine'
              : 'Goal Progress'}
          </span>
          <span className="text-[#3d7a75] dark:text-[#5fae9e] font-bold flex-shrink-0">{pct}%</span>
        </div>

        <div className="h-2 bg-[#f1f3f5] dark:bg-[#14181c] rounded-full overflow-hidden relative">
          <motion.div
            className={`h-full rounded-full ${
              isBadHabit
                ? 'bg-gradient-to-r from-[#c99a52] to-[#b3574f]'
                : 'bg-gradient-to-r from-[#3d7a75] via-[#5fae9e] to-[#8fd0c4]'
            }`}
            initial={{ width: 0 }}
            animate={{ width: `${pct}%` }}
            transition={{ duration: 0.65, ease: 'easeOut' }}
          />
        </div>

        {/* Target metrics extra details */}
        {hasQuantity && daysLeft > 0 && !isGoalCompleted && pct < 100 && (
          <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-gray-500 pt-1">
            <span>Needed: {dailyNeeded} {unit}/day</span>
            <span>{daysLeft} {daysLeft === 1 ? 'day' : 'days'} remaining</span>
          </div>
        )}
        {!hasQuantity && daysLeft > 0 && !isGoalCompleted && (
          <div className="flex items-center justify-between text-[11px] text-gray-400 dark:text-gray-500 pt-1">
            <span>Target due in {daysLeft} {daysLeft === 1 ? 'day' : 'days'}</span>
          </div>
        )}
      </div>

      {/* On Hold prominent banner & Resume action */}
      {goal.status === 'On Hold' && onToggleHold && (
        <div className="mb-4 flex items-center justify-between p-3 bg-amber-500/10 dark:bg-amber-950/30 rounded-2xl border border-amber-500/30">
          <div className="flex items-center gap-2">
            <PauseCircle size={16} className="text-amber-600 dark:text-amber-400 flex-shrink-0" />
            <span className="text-xs font-semibold text-amber-800 dark:text-amber-300">Goal is On Hold</span>
          </div>
          <button
            type="button"
            onClick={() => onToggleHold(goal.id, goal.status)}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-[#178274] hover:bg-[#136c60] text-white rounded-xl transition-all cursor-pointer shadow-xs active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5fae9e]"
          >
            <Play size={12} fill="currentColor" />
            Resume Goal
          </button>
        </div>
      )}

      {/* Mark Complete button for goals that are not completed */}
      {!isGoalCompleted && onMarkComplete && (
        <div className="mb-4">
          <button
            type="button"
            onClick={() => onMarkComplete(goal.id)}
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 bg-[#e2f0ef] dark:bg-[#14302e] text-[#3d7a75] dark:text-[#5fae9e] hover:bg-[#3d7a75] hover:text-white dark:hover:bg-[#5fae9e] dark:hover:text-[#0e2320] rounded-xl text-xs font-semibold transition-all duration-200 border border-[#3d7a75]/20 dark:border-[#5fae9e]/20 hover:shadow-md hover:shadow-[#3d7a75]/15 active:scale-[0.98] cursor-pointer"
          >
            <CheckCircle2 size={15} />
            Mark as Complete
          </button>
        </div>
      )}

      {/* Completed state indicator with Undo button */}
      {isGoalCompleted && onMarkComplete && (
        <div className="mb-4 flex items-center justify-between p-2.5 bg-[#e3f3ee] dark:bg-[#1c3a32] rounded-xl border border-[#2f6b5c]/20 dark:border-[#7fd1b9]/20">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={15} className="text-[#2f6b5c] dark:text-[#7fd1b9]" />
            <span className="text-xs font-semibold text-[#2f6b5c] dark:text-[#7fd1b9]">Goal Completed! 🎉</span>
          </div>
          <button
            type="button"
            onClick={() => onMarkComplete(goal.id, true)}
            className="flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-slate-500 dark:text-slate-400 hover:text-[#8a5a24] dark:hover:text-[#dcb579] hover:bg-[#f5ecdb]/50 dark:hover:bg-[#3a2c14]/50 rounded-lg transition-colors cursor-pointer"
            title="Revert to In Progress"
          >
            <Undo2 size={12} />
            Undo
          </button>
        </div>
      )}

      {/* Quick Numeric Logger only when quantity is given / setted */}
      {hasQuantity && onUpdateProgress && (
        <div className="mb-4 p-2.5 bg-[#f7f9fa] dark:bg-[#14181c] rounded-xl border border-[#e2e8ec] dark:border-[#2a343d]">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-600 dark:text-gray-300">Quick Log</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => handleQuickLog(-1)}
                className="w-7 h-7 bg-white dark:bg-[#1a2129] border border-[#e2e8ec] dark:border-[#2a343d] text-gray-700 dark:text-gray-200 rounded-lg flex items-center justify-center hover:bg-gray-100 dark:hover:bg-[#2a343d] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3d7a75]"
                title="Subtract 1"
                aria-label="Subtract 1"
              >
                <Minus size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => handleQuickLog(1)}
                className="w-7 h-7 bg-[#3d7a75] hover:bg-[#2f5f5b] text-white rounded-lg flex items-center justify-center transition-colors shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5fae9e]"
                title="Add 1"
                aria-label="Add 1"
              >
                <Plus size={13} aria-hidden="true" />
              </button>
              <button
                onClick={() => setShowLogInput(!showLogInput)}
                className="px-2 py-1 bg-white dark:bg-[#1a2129] border border-[#e2e8ec] dark:border-[#2a343d] text-[11px] font-medium text-gray-600 dark:text-gray-300 rounded-lg hover:bg-gray-100 dark:hover:bg-[#2a343d] transition-colors"
              >
                Set Value
              </button>
            </div>
          </div>

          {showLogInput && (
            <form onSubmit={handleCustomLogSubmit} className="flex items-center gap-2 mt-2 pt-2 border-t border-[#e2e8ec] dark:border-[#2a343d]">
              <input
                type="number"
                step="any"
                value={logValue}
                onChange={(e) => setLogValue(e.target.value)}
                placeholder={`Current ${unit}...`}
                className="flex-1 px-2.5 py-1 text-xs border border-[#e2e8ec] dark:border-[#2a343d] rounded-lg outline-none focus:ring-2 focus:ring-[#3d7a75] dark:bg-[#14181c] text-gray-900 dark:text-gray-100"
              />
              <button
                type="submit"
                className="px-3 py-1 bg-[#3d7a75] text-white text-xs font-semibold rounded-lg hover:bg-[#2f5f5b] transition-colors"
              >
                Save
              </button>
            </form>
          )}
        </div>
      )}

      {/* Milestone Roadmap checklist section */}
      <div className="mt-auto pt-3 border-t border-slate-100 dark:border-slate-700/60">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            Milestones Roadmap
          </span>
          {milestones.length > 0 && (
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
              {milestones.filter((m) => m.completed).length}/{milestones.length}
            </span>
          )}
        </div>

        <div className="space-y-1.5 mb-3 max-h-36 overflow-y-auto pr-1">
          {milestones.map((m) => (
            <div key={m.id} className="flex items-center gap-2 group/item p-1.5 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700/40 transition-colors">
              <button
                type="button"
                onClick={() => onToggleMilestone(m.id, !m.completed, goal.id)}
                aria-label={`Mark milestone "${m.title}" as ${m.completed ? 'incomplete' : 'complete'}`}
                aria-pressed={Boolean(m.completed)}
                className={`w-4 h-4 rounded flex items-center justify-center flex-shrink-0 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5fae9e] ${
                  m.completed
                    ? 'bg-[#3d7a75] border-[#3d7a75] text-white'
                    : 'border-2 border-slate-300 dark:border-slate-600 hover:border-[#3d7a75]'
                }`}
              >
                {m.completed && <Check size={11} aria-hidden="true" />}
              </button>
              <span className={`text-xs flex-1 truncate ${
                m.completed
                  ? 'text-slate-400 dark:text-slate-500 line-through'
                  : 'text-slate-700 dark:text-slate-200'
              }`}>
                {m.title}
              </span>
              {onDeleteMilestone && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteMilestone(m.id);
                  }}
                  className="p-1 rounded-md text-slate-400 hover:text-rose-400 hover:bg-rose-500/10 dark:hover:bg-rose-950/30 transition-all cursor-pointer opacity-70 group-hover/item:opacity-100 flex-shrink-0"
                  title="Delete milestone"
                  aria-label="Delete milestone"
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          ))}
          {milestones.length === 0 && (
            <p className="text-xs text-slate-400 dark:text-slate-500 italic py-1">
              No milestones added yet — break this goal down into steps below.
            </p>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleMilestoneAdd();
              }
            }}
            placeholder="Add a milestone..."
            aria-label="New milestone title"
            className="flex-1 min-w-0 min-h-[38px] px-3 py-1.5 text-xs border border-slate-200 dark:border-slate-600 rounded-lg focus:ring-2 focus:ring-[#3d7a75] outline-none dark:bg-slate-700 dark:text-slate-100"
          />
          <button
            type="button"
            onClick={handleMilestoneAdd}
            disabled={adding || !newTitle.trim()}
            aria-label="Add milestone"
            title="Add milestone"
            className="w-9 h-9 flex items-center justify-center bg-[#e4ecf5] dark:bg-[#182a40] text-[#2f5378] dark:text-[#8fb4d9] hover:bg-[#d9ecea] rounded-lg transition-colors disabled:opacity-40 flex-shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5fae9e]"
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
      </div>
    </motion.div>
  );
}
