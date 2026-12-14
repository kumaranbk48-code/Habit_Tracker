import supabase from './db-client.js';
import { verifyUserToken } from './auth-helper.js';
import { applyCors } from './cors.js';
import { invalidateDashboardCache } from './dashboard-cache.js';
import { getUserTimeZone, getDateInTimeZone } from './date-utils.js';
import { fetchAllSupabaseRows } from './paginate-query.js';
import {
  calculateCappedPercent,
  computeDayHabitStats,
  computeSeasonDayState,
} from '../../src/lib/habitEligibility.js';

function isMissingSeasonEndColumnError(error) {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  if (code !== 'PGRST204' && code !== '42703') return false;
  const text = [error.message, error.details, error.hint]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  return /\bended_at\b/.test(text) || /\bactual_end_date\b/.test(text);
}

/** Resolve stable review cutoff & metadata while distinguishing planned duration from actual end. */
export function resolveSeasonReviewWindow(season, today, timeZone = 'UTC') {
  const startDate = season?.start_date;
  const plannedEnd = season?.end_date;

  let actualEndDate = null;
  let endDateSource = today > plannedEnd ? 'planned_end' : 'in_progress';
  let isActualEndUnknown = false;

  if (season?.status === 'ended') {
    if (typeof season.actual_end_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(season.actual_end_date)) {
      actualEndDate = season.actual_end_date;
      endDateSource = 'actual_end_date';
    } else if (season.ended_at) {
      const parsedEnd = new Date(season.ended_at);
      if (!Number.isNaN(parsedEnd.getTime())) {
        actualEndDate = getDateInTimeZone(parsedEnd, timeZone);
        endDateSource = 'ended_at';
      }
    }
    if (!actualEndDate) {
      // Legacy ended record with no recorded actual_end_date/ended_at: never fabricate from updated_at, today, or planned end
      isActualEndUnknown = true;
      endDateSource = 'unknown_legacy_end';
    }
  }

  const endedBeforeStart = Boolean(!isActualEndUnknown && season?.status === 'ended' && actualEndDate && startDate && actualEndDate < startDate);
  let effectiveEndDate = isActualEndUnknown
    ? null
    : (today < plannedEnd ? today : plannedEnd);
  if (!isActualEndUnknown && actualEndDate && actualEndDate < effectiveEndDate) {
    effectiveEndDate = actualEndDate;
  }

  const isEarlyEnded = Boolean(!isActualEndUnknown && season?.status === 'ended' && actualEndDate && plannedEnd && actualEndDate < plannedEnd);
  return {
    actualEndDate,
    effectiveEndDate,
    endedBeforeStart,
    isEarlyEnded,
    isActualEndUnknown,
    endDateSource,
  };
}

function parseUTCDate(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1));
}

