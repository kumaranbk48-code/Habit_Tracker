-- ==============================================================================
-- HabiZ Security & Reliability Hardening Migration
-- Additive & idempotent; safe to run repeatedly on empty or populated DBs.
-- Covers:
--   1. Schema version registry (`schema_migrations`)
--   2. Missing column catch-ups (`learning_resources.resource_type`,
--      `goal_milestones.completed_at`, `push_subscriptions`, `profiles`)
--   3. Composite ownership / relationship constraints + safe URL trigger
--   4. Durable push deduplication (`push_dispatch_log`), cron telemetry (`job_runs`),
--      and resumable deletion state (`account_deletion_requests`)
--   5. Verified composite performance indexes
--   6. Transactional RPCs (`complete_goal_atomic`, `delete_account_data_atomic`)
-- ==============================================================================

-- 1. Schema version registry
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "schema_migrations_select_authenticated" ON public.schema_migrations;
CREATE POLICY "schema_migrations_select_authenticated"
  ON public.schema_migrations
  FOR SELECT
  USING (auth.uid() IS NOT NULL);

-- 2. Column catch-ups
ALTER TABLE IF EXISTS public.learning_resources
  ADD COLUMN IF NOT EXISTS resource_type TEXT DEFAULT 'Website';

ALTER TABLE IF EXISTS public.goal_milestones
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.push_subscriptions
  ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

ALTER TABLE IF EXISTS public.profiles
  ADD COLUMN IF NOT EXISTS digest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS digest_unsubscribed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deletion_status TEXT,
  ADD COLUMN IF NOT EXISTS deletion_requested_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deletion_error TEXT;

-- 3. Composite ownership / relationship invariants
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_journeys_id_user_unique' AND conrelid = 'public.learning_journeys'::regclass
  ) THEN
    ALTER TABLE public.learning_journeys ADD CONSTRAINT learning_journeys_id_user_unique UNIQUE (id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_topics_id_user_unique' AND conrelid = 'public.learning_topics'::regclass
  ) THEN
    ALTER TABLE public.learning_topics ADD CONSTRAINT learning_topics_id_user_unique UNIQUE (id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_topics_id_journey_user_unique' AND conrelid = 'public.learning_topics'::regclass
  ) THEN
    ALTER TABLE public.learning_topics ADD CONSTRAINT learning_topics_id_journey_user_unique UNIQUE (id, journey_id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goals_id_user_unique' AND conrelid = 'public.goals'::regclass
  ) THEN
    ALTER TABLE public.goals ADD CONSTRAINT goals_id_user_unique UNIQUE (id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'habits_id_user_unique' AND conrelid = 'public.habits'::regclass
  ) THEN
    ALTER TABLE public.habits ADD CONSTRAINT habits_id_user_unique UNIQUE (id, user_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'seasons_id_user_unique' AND conrelid = 'public.seasons'::regclass
  ) THEN
    ALTER TABLE public.seasons ADD CONSTRAINT seasons_id_user_unique UNIQUE (id, user_id);
  END IF;
END $$;

