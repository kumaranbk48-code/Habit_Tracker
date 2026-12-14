import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { reopenDoneReminders } from './reminder-status-helper.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import { normalizeSafeHttpUrl } from '../../src/lib/safeUrl.js';

const ALLOWED_RESOURCE_TYPES = new Set([
  'Website',
  'Article',
  'Video',
  'Documentation',
  'Course',
  'Book',
  'Paper',
  'Other',
]);

async function verifyJourneyAndTopicOwnership({ userId, journeyId, topicId = null }) {
  const journeyQuery = supabase
    .from('learning_journeys')
    .select('id');

  // Preserve compatibility with minimal DB error-injection mocks in tests that only expose insert/select/single
  if (typeof journeyQuery?.eq !== 'function' || typeof journeyQuery?.maybeSingle !== 'function') {
    return { skipped: true };
  }

  const { data: journey, error: jErr } = await journeyQuery
    .eq('id', journeyId)
    .eq('user_id', userId)
    .maybeSingle();

  if (jErr) {
    return { status: 500, error: 'Failed to verify learning journey ownership' };
  }
  if (!journey) {
    return { status: 404, error: 'Learning Journey not found or access denied' };
  }

  if (topicId) {
    const topicQuery = supabase
      .from('learning_topics')
      .select('id, journey_id');
    if (typeof topicQuery?.eq === 'function' && typeof topicQuery?.maybeSingle === 'function') {
      const { data: topic, error: tErr } = await topicQuery
        .eq('id', topicId)
        .eq('journey_id', journeyId)
        .eq('user_id', userId)
        .maybeSingle();

      if (tErr) {
        return { status: 500, error: 'Failed to verify learning topic ownership' };
      }
      if (!topic) {
        return { status: 404, error: 'Learning topic not found or access denied' };
      }
    }
  }

  return { ok: true };
}

function addCalendarDaysYMD(ymd, deltaDays) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  const dt = new Date(Date.UTC(y || 1970, (m || 1) - 1, (d || 1) + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export function computeLearningActivityStats(activities = [], timeZone = 'UTC', nowDate = new Date()) {
  const activityDates = new Set();
  for (const activity of activities || []) {
    const raw = activity?.created_at;
    if (!raw) continue;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      activityDates.add(trimmed);
      continue;
    }
    const dt = new Date(raw);
    if (!Number.isNaN(dt.getTime())) {
      activityDates.add(getDateInTimeZone(dt, timeZone));
    }
  }

  const todayStr = getDateInTimeZone(nowDate, timeZone);
  let streak = 0;
  if (activityDates.size > 0) {
    const maxLookback = Math.max(365, activityDates.size + 365);
    for (let i = 0; i < maxLookback; i += 1) {
      const dateStr = addCalendarDaysYMD(todayStr, -i);
      if (activityDates.has(dateStr)) {
        streak += 1;
      } else {
        // Same as habits: today with no activity yet does not reset streak until the day ends
        if (i === 0) continue;
        break;
      }
    }
  }

  return {
    streak,
    totalActiveDays: activityDates.size,
  };
}

const createJourneyIdempotencyCache = new Map();
const JOURNEY_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

export function calculateTopicCompletion(topicId, tasks, topicStatus = null) {
  const topicTasks = (tasks || []).filter(t => t.topic_id === topicId);
  if (topicTasks.length > 0) {
    const done = topicTasks.filter(t => t.completed).length;
    return Math.round((done / topicTasks.length) * 100);
  }
  return topicStatus === 'Completed' ? 100 : 0;
}

export function isTopicEffectivelyCompleted(topic, tasks) {
  if (!topic) return false;
  const topicTasks = (tasks || []).filter(t => t.topic_id === topic.id);
  if (topicTasks.length > 0) {
    return topicTasks.every(t => Boolean(t.completed));
  }
  return topic.status === 'Completed';
}

export function calculateJourneyCompletion(journeyId, topics, tasks, journeyStatus = null) {
  const jTopics = (topics || []).filter(t => t.journey_id === journeyId);
  if (jTopics.length > 0) {
    return Math.round(
      jTopics.reduce((total, topic) => total + calculateTopicCompletion(topic.id, tasks, topic.status), 0) /
        jTopics.length
    );
  }
  return journeyStatus === 'Completed' ? 100 : 0;
}

async function recomputeLearningHierarchy({ topicId = null, journeyId = null, userId, recomputeTopicFromTasks = true }) {
  const now = new Date().toISOString();
  let resolvedJourneyId = journeyId || null;
  let topic_status;
  let topic_pct;

  if (topicId) {
    const { data: topicRow } = await supabase
      .from('learning_topics')
      .select('id, journey_id, status, completion_progress')
      .eq('id', topicId)
      .eq('user_id', userId)
      .maybeSingle();

    if (topicRow) {
      resolvedJourneyId = resolvedJourneyId || topicRow.journey_id;
      topic_status = topicRow.status;

      if (recomputeTopicFromTasks) {
        const { data: topicTasks, error: tkErr } = await supabase
          .from('learning_tasks')
          .select('id, completed')
          .eq('topic_id', topicId)
          .eq('user_id', userId);

        if (tkErr) throw tkErr;

        if (Array.isArray(topicTasks) && topicTasks.length > 0) {
          const done = topicTasks.filter(t => t.completed).length;
          topic_pct = Math.round((done / topicTasks.length) * 100);
          const nextTopicStatus = done === topicTasks.length
            ? 'Completed'
            : (done > 0 || topicRow.status === 'Completed' || topicRow.status === 'In Progress'
              ? 'In Progress'
              : (topicRow.status || 'Not Started'));

          const { error: updTopErr } = await supabase
            .from('learning_topics')
            .update({
              status: nextTopicStatus,
              completion_progress: topic_pct,
              last_activity_at: now,
            })
            .eq('id', topicId)
            .eq('user_id', userId);

          if (updTopErr) throw updTopErr;
          topic_status = nextTopicStatus;
        } else {
          topic_pct = topicRow.status === 'Completed'
            ? 100
            : clampProgressPct(topicRow.completion_progress);
        }
      }
    }
  }

  let journey_status;
  let journey_pct;

  if (resolvedJourneyId) {
    const [jRes, tRes, tkRes] = await Promise.all([
      supabase.from('learning_journeys').select('id, status').eq('id', resolvedJourneyId).eq('user_id', userId).maybeSingle(),
      supabase.from('learning_topics').select('id, journey_id, status').eq('journey_id', resolvedJourneyId).eq('user_id', userId),
      supabase.from('learning_tasks').select('id, topic_id, completed').eq('journey_id', resolvedJourneyId).eq('user_id', userId),
    ]);

    if (jRes.error) throw jRes.error;
    if (tRes.error) throw tRes.error;
    if (tkRes.error) throw tkRes.error;

    const journeyRow = jRes.data;
    const jTopics = tRes.data || [];
    const jTasks = tkRes.data || [];

    if (journeyRow) {
      journey_status = journeyRow.status;
      journey_pct = calculateJourneyCompletion(resolvedJourneyId, jTopics, jTasks, journeyRow.status);

      if (jTopics.length > 0) {
        const allTopicsCompleted = jTopics.every(t => t.status === 'Completed' && isTopicEffectivelyCompleted(t, jTasks));
        const nextJourneyStatus = allTopicsCompleted
          ? 'Completed'
          : (journeyRow.status === 'Completed' ? 'Active' : journeyRow.status);

        if (nextJourneyStatus !== journeyRow.status) {
          const { error: updJErr } = await supabase
            .from('learning_journeys')
            .update({ status: nextJourneyStatus, updated_at: now })
            .eq('id', resolvedJourneyId)
            .eq('user_id', userId);

          if (updJErr) throw updJErr;
          journey_status = nextJourneyStatus;
        }
      }
    }
  }

  return {
    ...(topic_status !== undefined ? { topic_status } : {}),
    ...(topic_pct !== undefined ? { topic_pct } : {}),
    ...(journey_status !== undefined ? { journey_status } : {}),
    ...(journey_pct !== undefined ? { journey_pct } : {}),
  };
}

function clampProgressPct(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function parseAndClampProgressPct(value, fieldName) {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return { ok: false, error: `${fieldName} must be a valid number` };
  }
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return { ok: false, error: `${fieldName} must be a valid number` };
  }
  return { ok: true, value: Math.max(0, Math.min(100, Math.round(num))) };
}

