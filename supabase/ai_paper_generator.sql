-- ============================================================================
-- ICSE PoDha — CISCE Auto Test Paper Generator Schema & Tamper-Proof Quota RPCs
-- File: supabase/ai_paper_generator.sql
-- Safe & idempotent: can be executed repeatedly in the Supabase SQL Editor.
--
-- Daily Quota Rules (IST / Asia/Kolkata midnight reset):
--   * Per-user fresh generation cap : 3 papers / day
--   * Per-user 80-mark full sub-cap : 1 fresh 80-mark paper / day
--   * Per-user generation cooldown  : 20 seconds between fresh generations
--   * Global circuit breaker        : 300 fresh papers / day across all users
--   * Cached paper lookups          : Unlimited for signed-in users (0 quota)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. CACHED & USER-GENERATED CISCE TEST PAPERS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_generated_papers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cache_key text NOT NULL CHECK (char_length(trim(cache_key)) BETWEEN 3 AND 600),
  subject text NOT NULL CHECK (char_length(trim(subject)) BETWEEN 2 AND 100),
  chapters jsonb NOT NULL CHECK (
    jsonb_typeof(chapters) = 'array'
    AND jsonb_array_length(chapters) BETWEEN 1 AND 15
  ),
  marks integer NOT NULL CHECK (marks IN (20, 40, 80)),
  difficulty text NOT NULL CHECK (difficulty IN ('board', 'competency', 'tough_prelim')),
  paper_json jsonb NOT NULL CHECK (
    jsonb_typeof(paper_json) = 'object'
    AND pg_column_size(paper_json) <= 262144
  ),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_generated_papers_cache_created
  ON public.ai_generated_papers (cache_key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_generated_papers_creator_created
  ON public.ai_generated_papers (created_by, created_at DESC);

-- ----------------------------------------------------------------------------
-- 2. PER-USER DAILY QUOTA, 80-MARK SUB-CAP & COOLDOWN LEDGER (IST DATE)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_paper_usage (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  usage_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date,
  fresh_count integer NOT NULL DEFAULT 0 CHECK (fresh_count >= 0),
  full_paper_count integer NOT NULL DEFAULT 0 CHECK (full_paper_count >= 0),
  last_generated_at timestamptz,
  PRIMARY KEY (user_id, usage_date)
);

-- Idempotent column upgrades if an earlier table revision exists
ALTER TABLE public.ai_paper_usage
  ADD COLUMN IF NOT EXISTS full_paper_count integer NOT NULL DEFAULT 0;

ALTER TABLE public.ai_paper_usage
  ADD COLUMN IF NOT EXISTS last_generated_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_ai_paper_usage_date
  ON public.ai_paper_usage (usage_date);

-- ----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY (RLS) & LEAST-PRIVILEGE GRANTS
-- ----------------------------------------------------------------------------
ALTER TABLE public.ai_generated_papers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_paper_usage ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO authenticated;

-- Revoke broad defaults and explicitly deny direct client writes to ai_paper_usage
REVOKE ALL ON public.ai_generated_papers FROM PUBLIC, anon;
REVOKE ALL ON public.ai_paper_usage FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT ON public.ai_generated_papers TO authenticated;
GRANT SELECT ON public.ai_paper_usage TO authenticated;

DROP POLICY IF EXISTS "ai_generated_papers_select_authenticated" ON public.ai_generated_papers;
CREATE POLICY "ai_generated_papers_select_authenticated"
  ON public.ai_generated_papers
  FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "ai_generated_papers_insert_own" ON public.ai_generated_papers;
CREATE POLICY "ai_generated_papers_insert_own"
  ON public.ai_generated_papers
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() IS NOT NULL AND created_by = auth.uid());

