import { useEffect, useState } from 'react';
import Modal from '../Modal';
import CustomDatePicker from '../CustomDatePicker';
import CustomSelect from '../CustomSelect';
import ContextualInfo from './ContextualInfo';
import { LEARNING_CATEGORIES } from '../../constants/learningCategories';
import {
  Sparkles, Plus, Trash2, ArrowRight, ArrowLeft, Check, Layers,
  Compass, Code, Music, Video, Palette, Languages, Camera, Target
} from 'lucide-react';

const DOMAIN_SUGGESTIONS = [
  { title: 'Master Data Structures & Algorithms in Java', category: 'Tech & Coding', icon: 'Code', goal: 'Solve 100 Medium LeetCode problems confidently' },
  { title: 'Full Body Mobility & Calisthenics', category: 'Health & Fitness', icon: 'Target', goal: 'Master pull-ups, mobility drills, and core strength' },
  { title: 'Deep Work & Daily Time Boxing System', category: 'Productivity', icon: 'Compass', goal: 'Complete 4 hours of distraction-free focused work daily' },
  { title: 'Conversational Japanese (N5)', category: 'Languages', icon: 'Languages', goal: 'Hold a 5-minute natural conversation in Japanese' },
  { title: 'Become a Professional Video Editor', category: 'Creative & Design', icon: 'Video', goal: 'Master color grading and cinematic cut transitions' },
  { title: 'Daily Mindfulness & Stress Mastery', category: 'Mindfulness & Wellness', icon: 'Sparkles', goal: 'Establish 20-min daily breathwork and mental clarity' },
  { title: 'Startup Leadership & Venture Finance', category: 'Career & Business', icon: 'Layers', goal: 'Learn startup unit economics and investor pitches' },
];

const STEP_TITLES = ['Basic Info', 'Structure', 'Topics', 'Tasks', 'Review'];

