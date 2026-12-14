import { useState } from 'react';
import {
  CheckCircle2, Circle, PlayCircle, PauseCircle, AlertTriangle, Layers,
  Trash2, Plus, CheckSquare, Square, ChevronDown, ChevronUp, ExternalLink
} from 'lucide-react';
import { computeTopicProgress } from '../../lib/completionProgress';
import { isPendingLearningTopic, isPendingLearningTask } from '../../lib/learningPending';

export default function JourneyTimelineView({
  phases = [],
  unphasedTopics = [],
  topics = [],
  onSelectTopic,
  onDeleteTopic,
  onToggleTask,
  onDeleteTask,
  onAddTask,
  onUpdateTopic
}) {
  const [expandedTopics, setExpandedTopics] = useState({});
  const [newSubtaskTitle, setNewSubtaskTitle] = useState({});
  const [addingSubtaskByTopic, setAddingSubtaskByTopic] = useState({});
  const [subtaskErrorByTopic, setSubtaskErrorByTopic] = useState({});

  const toggleExpand = (topicId) => {
    setExpandedTopics(prev => ({
      ...prev,
      [topicId]: prev[topicId] === undefined ? false : !prev[topicId]
    }));
  };

  const getStatusIcon = (topic, topicProgress = null) => {
    const prog = topicProgress || computeTopicProgress(topic);
    const status = prog.hasChildren ? prog.status : (topic.status || 'Not Started');
    const comp = prog.pct;
    const mast = topic.understanding_progress ?? 0;

    if (prog.isCompleted) {
      return {
        icon: CheckCircle2,
        color: 'text-[#2f6b5c] dark:text-[#7fd1b9] bg-[#e3f3ee] dark:bg-[#1c3a32] border-[#2f6b5c]/30 dark:border-[#7fd1b9]/30',
        badge: 'Completed',
        badgeColor: 'bg-[#e3f3ee] text-[#2f6b5c] dark:bg-[#1c3a32] dark:text-[#7fd1b9]'
      };
    }
    if (status === 'In Progress' || comp > 0) {
      if (comp > 80 && mast < 40) {
        return {
          icon: AlertTriangle,
          color: 'text-[#8a5a24] dark:text-[#dcb579] bg-[#f5ecdb] dark:bg-[#3a2c14] border-[#8a5a24]/30 dark:border-[#dcb579]/30',
          badge: 'Needs Attention',
          badgeColor: 'bg-[#f5ecdb] text-[#8a5a24] dark:bg-[#3a2c14] dark:text-[#dcb579]'
        };
      }
      return {
        icon: PlayCircle,
        color: 'text-[#2f5378] dark:text-[#8fb4d9] bg-[#e4ecf5] dark:bg-[#182a40] border-[#2f5378]/30 dark:border-[#8fb4d9]/30 animate-pulse',
        badge: 'Currently Learning',
        badgeColor: 'bg-[#e4ecf5] text-[#2f5378] dark:bg-[#182a40] dark:text-[#8fb4d9]'
      };
    }
    if (status === 'Paused') {
      return {
        icon: PauseCircle,
        color: 'text-gray-400 bg-gray-50 dark:bg-gray-800 border-gray-200 dark:border-gray-700',
        badge: 'Paused',
        badgeColor: 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400'
      };
    }
    return {
      icon: Circle,
      color: 'text-gray-300 dark:text-gray-600 bg-white dark:bg-gray-900 border-gray-200 dark:border-gray-700',
      badge: 'Not Started',
      badgeColor: 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
    };
  };

  const renderTopicNode = (topic, idx, isLast) => {
    const isTopicPending = isPendingLearningTopic(topic);
    const topicProgress = computeTopicProgress(topic);
    const isTopicCompleted = topicProgress.isCompleted;
    const topicPct = topicProgress.pct;
    const statusMeta = getStatusIcon(topic, topicProgress);
    const StatusIcon = statusMeta.icon;
    const isExpanded = expandedTopics[topic.id] !== false; // default expanded

    return (
      <div key={topic.id} className="relative flex items-start gap-2.5 sm:gap-4 group min-w-0">
        {/* Connecting Vertical Line */}
        {!isLast && (
          <div className="absolute left-4 top-8 bottom-0 w-0.5 bg-gray-200 dark:bg-gray-700 group-hover:bg-[#3d7a75] dark:group-hover:bg-[#5fae9e] transition-colors" />
        )}

        {/* Status Node Icon — toggles completion on click */}
        <div
          onClick={(e) => {
            e.stopPropagation();
            if (isTopicPending) return;
            if (onUpdateTopic) {
              const nextStatus = isTopicCompleted ? 'In Progress' : 'Completed';
              onUpdateTopic(topic.id, { status: nextStatus });
            } else {
              onSelectTopic(topic);
            }
          }}
          aria-disabled={isTopicPending}
          className={`w-8 h-8 rounded-full border-2 flex items-center justify-center flex-shrink-0 z-10 shadow-sm transition-transform duration-200 ${
            isTopicPending ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer hover:scale-110'
          } ${statusMeta.color}`}
          title={
            isTopicPending
              ? 'Saving topic...'
              : (isTopicCompleted ? 'Click to mark In Progress' : 'Click to mark as Completed')
          }
        >
          <StatusIcon size={16} />
        </div>

        {/* Topic Card Content */}
        <div
          className="flex-1 min-w-0 p-3 sm:p-4 bg-white dark:bg-gray-800/90 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-sm hover:shadow-md hover:border-[#3d7a75]/40 dark:hover:border-[#5fae9e]/40 transition-all mb-4"
        >
          {/* Top header with Title, Status, Mark Complete & Delete Topic */}
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2 min-w-0">
            <div
              onClick={() => onSelectTopic(topic)}
              className="font-bold text-sm text-gray-900 dark:text-white hover:text-[#3d7a75] dark:hover:text-[#5fae9e] transition-colors cursor-pointer flex-1 min-w-[140px] break-words"
            >
              {topic.title}
            </div>

            <div className="flex items-center gap-2">
              {isTopicPending ? (
                <span className="text-[10px] font-semibold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                  Saving...
                </span>
              ) : (
                <span className={`text-[10px] font-semibold px-2.5 py-0.5 rounded-full ${statusMeta.badgeColor}`}>
                  {statusMeta.badge}
                </span>
              )}

              {onUpdateTopic && (
                <button
                  type="button"
                  disabled={isTopicPending}
                  onClick={() => {
                    if (isTopicPending) return;
                    const nextStatus = isTopicCompleted ? 'In Progress' : 'Completed';
                    onUpdateTopic(topic.id, { status: nextStatus });
                  }}
                  className={`text-[11px] font-semibold px-2.5 py-1 rounded-lg transition-colors ${
                    isTopicPending
                      ? 'opacity-50 cursor-not-allowed bg-gray-100 dark:bg-gray-700 text-gray-400'
                      : isTopicCompleted
                      ? 'cursor-pointer bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200'
                      : 'cursor-pointer bg-[#e3f3ee] dark:bg-[#1c3a32] text-[#2f6b5c] dark:text-[#7fd1b9] hover:bg-[#d5ece4]'
                  }`}
                  title={
                    isTopicPending
                      ? 'Topic is still saving...'
                      : (isTopicCompleted ? 'Mark as In Progress' : 'Mark Topic as Completed')
                  }
                >
                  {isTopicCompleted ? 'Undo Complete' : 'Mark Complete'}
                </button>
              )}

              {onDeleteTopic && (
                <button
                  type="button"
                  disabled={isTopicPending}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!isTopicPending) onDeleteTopic(topic.id);
                  }}
                  className="text-gray-400 hover:text-red-500 dark:hover:text-red-400 p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/40 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title={isTopicPending ? 'Topic is still saving...' : 'Delete topic'}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          </div>

          {topic.description && (
            <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2 mb-3">
              {topic.description}
            </p>
          )}

          {/* Progress Indicators */}
          <div className="grid grid-cols-2 gap-3 py-2 border-t border-gray-100 dark:border-gray-700/60 text-xs">
            <div>
              <div className="flex items-center justify-between text-[10px] text-gray-500 dark:text-gray-400 mb-1">
                <span>Task Completion</span>
                <span className="font-semibold text-gray-700 dark:text-gray-300">{topicPct}%</span>
              </div>
              <div className="w-full h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#5fae9e] rounded-full transition-all duration-300"
                  style={{ width: `${topicPct}%` }}
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-[10px] text-gray-500 dark:text-gray-400 mb-1">
                <span>My Understanding</span>
                <span className="font-semibold text-[#7570ab] dark:text-[#b0aee0]">{topic.understanding_progress ?? 0}%</span>
              </div>
              <div className="w-full h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#7570ab] dark:bg-[#b0aee0] rounded-full transition-all duration-300"
                  style={{ width: `${topic.understanding_progress ?? 0}%` }}
                />
              </div>
            </div>
          </div>

          {/* Subtasks / Action Steps Checklist on the Card */}
          <div className="pt-3 border-t border-gray-100 dark:border-gray-700/60">
            <div className="flex items-center justify-between text-xs mb-2">
              <button
                type="button"
                onClick={() => toggleExpand(topic.id)}
                className="flex items-center gap-1 font-semibold text-gray-700 dark:text-gray-300 hover:text-[#3d7a75] dark:hover:text-[#5fae9e] transition-colors cursor-pointer"
              >
                <span>Subtasks / Tasks ({topic.tasks?.length || 0})</span>
                {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              <button
                type="button"
                onClick={() => onSelectTopic(topic)}
                className="text-[11px] font-medium text-[#3d7a75] dark:text-[#5fae9e] hover:underline flex items-center gap-1 cursor-pointer"
              >
                Open Workspace <ExternalLink size={11} />
              </button>
            </div>

            {isExpanded && (
              <div className="space-y-2 mt-2">
                {topic.tasks && topic.tasks.length > 0 ? (
                  <div className="space-y-1.5">
                    {topic.tasks.map(task => {
                      const isTaskPending = isTopicPending || isPendingLearningTask(task);
                      return (
                        <div
                          key={task.id}
                          className="flex items-center justify-between p-2 rounded-xl bg-gray-50 dark:bg-gray-800 border border-gray-200/60 dark:border-gray-700/60 hover:bg-gray-100/80 dark:hover:bg-gray-700/60 transition-colors"
                        >
                          <label
                            aria-disabled={isTaskPending}
                            className={`flex items-center gap-2.5 flex-1 min-w-0 rounded-lg px-1 -mx-1 focus-within:ring-2 focus-within:ring-[#5fae9e] ${
                              isTaskPending ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(task.completed)}
                              disabled={isTaskPending}
                              onChange={() => {
                                if (!isTaskPending && onToggleTask) {
                                  onToggleTask(task.id, !task.completed);
                                }
                              }}
                              aria-label={isTaskPending ? `${task.title} (Saving)` : task.title}
                              className="sr-only"
                            />
                            {task.completed ? (
                              <CheckSquare size={16} aria-hidden="true" className="text-[#2f6b5c] dark:text-[#7fd1b9] flex-shrink-0" />
                            ) : (
                              <Square size={16} aria-hidden="true" className="text-gray-400 flex-shrink-0" />
                            )}
                            <span className={`text-xs truncate opacity-100 ${task.completed ? 'line-through text-gray-500 dark:text-gray-400' : 'text-gray-800 dark:text-gray-200'}`}>
                              {task.title}
                            </span>
                            {isTaskPending && (
                              <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-300 flex-shrink-0">
                                Saving...
                              </span>
                            )}
                          </label>
                          {onDeleteTask && (
                            <button
                              type="button"
                              disabled={isTaskPending}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!isTaskPending) onDeleteTask(topic.id, task.id);
                              }}
                              className="text-gray-400 hover:text-red-500 dark:hover:text-red-400 p-1 rounded-lg hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors cursor-pointer flex-shrink-0 ml-2 disabled:opacity-40 disabled:cursor-not-allowed"
                              title={isTaskPending ? 'Subtask is still saving...' : 'Delete subtask'}
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="text-[11px] text-gray-400 dark:text-gray-500 italic py-1">
                    No subtasks yet. Add one below.
                  </div>
                )}

                {/* Inline Add Subtask Input */}
                {onAddTask && (
                  <div className="space-y-1 pt-1">
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const val = newSubtaskTitle[topic.id]?.trim();
                        if (!val || isTopicPending || addingSubtaskByTopic[topic.id]) return;
                        setAddingSubtaskByTopic((prev) => ({ ...prev, [topic.id]: true }));
                        setSubtaskErrorByTopic((prev) => ({ ...prev, [topic.id]: '' }));
                        try {
                          const res = await onAddTask(topic.id, val);
                          if (res && res.ok === false) {
                            setSubtaskErrorByTopic((prev) => ({ ...prev, [topic.id]: res.error || 'Failed to add subtask.' }));
                          } else {
                            setNewSubtaskTitle((prev) => ({ ...prev, [topic.id]: '' }));
                          }
                        } catch (err) {
                          setSubtaskErrorByTopic((prev) => ({ ...prev, [topic.id]: err?.message || 'Failed to add subtask.' }));
                        } finally {
                          setAddingSubtaskByTopic((prev) => ({ ...prev, [topic.id]: false }));
                        }
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        placeholder={isTopicPending ? 'Saving topic...' : 'Add subtask / action step...'}
                        value={newSubtaskTitle[topic.id] || ''}
                        onChange={(e) => {
                          setNewSubtaskTitle((prev) => ({ ...prev, [topic.id]: e.target.value }));
                          if (subtaskErrorByTopic[topic.id]) {
                            setSubtaskErrorByTopic((prev) => ({ ...prev, [topic.id]: '' }));
                          }
                        }}
                        disabled={isTopicPending || addingSubtaskByTopic[topic.id]}
                        className="flex-1 text-xs px-2.5 py-1.5 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg dark:text-white outline-none focus:ring-1 focus:ring-[#3d7a75] disabled:opacity-50"
                      />
                      <button
                        type="submit"
                        disabled={isTopicPending || addingSubtaskByTopic[topic.id] || !(newSubtaskTitle[topic.id] || '').trim()}
                        className="px-3 py-1.5 bg-[#3d7a75] hover:bg-[#2f5f5b] text-white text-xs font-semibold rounded-lg flex items-center gap-1 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Plus size={12} /> {addingSubtaskByTopic[topic.id] ? 'Saving...' : 'Add'}
                      </button>
                    </form>
                    {subtaskErrorByTopic[topic.id] && (
                      <p className="text-[11px] text-red-500 dark:text-red-400">{subtaskErrorByTopic[topic.id]}</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const hasPhases = phases && phases.length > 0;

  return (
    <div className="py-2">
      {hasPhases ? (
        <div className="space-y-6">
          {phases.map((phase, pIdx) => {
            const phaseTopics = topics.filter(t => t.phase_id === phase.id);
            return (
              <div key={phase.id} className="relative">
                {/* Phase Header Badge */}
                <div className="flex items-center gap-2 mb-4 px-3 py-1.5 bg-[#eae7f5] dark:bg-[#232042] border border-[#7570ab]/30 dark:border-[#b0aee0]/30 rounded-xl w-fit">
                  <Layers size={14} className="text-[#7570ab] dark:text-[#b0aee0]" />
                  <span className="font-bold text-xs text-[#4b4a8a] dark:text-[#b0aee0]">
                    Phase {pIdx + 1}: {phase.title}
                  </span>
                  {phase.completion_progress !== undefined && (
                    <span className="text-[10px] bg-[#7570ab]/20 dark:bg-[#b0aee0]/20 text-[#4b4a8a] dark:text-[#b0aee0] font-semibold px-2 py-0.5 rounded-full ml-1">
                      {phase.completion_progress}%
                    </span>
                  )}
                </div>

                <div className="pl-2 space-y-1">
                  {phaseTopics.length > 0 ? (
                    phaseTopics.map((topic, tIdx) =>
                      renderTopicNode(topic, tIdx, tIdx === phaseTopics.length - 1)
                    )
                  ) : (
                    <div className="text-xs text-gray-400 dark:text-gray-500 italic pl-6 py-2">
                      No topics added to this phase yet.
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {unphasedTopics.length > 0 && (
            <div className="pt-2">
              <div className="font-bold text-xs text-gray-600 dark:text-gray-400 mb-3 uppercase tracking-wider">
                Additional Topics
              </div>
              {unphasedTopics.map((topic, tIdx) =>
                renderTopicNode(topic, tIdx, tIdx === unphasedTopics.length - 1)
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          {topics && topics.length > 0 ? (
            topics.map((topic, tIdx) =>
              renderTopicNode(topic, tIdx, tIdx === topics.length - 1)
            )
          ) : (
            <div className="text-center py-8 text-gray-400 dark:text-gray-500 text-xs">
              No topics in this learning journey yet. Click "+ Add Topic" to start building your roadmap.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
