-- ==============================================================================
-- HabiZ Migration: Dedicated Actual End Columns for Manually Ended Seasons
-- Idempotent / additive-only. Safe to run repeatedly in Supabase SQL Editor.
-- Keeps planned `end_date` separate from manual early-end timestamps so reviews
-- stay frozen at actual end even if generic `updated_at` changes later.
-- ==============================================================================

ALTER TABLE IF EXISTS seasons
  ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS actual_end_date DATE;
