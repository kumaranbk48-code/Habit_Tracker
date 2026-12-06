-- Soft-delete (archive) habits instead of hard deletion so past completions,
-- calendar days, heatmap, reports, streaks, and XP remain intact.
-- Do NOT alter the habit_tracking foreign key constraint.

ALTER TABLE habits
  ADD COLUMN IF NOT EXISTS archived_at timestamptz DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_habits_user_active
  ON habits(user_id)
  WHERE archived_at IS NULL;