export default function CreateJourneyModal({ isOpen, onClose, onCreate }) {
  const [step, setStep] = useState(1);
  const [showIdeas, setShowIdeas] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [customCategory, setCustomCategory] = useState('');
  const [clientRequestId, setClientRequestId] = useState(() =>
    typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `j-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );

  useEffect(() => {
    if (isOpen) {
      setSubmitError('');
      setShowIdeas(false);
      setClientRequestId(
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `j-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      );
    }
  }, [isOpen]);

  const [form, setForm] = useState({
    title: '',
    description: '',
    personal_goal: '',
    category: 'Tech & Coding',
    target_date: '',
    icon: 'Compass',
    structure_type: 'simple', // 'simple' or 'phases'
    phases: [
      { id: 'p1', title: 'Foundation', topics: [{ id: 't1', title: 'Basics & Setup', priority: 'High', tasks: [{ id: 'tk1', title: 'Complete initial overview' }] }] }
    ],
    topics: [
      { id: 't1', title: 'Topic 1', priority: 'Medium', tasks: [{ id: 'tk1', title: 'Initial action step' }] }
    ]
  });

  if (!isOpen) return null;

  const handleSelectSuggestion = (sugg) => {
    setForm(prev => ({
      ...prev,
      title: sugg.title,
      category: sugg.category,
      icon: sugg.icon,
      personal_goal: sugg.goal
    }));
  };

  const handleAddPhase = () => {
    setForm(prev => ({
      ...prev,
      phases: [
        ...prev.phases,
        { id: 'p_' + Date.now(), title: 'Phase ' + (prev.phases.length + 1), topics: [] }
      ]
    }));
  };

  const handleRemovePhase = (pIndex) => {
    setForm(prev => ({
      ...prev,
      phases: prev.phases.filter((_, i) => i !== pIndex)
    }));
  };

  const handleAddTopicToPhase = (pIndex) => {
    const updated = [...form.phases];
    updated[pIndex].topics.push({
      id: 't_' + Date.now(),
      title: 'New Topic',
      priority: 'Medium',
      tasks: [{ id: 'tk_' + Date.now(), title: 'First practice task' }]
    });
    setForm(prev => ({ ...prev, phases: updated }));
  };

  const handleRemoveTopicFromPhase = (pIndex, tIndex) => {
    const updated = [...form.phases];
    updated[pIndex].topics = updated[pIndex].topics.filter((_, i) => i !== tIndex);
    setForm(prev => ({ ...prev, phases: updated }));
  };

  const handleAddSimpleTopic = () => {
    setForm(prev => ({
      ...prev,
      topics: [
        ...prev.topics,
        { id: 't_' + Date.now(), title: 'New Topic', priority: 'Medium', tasks: [{ id: 'tk_' + Date.now(), title: 'Action item' }] }
      ]
    }));
  };

  const handleRemoveSimpleTopic = (tIndex) => {
    setForm(prev => ({
      ...prev,
      topics: prev.topics.filter((_, i) => i !== tIndex)
    }));
  };

  const handleAddTaskToTopic = (topicObj) => {
    if (!Array.isArray(topicObj.tasks)) {
      topicObj.tasks = [];
    }
    topicObj.tasks.push({ id: 'tk_' + Date.now(), title: 'New task' });
    setForm({ ...form });
  };

  const handleRemoveTaskFromTopic = (topicObj, taskIndex) => {
    if (!Array.isArray(topicObj.tasks)) return;
    topicObj.tasks = topicObj.tasks.filter((_, i) => i !== taskIndex);
    setForm({ ...form });
  };

  const handleSubmit = async () => {
    if (!form.title.trim() || submitting) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      await onCreate({ ...form, client_request_id: clientRequestId });
      setStep(1);
      onClose();
    } catch (err) {
      console.error(err);
      setSubmitError(err?.message || 'Failed to create journey. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const isNextDisabled = step === 1 && !form.title.trim();

  const modalFooter = (
    <div className="space-y-2">
      {isNextDisabled && (
        <p className="text-[11px] font-medium text-teal-400/90 text-right">
          Add a title to continue
        </p>
      )}
      <div className="flex items-center justify-between gap-3">
        {step > 1 ? (
          <button
            type="button"
            onClick={() => setStep(step - 1)}
            className="min-h-[44px] flex items-center justify-center gap-1.5 text-xs font-semibold text-gray-600 dark:text-gray-300 hover:bg-[#eef2f4] dark:hover:bg-[#222b33] border border-gray-200 dark:border-white/[0.08] px-4 py-2 rounded-xl transition-colors cursor-pointer"
          >
            <ArrowLeft size={14} /> Back
          </button>
        ) : (
          <div />
        )}

        {step < 5 ? (
          <button
            type="button"
            onClick={() => {
              if (step === 1 && !form.title.trim()) return;
              setStep(step + 1);
            }}
            disabled={isNextDisabled}
            className="min-h-[44px] flex items-center justify-center gap-1.5 text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] disabled:opacity-45 disabled:cursor-not-allowed text-white px-5 py-2.5 rounded-xl shadow-sm transition-all cursor-pointer"
          >
            Next <ArrowRight size={14} />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting}
            className="min-h-[44px] flex items-center justify-center gap-1.5 text-xs font-semibold bg-[#3d7a75] hover:bg-[#2f5f5b] disabled:opacity-60 text-white px-6 py-2.5 rounded-xl shadow-md transition-all cursor-pointer"
          >
            {submitting ? 'Creating...' : 'Create Journey'} <Check size={14} />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Create Learning Journey"
      maxWidth="max-w-2xl"
      footer={modalFooter}
    >
      <div className="min-w-0">
        {submitError && (
          <div className="mb-3 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 font-medium">
            {submitError}
          </div>
        )}
        {/* Compact Mobile-First Step Header + Teal Progress Bar */}
        <div className="mb-4 pb-3 border-b border-gray-100 dark:border-white/[0.06]">
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="text-xs font-bold text-[#3d7a75] dark:text-[#5fae9e]">
              Step {step} of 5 — {STEP_TITLES[step - 1]}
            </span>
            <span className="text-[11px] font-semibold text-gray-500 dark:text-slate-400">
              {Math.round((step / 5) * 100)}%
            </span>
          </div>
          <div className="w-full h-1.5 rounded-full bg-gray-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-[#178274] dark:bg-[#2dd4bf] rounded-full transition-all duration-300"
              style={{ width: `${(step / 5) * 100}%` }}
            />
          </div>
        </div>

        {/* STEP 1: BASIC INFORMATION */}
        {step === 1 && (
          <div className="space-y-3.5 animate-fadeIn">
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-gray-200">
                  Journey Title <span className="text-red-500">*</span>
                </label>
                <button
                  type="button"
                  onClick={() => setShowIdeas((prev) => !prev)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-600 dark:text-teal-400 hover:underline cursor-pointer"
                >
                  <Sparkles size={12} className="text-[#c99a52]" />
                  {showIdeas ? 'Hide ideas' : 'Need ideas?'}
                </button>
              </div>
              <input
                type="text"
                placeholder="e.g. Master Data Structures & Algorithms, Learn Guitar..."
                value={form.title}
                onChange={e => setForm({ ...form, title: e.target.value })}
                className="w-full min-h-[44px] px-3.5 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-sm focus:ring-2 focus:ring-[#3d7a75] dark:focus:ring-[#5fae9e] focus:outline-none dark:text-white"
              />
            </div>

            {/* Collapsible horizontally scrollable inspiration chips */}
            {showIdeas && (
              <div className="animate-fadeIn">
                <div className="flex items-center gap-2 overflow-x-auto habiz-no-scrollbar snap-x pb-1">
                  {DOMAIN_SUGGESTIONS.map((s, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => {
                        handleSelectSuggestion(s);
                        setShowIdeas(false);
                      }}
                      className="flex-shrink-0 snap-start max-w-[240px] truncate text-left text-xs px-3 py-2 bg-gray-100 dark:bg-gray-800 hover:bg-[#eaf4f2] dark:hover:bg-[#1c3733] text-gray-700 dark:text-gray-300 hover:text-[#3d7a75] dark:hover:text-[#5fae9e] rounded-xl transition-colors border border-gray-200 dark:border-gray-700 cursor-pointer"
                    >
                      {s.title}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="min-w-0">
                <label className="block text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1">
                  Category <span className="text-red-500">*</span>
                </label>
                <CustomSelect
                  value={form.category}
                  onChange={e => {
                    const val = e.target.value;
                    setForm(prev => ({ ...prev, category: val }));
                    if (val !== 'Other') setCustomCategory('');
                  }}
                  options={LEARNING_CATEGORIES.map(cat => ({ value: cat, label: cat }))}
                  className="py-2.5 px-3 rounded-xl border border-gray-200 dark:border-gray-700 text-xs"
                />

                {form.category === 'Other' && (
                  <input
                    type="text"
                    placeholder="Enter custom category..."
                    value={customCategory}
                    onChange={e => {
                      setCustomCategory(e.target.value);
                      setForm(prev => ({ ...prev, category: e.target.value || 'Other' }));
                    }}
                    className="mt-2 w-full min-h-[42px] px-3 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-xs dark:text-white outline-none focus:ring-1 focus:ring-[#3d7a75]"
                  />
                )}
              </div>

              <div className="min-w-0">
                <label className="block text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1">
                  Target End Date (Optional)
                </label>
                <CustomDatePicker
                  value={form.target_date}
                  onChange={e => setForm({ ...form, target_date: e.target.value })}
                  className="w-full px-3.5 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-xs dark:text-white focus:ring-2 focus:ring-[#3d7a75] outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-gray-700 dark:text-gray-200 mb-1">
                Your Personal Goal / Motivation
              </label>
              <textarea
                rows={2}
                placeholder="What does success look like? (e.g. 'Crack my FAANG tech screen')"
                value={form.personal_goal}
                onChange={e => setForm({ ...form, personal_goal: e.target.value })}
                className="w-full px-3.5 py-2 bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl text-xs dark:text-white resize-none focus:outline-none focus:ring-2 focus:ring-[#3d7a75]"
              />
            </div>
          </div>
        )}

        {/* STEP 2: ORGANIZE YOUR JOURNEY */}
        {step === 2 && (
          <div className="space-y-3 animate-fadeIn">
            <ContextualInfo type="phase" />

            <h4 className="text-sm font-bold text-gray-900 dark:text-white">
              How would you like to organize your journey?
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div
                onClick={() => setForm({ ...form, structure_type: 'simple' })}
                className={`p-3.5 sm:p-4 rounded-2xl border-2 cursor-pointer transition-all ${form.structure_type === 'simple'
                    ? 'border-[#3d7a75] dark:border-[#5fae9e] bg-[#eaf4f2]/50 dark:bg-[#1c3733]/40 shadow-sm'
                    : 'border-gray-200 dark:border-gray-700 hover:border-gray-300'
                  }`}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="font-bold text-sm text-gray-900 dark:text-white">Simple Structure</div>
                  {form.structure_type === 'simple' && <Check size={16} className="text-[#3d7a75] dark:text-[#5fae9e] flex-shrink-0" />}
                </div>
                <div className="text-xs font-medium text-teal-600 dark:text-teal-300 mb-1.5">
                  Journey → Topics → Tasks
                </div>
                <div className="hidden sm:block p-2.5 bg-white dark:bg-gray-800 rounded-xl text-[11px] font-mono text-gray-600 dark:text-gray-300 border border-gray-100 dark:border-gray-700 space-y-1 mb-2.5">
                  <div>DSA in Java</div>
                  <div className="pl-3 text-[#3d7a75] dark:text-[#5fae9e]">└── Arrays</div>
                  <div className="pl-6 text-gray-400">└── Learn traversal</div>
                </div>
                <div className="text-[11px] text-gray-500 dark:text-slate-400">Best for focused or single-track learning goals.</div>
              </div>

              <div
                onClick={() => setForm({ ...form, structure_type: 'phases' })}
                className={`p-3.5 sm:p-4 rounded-2xl border-2 cursor-pointer transition-all ${form.structure_type === 'phases'
                    ? 'border-[#3d7a75] dark:border-[#5fae9e] bg-[#eaf4f2]/50 dark:bg-[#1c3733]/40 shadow-sm'
                    : 'border-gray-200 dark:border-gray-700 hover:border-gray-300'
                  }`}
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <div className="font-bold text-sm text-gray-900 dark:text-white">Organized with Phases</div>
                  {form.structure_type === 'phases' && <Check size={16} className="text-[#3d7a75] dark:text-[#5fae9e] flex-shrink-0" />}
                </div>
                <div className="text-xs font-medium text-teal-600 dark:text-teal-300 mb-1.5">
                  Journey → Phases → Topics → Tasks
                </div>
                <div className="hidden sm:block p-2.5 bg-white dark:bg-gray-800 rounded-xl text-[11px] font-mono text-gray-600 dark:text-gray-300 border border-gray-100 dark:border-gray-700 space-y-1 mb-2.5">
                  <div>Full Stack Web</div>
                  <div className="pl-2 text-[#7570ab] dark:text-[#b0aee0]">├── Phase 1: Frontend</div>
                  <div className="pl-5 text-[#3d7a75] dark:text-[#5fae9e]">│   └── HTML & CSS</div>
                  <div className="pl-2 text-[#7570ab] dark:text-[#b0aee0]">└── Phase 2: Backend</div>
                </div>
                <div className="text-[11px] text-gray-500 dark:text-slate-400">Best for multi-stage skills or larger roadmaps.</div>
              </div>
            </div>
          </div>
        )}

        {/* STEP 3: ADD TOPICS */}
        {step === 3 && (
          <div className="space-y-4 animate-fadeIn">
            <ContextualInfo type="topic" />

            {form.structure_type === 'phases' ? (
              <div className="space-y-3.5">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold text-gray-700 dark:text-gray-200">Phases & Topics</h4>
                  <button
                    type="button"
                    onClick={handleAddPhase}
                    className="min-h-[36px] flex items-center gap-1 text-xs text-[#3d7a75] dark:text-[#5fae9e] font-semibold hover:underline px-2 cursor-pointer"
                  >
                    <Plus size={14} /> Add Phase
                  </button>
                </div>

                {form.phases.map((phase, pIdx) => (
                  <div key={phase.id} className="p-3 bg-gray-50 dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-xl space-y-2.5 min-w-0">
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <input
                        type="text"
                        value={phase.title}
                        onChange={e => {
                          const updated = [...form.phases];
                          updated[pIdx].title = e.target.value;
                          setForm({ ...form, phases: updated });
                        }}
                        className="flex-1 min-w-0 min-h-[40px] font-bold text-xs bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 rounded-lg text-gray-900 dark:text-white"
                        placeholder="Phase Title"
                      />
                      {form.phases.length > 1 && (
                        <button
                          type="button"
                          onClick={() => handleRemovePhase(pIdx)}
                          aria-label="Remove phase"
                          className="w-10 h-10 flex items-center justify-center flex-shrink-0 text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] rounded-lg hover:bg-white/5 cursor-pointer"
                        >
                          <Trash2 size={15} />
                        </button>
                      )}
                    </div>

                    <div className="pl-2 sm:pl-3 space-y-2">
                      {phase.topics.map((topic, tIdx) => (
                        <div key={topic.id} className="flex items-center gap-2 min-w-0">
                          <input
                            type="text"
                            value={topic.title}
                            onChange={e => {
                              const updated = [...form.phases];
                              updated[pIdx].topics[tIdx].title = e.target.value;
                              setForm({ ...form, phases: updated });
                            }}
                            className="flex-1 min-w-0 min-h-[40px] text-xs bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 rounded-lg text-gray-800 dark:text-gray-200 outline-none focus:ring-1 focus:ring-[#3d7a75]"
                            placeholder="Topic title..."
                          />
                          <button
                            type="button"
                            onClick={() => handleRemoveTopicFromPhase(pIdx, tIdx)}
                            className="w-10 h-10 flex items-center justify-center flex-shrink-0 text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                            title="Delete topic"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      ))}

                      <button
                        type="button"
                        onClick={() => handleAddTopicToPhase(pIdx)}
                        className="min-h-[36px] text-xs text-[#3d7a75] dark:text-[#5fae9e] font-medium flex items-center gap-1 hover:underline pt-0.5 cursor-pointer"
                      >
                        <Plus size={13} /> Add Topic to {phase.title}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold text-gray-700 dark:text-gray-200">Topics to Learn</h4>
                  <button
                    type="button"
                    onClick={handleAddSimpleTopic}
                    className="min-h-[36px] flex items-center gap-1 text-xs text-[#3d7a75] dark:text-[#5fae9e] font-semibold hover:underline cursor-pointer px-2"
                  >
                    <Plus size={14} /> Add Topic
                  </button>
                </div>

                {form.topics.map((topic, tIdx) => (
                  <div key={topic.id} className="flex items-center gap-2 min-w-0">
                    <input
                      type="text"
                      value={topic.title}
                      onChange={e => {
                        const updated = [...form.topics];
                        updated[tIdx].title = e.target.value;
                        setForm({ ...form, topics: updated });
                      }}
                      className="flex-1 min-w-0 min-h-[42px] text-xs bg-gray-50 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 px-3 py-2 rounded-xl text-gray-800 dark:text-gray-200 outline-none focus:ring-1 focus:ring-[#3d7a75]"
                      placeholder="e.g. Arrays, Color Grading, Guitar Chords..."
                    />
                    {form.topics.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleRemoveSimpleTopic(tIdx)}
                        className="w-10 h-10 flex items-center justify-center flex-shrink-0 text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                        title="Delete topic"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* STEP 4: ADD TASKS */}
        {step === 4 && (
          <div className="space-y-3.5 animate-fadeIn">
            <ContextualInfo type="task" />

            <h4 className="text-xs font-bold text-gray-700 dark:text-gray-200">
              Actionable Tasks per Topic
            </h4>

            <div className="space-y-3">
              {(form.structure_type === 'phases'
                ? form.phases.flatMap(p => p.topics)
                : form.topics
              ).map(topic => (
                <div key={topic.id} className="p-3 bg-gray-50 dark:bg-gray-800/60 border border-gray-200 dark:border-gray-700 rounded-xl space-y-2 min-w-0">
                  <div className="font-semibold text-xs text-[#2f5378] dark:text-[#8fb4d9] truncate">
                    Topic: {topic.title || 'Untitled Topic'}
                  </div>

                  <div className="space-y-2 pl-1 sm:pl-2">
                    {topic.tasks.map((task, tkIdx) => (
                      <div key={task.id} className="flex items-center gap-2 min-w-0">
                        <input
                          type="text"
                          value={task.title}
                          onChange={e => {
                            task.title = e.target.value;
                            setForm({ ...form });
                          }}
                          className="flex-1 min-w-0 min-h-[40px] text-xs bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 px-2.5 py-1.5 rounded-lg text-gray-800 dark:text-gray-200 outline-none focus:ring-1 focus:ring-[#3d7a75]"
                          placeholder="Actionable task..."
                        />
                        <button
                          type="button"
                          onClick={() => handleRemoveTaskFromTopic(topic, tkIdx)}
                          className="w-10 h-10 flex items-center justify-center flex-shrink-0 text-gray-400 hover:text-[#b3453f] dark:hover:text-[#e2a8a3] rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                          title="Delete sub task"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))}
                    {topic.tasks.length === 0 && (
                      <p className="text-[11px] text-gray-400 dark:text-gray-500 italic py-1">
                        No sub tasks yet. Click below to add an action step.
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleAddTaskToTopic(topic)}
                    className="min-h-[36px] text-xs text-[#3d7a75] dark:text-[#5fae9e] font-medium flex items-center gap-1 hover:underline pt-0.5 cursor-pointer"
                  >
                    <Plus size={13} /> Add Task to {topic.title || 'Topic'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* STEP 5: REVIEW AND START */}
        {step === 5 && (
          <div className="space-y-3.5 animate-fadeIn">
            <div className="text-center py-1">
              <h4 className="text-base sm:text-lg font-bold text-gray-900 dark:text-white">Review Your Learning Journey</h4>
              <p className="text-xs text-gray-500 dark:text-gray-400">Confirm below to launch your workspace.</p>
            </div>

            <div className="p-3.5 sm:p-4 bg-gray-50 dark:bg-gray-800/80 border border-gray-200 dark:border-gray-700 rounded-2xl space-y-3 text-xs min-w-0">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="font-bold text-[#3d7a75] dark:text-[#5fae9e] text-sm break-words min-w-0">
                  {form.title}
                </span>
                <span className="text-[10px] font-bold text-teal-300 bg-teal-950/70 border border-teal-500/25 px-2.5 py-0.5 rounded-full">
                  {form.category}
                </span>
              </div>
              {form.personal_goal && (
                <div className="text-gray-500 dark:text-slate-400 text-xs italic break-words">
                  Goal: {form.personal_goal}
                </div>
              )}

              <div className="space-y-1.5 font-mono text-xs overflow-x-hidden">
                {form.structure_type === 'phases' ? (
                  form.phases.map(p => (
                    <div key={p.id} className="pl-2 space-y-1 min-w-0">
                      <div className="text-[#7570ab] dark:text-[#b0aee0] font-semibold truncate">├── {p.title}</div>
                      {p.topics.map(t => (
                        <div key={t.id} className="pl-3 space-y-0.5 min-w-0">
                          <div className="text-[#3d7a75] dark:text-[#5fae9e] truncate">│   ├── {t.title}</div>
                          {t.tasks.map(tk => (
                            <div key={tk.id} className="pl-5 text-gray-500 dark:text-gray-400 text-[11px] truncate">
                              │   • {tk.title}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  ))
                ) : (
                  form.topics.map(t => (
                    <div key={t.id} className="pl-2 space-y-0.5 min-w-0">
                      <div className="text-[#3d7a75] dark:text-[#5fae9e] truncate">├── {t.title}</div>
                      {t.tasks.map(tk => (
                        <div key={tk.id} className="pl-5 text-gray-500 dark:text-gray-400 text-[11px] truncate">
                          │   • {tk.title}
                        </div>
                      ))}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
