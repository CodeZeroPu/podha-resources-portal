-- ============================================================================
-- ICSE PoDha — Step 3 Prep Tracker & Daily Goals Schema Migration
-- Safe & idempotent: run standalone in Supabase SQL Editor on existing projects.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Cloud-synced syllabus prep progress & CISCE Best-of-5 predictor settings
CREATE TABLE IF NOT EXISTS public.user_prep_progress (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  progress_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings jsonb NOT NULL DEFAULT '{"internalMarks": 18, "includeSecondLang": true, "electiveName": "Computer Applications"}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_prep_progress_size CHECK (pg_column_size(progress_data) <= 131072)
);

-- 2. Cloud-synced daily goals checklist (per date)
CREATE TABLE IF NOT EXISTS public.user_daily_goals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  goal_date date NOT NULL,
  goals jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, goal_date),
  CONSTRAINT chk_user_daily_goals_payload CHECK (
    jsonb_typeof(goals) = 'array'
    AND jsonb_array_length(goals) <= 50
    AND pg_column_size(goals) <= 32768
  )
);

CREATE INDEX IF NOT EXISTS idx_user_daily_goals_user_date
  ON public.user_daily_goals (user_id, goal_date DESC);

-- Enable Row Level Security (RLS)
ALTER TABLE public.user_prep_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_daily_goals ENABLE ROW LEVEL SECURITY;

-- Least-privilege grants for authenticated users
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_prep_progress, public.user_daily_goals TO authenticated;

-- Idempotent RLS Policies
DROP POLICY IF EXISTS "user_prep_progress_owner_all" ON public.user_prep_progress;
CREATE POLICY "user_prep_progress_owner_all"
  ON public.user_prep_progress
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "user_daily_goals_owner_all" ON public.user_daily_goals;
CREATE POLICY "user_daily_goals_owner_all"
  ON public.user_daily_goals
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
