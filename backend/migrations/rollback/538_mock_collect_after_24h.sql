-- Rollback of migration 538 (Mục 1299 · MOCK-COLLECT-STUCK-AFTER-24H-1, D-1708).
-- Restores the migration 224 body of public.fn_guard_active_player_terminal_mutation()
-- while keeping search_path = pg_catalog, pg_temp from migration 358.
-- No DROP, no trigger edits, REVOKE ALL ... FROM PUBLIC, anon, authenticated.
--
-- VÙNG ĐỎ: requires Andy's explicit approval per environment before running.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $pre$
BEGIN
    IF pg_catalog.to_regprocedure('public.fn_guard_active_player_terminal_mutation()') IS NULL THEN
        RAISE EXCEPTION 'rollback_538_prerequisite_missing: fn_guard_active_player_terminal_mutation';
    END IF;
END;
$pre$;

CREATE OR REPLACE FUNCTION public.fn_guard_active_player_terminal_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
    old_status text := to_jsonb(OLD)->>'status';
    new_status text := to_jsonb(NEW)->>'status';
    expiry timestamptz;
    leaves_open_player boolean := false;
    links_learner_artifact boolean := false;
BEGIN
    IF old_status IS NOT DISTINCT FROM new_status THEN
        RETURN NEW;
    END IF;

    -- finalize-full-test updates all three rows in one statement.  Do not let
    -- a concurrent background completion/repair be regressed to submitted;
    -- raising aborts the entire three-row statement instead of leaving a
    -- partially advanced chain.
    IF TG_TABLE_NAME = 'sessions'
       AND new_status = 'submitted'
       AND old_status NOT IN ('in_progress', 'submitted') THEN
        RAISE EXCEPTION 'active_player_state_conflict' USING ERRCODE = '55000';
    END IF;

    IF TG_TABLE_NAME = 'writing_assignments' THEN
        expiry := NULLIF(
            to_jsonb(OLD)->>'renderer_affinity_expires_at', ''
        )::timestamptz;
        -- Student submit always links the newly-created essay in the same
        -- UPDATE. Admin has an explicit status override that intentionally
        -- does not fabricate an essay row; preserve that operational path
        -- even after the renderer lease expires.
        links_learner_artifact :=
            (to_jsonb(NEW)->>'essay_id') IS DISTINCT FROM
            (to_jsonb(OLD)->>'essay_id');
        leaves_open_player := old_status IN ('pending', 'in_progress')
            AND new_status IN ('submitted', 'graded', 'delivered')
            AND links_learner_artifact;
    ELSE
        expiry := NULLIF(to_jsonb(OLD)->>'resume_expires_at', '')::timestamptz;
        leaves_open_player := old_status = 'in_progress'
            AND (
                (TG_TABLE_NAME = 'sessions'
                 AND new_status IN ('submitted', 'completed'))
                OR (TG_TABLE_NAME IN (
                        'reading_test_attempts', 'listening_test_attempts'
                    )
                    AND new_status = 'submitted')
            );
    END IF;

    IF leaves_open_player AND (expiry IS NULL OR expiry <= now()) THEN
        RAISE EXCEPTION 'active_player_expired' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.fn_guard_active_player_terminal_mutation()
    FROM PUBLIC, anon, authenticated;

DO $postcondition$
DECLARE
    v_routine regprocedure := 'public.fn_guard_active_player_terminal_mutation()'::regprocedure;
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc p
         WHERE p.oid = v_routine
           AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = '538 rollback postcondition: search_path must stay pg_catalog, pg_temp';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc p
          CROSS JOIN LATERAL pg_catalog.aclexplode(
              coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
          ) a
         WHERE p.oid = v_routine AND a.grantee = 0
    )
       OR pg_catalog.has_function_privilege('anon', v_routine, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_routine, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = '538 rollback postcondition: PUBLIC/anon/authenticated must not hold EXECUTE';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_proc p
         WHERE p.oid = v_routine
           AND p.prosrc LIKE '%sitting_id%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = '538 rollback postcondition: sitting_id carve-out must be removed';
    END IF;
END;
$postcondition$;

COMMIT;
