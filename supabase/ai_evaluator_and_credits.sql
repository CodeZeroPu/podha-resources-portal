-- ============================================================================
-- ICSE PoDha — CISCE AI Answer Script Evaluator, Test Analytics & ₹47 Starter Pack Credits
-- File: supabase/ai_evaluator_and_credits.sql
-- Safe & idempotent: can be executed repeatedly in the Supabase SQL Editor.
-- Prerequisite: run supabase/ai_paper_generator.sql first (for ai_generated_papers FK & ai_paper_usage).
--
-- Security & Billing Invariants:
--   * Free Daily Script Checks : 2 / user / day (midnight IST), 150 / day global free pool, 30s cooldown
--   * Paid Board Starter Pack  : ₹47 (4700 paise) -> +20 paper_credits & +10 eval_credits (no expiry)
--   * Automated Revenue Split  : ₹1.11 est. gateway fee, ₹9.40 (20%) AI reserve, ₹36.49 est. net profit
--   * Zero Raw Image Storage   : evaluation_json stores compact text JSON only (<= 256 KB), never base64
--   * Tamper-Proof Wallet      : Clients have SELECT-only RLS on usage/credits/orders;
--                                fulfill_billing_order is strictly locked to service_role.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- A1. SAVED SCRIPT EVALUATIONS & TEST ANALYTICS LEDGER (TEXT REPORT ONLY)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_script_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  subject text NOT NULL CHECK (char_length(trim(subject)) BETWEEN 2 AND 100),
  paper_title text NOT NULL CHECK (char_length(trim(paper_title)) BETWEEN 2 AND 240),
  source_paper_id uuid REFERENCES public.ai_generated_papers(id) ON DELETE SET NULL,
  max_marks numeric(6,2) NOT NULL CHECK (max_marks > 0 AND max_marks <= 200),
  awarded_marks numeric(6,2) NOT NULL CHECK (awarded_marks >= 0 AND awarded_marks <= max_marks),
  percentage numeric(5,2) NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
  section_a_awarded numeric(6,2),
  section_a_max numeric(6,2),
  section_b_awarded numeric(6,2),
  section_b_max numeric(6,2),
  weak_chapters jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(weak_chapters) = 'array'),
  mistake_counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(mistake_counts) = 'object'),
  evaluation_json jsonb NOT NULL CHECK (
    jsonb_typeof(evaluation_json) = 'object'
    AND pg_column_size(evaluation_json) <= 262144
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ai_script_evals_user_created
  ON public.ai_script_evaluations (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_script_evals_user_subject_created
  ON public.ai_script_evaluations (user_id, subject, created_at DESC);

-- ----------------------------------------------------------------------------
-- A2. PER-USER DAILY FREE EVALUATION QUOTA & 30s COOLDOWN (IST DATE)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_eval_usage (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  usage_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date,
  eval_count integer NOT NULL DEFAULT 0 CHECK (eval_count >= 0),
  last_evaluated_at timestamptz,
  PRIMARY KEY (user_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_ai_eval_usage_date
  ON public.ai_eval_usage (usage_date);

-- ----------------------------------------------------------------------------
-- B3. USER AI CREDITS WALLET (NO EXPIRY)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_ai_credits (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  paper_credits integer NOT NULL DEFAULT 0 CHECK (paper_credits >= 0),
  eval_credits integer NOT NULL DEFAULT 0 CHECK (eval_credits >= 0),
  lifetime_papers_purchased integer NOT NULL DEFAULT 0 CHECK (lifetime_papers_purchased >= 0),
  lifetime_evals_purchased integer NOT NULL DEFAULT 0 CHECK (lifetime_evals_purchased >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- B4. RAZORPAY BILLING ORDERS & AUTOMATED 20% AI-RESERVE LEDGER
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  pack_id text NOT NULL CHECK (pack_id IN ('starter_47')),
  amount_paise integer NOT NULL CHECK (amount_paise = 4700),
  gateway_fee_est_paise integer NOT NULL DEFAULT 111,
  ai_reserve_paise integer NOT NULL DEFAULT 940,
  net_profit_est_paise integer NOT NULL DEFAULT 3649,
  paper_credits_granted integer NOT NULL DEFAULT 20,
  eval_credits_granted integer NOT NULL DEFAULT 10,
  razorpay_payment_link_id text UNIQUE,
  razorpay_payment_id text UNIQUE,
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid', 'failed', 'refunded')),
  credited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_billing_orders_user_created
  ON public.billing_orders (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_billing_orders_status_created
  ON public.billing_orders (status, created_at DESC);

-- ----------------------------------------------------------------------------
-- B5. SHORT-LIVED SINGLE-USE CREDIT & FREE-SLOT DEDUCTION TOKENS (SAFE REFUNDS)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_credit_deductions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('paper', 'eval', 'eval_free')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'finalized', 'refunded')),
  usage_date date DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '5 minutes'),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Idempotent upgrade for already-migrated databases (adds usage_date & expands kind CHECK to include 'eval_free')
ALTER TABLE public.ai_credit_deductions
  ADD COLUMN IF NOT EXISTS usage_date date DEFAULT (now() AT TIME ZONE 'Asia/Kolkata')::date;

DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'ai_credit_deductions'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.ai_credit_deductions DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.ai_credit_deductions
    ADD CONSTRAINT ai_credit_deductions_kind_check
    CHECK (kind IN ('paper', 'eval', 'eval_free'));
END;
$$;

CREATE INDEX IF NOT EXISTS idx_ai_credit_deductions_user_created
  ON public.ai_credit_deductions (user_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- C. ROW-LEVEL SECURITY (RLS) & LEAST-PRIVILEGE GRANTS
-- ----------------------------------------------------------------------------
ALTER TABLE public.ai_script_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_eval_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_ai_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_credit_deductions ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO authenticated;

REVOKE ALL ON public.ai_script_evaluations FROM PUBLIC, anon;
REVOKE ALL ON public.ai_eval_usage FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_ai_credits FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.billing_orders FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ai_credit_deductions FROM PUBLIC, anon, authenticated;

-- Authenticated users can SELECT, INSERT, and DELETE only their own evaluations
GRANT SELECT, INSERT, DELETE ON public.ai_script_evaluations TO authenticated;

-- Strictly read-only client SELECT on usage, wallet credits, and billing orders
GRANT SELECT ON public.ai_eval_usage TO authenticated;
GRANT SELECT ON public.user_ai_credits TO authenticated;
GRANT SELECT ON public.billing_orders TO authenticated;
GRANT ALL ON public.billing_orders TO service_role;
GRANT ALL ON public.user_ai_credits TO service_role;

DROP POLICY IF EXISTS "ai_script_evals_select_own" ON public.ai_script_evaluations;
CREATE POLICY "ai_script_evals_select_own"
  ON public.ai_script_evaluations
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ai_script_evals_insert_own" ON public.ai_script_evaluations;
CREATE POLICY "ai_script_evals_insert_own"
  ON public.ai_script_evaluations
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() IS NOT NULL AND auth.uid() = user_id);

DROP POLICY IF EXISTS "ai_script_evals_delete_own" ON public.ai_script_evaluations;
CREATE POLICY "ai_script_evals_delete_own"
  ON public.ai_script_evaluations
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "ai_eval_usage_select_own" ON public.ai_eval_usage;
CREATE POLICY "ai_eval_usage_select_own"
  ON public.ai_eval_usage
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "user_ai_credits_select_own" ON public.user_ai_credits;
CREATE POLICY "user_ai_credits_select_own"
  ON public.user_ai_credits
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "billing_orders_select_own" ON public.billing_orders;
CREATE POLICY "billing_orders_select_own"
  ON public.billing_orders
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- D. TAMPER-PROOF SECURITY DEFINER RPCs
-- ----------------------------------------------------------------------------

-- 1. Read-only evaluator quota + wallet balance
CREATE OR REPLACE FUNCTION public.get_ai_eval_quota(
  p_daily_limit integer DEFAULT 2,
  p_global_limit integer DEFAULT 150,
  p_cooldown_seconds integer DEFAULT 30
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
  v_last_at timestamptz := NULL;
  v_global_used integer := 0;
  v_cooldown_rem integer := 0;
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
  v_daily_limit integer := GREATEST(1, COALESCE(p_daily_limit, 2));
  v_global_limit integer := GREATEST(1, COALESCE(p_global_limit, 150));
  v_cooldown_sec integer := GREATEST(0, COALESCE(p_cooldown_seconds, 30));
  v_free_available boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT
    COALESCE(u.eval_count, 0),
    u.last_evaluated_at
  INTO v_used, v_last_at
  FROM public.ai_eval_usage u
  WHERE u.user_id = v_uid
    AND u.usage_date = v_today;

  v_used := COALESCE(v_used, 0);

  SELECT COALESCE(SUM(u.eval_count), 0)::integer
  INTO v_global_used
  FROM public.ai_eval_usage u
  WHERE u.usage_date = v_today;

  SELECT
    COALESCE(c.paper_credits, 0),
    COALESCE(c.eval_credits, 0)
  INTO v_paper_credits, v_eval_credits
  FROM public.user_ai_credits c
  WHERE c.user_id = v_uid;

  v_paper_credits := COALESCE(v_paper_credits, 0);
  v_eval_credits := COALESCE(v_eval_credits, 0);

  IF v_cooldown_sec > 0
     AND v_last_at IS NOT NULL
     AND v_last_at > (v_now - make_interval(secs => v_cooldown_sec)) THEN
    v_cooldown_rem := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_last_at + make_interval(secs => v_cooldown_sec)) - v_now)))::integer
    );
  END IF;

  v_free_available := (v_used < v_daily_limit AND v_global_used < v_global_limit);

  RETURN jsonb_build_object(
    'allowed', ((v_free_available OR v_eval_credits > 0) AND v_cooldown_rem = 0),
    'used', v_used,
    'remaining', GREATEST(0, v_daily_limit - v_used),
    'limit', v_daily_limit,
    'globalUsed', v_global_used,
    'globalLimit', v_global_limit,
    'globalExhausted', (v_global_used >= v_global_limit),
    'cooldownSeconds', v_cooldown_sec,
    'retryAfterSeconds', v_cooldown_rem,
    'evalCredits', v_eval_credits,
    'paperCredits', v_paper_credits,
    'usageDate', v_today::text
  );