DROP POLICY IF EXISTS "ai_paper_usage_select_own" ON public.ai_paper_usage;
CREATE POLICY "ai_paper_usage_select_own"
  ON public.ai_paper_usage
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 4. TAMPER-PROOF QUOTA HELPERS (SECURITY DEFINER, READS JWT auth.uid())
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_ai_paper_quota(integer);
DROP FUNCTION IF EXISTS public.consume_ai_paper_quota(integer);

CREATE OR REPLACE FUNCTION public.get_ai_paper_quota(
  p_daily_limit integer DEFAULT 3,
  p_full_limit integer DEFAULT 1,
  p_global_limit integer DEFAULT 300,
  p_cooldown_seconds integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_used integer := 0;
  v_full_used integer := 0;
  v_last_at timestamptz := NULL;
  v_global_used integer := 0;
  v_cooldown_rem integer := 0;
  v_daily_limit integer := GREATEST(1, COALESCE(p_daily_limit, 3));
  v_full_limit integer := GREATEST(1, COALESCE(p_full_limit, 1));
  v_global_limit integer := GREATEST(1, COALESCE(p_global_limit, 300));
  v_cooldown_sec integer := GREATEST(0, COALESCE(p_cooldown_seconds, 20));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT
    COALESCE(u.fresh_count, 0),
    COALESCE(u.full_paper_count, 0),
    u.last_generated_at
  INTO v_used, v_full_used, v_last_at
  FROM public.ai_paper_usage u
  WHERE u.user_id = v_uid
    AND u.usage_date = v_today;

  v_used := COALESCE(v_used, 0);
  v_full_used := COALESCE(v_full_used, 0);

  SELECT COALESCE(SUM(u.fresh_count), 0)::integer
  INTO v_global_used
  FROM public.ai_paper_usage u
  WHERE u.usage_date = v_today;

  IF v_cooldown_sec > 0
     AND v_last_at IS NOT NULL
     AND v_last_at > (v_now - make_interval(secs => v_cooldown_sec)) THEN
    v_cooldown_rem := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_last_at + make_interval(secs => v_cooldown_sec)) - v_now)))::integer
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed', (v_used < v_daily_limit AND v_global_used < v_global_limit AND v_cooldown_rem = 0),
    'used', v_used,
    'remaining', GREATEST(0, v_daily_limit - v_used),
    'limit', v_daily_limit,
    'fullUsed', v_full_used,
    'fullRemaining', GREATEST(0, v_full_limit - v_full_used),
    'fullLimit', v_full_limit,
    'retryAfterSeconds', v_cooldown_rem,
    'globalUsed', v_global_used,
    'globalLimit', v_global_limit,
    'globalExhausted', (v_global_used >= v_global_limit),
    'usageDate', v_today::text
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.consume_ai_paper_quota(
  p_marks integer DEFAULT 40,
  p_daily_limit integer DEFAULT 3,
  p_full_limit integer DEFAULT 1,
  p_global_limit integer DEFAULT 300,
  p_cooldown_seconds integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_now timestamptz := now();
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_used integer := 0;
  v_full_used integer := 0;
  v_last_at timestamptz := NULL;
  v_global_used integer := 0;
  v_cooldown_rem integer := 0;
  v_daily_limit integer := GREATEST(1, COALESCE(p_daily_limit, 3));
  v_full_limit integer := GREATEST(1, COALESCE(p_full_limit, 1));
  v_global_limit integer := GREATEST(1, COALESCE(p_global_limit, 300));
  v_cooldown_sec integer := GREATEST(0, COALESCE(p_cooldown_seconds, 20));
  v_marks integer := COALESCE(p_marks, 40);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF v_marks NOT IN (20, 40, 80) THEN
    RAISE EXCEPTION 'Invalid paper marks value: %', v_marks;
  END IF;

  -- Serialize daily fresh quota checks cleanly per IST date so global 300/day sum
  -- and per-user cooldown / counters are 100% atomic under concurrency.
  PERFORM pg_advisory_xact_lock(hashtext('podha_ai_paper_quota_' || v_today::text));

  INSERT INTO public.ai_paper_usage (user_id, usage_date, fresh_count, full_paper_count)
  VALUES (v_uid, v_today, 0, 0)
  ON CONFLICT (user_id, usage_date) DO NOTHING;

  SELECT
    u.fresh_count,
    u.full_paper_count,
    u.last_generated_at
  INTO v_used, v_full_used, v_last_at
  FROM public.ai_paper_usage u
  WHERE u.user_id = v_uid
    AND u.usage_date = v_today
  FOR UPDATE;

  SELECT COALESCE(SUM(u.fresh_count), 0)::integer
  INTO v_global_used
  FROM public.ai_paper_usage u
  WHERE u.usage_date = v_today;

  -- 1. Per-user 20-second cooldown check
  IF v_cooldown_sec > 0
     AND v_last_at IS NOT NULL
     AND v_last_at > (v_now - make_interval(secs => v_cooldown_sec)) THEN
    v_cooldown_rem := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_last_at + make_interval(secs => v_cooldown_sec)) - v_now)))::integer
    );
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'cooldown',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'fullUsed', v_full_used,
      'fullRemaining', GREATEST(0, v_full_limit - v_full_used),
      'fullLimit', v_full_limit,
      'retryAfterSeconds', v_cooldown_rem,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', (v_global_used >= v_global_limit),
      'usageDate', v_today::text
    );
  END IF;

  -- 2. Global site-wide 300/day circuit breaker
  IF v_global_used >= v_global_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'global_cap',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'fullUsed', v_full_used,
      'fullRemaining', GREATEST(0, v_full_limit - v_full_used),
      'fullLimit', v_full_limit,
      'retryAfterSeconds', 0,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', true,
      'usageDate', v_today::text
    );
  END IF;

  -- 3. Per-user 3/day fresh generation limit
  IF v_used >= v_daily_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'daily_limit',
      'used', v_used,
      'remaining', 0,
      'limit', v_daily_limit,
      'fullUsed', v_full_used,
      'fullRemaining', GREATEST(0, v_full_limit - v_full_used),
      'fullLimit', v_full_limit,
      'retryAfterSeconds', 0,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', false,
      'usageDate', v_today::text
    );
  END IF;

  -- 4. Per-user 1/day 80-mark full board paper sub-cap
  IF v_marks = 80 AND v_full_used >= v_full_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'full_paper_limit',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'fullUsed', v_full_used,
      'fullRemaining', 0,
      'fullLimit', v_full_limit,
      'retryAfterSeconds', 0,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', false,
      'usageDate', v_today::text
    );
  END IF;

  -- 5. Atomically consume quota slot
  UPDATE public.ai_paper_usage
  SET fresh_count = fresh_count + 1,
      full_paper_count = full_paper_count + CASE WHEN v_marks = 80 THEN 1 ELSE 0 END,
      last_generated_at = v_now
  WHERE user_id = v_uid
    AND usage_date = v_today
  RETURNING fresh_count, full_paper_count
  INTO v_used, v_full_used;

  v_global_used := v_global_used + 1;

  RETURN jsonb_build_object(
    'allowed', true,
    'reason', 'ok',
    'used', v_used,
    'remaining', GREATEST(0, v_daily_limit - v_used),
    'limit', v_daily_limit,
    'fullUsed', v_full_used,
    'fullRemaining', GREATEST(0, v_full_limit - v_full_used),
    'fullLimit', v_full_limit,
    'retryAfterSeconds', 0,
    'globalUsed', v_global_used,
    'globalLimit', v_global_limit,
    'globalExhausted', (v_global_used >= v_global_limit),
    'usageDate', v_today::text
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_ai_paper_quota(integer, integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ai_paper_quota(integer, integer, integer, integer) TO authenticated;

REVOKE ALL ON FUNCTION public.consume_ai_paper_quota(integer, integer, integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_ai_paper_quota(integer, integer, integer, integer, integer) TO authenticated;
