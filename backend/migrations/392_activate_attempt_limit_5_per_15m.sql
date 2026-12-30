-- Migration: 392_activate_attempt_limit_5_per_15m.sql
--
-- ENROLL-0060 T09 (1419 / D-1897, FR-032/033/051/058, plan 5.7).
-- Tightens public.fn_activate_attempt_check(p_user_id uuid) from migration
-- 334 (10 attempts per rolling 10 minutes) to 5 attempts per rolling 15
-- minutes per user, shared by POST /auth/activate and POST /auth/activate/preview.
--
-- Preserves 334's exact signature, VOLATILE SECURITY DEFINER, per-user
-- transaction advisory lock, 1-day pruning, READ COMMITTED guard, NULL guard,
-- and service_role-only EXECUTE grant. Keeps 358's search_path pin
-- (pg_catalog, pg_temp) so pg_temp is listed and last.
--
-- Order: apply ONLY after 334 (and 358 on hosted environments). File only —
-- not applied anywhere on merge. The backend (1419 Part 1) works before and
-- after 392 because its user-facing messages never hardcode window minutes.
--
-- Rollback: backend/migrations/rollback/392_activate_attempt_limit_5_per_15m.sql
-- restores 334's 10-per-10-minute body while keeping the post-358 search_path
-- pin (pg_catalog, pg_temp).
--
-- Postcheck (read-only; must return one row 't|t|f|f|t'):
--   SELECT p.prosecdef, p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'],
--          has_function_privilege('anon', p.oid, 'EXECUTE'),
--          has_function_privilege('authenticated', p.oid, 'EXECUTE'),
--          has_function_privilege('service_role', p.oid, 'EXECUTE')
--     FROM pg_proc p WHERE p.oid = 'public.fn_activate_attempt_check(uuid)'::regprocedure;

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- 0. Preconditions (abort if 334 or service_role is missing)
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

-- 1. Tighten limit: 5 attempts per rolling 15 minutes (was 10 per 10 minutes)
CREATE OR REPLACE FUNCTION public.fn_activate_attempt_check(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    c_max    CONSTANT integer  := 5;
    c_window CONSTANT interval := interval '15 minutes';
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

-- 2. Postconditions (abort the whole migration if any fails)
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
        SELECT 1 FROM pg_index i
         WHERE i.indrelid = 'public.activation_attempts'::regclass
           AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
                  FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
               = ARRAY['user_id', 'attempted_at']) THEN
        RAISE EXCEPTION 'activate_attempt_index_missing';
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.activation_attempts'::regclass) THEN
        RAISE EXCEPTION 'activate_attempt_rls_disabled';
    END IF;
    -- A NULL ACL is the default one, which lets PUBLIC execute.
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
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_fn AND prosecdef
                     AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
        RAISE EXCEPTION 'activate_attempt_check_not_pinned_security_definer';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
          JOIN pg_class c ON c.oid = 'public.activation_attempts'::regclass
          JOIN pg_roles r ON r.oid = p.proowner
         WHERE p.oid = v_fn
           AND (r.rolsuper OR r.rolbypassrls
                OR (p.proowner = c.relowner AND NOT c.relforcerowsecurity))) THEN
        RAISE EXCEPTION 'activate_attempt_check_owner_subject_to_rls';
    END IF;
END $$;

COMMIT;