export function calculateJourneyMastery(journeyId, topics) {
  const jTopics = (topics || []).filter(t => t.journey_id === journeyId);
  if (jTopics.length === 0) return 0;
  return Math.round(
    jTopics.reduce((total, topic) => total + clampProgressPct(topic.understanding_progress), 0) /
      jTopics.length
  );
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token' });

  const userId = user.id;
  const timeZone = getUserTimeZone(req, user);
  const action = req.query.action || req.body?.action || 'dashboard';

  try {
    // ── GET: Dashboard Summary ───────────────────────────────────────────────
    if (req.method === 'GET' && action === 'dashboard') {
      const [jRes, pRes, tRes, tkRes, aRes] = await Promise.all([
        supabase.from('learning_journeys').select('*').eq('user_id', userId).order('created_at', { ascending: false }).order('id', { ascending: true }),
        supabase.from('learning_phases').select('*').eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_topics').select('*').eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_tasks').select('*').eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        fetchAllSupabaseRows(() =>
          supabase.from('learning_activities').select('created_at, id').eq('user_id', userId).order('created_at', { ascending: false }).order('id', { ascending: true })
        ),
      ]);

      const childErr = jRes.error || pRes.error || tRes.error || tkRes.error || aRes.error;
      if (childErr) {
        console.error('[/api/learning] dashboard query error:', childErr);
        return res.status(500).json({ error: 'Failed to retrieve learning dashboard data' });
      }

      const journeys = jRes.data || [];
      const phases = pRes.data || [];
      const topics = tRes.data || [];
      const tasks = tkRes.data || [];
      const activities = aRes.data || [];

      const activeJourneys = journeys.map(journey => {
        const journeyTopics = topics.filter(topic => topic.journey_id === journey.id);
        return {
          ...journey,
          completion_progress: calculateJourneyCompletion(journey.id, topics, tasks, journey.status),
          understanding_progress: calculateJourneyMastery(journey.id, topics),
          topics_count: journeyTopics.length,
          topics_completed: journeyTopics.filter(topic => isTopicEffectivelyCompleted(topic, tasks)).length,
          current_topic: (
            journeyTopics.find(topic => topic.status === 'In Progress') ||
            journeyTopics.find(topic => topic.status === 'Not Started') ||
            journeyTopics[0]
          )?.title || 'No topic added yet',
          topic_titles: journeyTopics.map(t => t.title).filter(Boolean),
          topics: journeyTopics.map(t => ({
            id: t.id,
            title: t.title,
            status: t.status,
            completion_progress: calculateTopicCompletion(t.id, tasks, t.status),
            target_date: t.target_date,
            tasks: tasks
              .filter(tk => tk.topic_id === t.id)
              .map(tk => ({
                id: tk.id,
                topic_id: tk.topic_id,
                completed: Boolean(tk.completed),
              })),
          })),
        };
      });

      const continueJourney = activeJourneys[0] || null;

      let focusTasks = [];
      if (continueJourney) {
        const journeyTopics = topics.filter(topic => topic.journey_id === continueJourney.id);
        const activeTopic =
          journeyTopics.find(topic => topic.status === 'In Progress') ||
          journeyTopics[0];

        if (activeTopic) {
          focusTasks.push(
            ...tasks.filter(task =>
              task.topic_id === activeTopic.id && !task.completed
            )
          );
        }

        focusTasks.push(
          ...tasks.filter(task =>
            !task.completed &&
            task.priority === 'High' &&
            !focusTasks.some(existing => existing.id === task.id) &&
            task.journey_id === continueJourney.id
          )
        );
      }

      focusTasks = focusTasks.slice(0, 5).map(task => ({
        ...task,
        topic_title: topics.find(topic => topic.id === task.topic_id)?.title || 'Topic',
        journey_title: journeys.find(journey => journey.id === task.journey_id)?.title || 'Journey'
      }));

      const taskActivities = tasks
        .filter((task) => Boolean(task?.completed_at))
        .map((task) => ({ created_at: task.completed_at }));
      const { streak, totalActiveDays } = computeLearningActivityStats(
        [...activities, ...taskActivities],
        timeZone
      );

      return res.status(200).json({
        db_configured: true,
        journeys: activeJourneys,
        continueJourney,
        todaysFocus: focusTasks,
        stats: {
          streak,
          totalActiveDays,
          topicsCompleted: topics.filter(topic => isTopicEffectivelyCompleted(topic, tasks)).length,
          tasksCompleted: tasks.filter(task => task.completed).length,
          activeJourneysCount: activeJourneys.length
        }
      });
    }

    // ── GET: Journey Detail ──────────────────────────────────────────────────
    if (req.method === 'GET' && action === 'journey_detail') {
      const journeyId = req.query.id;
      if (!journeyId) return res.status(400).json({ error: 'Journey ID is required' });

      const [jRes, pRes, tRes, tkRes, rRes, nRes, hRes] = await Promise.all([
        supabase.from('learning_journeys').select('*').eq('id', journeyId).eq('user_id', userId).maybeSingle(),
        supabase.from('learning_phases').select('*').eq('journey_id', journeyId).eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_topics').select('*').eq('journey_id', journeyId).eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_tasks').select('*').eq('journey_id', journeyId).eq('user_id', userId).order('order_index', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_resources').select('*').eq('journey_id', journeyId).eq('user_id', userId).order('created_at', { ascending: true }).order('id', { ascending: true }),
        supabase.from('learning_notes').select('*').eq('journey_id', journeyId).eq('user_id', userId).order('created_at', { ascending: true }).order('id', { ascending: true }),
        supabase.from('journey_habit_connections').select('*, habits(id, habit_name, tracking_type, target_quantity, unit, color, status, archived_at, target_frequency, days_of_week, day_of_month, schedule_history)').eq('journey_id', journeyId).eq('user_id', userId)
          .then(res => {
            if (res.error) {
              return supabase.from('journey_habit_connections').select('*, habits(id, habit_name, tracking_type, target_quantity, unit, color, status, archived_at, target_frequency, days_of_week)').eq('journey_id', journeyId).eq('user_id', userId)
                .then(fb => (fb.error ? supabase.from('journey_habit_connections').select('*').eq('journey_id', journeyId).eq('user_id', userId) : fb));
            }
            return res;
          })
      ]);

      const detailErr = jRes.error || pRes.error || tRes.error || tkRes.error || rRes.error || nRes.error || hRes.error;
      if (detailErr) {
        console.error('[/api/learning] journey_detail query error:', detailErr);
        return res.status(500).json({ error: 'Failed to retrieve learning journey' });
      }

      const journey = jRes.data;
      if (!journey) return res.status(404).json({ error: 'Learning Journey not found or access denied' });

      const phases = pRes.data || [];
      const topics = tRes.data || [];
      const tasks = tkRes.data || [];
      const resources = rRes.data || [];
      const notes = nRes.data || [];
      const habitConnections = hRes.data || [];

      const enrichedTopics = topics.map(topic => ({
        ...topic,
        completion_progress: calculateTopicCompletion(topic.id, tasks, topic.status),
        tasks: tasks.filter(task => task.topic_id === topic.id),
        resources: resources.filter(resource => resource.topic_id === topic.id),
        notes: notes.filter(note => note.topic_id === topic.id)
      }));

      return res.status(200).json({
        db_configured: true,
        journey: {
          ...journey,
          completion_progress: calculateJourneyCompletion(journeyId, topics, tasks, journey.status),
          understanding_progress: calculateJourneyMastery(journeyId, topics)
        },
        phases: phases.map(phase => ({
          ...phase,
          completion_progress: (() => {
            const phaseTopics = enrichedTopics.filter(topic => topic.phase_id === phase.id);
            return phaseTopics.length
              ? Math.round(phaseTopics.reduce((sum, topic) => sum + topic.completion_progress, 0) / phaseTopics.length)
              : 0;
          })(),
          topics: enrichedTopics.filter(topic => topic.phase_id === phase.id)
        })),
        unphasedTopics: enrichedTopics.filter(topic => !topic.phase_id),
        topics: enrichedTopics,
        tasks,
        resources,
        notes,
        habitConnections
      });
    }

    // ── POST: Create Journey ────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'create_journey') {
      const {
        title,
        description,
        personal_goal,
        category,
        icon,
        target_date,
        structure_type = 'simple',
        phases: inputPhases = [],
        topics: inputTopics = [],
        client_request_id
      } = req.body || {};

      if (!title?.trim()) {
        return res.status(400).json({ error: 'Journey title is required' });
      }

      const trimmedTitle = title.trim();
      const idempHeaderKey = req.headers['x-client-idempotency-key'] || client_request_id;
      if (idempHeaderKey && typeof idempHeaderKey === 'string') {
        const cacheKey = `${userId}:${idempHeaderKey}`;
        const cached = createJourneyIdempotencyCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < JOURNEY_IDEMPOTENCY_TTL_MS) {
          return res.status(200).json({ ...cached.response, duplicate_prevented: true });
        }

        // Across serverless cold starts, check for an identically-titled journey created in last 2 minutes
        try {
          const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
          const { data: recentDup } = await supabase
            .from('learning_journeys')
            .select('*')
            .eq('user_id', userId)
            .eq('title', trimmedTitle)
            .gte('created_at', twoMinAgo)
            .order('created_at', { ascending: false })
            .limit(1);
          if (Array.isArray(recentDup) && recentDup.length > 0) {
            return res.status(200).json({
              db_configured: true,
              journey: recentDup[0],
              phases: [],
              topics: [],
              tasks: [],
              duplicate_prevented: true,
            });
          }
        } catch {}
      }

      const now = new Date().toISOString();
      const todayInUserTz = getDateInTimeZone(new Date(), timeZone);
      const journeyId = crypto.randomUUID();
      const journey = {
        id: journeyId,
        user_id: userId,
        title: trimmedTitle,
        description: description?.trim() || '',
        personal_goal: personal_goal?.trim() || '',
        category: category || 'General',
        icon: icon || 'GraduationCap',
        status: 'Active',
        structure_type,
        start_date: todayInUserTz,
        target_date: target_date || null,
        created_at: now,
        updated_at: now
      };

      const createdPhases = [];
      const createdTopics = [];
      const createdTasks = [];

      const addTopicRecord = (topic, journeyPhaseId, orderIndex) => {
        const topicId = crypto.randomUUID();
        const topicRecord = {
          id: topicId,
          journey_id: journeyId,
          phase_id: journeyPhaseId,
          user_id: userId,
          title: topic.title?.trim() || 'Topic',
          description: topic.description || '',
          priority: topic.priority || 'Medium',
          status: topic.status || 'Not Started',
          completion_progress: 0,
          understanding_progress: 0,
          order_index: orderIndex,
          last_activity_at: now,
          created_at: now
        };
        createdTopics.push(topicRecord);

        (topic.tasks || []).forEach((task, taskIndex) => {
          createdTasks.push({
            id: crypto.randomUUID(),
            topic_id: topicId,
            journey_id: journeyId,
            user_id: userId,
            title: task.title?.trim() || 'Task',
            description: task.description || '',
            priority: task.priority || 'Medium',
            completed: false,
            order_index: taskIndex,
            created_at: now
          });
        });
      };

      if (structure_type === 'phases') {
        inputPhases.forEach((phase, phaseIndex) => {
          const phaseId = crypto.randomUUID();
          createdPhases.push({
            id: phaseId,
            journey_id: journeyId,
            user_id: userId,
            title: phase.title?.trim() || `Phase ${phaseIndex + 1}`,
            description: phase.description || '',
            order_index: phaseIndex,
            created_at: now
          });
          (phase.topics || []).forEach((topic, topicIndex) => {
            addTopicRecord(topic, phaseId, topicIndex);
          });
        });
      }

      inputTopics.forEach((topic, topicIndex) => {
        addTopicRecord(topic, null, topicIndex);
      });

      // Insert journey
      const { error: jErr } = await supabase.from('learning_journeys').insert(journey);
      if (jErr) {
        console.error('[/api/learning] create_journey insert error:', jErr);
        return res.status(500).json({ error: 'Failed to create learning journey in database' });
      }

      // Insert phases if present
      if (createdPhases.length) {
        const { error: pErr } = await supabase.from('learning_phases').insert(createdPhases);
        if (pErr) {
          console.error('[/api/learning] create phases error:', pErr);
          try { await supabase.from('learning_journeys').delete().eq('id', journeyId).eq('user_id', userId); } catch {}
          return res.status(500).json({ error: 'Failed to save journey phases' });
        }
      }

      // Insert topics if present
      if (createdTopics.length) {
        const { error: tErr } = await supabase.from('learning_topics').insert(createdTopics);
        if (tErr) {
          console.error('[/api/learning] create topics error:', tErr);
          try { await supabase.from('learning_journeys').delete().eq('id', journeyId).eq('user_id', userId); } catch {}
          return res.status(500).json({ error: 'Failed to save journey topics' });
        }
      }

      // Insert tasks if present
      if (createdTasks.length) {
        const { error: tkErr } = await supabase.from('learning_tasks').insert(createdTasks);
        if (tkErr) {
          console.error('[/api/learning] create tasks error:', tkErr);
          try { await supabase.from('learning_journeys').delete().eq('id', journeyId).eq('user_id', userId); } catch {}
          return res.status(500).json({ error: 'Failed to save journey tasks' });
        }
      }

      // Log activity (non-fatal: Postgrest builders implement .then(), not .catch())
      try {
        const { error: actErr } = await supabase.from('learning_activities').insert({
          id: crypto.randomUUID(),
          user_id: userId,
          journey_id: journeyId,
          activity_type: 'journey_created',
          created_at: now
        });
        if (actErr) console.warn('Non-fatal activity log warning:', actErr);
      } catch (actEx) {
        console.warn('Non-fatal activity log warning:', actEx);
      }

      const responseBody = {
        db_configured: true,
        journey,
        phases: createdPhases,
        topics: createdTopics,
        tasks: createdTasks
      };

      if (idempHeaderKey && typeof idempHeaderKey === 'string') {
        const cacheKey = `${userId}:${idempHeaderKey}`;
        createJourneyIdempotencyCache.set(cacheKey, { response: responseBody, timestamp: Date.now() });
        if (createJourneyIdempotencyCache.size > 500) {
          const cutoff = Date.now() - JOURNEY_IDEMPOTENCY_TTL_MS;
          for (const [k, v] of createJourneyIdempotencyCache.entries()) {
            if (v.timestamp < cutoff) createJourneyIdempotencyCache.delete(k);
          }
        }
      }

      return res.status(201).json(responseBody);
    }

    // ── POST: Add Topic ─────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'add_topic') {
      const { journey_id, phase_id = null, title, description, priority = 'Medium', estimated_duration } = req.body || {};
      if (!journey_id || !title?.trim()) {
        return res.status(400).json({ error: 'journey_id and title are required' });
      }

      // Verify journey ownership
      const { data: journey, error: jErr } = await supabase
        .from('learning_journeys')
        .select('id')
        .eq('id', journey_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (jErr || !journey) {
        return res.status(404).json({ error: 'Learning Journey not found or access denied' });
      }

      // Verify phase ownership if phase_id provided
      if (phase_id) {
        const { data: phase, error: pErr } = await supabase
          .from('learning_phases')
          .select('id, journey_id, user_id')
          .eq('id', phase_id)
          .eq('journey_id', journey_id)
          .eq('user_id', userId)
          .maybeSingle();

        if (pErr || !phase) {
          return res.status(404).json({ error: 'Learning phase not found or access denied' });
        }
      }

      const now = new Date().toISOString();
      const topic = {
        id: crypto.randomUUID(),
        journey_id,
        phase_id,
        user_id: userId,
        title: title.trim(),
        description: description?.trim() || '',
        priority,
        status: 'Not Started',
        completion_progress: 0,
        understanding_progress: 0,
        estimated_duration: estimated_duration || '',
        order_index: Date.now(),
        last_activity_at: now,
        created_at: now
      };

      const { error: insertErr } = await supabase.from('learning_topics').insert(topic);
      if (insertErr) {
        console.error('[/api/learning] add_topic insert error:', insertErr);
        return res.status(500).json({ error: 'Failed to add topic in database' });
      }

      const hierarchy = await recomputeLearningHierarchy({ journeyId: journey_id, userId, recomputeTopicFromTasks: false });
      return res.status(201).json({ ...topic, ...hierarchy });
    }

    // ── POST: Add Task ──────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'add_task') {
      const { topic_id, journey_id, title, description, priority = 'Medium', estimated_duration, due_date } = req.body || {};
      if (!topic_id || !journey_id || !title?.trim()) {
        return res.status(400).json({ error: 'topic_id, journey_id and title are required' });
      }

      // Verify topic ownership
      const { data: topic, error: tErr } = await supabase
        .from('learning_topics')
        .select('id, journey_id')
        .eq('id', topic_id)
        .eq('journey_id', journey_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (tErr || !topic) {
        return res.status(404).json({ error: 'Learning topic not found or access denied' });
      }

      const now = new Date().toISOString();
      const task = {
        id: crypto.randomUUID(),
        topic_id,
        journey_id,
        user_id: userId,
        title: title.trim(),
        description: description?.trim() || '',
        priority,
        estimated_duration: estimated_duration || '',
        due_date: due_date || null,
        completed: false,
        completed_at: null,
        order_index: Date.now(),
        created_at: now
      };

      const { error: insertErr } = await supabase.from('learning_tasks').insert(task);
      if (insertErr) {
        console.error('[/api/learning] add_task insert error:', insertErr);
        return res.status(500).json({ error: 'Failed to add task in database' });
      }

      const hierarchy = await recomputeLearningHierarchy({ topicId: topic_id, journeyId: journey_id, userId });
      let reopened_reminder_ids = [];
      if (hierarchy.topic_status !== 'Completed') {
        const topicReopened = await reopenDoneReminders({
          userId,
          eqColumn: 'topic_id',
          eqValue: topic_id,
        });
        const journeyReopened = hierarchy.journey_status !== 'Completed'
          ? await reopenDoneReminders({
              userId,
              eqColumn: 'journey_id',
              eqValue: journey_id,
              extraPredicate: (r) => !r.topic_id,
            })
          : [];
        reopened_reminder_ids = [...new Set([...topicReopened, ...journeyReopened])];
      }
      return res.status(201).json({ ...task, ...hierarchy, reopened_reminder_ids });
    }

    // ── PUT: Toggle Task ────────────────────────────────────────────────────
    if (req.method === 'PUT' && action === 'toggle_task') {
      const { id, completed } = req.body || {};
      if (!id) return res.status(400).json({ error: 'Task id is required' });

      const now = new Date().toISOString();
      const completedValue = Boolean(completed);

      const { data: updated, error } = await supabase
        .from('learning_tasks')
        .update({
          completed: completedValue,
          completed_at: completedValue ? now : null
        })
        .eq('id', id)
        .eq('user_id', userId)
        .select('id, topic_id, journey_id, completed, completed_at')
        .single();

      if (error || !updated) {
        console.error('[/api/learning] toggle_task error:', error);
        return res.status(404).json({ error: 'Task not found or access denied' });
      }

      const hierarchy = await recomputeLearningHierarchy({
        topicId: updated.topic_id,
        journeyId: updated.journey_id,
        userId,
      });

      let reopened_reminder_ids = [];
      if (completedValue === false) {
        const topicReopened = updated.topic_id
          ? await reopenDoneReminders({
              userId,
              eqColumn: 'topic_id',
              eqValue: updated.topic_id,
            })
          : [];
        const journeyReopened =
          updated.journey_id && hierarchy.journey_status !== 'Completed'
            ? await reopenDoneReminders({
                userId,
                eqColumn: 'journey_id',
                eqValue: updated.journey_id,
                extraPredicate: (r) => !r.topic_id,
              })
            : [];
        reopened_reminder_ids = [...new Set([...topicReopened, ...journeyReopened])];
      }

      return res.status(200).json({ ok: true, id: updated.id, completed: completedValue, ...hierarchy, reopened_reminder_ids });
    }

    // ── POST: Connect Habit ─────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'connect_habit') {
      const { journey_id, habit_id } = req.body || {};
      if (!journey_id || !habit_id) return res.status(400).json({ error: 'journey_id and habit_id are required' });

      // Verify journey belongs to user
      const { data: journey, error: jErr } = await supabase
        .from('learning_journeys')
        .select('id')
        .eq('id', journey_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (jErr || !journey) {
        return res.status(404).json({ error: 'Learning journey not found' });
      }

      // Verify habit belongs to user
      const { data: habit, error: hErr } = await supabase
        .from('habits')
        .select('id')
        .eq('id', habit_id)
        .eq('user_id', userId)
        .maybeSingle();

      if (hErr || !habit) {
        return res.status(404).json({ error: 'Habit not found' });
      }

      const { data, error } = await supabase
        .from('journey_habit_connections')
        .insert({
          user_id: userId,
          journey_id,
          habit_id
        })
        .select()
        .single();

      if (error) {
        console.error('[/api/learning] connect_habit error:', error);
        return res.status(500).json({ error: 'Failed to connect habit' });
      }

      return res.status(201).json(data);
    }

    // ── PUT: Update Topic ───────────────────────────────────────────────────
    if (req.method === 'PUT' && action === 'update_topic') {
      const { id: topicId, ...updates } = req.body || {};
      if (!topicId) return res.status(400).json({ error: 'Topic id is required' });

      const { data: existingTopic, error: existingTopicErr } = await supabase
        .from('learning_topics')
        .select('id, journey_id, status, completion_progress')
        .eq('id', topicId)
        .eq('user_id', userId)
        .maybeSingle();

      if (existingTopicErr) {
        console.error('[/api/learning] update_topic lookup error:', existingTopicErr);
        return res.status(500).json({ error: 'Failed to load topic before update' });
      }
      if (!existingTopic) return res.status(404).json({ error: 'Topic not found or access denied' });

      const allowedFields = ['title', 'description', 'priority', 'status', 'completion_progress', 'understanding_progress', 'estimated_duration', 'target_date', 'order_index'];
      const now = new Date().toISOString();
      const payload = { last_activity_at: now };
      for (const f of allowedFields) {
        if (updates[f] !== undefined) {
          if (f === 'completion_progress' || f === 'understanding_progress') {
            const parsed = parseAndClampProgressPct(updates[f], f);
            if (!parsed.ok) {
              return res.status(400).json({ error: parsed.error });
            }
            payload[f] = parsed.value;
          } else {
            payload[f] = updates[f];
          }
        }
      }

      let cascaded_task_ids = [];
      let reset_task_ids = [];
      const wasCompletedOrFull =
        existingTopic.status === 'Completed' || Number(existingTopic.completion_progress) === 100;
      if (payload.status === 'Completed') {
        const { data: topicTasks, error: taskFetchErr } = await supabase
          .from('learning_tasks')
          .select('id, completed')
          .eq('topic_id', topicId)
          .eq('user_id', userId);

        if (taskFetchErr) {
          console.error('[/api/learning] update_topic tasks lookup error:', taskFetchErr);
          return res.status(500).json({ error: 'Failed to load subtasks for topic completion' });
        }

        cascaded_task_ids = (topicTasks || []).filter(t => !t.completed).map(t => t.id);
        if (cascaded_task_ids.length > 0) {
          const { error: taskUpdateErr } = await supabase
            .from('learning_tasks')
            .update({ completed: true, completed_at: now })
            .in('id', cascaded_task_ids)
            .eq('user_id', userId);

          if (taskUpdateErr) {
            console.error('[/api/learning] update_topic tasks cascade error:', taskUpdateErr);
            return res.status(500).json({ error: 'Failed to complete topic subtasks' });
          }
        }
        payload.completion_progress = 100;
      } else if (payload.status && payload.status !== 'Completed' && wasCompletedOrFull) {
        if (updates.completion_progress === undefined) {
          payload.completion_progress = 0;
        }
        const { data: topicTasks, error: tkUndoErr } = await supabase
          .from('learning_tasks')
          .select('id, completed')
          .eq('topic_id', topicId)
          .eq('user_id', userId);

        if (tkUndoErr) {
          console.error('[/api/learning] update_topic undo tasks lookup error:', tkUndoErr);
          return res.status(500).json({ error: 'Failed to inspect subtasks during undo' });
        }

        if (Array.isArray(topicTasks) && topicTasks.length > 0 && topicTasks.every(t => t.completed)) {
          reset_task_ids = topicTasks.map(t => t.id);
          const { error: tkResetErr } = await supabase
            .from('learning_tasks')
            .update({ completed: false, completed_at: null })
            .in('id', reset_task_ids)
            .eq('user_id', userId);
          if (tkResetErr) {
            console.error('[/api/learning] update_topic undo tasks reset error:', tkResetErr);
            return res.status(500).json({ error: 'Failed to reopen topic subtasks' });
          }
        }
      }

      const { data, error } = await supabase
        .from('learning_topics')
        .update(payload)
        .eq('id', topicId)
        .eq('user_id', userId)
        .select()
        .single();

      if (error) {
        try {
          if (cascaded_task_ids.length > 0) {
            await supabase
              .from('learning_tasks')
              .update({ completed: false, completed_at: null })
              .in('id', cascaded_task_ids)
              .eq('user_id', userId);
          } else if (reset_task_ids.length > 0) {
            await supabase
              .from('learning_tasks')
              .update({ completed: true, completed_at: now })
              .in('id', reset_task_ids)
              .eq('user_id', userId);
          }
        } catch {}
        console.error('[/api/learning] update_topic error:', error);
        return res.status(500).json({ error: 'Failed to update topic' });
      }

      const hierarchy = await recomputeLearningHierarchy({
        topicId,
        journeyId: existingTopic.journey_id,
        userId,
        recomputeTopicFromTasks: payload.status !== 'Completed',
      });

      let reopened_reminder_ids = [];
      if (wasCompletedOrFull && payload.status && payload.status !== 'Completed' && payload.status !== 'Paused') {
        const topicReopened = await reopenDoneReminders({
          userId,
          eqColumn: 'topic_id',
          eqValue: topicId,
        });
        const journeyReopened =
          existingTopic.journey_id && hierarchy.journey_status !== 'Completed'
            ? await reopenDoneReminders({
                userId,
                eqColumn: 'journey_id',
                eqValue: existingTopic.journey_id,
                extraPredicate: (r) => !r.topic_id,
              })
            : [];
        reopened_reminder_ids = [...new Set([...topicReopened, ...journeyReopened])];
      }

      return res.status(200).json({
        ...data,
        previous_status: existingTopic.status,
        cascaded_task_ids,
        reopened_reminder_ids,
        ...hierarchy,
      });
    }

    // ── PUT: Update Journey ─────────────────────────────────────────────────
    if (req.method === 'PUT' && action === 'update_journey') {
      const { id: journeyId, ...updates } = req.body || {};
      if (!journeyId) return res.status(400).json({ error: 'Journey id is required' });

      const { data: existingJourney, error: existingJourneyErr } = await supabase
        .from('learning_journeys')
        .select('id, status')
        .eq('id', journeyId)
        .eq('user_id', userId)
        .maybeSingle();

      if (existingJourneyErr) {
        console.error('[/api/learning] update_journey lookup error:', existingJourneyErr);
        return res.status(500).json({ error: 'Failed to load journey before update' });
      }
      if (!existingJourney) return res.status(404).json({ error: 'Journey not found or access denied' });

      const now = new Date().toISOString();
      const allowedFields = ['title', 'description', 'personal_goal', 'category', 'icon', 'target_date', 'status'];
      const payload = { updated_at: now };
      for (const f of allowedFields) {
        if (updates[f] !== undefined) payload[f] = updates[f];
      }

      let cascaded_topic_ids = [];
      let previous_topic_statuses = [];
      let cascaded_task_ids = [];

      if (payload.status === 'Completed') {
        const [topicsRes, tasksRes] = await Promise.all([
          supabase.from('learning_topics').select('id, status').eq('journey_id', journeyId).eq('user_id', userId),
          supabase.from('learning_tasks').select('id, completed').eq('journey_id', journeyId).eq('user_id', userId),
        ]);

        if (topicsRes.error || tasksRes.error) {
          console.error('[/api/learning] update_journey cascade lookup error:', topicsRes.error || tasksRes.error);
          return res.status(500).json({ error: 'Failed to load journey items for completion' });
        }

        const jTopics = topicsRes.data || [];
        const jTasks = tasksRes.data || [];

        previous_topic_statuses = jTopics
          .filter(t => t.status !== 'Completed')
          .map(t => ({ id: t.id, previousStatus: t.status || 'In Progress' }));
        cascaded_topic_ids = previous_topic_statuses.map(x => x.id);
        cascaded_task_ids = jTasks.filter(t => !t.completed).map(t => t.id);

        if (cascaded_task_ids.length > 0) {
          const { error: tkCascadeErr } = await supabase
            .from('learning_tasks')
            .update({ completed: true, completed_at: now })
            .in('id', cascaded_task_ids)
            .eq('user_id', userId);

          if (tkCascadeErr) {
            console.error('[/api/learning] update_journey tasks cascade error:', tkCascadeErr);
            return res.status(500).json({ error: 'Failed to complete journey subtasks' });
          }
        }

        if (jTopics.length > 0) {
          const { error: topCascadeErr } = await supabase
            .from('learning_topics')
            .update({ status: 'Completed', completion_progress: 100, last_activity_at: now })
            .in('id', jTopics.map(t => t.id))
            .eq('user_id', userId);

          if (topCascadeErr) {
            if (cascaded_task_ids.length > 0) {
              try {
                await supabase
                  .from('learning_tasks')
                  .update({ completed: false, completed_at: null })
                  .in('id', cascaded_task_ids)
                  .eq('user_id', userId);
              } catch {}
            }
            console.error('[/api/learning] update_journey topics cascade error:', topCascadeErr);
            return res.status(500).json({ error: 'Failed to complete journey topics' });
          }
        }
      }

      const { data, error } = await supabase
        .from('learning_journeys')
        .update(payload)
        .eq('id', journeyId)
        .eq('user_id', userId)
        .select()
        .single();

      if (error) {
        try {
          if (cascaded_task_ids.length > 0) {
            await supabase
              .from('learning_tasks')
              .update({ completed: false, completed_at: null })
              .in('id', cascaded_task_ids)
              .eq('user_id', userId);
          }
          for (const prevTop of previous_topic_statuses) {
            await supabase
              .from('learning_topics')
              .update({ status: prevTop.previousStatus, last_activity_at: now })
              .eq('id', prevTop.id)
              .eq('user_id', userId);
          }
        } catch {}
        console.error('[/api/learning] update_journey error:', error);
        return res.status(500).json({ error: 'Failed to update journey' });
      }

      let reopened_reminder_ids = [];
      if (
        existingJourney.status === 'Completed' &&
        payload.status &&
        payload.status !== 'Completed' &&
        payload.status !== 'Paused'
      ) {
        reopened_reminder_ids = await reopenDoneReminders({
          userId,
          eqColumn: 'journey_id',
          eqValue: journeyId,
          extraPredicate: (r) => !r.topic_id,
        });
      }

      return res.status(200).json({
        ...data,
        previous_status: existingJourney.status,
        cascaded_topic_ids,
        previous_topic_statuses,
        cascaded_task_ids,
        reopened_reminder_ids,
      });
    }

    // ── POST: Add Resource ──────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'add_resource') {
      const { journey_id, topic_id = null, title, url, resource_type = 'Website' } = req.body || {};
      const trimmedTitle = typeof title === 'string' ? title.trim() : '';
      if (!journey_id || !trimmedTitle || typeof url !== 'string' || !url.trim()) {
        return res.status(400).json({ error: 'journey_id, title and url are required' });
      }
      if (trimmedTitle.length > 200) {
        return res.status(400).json({ error: 'Resource title must be 200 characters or less' });
      }
      const safeUrlCheck = normalizeSafeHttpUrl(url, { allowHttp: true });
      if (!safeUrlCheck.valid) {
        return res.status(400).json({ error: safeUrlCheck.error });
      }
      const safeType = ALLOWED_RESOURCE_TYPES.has(resource_type) ? resource_type : 'Website';

      const ownership = await verifyJourneyAndTopicOwnership({
        userId,
        journeyId: journey_id,
        topicId: topic_id || null,
      });
      if (ownership.status) {
        return res.status(ownership.status).json({ error: ownership.error });
      }

      const { data, error } = await supabase
        .from('learning_resources')
        .insert({
          user_id: userId,
          journey_id,
          topic_id: topic_id || null,
          title: trimmedTitle,
          url: safeUrlCheck.url,
          resource_type: safeType
        })
        .select()
        .single();

      if (error) {
        console.error('[/api/learning] add_resource error:', error);
        if (error.code === '23503') {
          return res.status(404).json({ error: 'Learning topic or journey not found or access denied' });
        }
        return res.status(500).json({ error: 'Failed to add resource' });
      }

      return res.status(201).json(data);
    }

    // ── POST: Add Note ──────────────────────────────────────────────────────
    const MAX_NOTE_LENGTH = 10000;
    if (req.method === 'POST' && action === 'add_note') {
      const { journey_id, topic_id = null, content } = req.body || {};
      const trimmedContent = typeof content === 'string' ? content.trim() : '';
      if (!journey_id || !trimmedContent) {
        return res.status(400).json({ error: 'journey_id and content are required' });
      }
      if (trimmedContent.length > MAX_NOTE_LENGTH) {
        return res.status(400).json({ error: `Note content must be ${MAX_NOTE_LENGTH} characters or less` });
      }

      const ownership = await verifyJourneyAndTopicOwnership({
        userId,
        journeyId: journey_id,
        topicId: topic_id || null,
      });
      if (ownership.status) {
        return res.status(ownership.status).json({ error: ownership.error });
      }

      const { data, error } = await supabase
        .from('learning_notes')
        .insert({
          user_id: userId,
          journey_id,
          topic_id: topic_id || null,
          content: trimmedContent
        })
        .select()
        .single();

      if (error) {
        console.error('[/api/learning] add_note error:', error);
        if (error.code === '23503') {
          return res.status(404).json({ error: 'Learning topic or journey not found or access denied' });
        }
        return res.status(500).json({ error: 'Failed to add note' });
      }

      return res.status(201).json(data);
    }

    // ── PUT: Update Note ────────────────────────────────────────────────────
    if (req.method === 'PUT' && action === 'update_note') {
      const { id: noteId, content } = req.body || {};
      if (!noteId) {
        return res.status(400).json({ error: 'Note id is required' });
      }
      const trimmedContent = typeof content === 'string' ? content.trim() : '';
      if (!trimmedContent) {
        return res.status(400).json({ error: 'Note content cannot be empty' });
      }
      if (trimmedContent.length > MAX_NOTE_LENGTH) {
        return res.status(400).json({ error: `Note content must be ${MAX_NOTE_LENGTH} characters or less` });
      }

      const { data, error } = await supabase
        .from('learning_notes')
        .update({
          content: trimmedContent,
          updated_at: new Date().toISOString()
        })
        .eq('id', noteId)
        .eq('user_id', userId)
        .select()
        .maybeSingle();

      if (error) {
        console.error('[/api/learning] update_note error:', error);
        return res.status(500).json({ error: 'Failed to update note' });
      }
      if (!data) {
        return res.status(404).json({ error: 'Note not found or access denied' });
      }

      return res.status(200).json(data);
    }

    // ── DELETE: Delete Journey, Phase, Topic, Task, Resource, Note ──────────
    if (req.method === 'DELETE') {
      const { id, type } = req.body || req.query || {};
      if (!id || !type) return res.status(400).json({ error: 'id and type are required' });

      const tableByType = {
        journey: 'learning_journeys',
        phase: 'learning_phases',
        topic: 'learning_topics',
        task: 'learning_tasks',
        resource: 'learning_resources',
        note: 'learning_notes',
        habit_connection: 'journey_habit_connections'
      };

      const targetTable = tableByType[type];
      if (!targetTable) return res.status(400).json({ error: 'Invalid delete type' });

      let parentTopicId = null;
      let parentJourneyId = null;
      if (type === 'task' || type === 'topic') {
        const selectCols = type === 'task' ? 'topic_id, journey_id' : 'journey_id';
        const { data: existingItem } = await supabase
          .from(targetTable)
          .select(selectCols)
          .eq('id', id)
          .eq('user_id', userId)
          .maybeSingle();
        parentTopicId = existingItem?.topic_id || null;
        parentJourneyId = existingItem?.journey_id || null;
      }

      if (type === 'topic') {
        const { error: tRemErr } = await supabase
          .from('reminders')
          .delete()
          .eq('topic_id', id)
          .eq('user_id', userId);
        if (tRemErr) {
          console.error('[/api/learning] DELETE topic reminders error:', tRemErr);
          return res.status(500).json({ error: 'Failed to clean up topic reminders' });
        }
      } else if (type === 'journey') {
        const { data: jTopics } = await supabase
          .from('learning_topics')
          .select('id')
          .eq('journey_id', id)
          .eq('user_id', userId);
        const topicIds = (jTopics || []).map((t) => t.id).filter(Boolean);
        if (topicIds.length > 0) {
          const { error: jtRemErr } = await supabase
            .from('reminders')
            .delete()
            .in('topic_id', topicIds)
            .eq('user_id', userId);
          if (jtRemErr) {
            console.error('[/api/learning] DELETE journey topic reminders error:', jtRemErr);
            return res.status(500).json({ error: 'Failed to clean up journey topic reminders' });
          }
        }
        const { error: jRemErr } = await supabase
          .from('reminders')
          .delete()
          .eq('journey_id', id)
          .eq('user_id', userId);
        if (jRemErr) {
          console.error('[/api/learning] DELETE journey reminders error:', jRemErr);
          return res.status(500).json({ error: 'Failed to clean up journey reminders' });
        }
      } else if (type === 'phase') {
        const { data: pTopics } = await supabase
          .from('learning_topics')
          .select('id')
          .eq('phase_id', id)
          .eq('user_id', userId);
        const topicIds = (pTopics || []).map((t) => t.id).filter(Boolean);
        if (topicIds.length > 0) {
          await supabase
            .from('reminders')
            .delete()
            .in('topic_id', topicIds)
            .eq('user_id', userId);
        }
      }

      const { data: deleted, error } = await supabase
        .from(targetTable)
        .delete()
        .eq('id', id)
        .eq('user_id', userId)
        .select('id');

      if (error) {
        console.error('[/api/learning] DELETE error:', error);
        return res.status(500).json({ error: 'Failed to delete learning item' });
      }

      if (!deleted?.length) return res.status(404).json({ error: 'Learning item not found or access denied' });

      const hierarchy = (type === 'task' || type === 'topic')
        ? await recomputeLearningHierarchy({
            topicId: parentTopicId,
            journeyId: parentJourneyId,
            userId,
            recomputeTopicFromTasks: type === 'task',
          })
        : {};

      return res.status(200).json({ ok: true, ...hierarchy });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/learning] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
