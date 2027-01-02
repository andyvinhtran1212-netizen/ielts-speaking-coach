-- Rollback of 392_activate_attempt_limit_5_per_15m.sql (ENROLL-0060 T09, 1419 / D-1897).
-- Restores migration 334's 10 attempts per rolling 10 minutes body while
-- preserving migration 358's search_path pin (pg_catalog, pg_temp) and
-- service_role-only EXECUTE grant. Existing rows in public.activation_attempts
-- are untouched.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        RAISE EXCEPTION 'service_role_missing';
    END IF;
    IF to_regclass('public.activation_attempts') IS NULL
       OR to_regprocedure('public.fn_activate_attempt_check(uuid)') IS NULL THEN
        RAISE EXCEPTION 'activate_attempt_objects_missing';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_activate_attempt_check(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    c_max    CONSTANT integer  := 10;
    c_window CONSTANT interval := interval '10 minutes';
    c_keep   CONSTANT interval := interval '1 day';
    v_now     timestamptz;
    v_count   integer;
    v_free_at timestamptz;
BEGIN
    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'activate_attempt_user_required' USING ERRCODE = '22004';
    END IF;
    -- The count below must see attempts committed while this call waited on
    -- the lock. Only READ COMMITTED takes a fresh snapshot per statement.
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'activate_attempt_check_requires_read_committed';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('activate-attempt:' || p_user_id::text, 0));
    v_now := pg_catalog.clock_timestamp();   -- after the wait, not before

    DELETE FROM public.activation_attempts
     WHERE user_id = p_user_id AND attempted_at < v_now - c_keep;

    SELECT count(*) INTO v_count
      FROM public.activation_attempts
     WHERE user_id = p_user_id AND attempted_at > v_now - c_window;

    IF v_count >= c_max THEN
        -- The window frees a slot when the (v_count - c_max + 1)-th oldest
        -- in-window attempt ages out.
        SELECT attempted_at + c_window INTO v_free_at
          FROM public.activation_attempts
         WHERE user_id = p_user_id AND attempted_at > v_now - c_window
         ORDER BY attempted_at
         OFFSET v_count - c_max LIMIT 1;
        RETURN pg_catalog.jsonb_build_object(
            'allowed', false,
            'retry_after_s', GREATEST(1, pg_catalog.ceil(
                EXTRACT(EPOCH FROM v_free_at - v_now))::integer));
    END IF;

    INSERT INTO public.activation_attempts (user_id, attempted_at) VALUES (p_user_id, v_now);
    RETURN pg_catalog.jsonb_build_object('allowed', true, 'retry_after_s', 0);
END $$;

REVOKE ALL ON FUNCTION public.fn_activate_attempt_check(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_activate_attempt_check(uuid) TO service_role;

DO $$
DECLARE
    v_fn    regprocedure := to_regprocedure('public.fn_activate_attempt_check(uuid)');
    v_role  text;
    v_priv  text;
BEGIN
    IF to_regclass('public.activation_attempts') IS NULL OR v_fn IS NULL THEN
        RAISE EXCEPTION 'activate_attempt_objects_missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc WHERE oid = v_fn AND prosecdef
          AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
        RAISE EXCEPTION 'activate_attempt_check_not_pinned_security_definer';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn AND p.proacl IS NULL)
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = v_fn AND a.grantee = 0) THEN
        RAISE EXCEPTION 'activate_attempt_check_public_executable';
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
                IF has_table_privilege(v_role, 'public.activation_attempts', v_priv) THEN
                    RAISE EXCEPTION 'activate_attempt_table_client_privilege: % %', v_role, v_priv;
                END IF;
            END LOOP;
            IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
                RAISE EXCEPTION 'activate_attempt_check_client_executable: %', v_role;
            END IF;
        END IF;
    END LOOP;
    IF NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'activate_attempt_check_not_service_executable';
    END IF;
END $$;

COMMIT;
