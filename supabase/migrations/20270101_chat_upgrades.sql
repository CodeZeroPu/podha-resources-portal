-- ============================================================================
-- ICSE PoDha — Modern Study Chat Additive Migration (2027-01-01)
-- Adds Replies/Quotes, Emoji Reactions, and Own-Message Editing to public.chat_messages.
-- 100% Idempotent & Additive: safe to run repeatedly in Supabase SQL Editor.
-- ============================================================================

-- 1. ADDITIVE COLUMNS ON public.chat_messages
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reply_to_id uuid REFERENCES public.chat_messages(id) ON DELETE SET NULL;

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reply_preview jsonb;

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reactions jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS edited_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_chat_messages_reply_preview_size'
      AND conrelid = 'public.chat_messages'::regclass
  ) THEN
    ALTER TABLE public.chat_messages
      ADD CONSTRAINT chk_chat_messages_reply_preview_size
      CHECK (reply_preview IS NULL OR pg_column_size(reply_preview) <= 1024);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_chat_messages_reactions_shape'
      AND conrelid = 'public.chat_messages'::regclass
  ) THEN
    ALTER TABLE public.chat_messages
      ADD CONSTRAINT chk_chat_messages_reactions_shape
      CHECK (jsonb_typeof(reactions) = 'object' AND pg_column_size(reactions) <= 8192);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_chat_messages_reply_to
  ON public.chat_messages (reply_to_id)
  WHERE reply_to_id IS NOT NULL;

-- Ensure Realtime broadcasts full UPDATE & DELETE payloads on room-filtered channels
ALTER TABLE public.chat_messages REPLICA IDENTITY FULL;

-- 2. AUTHORITATIVE BEFORE-INSERT TRIGGER (Stamps profile name/role + server-verified reply quote)
CREATE OR REPLACE FUNCTION public.prepare_chat_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  prof record;
  parent_msg record;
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
  NEW.reactions := '{}'::jsonb;
  NEW.edited_at := NULL;

  IF NEW.reply_to_id IS NOT NULL THEN
    SELECT id, room, author_name, body
    INTO parent_msg
    FROM public.chat_messages
    WHERE id = NEW.reply_to_id;

    IF FOUND AND parent_msg.room = NEW.room THEN
      NEW.reply_preview := jsonb_build_object(
        'author', parent_msg.author_name,
        'snippet', left(parent_msg.body, 110)
      );
    ELSE
      NEW.reply_to_id := NULL;
      NEW.reply_preview := NULL;
    END IF;
  ELSE
    NEW.reply_preview := NULL;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prepare_chat_message ON public.chat_messages;
CREATE TRIGGER trg_prepare_chat_message
  BEFORE INSERT ON public.chat_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.prepare_chat_message();

-- 3. BEFORE-UPDATE TRIGGER (Protects immutable columns & stamps edited_at on owner body edits)
CREATE OR REPLACE FUNCTION public.protect_chat_message_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller_muted boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.room IS DISTINCT FROM OLD.room
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.author_name IS DISTINCT FROM OLD.author_name
     OR NEW.author_role IS DISTINCT FROM OLD.author_role
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.reply_to_id IS DISTINCT FROM OLD.reply_to_id
     OR NEW.reply_preview IS DISTINCT FROM OLD.reply_preview THEN
    RAISE EXCEPTION 'Forbidden: cannot modify immutable chat message metadata';
  END IF;

  IF auth.uid() IS NOT NULL THEN
    SELECT is_muted INTO caller_muted
    FROM public.profiles
    WHERE id = auth.uid();

    IF caller_muted IS DISTINCT FROM false THEN
      RAISE EXCEPTION 'Account is muted or missing profile';
    END IF;
  END IF;

  IF NEW.body IS DISTINCT FROM OLD.body THEN
    IF auth.uid() IS NOT NULL AND auth.uid() <> OLD.user_id THEN
      RAISE EXCEPTION 'Forbidden: only the author can edit message text';
    END IF;
    NEW.body := trim(NEW.body);
    IF char_length(NEW.body) < 1 OR char_length(NEW.body) > 300 THEN
      RAISE EXCEPTION 'Message body must be between 1 and 300 characters';
    END IF;
    NEW.edited_at := now();
  ELSE
    NEW.edited_at := OLD.edited_at;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_chat_message_update ON public.chat_messages;
CREATE TRIGGER trg_protect_chat_message_update
  BEFORE UPDATE ON public.chat_messages
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_chat_message_update();

-- 4. OWNER MESSAGE EDITING GRANT & RLS POLICY
GRANT UPDATE (body, edited_at) ON public.chat_messages TO authenticated;

DROP POLICY IF EXISTS "chat_messages_update_owner" ON public.chat_messages;
CREATE POLICY "chat_messages_update_owner"
  ON public.chat_messages
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() = user_id
    AND EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.is_muted = false
    )
  )
  WITH CHECK (
    auth.uid() = user_id
  );

-- 5. ATOMIC EMOJI REACTION TOGGLE RPC (Allows any unmuted student to react without row UPDATE privileges)
CREATE OR REPLACE FUNCTION public.toggle_chat_reaction(p_message_id uuid, p_emoji text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_uid_text text;
  v_is_muted boolean;
  v_reactions jsonb;
  v_users jsonb;
  v_updated_users jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required';
  END IF;

  IF p_emoji IS NULL OR p_emoji NOT IN ('👍', '❤️', '🔥', '😂', '🙏', '💯') THEN
    RAISE EXCEPTION 'Unsupported reaction emoji';
  END IF;

  SELECT is_muted INTO v_is_muted
  FROM public.profiles
  WHERE id = v_uid;

  IF NOT FOUND OR v_is_muted = true THEN
    RAISE EXCEPTION 'Account is muted or missing profile';
  END IF;

  v_uid_text := v_uid::text;

  SELECT COALESCE(reactions, '{}'::jsonb)
  INTO v_reactions
  FROM public.chat_messages
  WHERE id = p_message_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Message not found';
  END IF;

  v_users := COALESCE(v_reactions -> p_emoji, '[]'::jsonb);
  IF jsonb_typeof(v_users) <> 'array' THEN
    v_users := '[]'::jsonb;
  END IF;

  IF v_users ? v_uid_text THEN
    SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
    INTO v_updated_users
    FROM jsonb_array_elements_text(v_users) AS elem
    WHERE elem <> v_uid_text;
  ELSE
    IF jsonb_array_length(v_users) >= 200 THEN
      RETURN v_reactions;
    END IF;
    v_updated_users := v_users || to_jsonb(v_uid_text);
  END IF;

  IF jsonb_array_length(v_updated_users) = 0 THEN
    v_reactions := v_reactions - p_emoji;
  ELSE
    v_reactions := jsonb_set(v_reactions, ARRAY[p_emoji], v_updated_users, true);
  END IF;

  UPDATE public.chat_messages
  SET reactions = v_reactions
  WHERE id = p_message_id;

  RETURN v_reactions;
END;
$$;

REVOKE ALL ON FUNCTION public.toggle_chat_reaction(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.toggle_chat_reaction(uuid, text) TO authenticated;