-- Attach composite FKs so child rows cannot reference another user's or another journey's parent
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_phases_journey_user_fkey' AND conrelid = 'public.learning_phases'::regclass
  ) THEN
    ALTER TABLE public.learning_phases
      ADD CONSTRAINT learning_phases_journey_user_fkey
      FOREIGN KEY (journey_id, user_id) REFERENCES public.learning_journeys(id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_topics_journey_user_fkey' AND conrelid = 'public.learning_topics'::regclass
  ) THEN
    ALTER TABLE public.learning_topics
      ADD CONSTRAINT learning_topics_journey_user_fkey
      FOREIGN KEY (journey_id, user_id) REFERENCES public.learning_journeys(id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_tasks_topic_journey_user_fkey' AND conrelid = 'public.learning_tasks'::regclass
  ) THEN
    ALTER TABLE public.learning_tasks
      ADD CONSTRAINT learning_tasks_topic_journey_user_fkey
      FOREIGN KEY (topic_id, journey_id, user_id) REFERENCES public.learning_topics(id, journey_id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_resources_journey_user_fkey' AND conrelid = 'public.learning_resources'::regclass
  ) THEN
    ALTER TABLE public.learning_resources
      ADD CONSTRAINT learning_resources_journey_user_fkey
      FOREIGN KEY (journey_id, user_id) REFERENCES public.learning_journeys(id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_resources_topic_journey_user_fkey' AND conrelid = 'public.learning_resources'::regclass
  ) THEN
    ALTER TABLE public.learning_resources
      ADD CONSTRAINT learning_resources_topic_journey_user_fkey
      FOREIGN KEY (topic_id, journey_id, user_id) REFERENCES public.learning_topics(id, journey_id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_notes_journey_user_fkey' AND conrelid = 'public.learning_notes'::regclass
  ) THEN
    ALTER TABLE public.learning_notes
      ADD CONSTRAINT learning_notes_journey_user_fkey
      FOREIGN KEY (journey_id, user_id) REFERENCES public.learning_journeys(id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'learning_notes_topic_journey_user_fkey' AND conrelid = 'public.learning_notes'::regclass
  ) THEN
    ALTER TABLE public.learning_notes
      ADD CONSTRAINT learning_notes_topic_journey_user_fkey
      FOREIGN KEY (topic_id, journey_id, user_id) REFERENCES public.learning_topics(id, journey_id, user_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'goal_milestones_goal_user_fkey' AND conrelid = 'public.goal_milestones'::regclass
  ) THEN
    ALTER TABLE public.goal_milestones
      ADD CONSTRAINT goal_milestones_goal_user_fkey
      FOREIGN KEY (goal_id, user_id) REFERENCES public.goals(id, user_id) ON DELETE CASCADE;
  END IF;
END $$;

-- Enforce http/https resource URLs on write without breaking legacy rows
CREATE OR REPLACE FUNCTION public.enforce_safe_learning_resource_url()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.url IS NULL OR NEW.url !~* '^https?://' OR NEW.url ~ '[\x00-\x1F\x7F]' THEN
    RAISE EXCEPTION 'Resource URL must begin with http:// or https:// without control characters' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_learning_resources_safe_url ON public.learning_resources;
CREATE TRIGGER trg_learning_resources_safe_url
  BEFORE INSERT OR UPDATE OF url ON public.learning_resources
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_safe_learning_resource_url();

