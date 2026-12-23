-- G11-T08 / NOTIFY-0079 (Mục 750 PR 1 · D-926, D-912):
-- Learner notifications schema, broadcast queue, dedupe keys, email prefs,
-- and service_role-only transactional RPCs.
--
-- Scope notes:
--   - Backend-only (spec 0039/0079): RLS enabled on every table with zero
--     anon/authenticated policies; direct table privileges revoked from
--     PUBLIC, anon and authenticated.
--   - Every function uses SECURITY DEFINER with search_path ending in pg_temp
--     (SVCPRIV-0042 / migration 358 invariant) and EXECUTE restricted strictly
--     to service_role.
--   - No foreign keys to G04/0082 tables (they may not be applied yet).
--   - Data retention / erasure (ACCOUNTDATA-0100):
--       * learner_notifications.user_id -> ON DELETE CASCADE (delete on erasure)
--       * notification_email_prefs.user_id -> ON DELETE CASCADE (delete on erasure)
--       * notification_broadcasts.created_by -> ON DELETE RESTRICT (staff_actor)
--       * notification_broadcasts.audience -> JSON ids only (keep)
--       * notification_event_keys -> no user column; dedupe_key embeds ids and
--         is purged automatically by fn_notifications_purge(p_days) after
--         p_days + 30 days.
--
-- DO NOT APPLY WITHOUT EXPLICIT APPROVAL. Staging first under the advisory
-- lock runner after reviewer QUA; production requires separate approval.
-- Rollback: backend/migrations/rollback/470_learner_notifications.sql
-- (refuses once any notification_broadcasts row has status = 'sent' unless
-- SET aver.allow_notify_rollback = 'on' is run at session level BEFORE
-- running the rollback file, because the file opens its own BEGIN).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        RAISE EXCEPTION USING ERRCODE = '42704', MESSAGE = 'service_role_missing';
    END IF;
END $$;

-- 1. Staff broadcasts (created first because learner_notifications references it).
CREATE TABLE IF NOT EXISTS public.notification_broadcasts (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    created_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
    created_role text NOT NULL CHECK (created_role IN ('admin', 'instructor')),
    kind text NOT NULL CHECK (kind IN ('reminder', 'center_notice')),
    title text NOT NULL CHECK (pg_catalog.char_length(title) BETWEEN 1 AND 120),
    body text NOT NULL CHECK (pg_catalog.char_length(body) BETWEEN 1 AND 1000),
    audience jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(audience) = 'object'),
    channels text[] NOT NULL CHECK (
        channels <@ ARRAY['in_app', 'email']::text[]
        AND pg_catalog.cardinality(channels) >= 1
        AND 'in_app' = ANY(channels)
    ),
    scheduled_at timestamptz,
    status text NOT NULL DEFAULT 'scheduled'
        CHECK (status IN ('scheduled', 'sending', 'sent', 'cancelled', 'failed')),
    claimed_at timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    recipient_count integer CHECK (recipient_count IS NULL OR recipient_count >= 0),
    email_count integer CHECK (email_count IS NULL OR email_count >= 0),
    request_key text NOT NULL CHECK (pg_catalog.char_length(request_key) BETWEEN 8 AND 80),
    sent_at timestamptz,
    cancelled_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    UNIQUE (created_by, request_key)
);

CREATE INDEX IF NOT EXISTS ix_notification_broadcasts_queue
    ON public.notification_broadcasts (status, scheduled_at, created_at)
    WHERE status IN ('scheduled', 'sending');