END;
$$;

-- 2. Atomic evaluator quota / paid credit consumer (free slot first -> paid eval_credits fallback)
CREATE OR REPLACE FUNCTION public.consume_ai_eval_quota(
  p_daily_limit integer DEFAULT 2,
  p_global_limit integer DEFAULT 150,
  p_cooldown_seconds integer DEFAULT 30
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
  v_last_at timestamptz := NULL;
  v_global_used integer := 0;
  v_cooldown_rem integer := 0;
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
  v_deduction_id uuid := NULL;
  v_daily_limit integer := GREATEST(1, COALESCE(p_daily_limit, 2));
  v_global_limit integer := GREATEST(1, COALESCE(p_global_limit, 150));
  v_cooldown_sec integer := GREATEST(0, COALESCE(p_cooldown_seconds, 30));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('podha_ai_eval_quota_' || v_today::text));

  INSERT INTO public.ai_eval_usage (user_id, usage_date, eval_count)
  VALUES (v_uid, v_today, 0)
  ON CONFLICT (user_id, usage_date) DO NOTHING;

  SELECT
    u.eval_count,
    u.last_evaluated_at
  INTO v_used, v_last_at
  FROM public.ai_eval_usage u
  WHERE u.user_id = v_uid
    AND u.usage_date = v_today
  FOR UPDATE;

  SELECT COALESCE(SUM(u.eval_count), 0)::integer
  INTO v_global_used
  FROM public.ai_eval_usage u
  WHERE u.usage_date = v_today;

  INSERT INTO public.user_ai_credits (user_id, paper_credits, eval_credits)
  VALUES (v_uid, 0, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT
    c.paper_credits,
    c.eval_credits
  INTO v_paper_credits, v_eval_credits
  FROM public.user_ai_credits c
  WHERE c.user_id = v_uid
  FOR UPDATE;

  -- 1. Enforce 30-second per-user cooldown first
  IF v_cooldown_sec > 0
     AND v_last_at IS NOT NULL
     AND v_last_at > (v_now - make_interval(secs => v_cooldown_sec)) THEN
    v_cooldown_rem := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_last_at + make_interval(secs => v_cooldown_sec)) - v_now)))::integer
    );
    RETURN jsonb_build_object(
      'allowed', false,
      'source', 'none',
      'reason', 'cooldown',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', (v_global_used >= v_global_limit),
      'cooldownSeconds', v_cooldown_sec,
      'retryAfterSeconds', v_cooldown_rem,
      'evalCredits', v_eval_credits,
      'paperCredits', v_paper_credits,
      'deductionId', NULL,
      'usageDate', v_today::text
    );
  END IF;

  -- 2. Try daily free slot first (if user < 2/day AND global < 150/day)
  IF v_used < v_daily_limit AND v_global_used < v_global_limit THEN
    UPDATE public.ai_eval_usage
    SET eval_count = eval_count + 1,
        last_evaluated_at = v_now
    WHERE user_id = v_uid
      AND usage_date = v_today
    RETURNING eval_count INTO v_used;

    v_global_used := v_global_used + 1;

    INSERT INTO public.ai_credit_deductions (user_id, kind, status, usage_date, expires_at)
    VALUES (v_uid, 'eval_free', 'pending', v_today, v_now + interval '5 minutes')
    RETURNING id INTO v_deduction_id;

    RETURN jsonb_build_object(
      'allowed', true,
      'source', 'free',
      'reason', 'ok',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', (v_global_used >= v_global_limit),
      'cooldownSeconds', v_cooldown_sec,
      'retryAfterSeconds', 0,
      'evalCredits', v_eval_credits,
      'paperCredits', v_paper_credits,
      'deductionId', v_deduction_id,
      'usageDate', v_today::text
    );
  END IF;

  -- 3. Free pool exhausted -> fallback to user's Starter Pack eval_credits
  IF v_eval_credits > 0 THEN
    UPDATE public.user_ai_credits
    SET eval_credits = eval_credits - 1,
        updated_at = v_now
    WHERE user_id = v_uid
    RETURNING eval_credits INTO v_eval_credits;

    UPDATE public.ai_eval_usage
    SET last_evaluated_at = v_now
    WHERE user_id = v_uid
      AND usage_date = v_today;

    INSERT INTO public.ai_credit_deductions (user_id, kind, status, usage_date, expires_at)
    VALUES (v_uid, 'eval', 'pending', v_today, v_now + interval '5 minutes')
    RETURNING id INTO v_deduction_id;

    RETURN jsonb_build_object(
      'allowed', true,
      'source', 'paid',
      'reason', 'ok',
      'used', v_used,
      'remaining', GREATEST(0, v_daily_limit - v_used),
      'limit', v_daily_limit,
      'globalUsed', v_global_used,
      'globalLimit', v_global_limit,
      'globalExhausted', (v_global_used >= v_global_limit),
      'cooldownSeconds', v_cooldown_sec,
      'retryAfterSeconds', 0,
      'evalCredits', v_eval_credits,
      'paperCredits', v_paper_credits,
      'deductionId', v_deduction_id,
      'usageDate', v_today::text
    );
  END IF;

  -- 4. Neither free quota nor paid credits available
  RETURN jsonb_build_object(
    'allowed', false,
    'source', 'none',
    'reason', CASE WHEN v_global_used >= v_global_limit THEN 'global_cap' ELSE 'daily_limit' END,
    'used', v_used,
    'remaining', GREATEST(0, v_daily_limit - v_used),
    'limit', v_daily_limit,
    'globalUsed', v_global_used,
    'globalLimit', v_global_limit,
    'globalExhausted', (v_global_used >= v_global_limit),
    'cooldownSeconds', v_cooldown_sec,
    'retryAfterSeconds', 0,
    'evalCredits', 0,
    'paperCredits', v_paper_credits,
    'deductionId', NULL,
    'usageDate', v_today::text
  );
