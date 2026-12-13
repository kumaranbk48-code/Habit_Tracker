-- Item 2: Add editable schedule columns and schedule history to habits table.
-- Safe rollout: run BEFORE deploying Item 2 backend/frontend changes,
-- or deploy with route fallbacks intact (SELECT/Daily/Weekly degrade safely).
-- Fully idempotent; safe to run multiple times in Supabase SQL Editor.

ALTER TABLE public.habits
  ADD COLUMN IF NOT EXISTS days_of_week TEXT[] NULL;

ALTER TABLE public.habits
  ADD COLUMN IF NOT EXISTS day_of_month INTEGER NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'habits_day_of_month_range'
      AND conrelid = 'public.habits'::regclass
  ) THEN
    ALTER TABLE public.habits
      ADD CONSTRAINT habits_day_of_month_range
      CHECK (day_of_month IS NULL OR (day_of_month >= 1 AND day_of_month <= 31));
  END IF;
END $$;

ALTER TABLE public.habits
  ADD COLUMN IF NOT EXISTS schedule_history JSONB NULL DEFAULT '[]'::jsonb;
