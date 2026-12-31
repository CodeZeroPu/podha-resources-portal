-- ============================================================================
-- ICSE PoDha — Step 2 Community & Personal Study Dashboard Schema
-- Safe & idempotent: can be executed repeatedly in the Supabase SQL Editor.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. TABLES & CONSTRAINTS
-- ----------------------------------------------------------------------------

-- 1.1 Public student profiles (NEVER stores user email addresses)
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name text NOT NULL CHECK (char_length(trim(display_name)) BETWEEN 2 AND 32),
  avatar_url text CHECK (avatar_url IS NULL OR avatar_url ~* '^https://'),
  role text NOT NULL DEFAULT 'student' CHECK (role IN ('student', 'admin')),
  is_muted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 1.2 Cloud-synced PDF bookmarks
CREATE TABLE IF NOT EXISTS public.user_bookmarks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  file_id text NOT NULL CHECK (char_length(trim(file_id)) BETWEEN 1 AND 256),
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 300),
  subject text,
  folder_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, file_id)
);

CREATE INDEX IF NOT EXISTS idx_user_bookmarks_user_created
  ON public.user_bookmarks (user_id, created_at DESC);

-- 1.3 Cloud-synced recently viewed PDFs
CREATE TABLE IF NOT EXISTS public.user_recents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  file_id text NOT NULL CHECK (char_length(trim(file_id)) BETWEEN 1 AND 256),
  title text NOT NULL CHECK (char_length(trim(title)) BETWEEN 1 AND 300),
  subject text,
  folder_path text,
  viewed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, file_id)
);

CREATE INDEX IF NOT EXISTS idx_user_recents_user_viewed
  ON public.user_recents (user_id, viewed_at DESC);