END;
$$;

-- 3. Atomic paid paper credit consumer (used by /api/ai-paper when free daily/80-mark/global cap is hit)
CREATE OR REPLACE FUNCTION public.consume_paid_paper_credit(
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
  v_last_at timestamptz := NULL;
  v_cooldown_rem integer := 0;
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
  v_deduction_id uuid := NULL;
  v_cooldown_sec integer := GREATEST(0, COALESCE(p_cooldown_seconds, 20));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('podha_ai_paper_quota_' || v_today::text));

  INSERT INTO public.ai_paper_usage (user_id, usage_date, fresh_count, full_paper_count)
  VALUES (v_uid, v_today, 0, 0)
  ON CONFLICT (user_id, usage_date) DO NOTHING;

  SELECT u.last_generated_at
  INTO v_last_at
  FROM public.ai_paper_usage u
  WHERE u.user_id = v_uid
    AND u.usage_date = v_today
  FOR UPDATE;

  INSERT INTO public.user_ai_credits (user_id, paper_credits, eval_credits)
  VALUES (v_uid, 0, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT c.paper_credits, c.eval_credits
  INTO v_paper_credits, v_eval_credits
  FROM public.user_ai_credits c
  WHERE c.user_id = v_uid
  FOR UPDATE;

  IF v_cooldown_sec > 0
     AND v_last_at IS NOT NULL
     AND v_last_at > (v_now - make_interval(secs => v_cooldown_sec)) THEN
    v_cooldown_rem := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_last_at + make_interval(secs => v_cooldown_sec)) - v_now)))::integer
    );
    RETURN jsonb_build_object(
      'allowed', false,
      'source', 'none',
      'reason', 'cooldown',
      'paperCredits', v_paper_credits,
      'evalCredits', v_eval_credits,
      'retryAfterSeconds', v_cooldown_rem,
      'deductionId', NULL
    );
  END IF;

  IF v_paper_credits <= 0 THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'source', 'none',
      'reason', 'no_credits',
      'paperCredits', 0,
      'evalCredits', v_eval_credits,
      'retryAfterSeconds', 0,
      'deductionId', NULL
    );
  END IF;

  UPDATE public.user_ai_credits
  SET paper_credits = paper_credits - 1,
      updated_at = v_now
  WHERE user_id = v_uid
  RETURNING paper_credits INTO v_paper_credits;

  UPDATE public.ai_paper_usage
  SET last_generated_at = v_now
  WHERE user_id = v_uid
    AND usage_date = v_today;

  INSERT INTO public.ai_credit_deductions (user_id, kind, status, expires_at)
  VALUES (v_uid, 'paper', 'pending', v_now + interval '5 minutes')
  RETURNING id INTO v_deduction_id;

  RETURN jsonb_build_object(
    'allowed', true,
    'source', 'paid',
    'reason', 'ok',
    'paperCredits', v_paper_credits,
    'evalCredits', v_eval_credits,
    'retryAfterSeconds', 0,
    'deductionId', v_deduction_id
  );
