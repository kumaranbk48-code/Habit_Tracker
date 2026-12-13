-- ==============================================================================
-- HabiZ Migration: Optimistic Concurrency Row Version on habit_tracking
-- Adds non-null `row_version` (BIGINT DEFAULT 1 NOT NULL) and a database trigger
-- that initializes `row_version` to 1 on INSERT and increments `row_version` on
-- EVERY UPDATE (even writes from older clients that do not pass `row_version`).
-- Safe & idempotent; run in Supabase SQL Editor.
-- ==============================================================================

ALTER TABLE IF EXISTS public.habit_tracking
  ADD COLUMN IF NOT EXISTS row_version BIGINT;

UPDATE public.habit_tracking
SET row_version = 1
WHERE row_version IS NULL OR row_version < 1;

ALTER TABLE IF EXISTS public.habit_tracking
  ALTER COLUMN row_version SET DEFAULT 1;

ALTER TABLE IF EXISTS public.habit_tracking
  ALTER COLUMN row_version SET NOT NULL;

CREATE OR REPLACE FUNCTION public.bump_habit_tracking_row_version()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.row_version IS NULL OR NEW.row_version < 1 THEN
      NEW.row_version := 1;
    END IF;
    RETURN NEW;
  END IF;
  NEW.row_version := COALESCE(OLD.row_version, 0) + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_habit_tracking_bump_row_version ON public.habit_tracking;
CREATE TRIGGER trg_habit_tracking_bump_row_version
  BEFORE INSERT OR UPDATE ON public.habit_tracking
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_habit_tracking_row_version();
