-- ==============================================================================
-- HabiZ Part B Fix: Cascade reminder deletion when a goal milestone is deleted
-- Run this script in your Supabase SQL Editor (safe to run multiple times):
-- (Dashboard -> SQL Editor -> New Query -> Paste & Run)
-- ==============================================================================

DO $$
DECLARE
  fk_name text;
BEGIN
  -- Drop any existing foreign key constraint on reminders.milestone_id
  FOR fk_name IN
    SELECT tc.constraint_name
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu
      ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
    WHERE tc.table_schema = 'public'
      AND tc.table_name = 'reminders'
      AND tc.constraint_type = 'FOREIGN KEY'
      AND kcu.column_name = 'milestone_id'
  LOOP
    EXECUTE format('ALTER TABLE public.reminders DROP CONSTRAINT IF EXISTS %I', fk_name);
  END LOOP;

  -- Recreate the foreign key with ON DELETE CASCADE so deleting a milestone deletes its reminders
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'reminders'
      AND column_name = 'milestone_id'
  ) THEN
    ALTER TABLE public.reminders
      ADD CONSTRAINT reminders_milestone_id_fkey
      FOREIGN KEY (milestone_id)
      REFERENCES public.goal_milestones(id)
      ON DELETE CASCADE;
  END IF;
END $$;