-- 4. Durable Push Deduplication, Cron Job Runs, & Resumable Account Deletion State
CREATE TABLE IF NOT EXISTS public.push_dispatch_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurrence_key TEXT NOT NULL UNIQUE,
  reminder_id UUID NOT NULL REFERENCES public.reminders(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  fire_date DATE NOT NULL,
  fire_minute TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'reserved',
  sent_count INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_dispatch_log_user_date ON public.push_dispatch_log(user_id, fire_date);

ALTER TABLE public.push_dispatch_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "push_dispatch_log_user_read" ON public.push_dispatch_log;
CREATE POLICY "push_dispatch_log_user_read"
  ON public.push_dispatch_log
  FOR SELECT
  USING (auth.uid() = user_id);

CREATE TABLE IF NOT EXISTS public.job_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_name TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  processed_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  lag_seconds INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_runs_name_started ON public.job_runs(job_name, started_at DESC);

ALTER TABLE public.job_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "job_runs_deny_client" ON public.job_runs;
CREATE POLICY "job_runs_deny_client"
  ON public.job_runs
  FOR ALL
  USING (false)
  WITH CHECK (false);

CREATE TABLE IF NOT EXISTS public.account_deletion_requests (
  user_id UUID PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'deleting',
  request_id TEXT,
  last_error TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.account_deletion_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "account_deletion_requests_owner_read" ON public.account_deletion_requests;
CREATE POLICY "account_deletion_requests_owner_read"
  ON public.account_deletion_requests
  FOR SELECT
  USING (auth.uid() = user_id);

-- 5. Verified composite performance indexes
CREATE INDEX IF NOT EXISTS idx_habit_tracking_user_date_status_id
  ON public.habit_tracking(user_id, completion_date DESC, status, id);

CREATE INDEX IF NOT EXISTS idx_habits_user_created_id
  ON public.habits(user_id, created_at DESC, id);

CREATE INDEX IF NOT EXISTS idx_reminders_status_id
  ON public.reminders(notification_status, id);

CREATE INDEX IF NOT EXISTS idx_learning_tasks_user_topic_completed
  ON public.learning_tasks(user_id, topic_id, completed);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_endpoint
  ON public.push_subscriptions(user_id, endpoint);

-- 6. Transactional RPCs
CREATE OR REPLACE FUNCTION public.complete_goal_atomic(
  p_user_id UUID,
  p_goal_id UUID,
  p_complete_milestones BOOLEAN DEFAULT TRUE,
  p_goal_name TEXT DEFAULT NULL,
  p_target_date DATE DEFAULT NULL,
  p_status TEXT DEFAULT 'Completed',
  p_goal_type TEXT DEFAULT NULL,
  p_target_value NUMERIC DEFAULT NULL,
  p_current_value NUMERIC DEFAULT NULL,
  p_start_value NUMERIC DEFAULT NULL,
  p_unit TEXT DEFAULT NULL,
  p_start_date DATE DEFAULT NULL,
  p_bad_habit BOOLEAN DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role TEXT := COALESCE(NULLIF(NULLIF(current_setting('role', true), ''), 'none'), session_user);
  v_jwt_role TEXT := NULLIF(current_setting('request.jwt.claim.role', true), '');
  v_existing public.goals%ROWTYPE;
  v_updated public.goals%ROWTYPE;
  v_cascaded UUID[] := ARRAY[]::UUID[];
BEGIN
  IF v_caller_role IS DISTINCT FROM 'service_role'
     OR (v_jwt_role IS NOT NULL AND v_jwt_role IS DISTINCT FROM 'service_role') THEN
    RAISE EXCEPTION 'Permission denied: public.complete_goal_atomic requires service_role'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_existing
  FROM public.goals
  WHERE id = p_goal_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_complete_milestones AND p_status = 'Completed' THEN
    SELECT COALESCE(array_agg(id), ARRAY[]::UUID[])
    INTO v_cascaded
    FROM public.goal_milestones
    WHERE goal_id = p_goal_id AND user_id = p_user_id AND COALESCE(completed, FALSE) = FALSE;

    IF array_length(v_cascaded, 1) > 0 THEN
      UPDATE public.goal_milestones
      SET completed = TRUE,
          completed_at = COALESCE(completed_at, now())
      WHERE goal_id = p_goal_id
        AND user_id = p_user_id
        AND id = ANY(v_cascaded);
    END IF;
  END IF;

  UPDATE public.goals
  SET goal_name = COALESCE(p_goal_name, goal_name),
      target_date = COALESCE(p_target_date, target_date),
      status = COALESCE(p_status, status),
      goal_type = COALESCE(p_goal_type, goal_type),
      target_value = COALESCE(p_target_value, target_value),
      current_value = COALESCE(p_current_value, current_value),
      start_value = COALESCE(p_start_value, start_value),
      unit = COALESCE(p_unit, unit),
      start_date = COALESCE(p_start_date, start_date),
      bad_habit = COALESCE(p_bad_habit, bad_habit),
      updated_at = now()
  WHERE id = p_goal_id AND user_id = p_user_id
  RETURNING * INTO v_updated;

  RETURN jsonb_build_object(
    'goal', to_jsonb(v_updated),
    'cascaded_milestone_ids', to_jsonb(v_cascaded),
    'previous_status', v_existing.status,
    'previous_current_value', v_existing.current_value
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_goal_atomic(UUID, UUID, BOOLEAN, TEXT, DATE, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, DATE, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_goal_atomic(UUID, UUID, BOOLEAN, TEXT, DATE, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, TEXT, DATE, BOOLEAN) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_account_data_atomic(
  p_user_id UUID,
  p_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_role TEXT := COALESCE(NULLIF(NULLIF(current_setting('role', true), ''), 'none'), session_user);
  v_jwt_role TEXT := NULLIF(current_setting('request.jwt.claim.role', true), '');
BEGIN
  IF v_caller_role IS DISTINCT FROM 'service_role'
     OR (v_jwt_role IS NOT NULL AND v_jwt_role IS DISTINCT FROM 'service_role') THEN
    RAISE EXCEPTION 'Permission denied: public.delete_account_data_atomic requires service_role'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.account_deletion_requests(user_id, status, request_id, last_error, requested_at, updated_at)
  VALUES (p_user_id, 'deleting', p_request_id, NULL, now(), now())
  ON CONFLICT (user_id) DO UPDATE
    SET status = 'deleting',
        request_id = COALESCE(EXCLUDED.request_id, public.account_deletion_requests.request_id),
        last_error = NULL,
        updated_at = now();

  DELETE FROM public.push_dispatch_log WHERE user_id = p_user_id;
  DELETE FROM public.reminder_events WHERE user_id = p_user_id;
  DELETE FROM public.reminders WHERE user_id = p_user_id;
  DELETE FROM public.season_habits WHERE user_id = p_user_id;
  DELETE FROM public.seasons WHERE user_id = p_user_id;
  DELETE FROM public.learning_activities WHERE user_id = p_user_id;
  DELETE FROM public.learning_notes WHERE user_id = p_user_id;
  DELETE FROM public.learning_resources WHERE user_id = p_user_id;
  DELETE FROM public.learning_tasks WHERE user_id = p_user_id;
  DELETE FROM public.learning_topics WHERE user_id = p_user_id;
  DELETE FROM public.learning_phases WHERE user_id = p_user_id;
  DELETE FROM public.learning_practice_logs WHERE user_id = p_user_id;
  DELETE FROM public.journey_habit_connections WHERE user_id = p_user_id;
  DELETE FROM public.learning_journeys WHERE user_id = p_user_id;
  DELETE FROM public.goal_milestones WHERE user_id = p_user_id;
  DELETE FROM public.goals WHERE user_id = p_user_id;
  DELETE FROM public.habit_tracking WHERE user_id = p_user_id;
  DELETE FROM public.habits WHERE user_id = p_user_id;
  DELETE FROM public.user_achievements WHERE user_id = p_user_id;
  DELETE FROM public.push_subscriptions WHERE user_id = p_user_id;
  DELETE FROM public.profiles WHERE id = p_user_id;

  UPDATE public.account_deletion_requests
  SET status = 'pending_auth_delete',
      updated_at = now()
  WHERE user_id = p_user_id;

  RETURN jsonb_build_object('status', 'pending_auth_delete');
END;
$$;

REVOKE ALL ON FUNCTION public.delete_account_data_atomic(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_account_data_atomic(UUID, TEXT) TO service_role;

-- 7. Record applied migration version
INSERT INTO public.schema_migrations (version, description)
VALUES
  ('20261201_01_baseline_schema', 'Core tables, RLS policies, habits/goals/learning/reminders/seasons schemas'),
  ('20261213_01_habit_schedule_columns', 'Habit days_of_week, day_of_month, and schedule_history'),
  ('20261213_02_seasons_ended_at', 'Dedicated season ended_at and actual_end_date columns'),
  ('20261213_03_habit_tracking_row_version', 'Optimistic concurrency row_version trigger on habit_tracking'),
  ('20261214_01_security_and_reliability_hardening', 'Composite ownership FKs, safe URLs, dispatch log, job runs, deletion state, atomic RPCs, composite indexes')
ON CONFLICT (version) DO UPDATE
  SET description = EXCLUDED.description,
      applied_at = now();