-- 2. Learner in-app notifications.
CREATE TABLE IF NOT EXISTS public.learner_notifications (
    id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN (
        'assignment_new',
        'reminder',
        'center_notice',
        'due_soon',
        'overdue',
        'result_ready',
        'course_test_released',
        'enrollment_order',
        'credits_granted',
        'course_expiring',
        'course_expired',
        'credits_low',
        'credits_out',
        'mock_assigned',
        'mock_closing',
        'mock_result',
        'feedback_reply',
        'maintenance',
        'survey_open',
        'survey_reminder'
    )),
    severity text NOT NULL DEFAULT 'normal' CHECK (severity IN ('normal', 'warning')),
    target jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(target) = 'object'),
    params jsonb NOT NULL DEFAULT '{}'::jsonb
        CHECK (pg_catalog.jsonb_typeof(params) = 'object' AND pg_catalog.octet_length(params::text) <= 2000),
    group_key text CHECK (group_key IS NULL OR pg_catalog.char_length(group_key) <= 200),
    event_count integer NOT NULL DEFAULT 1 CHECK (event_count >= 1),
    last_event_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
    read_at timestamptz,
    broadcast_id uuid REFERENCES public.notification_broadcasts(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS ix_learner_notifications_user_recent
    ON public.learner_notifications (user_id, last_event_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS ix_learner_notifications_user_unread
    ON public.learner_notifications (user_id)
    WHERE read_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_learner_notifications_group_unread
    ON public.learner_notifications (user_id, kind, group_key)
    WHERE read_at IS NULL AND group_key IS NOT NULL AND severity = 'normal';

CREATE INDEX IF NOT EXISTS ix_learner_notifications_last_event_at
    ON public.learner_notifications (last_event_at);

-- 3. Event deduplication keys (no user column; dedupe_key embeds ids and is
--    automatically purged by fn_notifications_purge(p_days) after p_days + 30 days).
CREATE TABLE IF NOT EXISTS public.notification_event_keys (
    dedupe_key text PRIMARY KEY CHECK (pg_catalog.char_length(dedupe_key) BETWEEN 1 AND 200),
    notification_id uuid REFERENCES public.learner_notifications(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS ix_notification_event_keys_created_at
    ON public.notification_event_keys (created_at);

-- 4. Per-learner optional notification email preferences (absence of row = defaults true).
CREATE TABLE IF NOT EXISTS public.notification_email_prefs (
    user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    result_ready boolean NOT NULL DEFAULT true,
    course_expiring boolean NOT NULL DEFAULT true,
    staff_notice boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

-- RLS & strict backend-only table privileges.
ALTER TABLE public.notification_broadcasts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.learner_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_event_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_email_prefs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.notification_broadcasts FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.learner_notifications FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.notification_event_keys FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.notification_email_prefs FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_broadcasts TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.learner_notifications TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notification_event_keys TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notification_email_prefs TO service_role;

-- 5. Transactional notify RPC (idempotent by dedupe_key, serialised grouping for normal unread rows).
CREATE OR REPLACE FUNCTION public.fn_notify(
    p_user_id uuid,
    p_kind text,
    p_severity text,
    p_target jsonb,
    p_params jsonb,
    p_group_key text,
    p_dedupe_key text,
    p_broadcast_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_inserted_key text;
    v_notification_id uuid;
    v_now timestamptz := pg_catalog.now();
    v_params jsonb := COALESCE(p_params, '{}'::jsonb);
    v_severity text := COALESCE(p_severity, 'normal');
BEGIN
    IF p_user_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22004', MESSAGE = 'notify_user_id_required';
    END IF;
    IF p_dedupe_key IS NULL OR pg_catalog.char_length(p_dedupe_key) = 0 THEN
        RAISE EXCEPTION USING ERRCODE = '22004', MESSAGE = 'notify_dedupe_key_required';
    END IF;

    -- Step 1: claim dedupe_key atomically; duplicate exits before touching notifications.
    INSERT INTO public.notification_event_keys (dedupe_key, created_at)
    VALUES (p_dedupe_key, v_now)
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING dedupe_key INTO v_inserted_key;

    IF v_inserted_key IS NULL THEN
        RETURN pg_catalog.jsonb_build_object('status', 'duplicate', 'notification_id', NULL);
    END IF;

    -- Step 2: group normal unread events sharing (user_id, kind, group_key).
    -- Serialise concurrent callers on the same group to avoid unique_violation races.
    IF p_group_key IS NOT NULL AND v_severity = 'normal' THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended(
                'notify:' || p_user_id::text || ':' || p_kind || ':' || p_group_key,
                0
            )
        );

        UPDATE public.learner_notifications
        SET event_count = event_count + 1,
            last_event_at = v_now,
            params = v_params
        WHERE user_id = p_user_id
          AND kind = p_kind
          AND group_key = p_group_key
          AND read_at IS NULL
          AND severity = 'normal'
        RETURNING id INTO v_notification_id;

        IF v_notification_id IS NOT NULL THEN
            UPDATE public.notification_event_keys
            SET notification_id = v_notification_id
            WHERE dedupe_key = p_dedupe_key;
            RETURN pg_catalog.jsonb_build_object('status', 'grouped', 'notification_id', v_notification_id);
        END IF;
    END IF;

    -- Step 3: insert a new row; retry step 2 once if a concurrent insert hit the partial unique index.
    BEGIN
        INSERT INTO public.learner_notifications (
            user_id, kind, severity, target, params, group_key,
            event_count, last_event_at, broadcast_id, created_at
        )
        VALUES (
            p_user_id, p_kind, v_severity, p_target, v_params, p_group_key,
            1, v_now, p_broadcast_id, v_now
        )
        RETURNING id INTO v_notification_id;
    EXCEPTION WHEN unique_violation THEN
        IF p_group_key IS NULL OR v_severity <> 'normal' THEN
            RAISE;
        END IF;
        UPDATE public.learner_notifications
        SET event_count = event_count + 1,
            last_event_at = v_now,
            params = v_params
        WHERE user_id = p_user_id
          AND kind = p_kind
          AND group_key = p_group_key
          AND read_at IS NULL
          AND severity = 'normal'
        RETURNING id INTO v_notification_id;

        IF v_notification_id IS NULL THEN
            RAISE;
        END IF;

        UPDATE public.notification_event_keys
        SET notification_id = v_notification_id
        WHERE dedupe_key = p_dedupe_key;
        RETURN pg_catalog.jsonb_build_object('status', 'grouped', 'notification_id', v_notification_id);
    END;

    UPDATE public.notification_event_keys
    SET notification_id = v_notification_id
    WHERE dedupe_key = p_dedupe_key;

    RETURN pg_catalog.jsonb_build_object('status', 'created', 'notification_id', v_notification_id);
END $$;

REVOKE ALL ON FUNCTION public.fn_notify(uuid, text, text, jsonb, jsonb, text, text, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_notify(uuid, text, text, jsonb, jsonb, text, text, uuid)
    TO service_role;

-- 6. Batch notify RPC (max 500 items per call).
CREATE OR REPLACE FUNCTION public.fn_notify_batch(p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_item jsonb;
    v_res jsonb;
    v_status text;
    v_created integer := 0;
    v_grouped integer := 0;
    v_duplicate integer := 0;
BEGIN
    IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'notify_batch_must_be_array';
    END IF;
    IF pg_catalog.jsonb_array_length(p_items) > 500 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'notify_batch_too_large';
    END IF;

    FOR v_item IN
        SELECT value
        FROM pg_catalog.jsonb_array_elements(p_items)
        ORDER BY value->>'user_id', value->>'kind', value->>'group_key', value->>'dedupe_key'
    LOOP
        v_res := public.fn_notify(
            (v_item->>'user_id')::uuid,
            v_item->>'kind',
            COALESCE(v_item->>'severity', 'normal'),
            v_item->'target',
            COALESCE(v_item->'params', '{}'::jsonb),
            v_item->>'group_key',
            v_item->>'dedupe_key',
            CASE
                WHEN v_item->>'broadcast_id' IS NULL OR v_item->>'broadcast_id' = '' THEN NULL
                ELSE (v_item->>'broadcast_id')::uuid
            END
        );
        v_status := v_res->>'status';
        IF v_status = 'created' THEN
            v_created := v_created + 1;
        ELSIF v_status = 'grouped' THEN
            v_grouped := v_grouped + 1;
        ELSE
            v_duplicate := v_duplicate + 1;
        END IF;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'created', v_created,
        'grouped', v_grouped,
        'duplicate', v_duplicate
    );
END $$;

REVOKE ALL ON FUNCTION public.fn_notify_batch(jsonb)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_notify_batch(jsonb)
    TO service_role;

-- 7. Retention purge RPC: removes notifications older than p_days and
--    event dedupe keys older than p_days + 30.
CREATE OR REPLACE FUNCTION public.fn_notifications_purge(p_days integer)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_notifications_deleted integer := 0;
    v_event_keys_deleted integer := 0;
    v_now timestamptz := pg_catalog.now();
BEGIN
    IF p_days IS NULL OR p_days < 1 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'notify_purge_days_invalid';
    END IF;

    DELETE FROM public.learner_notifications
    WHERE last_event_at < v_now - pg_catalog.make_interval(days => p_days);
    GET DIAGNOSTICS v_notifications_deleted = ROW_COUNT;

    DELETE FROM public.notification_event_keys
    WHERE created_at < v_now - pg_catalog.make_interval(days => p_days + 30);
    GET DIAGNOSTICS v_event_keys_deleted = ROW_COUNT;

    RETURN pg_catalog.jsonb_build_object(
        'notifications_deleted', v_notifications_deleted,
        'event_keys_deleted', v_event_keys_deleted
    );
END $$;

REVOKE ALL ON FUNCTION public.fn_notifications_purge(integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_notifications_purge(integer)
    TO service_role;

-- Postconditions: verify tables, RLS, indexes, client denial, and function ACLs/search_path.
DO $$
DECLARE
    v_table text;
    v_fn text;
    v_tables text[] := ARRAY[
        'notification_broadcasts',
        'learner_notifications',
        'notification_event_keys',
        'notification_email_prefs'
    ];
    v_fns text[] := ARRAY[
        'public.fn_notify(uuid,text,text,jsonb,jsonb,text,text,uuid)',
        'public.fn_notify_batch(jsonb)',
        'public.fn_notifications_purge(integer)'
    ];
    v_oid oid;
    v_proconfig text[];
    v_sp text;
BEGIN
    FOREACH v_table IN ARRAY v_tables LOOP
        IF pg_catalog.to_regclass('public.' || v_table) IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '42P01', MESSAGE = 'notify_table_missing:' || v_table;
        END IF;
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = v_table AND c.relrowsecurity
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_rls_disabled:' || v_table;
        END IF;
        IF pg_catalog.has_table_privilege('anon', 'public.' || v_table, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
           OR pg_catalog.has_table_privilege('authenticated', 'public.' || v_table, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_table_client_privilege:' || v_table;
        END IF;
        IF NOT (
            pg_catalog.has_table_privilege('service_role', 'public.' || v_table, 'SELECT')
            AND pg_catalog.has_table_privilege('service_role', 'public.' || v_table, 'INSERT')
            AND pg_catalog.has_table_privilege('service_role', 'public.' || v_table, 'UPDATE')
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_table_service_missing:' || v_table;
        END IF;
    END LOOP;

    IF pg_catalog.to_regclass('public.uq_learner_notifications_group_unread') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '42P01', MESSAGE = 'notify_group_unique_index_missing';
    END IF;

    FOREACH v_fn IN ARRAY v_fns LOOP
        v_oid := pg_catalog.to_regprocedure(v_fn);
        IF v_oid IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '42883', MESSAGE = 'notify_fn_missing:' || v_fn;
        END IF;
        IF EXISTS (
               SELECT 1
               FROM pg_catalog.pg_proc p,
                    pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
               WHERE p.oid = v_oid AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
           )
           OR pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
           OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_fn_client_executable:' || v_fn;
        END IF;
        IF NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_fn_service_missing:' || v_fn;
        END IF;
        SELECT p.proconfig INTO v_proconfig
        FROM pg_catalog.pg_proc p
        WHERE p.oid = v_oid AND p.prosecdef;
        IF v_proconfig IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_fn_not_pinned_definer:' || v_fn;
        END IF;
        SELECT pg_catalog.substr(cfg, 13) INTO v_sp
        FROM pg_catalog.unnest(v_proconfig) AS cfg
        WHERE cfg LIKE 'search_path=%'
        LIMIT 1;
        IF v_sp IS NULL OR v_sp NOT LIKE '%pg_temp' THEN
            RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'notify_fn_search_path_invalid:' || v_fn;
        END IF;
    END LOOP;
END $$;

COMMIT;
