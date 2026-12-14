import { useState, useEffect } from 'react';
import Modal from '../Modal';
import ConfirmDialog from '../ConfirmDialog';
import CustomSelect from '../CustomSelect';
import ContextualInfo from './ContextualInfo';
import { isPendingLearningTopic, isPendingLearningTask } from '../../lib/learningPending';
import { getSafeResourceHref, normalizeSafeHttpUrl } from '../../lib/safeUrl';
import {
  CheckSquare, Square, Plus, Link, FileText, Sparkles, Sliders,
  Trash2, Pencil, ExternalLink, Globe, Video, BookOpen, Layers, CheckCircle
} from 'lucide-react';

export default function TopicWorkspaceModal({
  isOpen,
  onClose,
  topic,
  journeyId,
  onToggleTask,
  onAddTask,
  onDeleteTask,
  onUpdateTopic,
  onAddResource,
  onAddNote,
  onEditNote,
  onDeleteResource,
  onDeleteNote,
  onDeleteTopic
}) {
  const [activeTab, setActiveTab] = useState('tasks');
  const [taskInput, setTaskInput] = useState('');
  const [savingAddTask, setSavingAddTask] = useState(false);
  const [addTaskError, setAddTaskError] = useState('');
  const [resourceTitle, setResourceTitle] = useState('');
  const [resourceUrl, setResourceUrl] = useState('');
  const [resourceType, setResourceType] = useState('Website');
  const [savingAddResource, setSavingAddResource] = useState(false);
  const [addResourceError, setAddResourceError] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [savingAddNote, setSavingAddNote] = useState(false);
  const [addNoteError, setAddNoteError] = useState('');
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [editNoteText, setEditNoteText] = useState('');
  const [savingEditNote, setSavingEditNote] = useState(false);
  const [editNoteError, setEditNoteError] = useState('');
  const [confirmState, setConfirmState] = useState(null); // { type: 'topic' | 'note', id: string }
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [masteryValue, setMasteryValue] = useState(0);

  const topicIdentityKey = topic?._tempId || topic?.id || '';

  useEffect(() => {
    if (topic) {
      setMasteryValue(topic.understanding_progress || 0);
    }
  }, [topic]);

  useEffect(() => {
    setEditingNoteId(null);
    setEditNoteText('');
    setEditNoteError('');
    setAddNoteError('');
    setAddTaskError('');
    setAddResourceError('');
    setConfirmState(null);
  }, [topicIdentityKey]);

  if (!isOpen || !topic) return null;

  const isTopicPending = isPendingLearningTopic(topic);
  const tasks = topic.tasks || [];
  const resources = topic.resources || [];
  const notes = topic.notes || [];

  const handleAddTaskSubmit = async (e) => {
    e.preventDefault();
    const trimmed = taskInput.trim();
    if (!trimmed || savingAddTask || isTopicPending) return;
    setSavingAddTask(true);
    setAddTaskError('');
    try {
      const res = await onAddTask(topic.id, trimmed);
      if (res && res.ok === false) {
        setAddTaskError(res.error || 'Failed to add task.');
      } else {
        setTaskInput('');
      }
    } catch (err) {
      setAddTaskError(err?.message || 'Failed to add task.');
    } finally {
      setSavingAddTask(false);
    }
  };

  const handleAddResourceSubmit = async (e) => {
    e.preventDefault();
    const trimmedTitle = resourceTitle.trim();
    const trimmedUrl = resourceUrl.trim();
    if (!trimmedTitle || !trimmedUrl || savingAddResource || isTopicPending) return;
    const safeUrlCheck = normalizeSafeHttpUrl(trimmedUrl, { allowHttp: true });
    if (!safeUrlCheck.valid) {
      setAddResourceError(safeUrlCheck.error);
      return;
    }
    setSavingAddResource(true);
    setAddResourceError('');
    try {
      const res = await onAddResource(topic.id, trimmedTitle, safeUrlCheck.url, resourceType);
      if (res && res.ok === false) {
        setAddResourceError(res.error || 'Failed to add resource.');
      } else {
        setResourceTitle('');
        setResourceUrl('');
      }
    } catch (err) {
      setAddResourceError(err?.message || 'Failed to add resource.');
    } finally {
      setSavingAddResource(false);
    }
  };

  const handleAddNoteSubmit = async (e) => {
    e.preventDefault();
    const trimmed = noteContent.trim();
    if (!trimmed || savingAddNote || isTopicPending) return;
    setSavingAddNote(true);
    setAddNoteError('');
    try {
      const res = await onAddNote(topic.id, trimmed);
      if (res && res.ok === false) {
        setAddNoteError(res.error || 'Failed to save note.');
      } else {
        setNoteContent('');
      }
    } catch (err) {
      setAddNoteError(err?.message || 'Failed to save note.');
    } finally {
      setSavingAddNote(false);
    }
  };

  const startEditNote = (note) => {
    setEditingNoteId(note.id);
    setEditNoteText(note.content || '');
    setEditNoteError('');
  };

  const cancelEditNote = () => {
    setEditingNoteId(null);
    setEditNoteText('');
    setEditNoteError('');
  };

  const handleSaveEditNote = async (note) => {
    const trimmed = editNoteText.trim();
    if (!trimmed || trimmed === (note.content || '').trim() || savingEditNote) return;
    if (!onEditNote) return;
    setSavingEditNote(true);
    setEditNoteError('');
    try {
      const res = await onEditNote(note.id, trimmed);
      if (res && res.ok === false) {
        setEditNoteError(res.error || 'Failed to update note.');
      } else {
        setEditingNoteId(null);
        setEditNoteText('');
      }
    } catch (err) {
      setEditNoteError(err?.message || 'Failed to update note.');
    } finally {
      setSavingEditNote(false);
    }
  };

  const handleConfirmDialogAction = async () => {
    if (!confirmState || confirmLoading) return;
    setConfirmLoading(true);
    try {
      if (confirmState.type === 'topic' && onDeleteTopic) {
        await onDeleteTopic(topic.id);
        setConfirmState(null);
        onClose();
      } else if (confirmState.type === 'note' && onDeleteNote) {
        await onDeleteNote(confirmState.id);
        setConfirmState(null);
      }
    } finally {
      setConfirmLoading(false);
    }
  };

  const handleMasteryChange = (val) => {
    if (isTopicPending) return;
    const num = Math.min(100, Math.max(0, Number(val) || 0));
    setMasteryValue(num);
    onUpdateTopic(topic.id, { understanding_progress: num });
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={topic.title} maxWidth="max-w-3xl">
      <div className="py-1 space-y-4">
        {isTopicPending && (
          <div className="px-3.5 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300/70 dark:border-amber-700/60 text-xs font-medium text-amber-800 dark:text-amber-200">
            Saving topic to server... Controls will unlock automatically as soon as saving finishes.
          </div>
        )}

        {/* Dual Progress Rating Slider */}
        <div className="p-4 bg-[#eae7f5]/70 dark:bg-[#232042]/50 border border-[#eae7f5] dark:border-[#232042] rounded-2xl space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-[#4b4a8a] dark:text-[#b0aee0] flex items-center gap-1.5">
              <Sliders size={14} className="text-[#7570ab] dark:text-[#b0aee0]" /> Personal Understanding / Mastery Level
            </span>
            <span className="font-extrabold text-[#7570ab] dark:text-[#b0aee0] text-sm">{masteryValue}%</span>
          </div>

          <p className="text-[11px] text-[#4b4a8a]/80 dark:text-[#b0aee0]/80">
            How confident do you feel about this topic? You manually own this score — task completion will not overwrite it.
          </p>

          <input
            type="range"
            min="0"
            max="100"
            value={masteryValue}
            disabled={isTopicPending}
            onChange={e => handleMasteryChange(e.target.value)}
            className="w-full h-2 bg-[#eae7f5] dark:bg-[#232042] rounded-lg appearance-none cursor-pointer accent-[#7570ab] disabled:opacity-50 disabled:cursor-not-allowed"
          />
        </div>

        {/* Navigation Tabs (3 equal-width non-wrapping tabs) */}
        <div role="tablist" className="grid grid-cols-3 gap-1.5 sm:gap-2 border-b border-gray-100 dark:border-gray-800 pb-2.5">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tasks'}
            onClick={() => setActiveTab('tasks')}
            className={`flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'tasks'
                ? 'bg-[#3d7a75] text-white shadow-sm'
                : 'text-gray-600 dark:text-gray-300 hover:bg-[#eef2f4] dark:hover:bg-[#222b33]'
            }`}
          >
            <CheckSquare size={14} className="flex-shrink-0" />
            <span>Tasks ({tasks.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'resources'}
            onClick={() => setActiveTab('resources')}
            className={`flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'resources'
                ? 'bg-[#3d7a75] text-white shadow-sm'
                : 'text-gray-600 dark:text-gray-300 hover:bg-[#eef2f4] dark:hover:bg-[#222b33]'
            }`}
          >
            <Link size={14} className="flex-shrink-0" />
            <span>Resources ({resources.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'notes'}
            onClick={() => setActiveTab('notes')}
            className={`flex items-center justify-center gap-1 sm:gap-1.5 px-2 sm:px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
              activeTab === 'notes'
                ? 'bg-[#3d7a75] text-white shadow-sm'
                : 'text-gray-600 dark:text-gray-300 hover:bg-[#eef2f4] dark:hover:bg-[#222b33]'
            }`}
          >
            <FileText size={14} className="flex-shrink-0" />
            <span className="sm:hidden">Notes ({notes.length})</span>
            <span className="hidden sm:inline">Personal Notes ({notes.length})</span>
          </button>
        </div>

        {/* TAB 1: TASKS CHECKLIST */}
        {activeTab === 'tasks' && (
          <div className="space-y-3 animate-fadeIn">
            <form onSubmit={handleAddTaskSubmit} className="space-y-1.5">
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder={isTopicPending ? 'Saving topic...' : 'Add a new action step...'}
                  value={taskInput}
                  disabled={isTopicPending || savingAddTask}
                  onChange={e => {
                    setTaskInput(e.target.value);
                    if (addTaskError) setAddTaskError('');
                  }}
                  className="flex-1 px-3.5 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-xs focus:ring-2 focus:ring-[#3d7a75] dark:focus:ring-[#5fae9e] focus:outline-none dark:text-white disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={isTopicPending || savingAddTask || !taskInput.trim()}
                  className="flex items-center gap-1 text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] text-white px-4 py-2 rounded-xl transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Plus size={14} /> {savingAddTask ? 'Saving...' : 'Add Task'}
                </button>
              </div>
              {addTaskError && (
                <p className="text-xs text-red-500 dark:text-red-400">{addTaskError}</p>
              )}
            </form>

            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {tasks.length > 0 ? (
                tasks.map(task => {
                  const isTaskPending = isTopicPending || isPendingLearningTask(task);
                  return (
                    <div
                      key={task.id}
                      className="flex items-center justify-between p-3 bg-white dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-xl hover:border-[#3d7a75]/50 dark:hover:border-[#5fae9e]/50 transition-all group"
                    >
                      <label
                        aria-disabled={isTaskPending}
                        className={`flex items-center gap-3 flex-1 rounded-lg px-1 -mx-1 focus-within:ring-2 focus-within:ring-[#5fae9e] ${isTaskPending ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                      >
                        <input
                          type="checkbox"
                          checked={Boolean(task.completed)}
                          disabled={isTaskPending}
                          onChange={() => {
                            if (!isTaskPending) onToggleTask(task.id, !task.completed);
                          }}
                          aria-label={isTaskPending ? `${task.title} (Saving)` : task.title}
                          className="sr-only"
                        />
                        {task.completed ? (
                          <CheckSquare size={18} aria-hidden="true" className="text-[#2f6b5c] dark:text-[#7fd1b9] flex-shrink-0" />
                        ) : (
                          <Square size={18} aria-hidden="true" className="text-gray-400 flex-shrink-0" />
                        )}
                        <span className={`text-xs opacity-100 ${task.completed ? 'line-through text-gray-500 dark:text-gray-400' : 'text-gray-800 dark:text-gray-200 font-medium'}`}>
                          {task.title}
                        </span>
                        {isTaskPending && (
                          <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-300">
                            Saving...
                          </span>
                        )}
                      </label>
                      <div className="flex items-center gap-2">
                        {task.priority && (
                          <span className="text-[10px] font-semibold text-gray-400 dark:text-gray-500 uppercase">
                            {task.priority}
                          </span>
                        )}
                        {onDeleteTask && (
                          <button
                            type="button"
                            disabled={isTaskPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (!isTaskPending) onDeleteTask(topic.id, task.id);
                            }}
                            className="text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            title={isTaskPending ? 'Subtask is still saving...' : 'Delete task'}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="text-center py-6 text-gray-400 dark:text-gray-500 text-xs">
                  No tasks added yet for this topic. Add your first action step above.
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: RESOURCES */}
        {activeTab === 'resources' && (
          <div className="space-y-3 animate-fadeIn">
            <form onSubmit={handleAddResourceSubmit} className="p-3 bg-gray-50 dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-xl space-y-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  placeholder="Resource Title"
                  value={resourceTitle}
                  disabled={isTopicPending || savingAddResource}
                  onChange={e => {
                    setResourceTitle(e.target.value);
                    if (addResourceError) setAddResourceError('');
                  }}
                  className="px-3 py-1.5 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-xs dark:text-white disabled:opacity-50"
                />
                <input
                  type="url"
                  placeholder="URL (https://...)"
                  value={resourceUrl}
                  disabled={isTopicPending || savingAddResource}
                  onChange={e => {
                    setResourceUrl(e.target.value);
                    if (addResourceError) setAddResourceError('');
                  }}
                  className="px-3 py-1.5 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-xs dark:text-white disabled:opacity-50"
                />
                <CustomSelect
                  value={resourceType}
                  onChange={e => setResourceType(e.target.value)}
                  className="px-3 py-1.5 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-lg text-xs dark:text-white min-w-[120px]"
                >
                  <option value="Website">Website</option>
                  <option value="Video">Video</option>
                  <option value="Article">Article</option>
                  <option value="Documentation">Documentation</option>
                  <option value="Course">Course</option>
                  <option value="Other">Other</option>
                </CustomSelect>
              </div>
              {addResourceError && (
                <p className="text-xs text-red-500 dark:text-red-400">{addResourceError}</p>
              )}
              <button
                type="submit"
                disabled={isTopicPending || savingAddResource || !resourceTitle.trim() || !resourceUrl.trim()}
                className="w-full text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] text-white py-2 rounded-lg transition-colors flex items-center justify-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <Plus size={14} /> {savingAddResource ? 'Saving...' : 'Add Resource Link'}
              </button>
            </form>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              {resources.length > 0 ? (
                resources.map(res => {
                  const safeHref = getSafeResourceHref(res.url);
                  return (
                  <div key={res.id} className="flex items-center justify-between p-3 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl">
                    <div className="flex items-center gap-3">
                      <Globe size={16} className="text-[#3d7a75] dark:text-[#5fae9e] flex-shrink-0" />
                      <div>
                        {safeHref ? (
                          <a
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="font-semibold text-xs text-[#3d7a75] dark:text-[#5fae9e] hover:underline flex items-center gap-1"
                          >
                            {res.title} <ExternalLink size={12} />
                          </a>
                        ) : (
                          <span className="font-semibold text-xs text-slate-400 flex items-center gap-1">
                            {res.title} (Blocked unsafe URL)
                          </span>
                        )}
                        <span className="text-[10px] text-gray-400 font-medium">{res.resource_type}</span>
                      </div>
                    </div>
                    {onDeleteResource && (
                      <button
                        type="button"
                        disabled={isTopicPending}
                        onClick={() => onDeleteResource(res.id)}
                        className="text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] p-1 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                  );
                })
              ) : (
                <div className="text-center py-6 text-gray-400 dark:text-gray-500 text-xs">
                  No external resources attached yet. Add website links, documentation, or videos above.
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: NOTES */}
        {activeTab === 'notes' && (
          <div className="space-y-3 animate-fadeIn">
            <form onSubmit={handleAddNoteSubmit} className="space-y-2">
              <textarea
                rows={3}
                placeholder={isTopicPending ? 'Saving topic...' : 'Write your personal notes, formulas, reflections, or cheat sheets...'}
                value={noteContent}
                disabled={isTopicPending || savingAddNote}
                onChange={e => setNoteContent(e.target.value)}
                className="w-full px-3.5 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-xs focus:ring-2 focus:ring-[#3d7a75] dark:focus:ring-[#5fae9e] focus:outline-none dark:text-white resize-none disabled:opacity-50"
              />
              {addNoteError && (
                <p className="text-xs text-red-500 dark:text-red-400">{addNoteError}</p>
              )}
              <button
                type="submit"
                disabled={isTopicPending || savingAddNote || !noteContent.trim()}
                className="text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] text-white px-4 py-2 rounded-xl transition-colors flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <Plus size={14} /> {savingAddNote ? 'Saving...' : 'Save Note'}
              </button>
            </form>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              {notes.length > 0 ? (
                notes.map((note) => {
                  const isEditingThis = editingNoteId === note.id;
                  const trimmedEdit = editNoteText.trim();
                  const isUnchangedOrEmpty = !trimmedEdit || trimmedEdit === (note.content || '').trim();
                  const isEdited = Boolean(
                    note.updated_at &&
                    note.created_at &&
                    new Date(note.updated_at).getTime() > new Date(note.created_at).getTime()
                  );
                  return (
                    <div key={note.id} className="p-3 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl space-y-2">
                      {isEditingThis ? (
                        <div className="space-y-2">
                          <textarea
                            rows={3}
                            value={editNoteText}
                            onChange={(e) => setEditNoteText(e.target.value)}
                            className="w-full px-3 py-2 bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded-xl text-xs focus:ring-2 focus:ring-[#3d7a75] dark:focus:ring-[#5fae9e] focus:outline-none dark:text-white resize-none"
                          />
                          {editNoteError && (
                            <p className="text-xs text-red-500 dark:text-red-400">{editNoteError}</p>
                          )}
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              disabled={savingEditNote}
                              onClick={cancelEditNote}
                              className="px-3 py-1.5 rounded-lg text-xs font-medium text-gray-600 dark:text-gray-300 bg-gray-100 dark:bg-gray-700 hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors cursor-pointer disabled:opacity-50"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={isUnchangedOrEmpty || savingEditNote}
                              onClick={() => handleSaveEditNote(note)}
                              className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-white bg-[#3d7a75] hover:bg-[#2f5f5b] transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {savingEditNote ? 'Saving...' : 'Save'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="text-xs text-gray-800 dark:text-gray-200 whitespace-pre-wrap leading-relaxed break-words">
                            {note.content}
                          </p>
                          <div className="text-[10px] text-gray-400 flex items-center justify-between gap-2 pt-1">
                            <span>
                              {isEdited
                                ? `edited ${new Date(note.updated_at).toLocaleDateString()}`
                                : new Date(note.created_at).toLocaleDateString()}
                            </span>
                            <div className="flex items-center gap-1">
                              {onEditNote && (
                                <button
                                  type="button"
                                  aria-label="Edit note"
                                  onClick={() => startEditNote(note)}
                                  className="min-w-[36px] min-h-[36px] w-9 h-9 flex items-center justify-center rounded-lg text-gray-400 hover:text-[#5fae9e] hover:bg-teal-500/10 transition-colors cursor-pointer"
                                  title="Edit note"
                                >
                                  <Pencil size={14} />
                                </button>
                              )}
                              {onDeleteNote && (
                                <button
                                  type="button"
                                  aria-label="Delete note"
                                  onClick={() => setConfirmState({ type: 'note', id: note.id })}
                                  className="min-w-[36px] min-h-[36px] w-9 h-9 flex items-center justify-center rounded-lg text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] hover:bg-red-500/10 transition-colors cursor-pointer"
                                  title="Delete note"
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  );
                })
              ) : (
                <div className="text-center py-6 text-gray-400 dark:text-gray-500 text-xs">
                  No personal notes written yet. Keep your notes organized for quick reference.
                </div>
              )}
            </div>
          </div>
        )}

        {/* DANGER ZONE: visible below all tabs */}
        {onDeleteTopic && (
          <div className="pt-4 mt-4 border-t border-gray-200 dark:border-gray-800 space-y-2">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
              Danger zone
            </p>
            <button
              type="button"
              disabled={isTopicPending}
              onClick={() => setConfirmState({ type: 'topic', id: topic.id })}
              className="w-full sm:w-auto px-4 py-2.5 rounded-xl border border-red-500/40 text-red-500 dark:text-red-400 hover:bg-red-500/10 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Trash2 size={14} /> Delete Topic
            </button>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(confirmState)}
        onClose={() => { if (!confirmLoading) setConfirmState(null); }}
        onConfirm={handleConfirmDialogAction}
        title={confirmState?.type === 'note' ? 'Delete Note' : 'Delete Topic'}
        message={
          confirmState?.type === 'note'
            ? "Delete this note? This can't be undone."
            : "Delete this topic? Its tasks, resources, notes and reminders will be deleted too. This can't be undone."
        }
        cancelLabel="Cancel"
        confirmLabel="Delete"
        loading={confirmLoading}
      />
    </Modal>
  );
}