-- 1.4 Moderated real-time ICSE Study Chat messages
CREATE TABLE IF NOT EXISTS public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room text NOT NULL CHECK (room IN ('general', 'maths', 'physics', 'chemistry', 'other')),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  author_name text NOT NULL,
  author_role text NOT NULL DEFAULT 'student' CHECK (author_role IN ('student', 'admin')),
  body text NOT NULL CHECK (char_length(trim(body)) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_room_created
  ON public.chat_messages (room, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_created
  ON public.chat_messages (user_id, created_at DESC);

-- Required so Supabase Realtime room-filtered DELETE events broadcast old row columns cleanly
ALTER TABLE public.chat_messages REPLICA IDENTITY FULL;

-- ----------------------------------------------------------------------------
-- 2. SECURITY DEFINER HELPER & ANTI-SPOOFING TRIGGERS
-- ----------------------------------------------------------------------------

-- 2.1 Non-recursive admin check helper
CREATE OR REPLACE FUNCTION public.is_admin(uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = uid
      AND role = 'admin'
  );
$$;

-- 2.2 Auto-create profile row on Google/OAuth signup (no email copied)
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  raw_name text;
  clean_name text;
  raw_avatar text;
  clean_avatar text;
BEGIN
  raw_name := COALESCE(
    NEW.raw_user_meta_data->>'full_name',
    NEW.raw_user_meta_data->>'name',
    ''
  );
  clean_name := left(trim(raw_name), 32);
  IF char_length(clean_name) < 2 THEN
    clean_name := 'ICSE Student';
  END IF;

  raw_avatar := trim(COALESCE(
    NEW.raw_user_meta_data->>'avatar_url',
    NEW.raw_user_meta_data->>'picture',
    ''
  ));
  IF raw_avatar ~* '^https://' THEN
    clean_avatar := raw_avatar;
  ELSE
    clean_avatar := NULL;
  END IF;

  INSERT INTO public.profiles (id, display_name, avatar_url)
  VALUES (NEW.id, clean_name, clean_avatar)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- 2.3 Protect role & is_muted against privilege escalation (and prevent muting admins)
CREATE OR REPLACE FUNCTION public.protect_profile_moderation_fields()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  NEW.display_name := trim(NEW.display_name);

  IF auth.uid() IS NOT NULL AND NOT public.is_admin(auth.uid()) THEN
    IF NEW.role IS DISTINCT FROM OLD.role OR NEW.is_muted IS DISTINCT FROM OLD.is_muted THEN
      RAISE EXCEPTION 'Forbidden: only moderators can modify role or mute status';
    END IF;
  END IF;

  IF auth.uid() IS NOT NULL AND public.is_admin(auth.uid()) AND OLD.role = 'admin' AND NEW.is_muted = true THEN
    RAISE EXCEPTION 'Forbidden: moderators cannot mute other moderators';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_moderation_fields ON public.profiles;
CREATE TRIGGER trg_protect_profile_moderation_fields
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_moderation_fields();

-- 2.4 Authoritative chat message stamping (prevents name, badge, or timestamp spoofing)
CREATE OR REPLACE FUNCTION public.prepare_chat_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  prof record;
BEGIN
  SELECT display_name, role, is_muted
  INTO prof
  FROM public.profiles
  WHERE id = NEW.user_id;

  IF NOT FOUND OR prof.is_muted = true THEN
    RAISE EXCEPTION 'Account is muted or missing profile';
  END IF;

  NEW.author_name := prof.display_name;
  NEW.author_role := prof.role;
  NEW.body := trim(NEW.body);
  NEW.created_at := now();

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prepare_chat_message ON public.chat_messages;
CREATE TRIGGER trg_prepare_chat_message
  BEFORE INSERT ON public.chat_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.prepare_chat_message();

-- ----------------------------------------------------------------------------
-- 3. EXPLICIT LEAST-PRIVILEGE GRANTS & ROW LEVEL SECURITY (RLS)
-- ----------------------------------------------------------------------------

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_bookmarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_recents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

-- Schema & table privileges for Supabase Data API roles
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT ON public.profiles, public.chat_messages TO anon, authenticated;
GRANT UPDATE ON public.profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_bookmarks, public.user_recents TO authenticated;
GRANT INSERT, DELETE ON public.chat_messages TO authenticated;

-- 3.1 public.profiles policies
DROP POLICY IF EXISTS "profiles_select_public" ON public.profiles;
CREATE POLICY "profiles_select_public"
  ON public.profiles
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "profiles_update_self_or_admin" ON public.profiles;
CREATE POLICY "profiles_update_self_or_admin"
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() = id
    OR (public.is_admin(auth.uid()) AND role <> 'admin')
  )
  WITH CHECK (
    auth.uid() = id
    OR (public.is_admin(auth.uid()) AND role <> 'admin')
  );

-- 3.2 public.user_bookmarks policies
DROP POLICY IF EXISTS "user_bookmarks_owner_all" ON public.user_bookmarks;
CREATE POLICY "user_bookmarks_owner_all"
  ON public.user_bookmarks
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 3.3 public.user_recents policies
DROP POLICY IF EXISTS "user_recents_owner_all" ON public.user_recents;
CREATE POLICY "user_recents_owner_all"
  ON public.user_recents
  FOR ALL
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 3.4 public.chat_messages policies
DROP POLICY IF EXISTS "chat_messages_select_public" ON public.chat_messages;
CREATE POLICY "chat_messages_select_public"
  ON public.chat_messages
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "chat_messages_insert_rate_limited" ON public.chat_messages;
CREATE POLICY "chat_messages_insert_rate_limited"
  ON public.chat_messages
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.is_muted = false
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.chat_messages m
      WHERE m.user_id = auth.uid()
        AND m.created_at > now() - interval '4 seconds'
    )
  );

DROP POLICY IF EXISTS "chat_messages_delete_owner_or_admin" ON public.chat_messages;
CREATE POLICY "chat_messages_delete_owner_or_admin"
  ON public.chat_messages
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() = user_id
    OR public.is_admin(auth.uid())
  );

-- ----------------------------------------------------------------------------
-- 4. SUPABASE REALTIME PUBLICATION (IDEMPOTENT)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_publication
    WHERE pubname = 'supabase_realtime'
  ) AND NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'chat_messages'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_messages;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. OWNER MODERATOR PROMOTION (Run manually once after signing in)
-- ----------------------------------------------------------------------------
-- UPDATE public.profiles SET role = 'admin' WHERE id = '<YOUR-USER-UUID>';

-- ----------------------------------------------------------------------------
-- 6. STEP 3: PREP TRACKER & DAILY GOALS (IDEMPOTENT)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.user_prep_progress (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  progress_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings jsonb NOT NULL DEFAULT '{"internalMarks": 18, "includeSecondLang": true, "electiveName": "Computer Applications"}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_prep_progress_size CHECK (pg_column_size(progress_data) <= 131072)
);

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

ALTER TABLE public.user_prep_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_daily_goals ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_prep_progress, public.user_daily_goals TO authenticated;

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