function formatUTCYMD(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export default async function handler(req, res) {
  if (applyCors(req, res)) return;

  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Unauthorized — no token provided' });

  const { user, error: userErr } = await verifyUserToken(token);
  if (userErr || !user) return res.status(401).json({ error: 'Invalid or expired token — please sign in again' });
  const user_id = user.id;

  try {
    const timeZone = getUserTimeZone(req, user);
    const today = getDateInTimeZone(new Date(), timeZone);

    // ── Helper: Fetch seasons from Supabase ───────────────────────────────────
    async function fetchRawSeasons() {
      const { data, error } = await supabase
        .from('seasons')
        .select('*')
        .eq('user_id', user_id)
        .order('created_at', { ascending: false });

      if (error) {
        console.error('[/api/seasons] Supabase seasons query error:', error.message);
        return { seasons: [], error };
      }

      const seasons = data || [];
      seasons.sort((a, b) => new Date(b.created_at || b.start_date) - new Date(a.created_at || a.start_date));
      return { seasons, error: null };
    }

    async function applySeasonHabitSelection(seasonId, activeIds) {
      let { data: allUserHabits, error: habitsErr } = await supabase
        .from('habits')
        .select('id, status, season_id, archived_at')
        .eq('user_id', user_id);
      if (habitsErr && (habitsErr.code === 'PGRST204' || habitsErr.code === '42703' || String(habitsErr.message || '').includes('archived_at'))) {
        const fallback = await supabase
          .from('habits')
          .select('id, status, season_id')
          .eq('user_id', user_id);
        allUserHabits = fallback.data;
        habitsErr = fallback.error;
      }
      if (habitsErr) throw habitsErr;

      const unarchived = (allUserHabits || []).filter(h => !h.archived_at);
      const snapshot = unarchived.map((h) => ({ id: h.id, status: h.status || 'active', season_id: h.season_id ?? null }));
      const unarchivedSet = new Set(unarchived.map(h => h.id));
      const eligibleActiveIds = activeIds.filter(id => unarchivedSet.has(id));
      const activeSet = new Set(eligibleActiveIds);
      if (eligibleActiveIds.length > 0) {
        const { error: activateErr } = await supabase
          .from('habits')
          .update({ status: 'active', season_id: seasonId })
          .eq('user_id', user_id)
          .in('id', eligibleActiveIds);
        if (activateErr) throw activateErr;
      }

      // Only pause non-archived habits that were active or already owned by this season so
      // habits paused manually by the user remain untouched.
      const toPauseIds = unarchived
        .filter(h => !activeSet.has(h.id) && (h.status !== 'paused' || h.season_id === seasonId))
        .map(h => h.id);

      if (toPauseIds.length > 0) {
        const { error: pauseErr } = await supabase
          .from('habits')
          .update({ status: 'paused', season_id: seasonId })
          .eq('user_id', user_id)
          .in('id', toPauseIds);
        if (pauseErr) {
          for (const prev of snapshot) {
            if (eligibleActiveIds.includes(prev.id)) {
              try {
                await supabase
                  .from('habits')
                  .update({ status: prev.status, season_id: prev.season_id })
                  .eq('user_id', user_id)
                  .eq('id', prev.id);
              } catch {}
            }
          }
          throw pauseErr;
        }
      }

      return snapshot;
    }

    async function restoreHabitStatuses(snapshot = []) {
      for (const prev of snapshot || []) {
        try {
          await supabase
            .from('habits')
            .update({ status: prev.status, season_id: prev.season_id })
            .eq('user_id', user_id)
            .eq('id', prev.id);
        } catch {}
      }
    }

    async function resumeSeasonHabits(seasonId) {
      const q = supabase
        .from('habits')
        .update({ status: 'active', season_id: null })
        .eq('user_id', user_id)
        .eq('season_id', seasonId);
      const res = typeof q.is === 'function' ? await q.is('archived_at', null) : await q;
      if (res?.error && (res.error.code === 'PGRST204' || res.error.code === '42703' || String(res.error.message || '').includes('archived_at'))) {
        const fb = await supabase
          .from('habits')
          .update({ status: 'active', season_id: null })
          .eq('user_id', user_id)
          .eq('season_id', seasonId);
        if (fb?.error) throw fb.error;
        return;
      }
      if (res?.error) throw res.error;
    }

    // ── GET: List seasons, get active season, or get season review ─────────────
    if (req.method === 'GET') {
      const { action, id } = req.query || {};

      // 1. Season Review Handler
      if (action === 'review' && id) {
        const { data: season, error: sErr } = await supabase
          .from('seasons')
          .select('*')
          .eq('id', id)
          .eq('user_id', user_id)
          .maybeSingle();

        if (sErr || !season) {
          return res.status(404).json({ error: 'Season not found' });
        }

        // Fetch habits attached to this season
        let seasonHabits = [];
        try {
          const shRes = await supabase
            .from('season_habits')
            .select('habit_id, habits(*)')
            .eq('season_id', season.id)
            .eq('user_id', user_id);
          seasonHabits = (shRes.data || [])
            .map(r => r.habits)
            .filter(h => h && (!h.user_id || h.user_id === user_id));
        } catch {}

        if (seasonHabits.length === 0) {
          try {
            const activeIds = season.active_habit_ids || season.activeHabitIds || [];
            if (activeIds.length > 0) {
              const hRes = await supabase
                .from('habits')
                .select('*')
                .eq('user_id', user_id);
              const allHabits = hRes.data || [];
              seasonHabits = allHabits.filter(h => activeIds.includes(h.id));
            }
          } catch {}
        }

        const habitIds = seasonHabits.map(h => h.id);
        const startDate = season.start_date;
        const seasonState = computeSeasonDayState(season, today);
        const reviewWindow = resolveSeasonReviewWindow(season, today, timeZone);
        const totalDurationDays = seasonState.totalDays;

        if (reviewWindow.isActualEndUnknown) {
          const unknownHabitStats = seasonHabits.map(h => ({
            id: h.id,
            habit_name: h.habit_name,
            category: h.category,
            color: h.color,
            tracking_type: h.tracking_type,
            target_quantity: h.target_quantity,
            unit: h.unit,
            completions: null,
            expectedDays: null,
            rate: null,
            stuck: false,
          }));
          return res.status(200).json({
            season,
            hasStarted: seasonState.hasStarted,
            daysUntilStart: seasonState.daysUntilStart,
            dayLabel: 'Actual end unknown',
            totalDurationDays,
            daysElapsed: null,
            daysCompleted: null,
            bestStreak: null,
            overallRate: null,
            stuckCount: null,
            habitStats: unknownHabitStats,
            encouragingMessage: 'This season ended before tracking recorded an exact actual end date, so final elapsed-day metrics and rates are hidden rather than estimated.',
            actualEndDate: null,
            effectiveEndDate: null,
            isEarlyEnded: false,
            isActualEndUnknown: true,
            endDateSource: reviewWindow.endDateSource,
          });
        }

        const effectiveEnd = reviewWindow.effectiveEndDate;
        const hasStarted = reviewWindow.endedBeforeStart
          ? false
          : seasonState.hasStarted;
        const daysUntilStart = reviewWindow.endedBeforeStart ? 0 : seasonState.daysUntilStart;
        const dayLabel = reviewWindow.endedBeforeStart ? 'Ended before start' : seasonState.dayLabel;

        const startD = parseUTCDate(startDate);
        const endD = parseUTCDate(effectiveEnd);
        const daysElapsed = hasStarted && effectiveEnd >= startDate
          ? Math.max(1, Math.round((endD - startD) / 86400000) + 1)
          : 0;

        let trackingLogs = [];
        if (hasStarted && daysElapsed > 0 && habitIds.length > 0) {
          try {
            const { data: tData } = await fetchAllSupabaseRows(() =>
              supabase
                .from('habit_tracking')
                .select('*')
                .eq('user_id', user_id)
                .in('habit_id', habitIds)
                .gte('completion_date', startDate)
                .lte('completion_date', effectiveEnd)
                .eq('status', true)
                .order('completion_date', { ascending: true })
                .order('id', { ascending: true })
            );
            trackingLogs = tData || [];
          } catch {}
        }

        const rowsByDate = new Map();
        for (const row of trackingLogs) {
          const d = row?.completion_date;
          if (!d) continue;
          if (!rowsByDate.has(d)) rowsByDate.set(d, []);
          rowsByDate.get(d).push(row);
        }

        const completedDates = new Set();
        const completionsByHabit = new Map(seasonHabits.map((h) => [h.id, 0]));
        const expectedByHabit = new Map(seasonHabits.map((h) => [h.id, 0]));

        let bestStreak = 0;
        let currentStreak = 0;
        if (hasStarted && daysElapsed > 0) {
          for (let ts = startD.getTime(); ts <= endD.getTime(); ts += 86400000) {
            const dateStr = formatUTCYMD(new Date(ts));
            const dayStats = computeDayHabitStats(seasonHabits, rowsByDate.get(dateStr) || [], dateStr, {
              timeZone,
              todayYMD: today,
              // Ended seasons evaluate their locked season_habits cohort even if a later season paused a habit
              includePaused: season.status === 'ended',
            });
            for (const eh of dayStats.eligibleHabits) {
              expectedByHabit.set(eh.id, (expectedByHabit.get(eh.id) || 0) + 1);
              if (dayStats.completedHabitIds.has(eh.id)) {
                completionsByHabit.set(eh.id, (completionsByHabit.get(eh.id) || 0) + 1);
              }
            }
            if (dayStats.completed > 0) {
              completedDates.add(dateStr);
              currentStreak++;
              if (currentStreak > bestStreak) bestStreak = currentStreak;
            } else {
              currentStreak = 0;
            }
          }
        }
        const daysCompleted = completedDates.size;

        const habitStats = seasonHabits.map(h => {
          const completions = completionsByHabit.get(h.id) || 0;
          const expectedDays = expectedByHabit.get(h.id) || 0;
          const rate = calculateCappedPercent(completions, expectedDays);
          const stuck = expectedDays > 0 && rate >= 70;
          return {
            id: h.id,
            habit_name: h.habit_name,
            category: h.category,
            color: h.color,
            tracking_type: h.tracking_type,
            target_quantity: h.target_quantity,
            unit: h.unit,
            completions,
            expectedDays,
            rate,
            stuck,
          };
        });

        const stuckCount = habitStats.filter(h => h.stuck).length;
        const totalPossibleCompletions = habitStats.reduce((sum, s) => sum + s.expectedDays, 0);
        const totalValidCompletions = habitStats.reduce((sum, s) => sum + (s.expectedDays > 0 ? s.completions : 0), 0);
        const overallRate = calculateCappedPercent(totalValidCompletions, totalPossibleCompletions);

        let encouragingMessage = "Great job investing in your focus term! Every day counted toward building momentum.";
        if (reviewWindow.endedBeforeStart) {
          encouragingMessage = 'This season was ended before its planned start date.';
        } else if (!hasStarted) {
          encouragingMessage = dayLabel;
        } else if (overallRate >= 80) {
          encouragingMessage = "Phenomenal dedication this season! You locked down your routines and proved what focused effort achieves.";
        } else if (overallRate >= 60) {
          encouragingMessage = "Strong progress this season! You showed up consistently when it counted most.";
        } else if (daysCompleted > 0) {
          encouragingMessage = "Every step counts. You built valuable repetitions this season — carry that forward into your next chapter!";
        }

        return res.status(200).json({
          season,
          hasStarted,
          daysUntilStart,
          dayLabel,
          totalDurationDays,
          daysElapsed,
          daysCompleted,
          bestStreak,
          overallRate,
          stuckCount,
          habitStats,
          encouragingMessage,
          actualEndDate: reviewWindow.actualEndDate,
          effectiveEndDate: effectiveEnd,
          isEarlyEnded: reviewWindow.isEarlyEnded,
          isActualEndUnknown: false,
          endDateSource: reviewWindow.endDateSource,
        });
      }

      // 2. Normal List / Active Season Query
      const { seasons: seasonsData, error: fetchErr } = await fetchRawSeasons();
      if (fetchErr) {
        return res.status(500).json({ error: 'Failed to fetch seasons' });
      }

      // Check for seasons whose end_date has naturally expired: auto-mark as 'ended' with actual_end_date = end_date
      for (const s of seasonsData) {
        if (s.status === 'active' && today > s.end_date) {
          s.status = 'ended';
          s.actual_end_date = s.actual_end_date || s.end_date;
          try {
            const expRes = await supabase
              .from('seasons')
              .update({
                status: 'ended',
                actual_end_date: s.end_date,
                updated_at: new Date().toISOString(),
              })
              .eq('id', s.id)
              .eq('user_id', user_id);
            if (expRes?.error && isMissingSeasonEndColumnError(expRes.error)) {
              await supabase
                .from('seasons')
                .update({ status: 'ended', updated_at: new Date().toISOString() })
                .eq('id', s.id)
                .eq('user_id', user_id);
            }
          } catch {}
          await resumeSeasonHabits(s.id);
        }
      }

      // Enrich each season with day calculations
      const enrichedSeasons = seasonsData.map(s => {
        const dayState = computeSeasonDayState(s, today);
        return {
          ...s,
          ...dayState,
          activeHabitIds: s.active_habit_ids || s.activeHabitIds || [],
        };
      });

      // Strict segregation:
      // Active seasons = status === 'active' and not ended by date
      // Past seasons = status === 'ended' or ended by date
      const activeSeasons = enrichedSeasons.filter(s => s.status === 'active');
      const pastSeasons = enrichedSeasons.filter(s => s.status === 'ended');
      let activeSeason = activeSeasons[0] || null;

      // Ensure activeSeason has activeHabitIds populated
      if (activeSeason && (!activeSeason.activeHabitIds || activeSeason.activeHabitIds.length === 0)) {
        try {
          const { data: shData } = await supabase
            .from('season_habits')
            .select('habit_id')
            .eq('season_id', activeSeason.id)
            .eq('user_id', user_id);
          const habitIds = (shData || []).map(r => r.habit_id);
          if (habitIds.length > 0) {
            activeSeason.activeHabitIds = habitIds;
          }
        } catch {}
      }

      return res.status(200).json({
        activeSeason,
        activeSeasons,
        pastSeasons,
        seasons: enrichedSeasons,
      });
    }

    // ── POST: Create a new Season ─────────────────────────────────────────────
    if (req.method === 'POST') {
      const { name, description, start_date, end_date, active_habit_ids = [] } = req.body || {};

      if (!name?.trim()) {
        return res.status(400).json({ error: 'Season name is required' });
      }
      if (!start_date || !end_date) {
        return res.status(400).json({ error: 'Start date and end date are required' });
      }
      if (start_date > end_date) {
        return res.status(400).json({ error: 'Start date cannot be after end date' });
      }

      const rawActiveIds = Array.isArray(active_habit_ids)
        ? [...new Set(active_habit_ids.filter(hId => typeof hId === 'string' && hId.trim().length > 0))]
        : [];
      let activeIds = [];
      if (rawActiveIds.length > 0) {
        let { data: ownedHabits, error: ownedErr } = await supabase
          .from('habits')
          .select('id, archived_at')
          .eq('user_id', user_id)
          .in('id', rawActiveIds);
        if (ownedErr && (ownedErr.code === 'PGRST204' || ownedErr.code === '42703' || String(ownedErr.message || '').includes('archived_at'))) {
          const fallback = await supabase
            .from('habits')
            .select('id')
            .eq('user_id', user_id)
            .in('id', rawActiveIds);
          ownedHabits = fallback.data;
          ownedErr = fallback.error;
        }
        if (ownedErr) {
          console.error('[/api/seasons] Failed to verify habit ownership:', ownedErr.message);
          return res.status(500).json({ error: 'Failed to verify habit ownership' });
        }
        const ownedSet = new Set((ownedHabits || []).filter(h => !h.archived_at).map(h => h.id));
        activeIds = rawActiveIds.filter(hId => ownedSet.has(hId));
      }

      const { data: createdSeason, error: insertError } = await supabase
        .from('seasons')
        .insert({
          user_id,
          name: name.trim(),
          description: description?.trim() || null,
          start_date,
          end_date,
          status: 'active',
        })
        .select()
        .single();

      if (insertError || !createdSeason) {
        console.error('[/api/seasons] Supabase insert error:', insertError?.message);
        return res.status(500).json({ error: 'Failed to create season' });
      }

      let habitSnapshot = [];
      try {
        if (activeIds.length > 0) {
          const seasonHabitsRows = activeIds.map(hId => ({
            user_id,
            season_id: createdSeason.id,
            habit_id: hId,
          }));
          const { error: shErr } = await supabase.from('season_habits').insert(seasonHabitsRows);
          if (shErr) throw shErr;
          habitSnapshot = await applySeasonHabitSelection(createdSeason.id, activeIds);
        }
      } catch (launchErr) {
        await restoreHabitStatuses(habitSnapshot);
        try { await supabase.from('seasons').delete().eq('id', createdSeason.id).eq('user_id', user_id); } catch {}
        console.error('[/api/seasons] Season launch rollback after partial write failure:', launchErr?.message || launchErr);
        return res.status(500).json({ error: 'Failed to launch season with selected habits' });
      }

      invalidateDashboardCache(user_id);
      return res.status(201).json({
        season: createdSeason,
        activeHabitIds: activeIds,
      });
    }

    // ── PUT: Update Season, End Season, or Toggle Habit Status ────────────────
    if (req.method === 'PUT') {
      const { action, id, name, description, start_date, end_date, active_habit_ids, habit_id, status } = req.body || {};

      // Action 1: Toggle single habit status (active <-> paused)
      if (action === 'toggle_habit' && habit_id) {
        let { data: existingHabit, error: lookupErr } = await supabase
          .from('habits')
          .select('id, status, archived_at')
          .eq('id', habit_id)
          .eq('user_id', user_id)
          .maybeSingle();
        if (lookupErr && (lookupErr.code === 'PGRST204' || lookupErr.code === '42703' || String(lookupErr.message || '').includes('archived_at'))) {
          const fallback = await supabase
            .from('habits')
            .select('id, status')
            .eq('id', habit_id)
            .eq('user_id', user_id)
            .maybeSingle();
          existingHabit = fallback.data;
          lookupErr = fallback.error;
        }
        if (lookupErr) {
          return res.status(500).json({ error: 'Failed to inspect habit status' });
        }
        if (!existingHabit) {
          return res.status(404).json({ error: 'Habit not found or access denied' });
        }
        if (existingHabit.archived_at) {
          return res.status(400).json({ error: 'Deleted habit cannot be paused or resumed.' });
        }
        const newStatus = status === 'active' ? 'active' : 'paused';
        await supabase
          .from('habits')
          .update({ status: newStatus })
          .eq('id', habit_id)
          .eq('user_id', user_id);
        invalidateDashboardCache(user_id);
        return res.status(200).json({ ok: true, habit_id, status: newStatus });
      }

      // Action 2: End Season (Move from Current/Active to Past/Ended)
      if (action === 'end_season' && id) {
        const nowIso = new Date().toISOString();
        const { data: existingSeason, error: existingErr } = await supabase
          .from('seasons')
          .select('*')
          .eq('id', id)
          .eq('user_id', user_id)
          .maybeSingle();

        if (existingErr) {
          console.error('[/api/seasons] End season lookup error:', existingErr.message);
          return res.status(500).json({ error: 'Failed to end season' });
        }
        if (!existingSeason) {
          return res.status(404).json({ error: 'Season not found' });
        }

        // Repeating manual end on an already-ended season must NEVER invent an end date
        // for a legacy row without one, nor overwrite an existing recorded cutoff.
        if (existingSeason.status === 'ended') {
          return res.status(200).json({ season: existingSeason });
        }

        const { data: supabaseSeason, error: endErr } = await supabase
          .from('seasons')
          .update({
            status: 'ended',
            ended_at: nowIso,
            actual_end_date: today,
            updated_at: nowIso,
          })
          .eq('id', id)
          .eq('user_id', user_id)
          .select()
          .single();

        if (endErr && isMissingSeasonEndColumnError(endErr)) {
          return res.status(503).json({
            error: 'Season actual end columns (ended_at, actual_end_date) are missing. Run supabase/seasons_ended_at.sql before ending seasons manually.',
          });
        }

        if (endErr || !supabaseSeason) {
          console.error('[/api/seasons] End season error:', endErr?.message);
          return res.status(500).json({ error: 'Failed to end season' });
        }

        // Resume habits tied to this season only after both actual-end columns persisted
        try {
          await resumeSeasonHabits(id);
        } catch (resumeErr) {
          try {
            await supabase
              .from('seasons')
              .update({
                status: existingSeason.status || 'active',
                ended_at: existingSeason.ended_at ?? null,
                actual_end_date: existingSeason.actual_end_date ?? null,
                updated_at: new Date().toISOString(),
              })
              .eq('id', id)
              .eq('user_id', user_id);
          } catch {}
          console.error('[/api/seasons] End season habit resumption failed, rolled back season:', resumeErr?.message || resumeErr);
          return res.status(500).json({ error: 'Failed to resume season habits when ending season' });
        }
        invalidateDashboardCache(user_id);

        return res.status(200).json({ season: supabaseSeason });
      }

      // Action 3: Update Active Habits for Season
      if (action === 'update_habits' && id) {
        const { data: ownedSeason, error: seasonCheckErr } = await supabase
          .from('seasons')
          .select('id')
          .eq('id', id)
          .eq('user_id', user_id)
          .maybeSingle();
        if (seasonCheckErr) {
          console.error('[/api/seasons] Failed to verify season ownership:', seasonCheckErr.message);
          return res.status(500).json({ error: 'Failed to update season habits' });
        }
        if (!ownedSeason) {
          return res.status(404).json({ error: 'Season not found' });
        }

        const rawActiveIds = Array.isArray(active_habit_ids)
          ? [...new Set(active_habit_ids.filter(hId => typeof hId === 'string' && hId.trim().length > 0))]
          : [];
        let activeIds = [];
        if (rawActiveIds.length > 0) {
          let { data: ownedHabits, error: ownedErr } = await supabase
            .from('habits')
            .select('id, archived_at')
            .eq('user_id', user_id)
            .in('id', rawActiveIds);
          if (ownedErr && (ownedErr.code === 'PGRST204' || ownedErr.code === '42703' || String(ownedErr.message || '').includes('archived_at'))) {
            const fallback = await supabase
              .from('habits')
              .select('id')
              .eq('user_id', user_id)
              .in('id', rawActiveIds);
            ownedHabits = fallback.data;
            ownedErr = fallback.error;
          }
          if (ownedErr) {
            console.error('[/api/seasons] Failed to verify habit ownership:', ownedErr.message);
            return res.status(500).json({ error: 'Failed to verify habit ownership' });
          }
          const ownedSet = new Set((ownedHabits || []).filter(h => !h.archived_at).map(h => h.id));
          activeIds = rawActiveIds.filter(hId => ownedSet.has(hId));
        }

        const { data: prevLinks, error: prevLinksErr } = await supabase
          .from('season_habits')
          .select('habit_id')
          .eq('season_id', id)
          .eq('user_id', user_id);
        if (prevLinksErr) {
          console.error('[/api/seasons] Snapshot season habits error:', prevLinksErr.message);
          return res.status(500).json({ error: 'Failed to load current season habits' });
        }

        let habitSnapshot = [];
        try {
          const { error: delLinksErr } = await supabase
            .from('season_habits')
            .delete()
            .eq('season_id', id)
            .eq('user_id', user_id);
          if (delLinksErr) throw delLinksErr;
          if (activeIds.length > 0) {
            const rows = activeIds.map(hId => ({
              user_id,
              season_id: id,
              habit_id: hId,
            }));
            const { error: insLinksErr } = await supabase.from('season_habits').insert(rows);
            if (insLinksErr) throw insLinksErr;
            habitSnapshot = await applySeasonHabitSelection(id, activeIds);
          } else {
            await resumeSeasonHabits(id);
          }
        } catch (err) {
          await restoreHabitStatuses(habitSnapshot);
          try {
            await supabase.from('season_habits').delete().eq('season_id', id).eq('user_id', user_id);
            if (Array.isArray(prevLinks) && prevLinks.length > 0) {
              await supabase
                .from('season_habits')
                .insert(prevLinks.map((r) => ({ user_id, season_id: id, habit_id: r.habit_id })));
            }
          } catch {}
          console.error('[/api/seasons] Error updating season habits:', err);
          return res.status(500).json({ error: 'Failed to update season habits' });
        }

        invalidateDashboardCache(user_id);
        return res.status(200).json({ ok: true, activeHabitIds: activeIds });
      }

      // Action 4: Edit Season metadata
      if (action === 'edit' && id) {
        const { data: existingSeason, error: existingErr } = await supabase
          .from('seasons')
          .select('*')
          .eq('id', id)
          .eq('user_id', user_id)
          .maybeSingle();

        if (existingErr) {
          console.error('[/api/seasons] Fetch existing season for edit error:', existingErr.message);
          return res.status(500).json({ error: 'Failed to edit season' });
        }
        if (!existingSeason) {
          return res.status(404).json({ error: 'Season not found' });
        }

        const effectiveStart = start_date !== undefined ? start_date : existingSeason.start_date;
        const effectiveEnd = end_date !== undefined ? end_date : existingSeason.end_date;

        if ((start_date !== undefined || end_date !== undefined) && (!effectiveStart || !effectiveEnd)) {
          return res.status(400).json({ error: 'Start date and end date are required' });
        }
        if (effectiveStart && effectiveEnd && effectiveStart > effectiveEnd) {
          return res.status(400).json({ error: 'Start date cannot be after end date' });
        }

        const updateObj = {
          ...(name?.trim() && { name: name.trim() }),
          ...(description !== undefined && { description: description?.trim() || null }),
          ...(start_date && { start_date }),
          ...(end_date && { end_date }),
          updated_at: new Date().toISOString(),
        };

        const { data: supabaseUpdated, error: editErr } = await supabase
          .from('seasons')
          .update(updateObj)
          .eq('id', id)
          .eq('user_id', user_id)
          .select()
          .single();

        if (editErr || !supabaseUpdated) {
          console.error('[/api/seasons] Edit season error:', editErr?.message);
          return res.status(500).json({ error: 'Failed to edit season' });
        }

        invalidateDashboardCache(user_id);
        return res.status(200).json({ season: supabaseUpdated });
      }

      // Action 5: Reactivate an ended/archived season
      if (action === 'reactivate' && id) {
        const { data: existingSeason, error: existingErr } = await supabase
          .from('seasons')
          .select('*')
          .eq('id', id)
          .eq('user_id', user_id)
          .maybeSingle();

        if (existingErr) {
          console.error('[/api/seasons] Reactivate lookup error:', existingErr.message);
          return res.status(500).json({ error: 'Failed to reactivate season' });
        }
        if (!existingSeason) {
          return res.status(404).json({ error: 'Season not found' });
        }
        if (existingSeason.end_date && today > existingSeason.end_date) {
          return res.status(400).json({ error: "This season's end date has passed. Edit the dates first." });
        }

        const nowIso = new Date().toISOString();
        let { data: supabaseReactivated, error: reactivateErr } = await supabase
          .from('seasons')
          .update({
            status: 'active',
            ended_at: null,
            actual_end_date: null,
            updated_at: nowIso,
          })
          .eq('id', id)
          .eq('user_id', user_id)
          .select()
          .single();

        if (reactivateErr && isMissingSeasonEndColumnError(reactivateErr)) {
          const fallback = await supabase
            .from('seasons')
            .update({ status: 'active', updated_at: nowIso })
            .eq('id', id)
            .eq('user_id', user_id)
            .select()
            .single();
          supabaseReactivated = fallback.data;
          reactivateErr = fallback.error;
        }

        if (reactivateErr || !supabaseReactivated) {
          console.error('[/api/seasons] Reactivate season error:', reactivateErr?.message);
          return res.status(500).json({ error: 'Failed to reactivate season' });
        }

        let habitSnapshot = [];
        try {
          const { data: shRows, error: shLookupErr } = await supabase
            .from('season_habits')
            .select('habit_id')
            .eq('season_id', id)
            .eq('user_id', user_id);
          if (shLookupErr) throw shLookupErr;
          const linkedIds = (shRows || []).map(r => r.habit_id).filter(Boolean);
          if (linkedIds.length > 0) {
            habitSnapshot = await applySeasonHabitSelection(id, linkedIds);
          }
        } catch (reactHabitErr) {
          await restoreHabitStatuses(habitSnapshot);
          try {
            await supabase
              .from('seasons')
              .update({
                status: existingSeason.status || 'ended',
                ended_at: existingSeason.ended_at ?? null,
                actual_end_date: existingSeason.actual_end_date ?? null,
                updated_at: new Date().toISOString(),
              })
              .eq('id', id)
              .eq('user_id', user_id);
          } catch {}
          console.error('[/api/seasons] Reactivate habits application failed:', reactHabitErr?.message || reactHabitErr);
          return res.status(500).json({ error: 'Failed to reapply season habits on reactivation' });
        }

        invalidateDashboardCache(user_id);
        return res.status(200).json({ season: supabaseReactivated });
      }

      return res.status(400).json({ error: 'Invalid PUT action' });
    }

    // ── DELETE: Delete Season ─────────────────────────────────────────────────
    if (req.method === 'DELETE') {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ error: 'Season ID is required' });

      try {
        const { error: shDelErr } = await supabase
          .from('season_habits')
          .delete()
          .eq('season_id', id)
          .eq('user_id', user_id);
        if (shDelErr) throw shDelErr;

        await resumeSeasonHabits(id);

        const { error: delErr } = await supabase
          .from('seasons')
          .delete()
          .eq('id', id)
          .eq('user_id', user_id);

        if (delErr) {
          console.error('[/api/seasons] Delete season error:', delErr.message);
          return res.status(500).json({ error: 'Failed to delete season' });
        }
      } catch (err) {
        console.error('[/api/seasons] Delete error:', err);
        return res.status(500).json({ error: 'Failed to delete season' });
      }

      invalidateDashboardCache(user_id);
      return res.status(200).json({ ok: true, message: 'Season deleted successfully' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('[/api/seasons] unexpected error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
}