END;
$$;

-- 4. Single-use TTL-bound paid credit & free daily slot refund / finalization helpers
CREATE OR REPLACE FUNCTION public.refund_ai_credit(
  p_deduction_id uuid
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
  v_ded public.ai_credit_deductions%ROWTYPE;
  v_target_date date;
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
  v_free_used integer := 0;
BEGIN
  IF v_uid IS NULL OR p_deduction_id IS NULL THEN
    RETURN jsonb_build_object('refunded', false, 'reason', 'invalid_request');
  END IF;

  SELECT *
  INTO v_ded
  FROM public.ai_credit_deductions d
  WHERE d.id = p_deduction_id
    AND d.user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('refunded', false, 'reason', 'not_found');
  END IF;

  IF v_ded.status <> 'pending' OR v_ded.expires_at < v_now THEN
    RETURN jsonb_build_object('refunded', false, 'reason', 'already_finalized_or_expired');
  END IF;

  UPDATE public.ai_credit_deductions
  SET status = 'refunded'
  WHERE id = p_deduction_id;

  v_target_date := COALESCE(v_ded.usage_date, (v_ded.created_at AT TIME ZONE 'Asia/Kolkata')::date);

  IF v_ded.kind = 'paper' THEN
    UPDATE public.user_ai_credits
    SET paper_credits = paper_credits + 1,
        updated_at = v_now
    WHERE user_id = v_uid
    RETURNING paper_credits, eval_credits INTO v_paper_credits, v_eval_credits;
  ELSIF v_ded.kind = 'eval' THEN
    UPDATE public.user_ai_credits
    SET eval_credits = eval_credits + 1,
        updated_at = v_now
    WHERE user_id = v_uid
    RETURNING paper_credits, eval_credits INTO v_paper_credits, v_eval_credits;

    UPDATE public.ai_eval_usage
    SET last_evaluated_at = NULL
    WHERE user_id = v_uid
      AND usage_date = v_target_date;
  ELSIF v_ded.kind = 'eval_free' THEN
    UPDATE public.ai_eval_usage
    SET eval_count = GREATEST(0, eval_count - 1),
        last_evaluated_at = NULL
    WHERE user_id = v_uid
      AND usage_date = v_target_date
    RETURNING eval_count INTO v_free_used;

    SELECT
      COALESCE(c.paper_credits, 0),
      COALESCE(c.eval_credits, 0)
    INTO v_paper_credits, v_eval_credits
    FROM public.user_ai_credits c
    WHERE c.user_id = v_uid;
  END IF;

  RETURN jsonb_build_object(
    'refunded', true,
    'kind', v_ded.kind,
    'freeUsed', COALESCE(v_free_used, 0),
    'paperCredits', COALESCE(v_paper_credits, 0),
    'evalCredits', COALESCE(v_eval_credits, 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_ai_credit_deduction(
  p_deduction_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL OR p_deduction_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.ai_credit_deductions
  SET status = 'finalized'
  WHERE id = p_deduction_id
    AND user_id = v_uid
    AND status = 'pending';

  RETURN FOUND;
END;
$$;

-- 5. Read-only wallet & recent orders lookup for auth.uid()
CREATE OR REPLACE FUNCTION public.get_user_ai_wallet()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
  v_lifetime_papers integer := 0;
  v_lifetime_evals integer := 0;
  v_recent_orders jsonb := '[]'::jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  SELECT
    COALESCE(c.paper_credits, 0),
    COALESCE(c.eval_credits, 0),
    COALESCE(c.lifetime_papers_purchased, 0),
    COALESCE(c.lifetime_evals_purchased, 0)
  INTO v_paper_credits, v_eval_credits, v_lifetime_papers, v_lifetime_evals
  FROM public.user_ai_credits c
  WHERE c.user_id = v_uid;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', o.id,
        'packId', o.pack_id,
        'amountPaise', o.amount_paise,
        'paperCreditsGranted', o.paper_credits_granted,
        'evalCreditsGranted', o.eval_credits_granted,
        'status', o.status,
        'creditedAt', o.credited_at,
        'createdAt', o.created_at
      )
      ORDER BY o.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_recent_orders
  FROM (
    SELECT *
    FROM public.billing_orders bo
    WHERE bo.user_id = v_uid
    ORDER BY bo.created_at DESC
    LIMIT 5
  ) o;

  RETURN jsonb_build_object(
    'paperCredits', COALESCE(v_paper_credits, 0),
    'evalCredits', COALESCE(v_eval_credits, 0),
    'lifetimePapersPurchased', COALESCE(v_lifetime_papers, 0),
    'lifetimeEvalsPurchased', COALESCE(v_lifetime_evals, 0),
    'recentOrders', COALESCE(v_recent_orders, '[]'::jsonb)
  );
END;
$$;

-- 6. Idempotent Razorpay Webhook Order Fulfillment — STRICTLY service_role ONLY!
CREATE OR REPLACE FUNCTION public.fulfill_billing_order(
  p_payment_link_id text,
  p_razorpay_payment_id text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_link_id text := trim(COALESCE(p_payment_link_id, ''));
  v_pay_id text := NULLIF(trim(COALESCE(p_razorpay_payment_id, '')), '');
  v_order public.billing_orders%ROWTYPE;
  v_paper_credits integer := 0;
  v_eval_credits integer := 0;
BEGIN
  IF v_link_id = '' THEN
    RAISE EXCEPTION 'Missing p_payment_link_id';
  END IF;

  SELECT *
  INTO v_order
  FROM public.billing_orders bo
  WHERE bo.razorpay_payment_link_id = v_link_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 'order_not_found',
      'paymentLinkId', v_link_id
    );
  END IF;

  IF v_order.status = 'paid' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'status', 'already_credited',
      'orderId', v_order.id,
      'userId', v_order.user_id,
      'creditedAt', v_order.credited_at
    );
  END IF;

  UPDATE public.billing_orders
  SET status = 'paid',
      razorpay_payment_id = COALESCE(v_pay_id, razorpay_payment_id),
      credited_at = v_now
  WHERE id = v_order.id;

  INSERT INTO public.user_ai_credits (
    user_id,
    paper_credits,
    eval_credits,
    lifetime_papers_purchased,
    lifetime_evals_purchased,
    updated_at
  )
  VALUES (
    v_order.user_id,
    v_order.paper_credits_granted,
    v_order.eval_credits_granted,
    v_order.paper_credits_granted,
    v_order.eval_credits_granted,
    v_now
  )
  ON CONFLICT (user_id) DO UPDATE
  SET paper_credits = public.user_ai_credits.paper_credits + EXCLUDED.paper_credits,
      eval_credits = public.user_ai_credits.eval_credits + EXCLUDED.eval_credits,
      lifetime_papers_purchased = public.user_ai_credits.lifetime_papers_purchased + EXCLUDED.lifetime_papers_purchased,
      lifetime_evals_purchased = public.user_ai_credits.lifetime_evals_purchased + EXCLUDED.lifetime_evals_purchased,
      updated_at = v_now
  RETURNING paper_credits, eval_credits INTO v_paper_credits, v_eval_credits;

  RETURN jsonb_build_object(
    'ok', true,
    'status', 'credited',
    'orderId', v_order.id,
    'userId', v_order.user_id,
    'paperCreditsGranted', v_order.paper_credits_granted,
    'evalCreditsGranted', v_order.eval_credits_granted,
    'paperCredits', v_paper_credits,
    'evalCredits', v_eval_credits,
    'aiReservePaise', v_order.ai_reserve_paise
  );
END;
$$;

-- Function execution permissions (strictly least privilege)
REVOKE ALL ON FUNCTION public.get_ai_eval_quota(integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_ai_eval_quota(integer, integer, integer) TO authenticated;

REVOKE ALL ON FUNCTION public.consume_ai_eval_quota(integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_ai_eval_quota(integer, integer, integer) TO authenticated;

REVOKE ALL ON FUNCTION public.consume_paid_paper_credit(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_paid_paper_credit(integer) TO authenticated;

REVOKE ALL ON FUNCTION public.refund_ai_credit(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.refund_ai_credit(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.finalize_ai_credit_deduction(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalize_ai_credit_deduction(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.get_user_ai_wallet() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_ai_wallet() TO authenticated;

-- CRITICAL: fulfill_billing_order is locked exclusively to service_role (NEVER anon or authenticated)
REVOKE ALL ON FUNCTION public.fulfill_billing_order(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fulfill_billing_order(text, text) TO service_role;
