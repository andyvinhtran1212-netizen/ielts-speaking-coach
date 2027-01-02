-- 524_course_test_release_rpcs.sql — COURSETESTRELEASE-0082 (item 752, G11-T23).
--
-- PROVISIONAL number (spec label: 474). Uses 524 because it depends on
-- public.course_result_releases (522) and public.cohorts.instructor_id (441);
-- per backend/migrations/README.md a migration may depend only on lower numbers.
-- Re-check register.tsv / open PRs before opening the PR.
--
-- Creates:
--   1. public.course_release_job_heartbeat (RLS on, no client policy, backend-only)
--   2. public.fn_course_result_release_core (internal only — REVOKE ALL from
--      PUBLIC, anon, authenticated AND service_role)
--   3. public.fn_course_result_release (service_role only; actor verified from
--      public.users + public.cohorts.instructor_id)
--   4. public.fn_course_result_schedule (service_role only; advisory lock before write)
--   5. public.fn_course_result_run_schedules (service_role only; records heartbeat,
--      processes due assignments in ascending id order with advisory lock before
--      re-reading schedule and clearing schedule last)
--   6. public.fn_course_release_mode_set (service_role only; locks assignment row
--      and re-checks release_mode_locked_at and submitted items)
--
-- Lock order rule (plan.md 5.5.2 / 5.5.7):
--   - Advisory lock `hashtextextended('course_release:' || assignment_id::text, 0)`
--     is ALWAYS taken before any row lock.
--   - Release core NEVER holds FOR UPDATE / FOR SHARE on class_assignments: it
--     reads class_assignments unlocked, locks eligible class_assignment_items
--     with `ORDER BY id FOR KEY SHARE`, then inserts release rows in id order.
--   - Never call `auth.role()` inside `_core` (internal helper).
--
-- Depends on: 441, 473, 522.
-- Rollback: backend/migrations/rollback/524_course_test_release_rpcs.sql.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Heartbeat table (plan.md 5.5.7, Andy #20) ─────────────────────────────
CREATE TABLE IF NOT EXISTS public.course_release_job_heartbeat (
    job text PRIMARY KEY,
    last_run_at timestamptz NOT NULL
);

ALTER TABLE public.course_release_job_heartbeat ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.course_release_job_heartbeat FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.course_release_job_heartbeat TO service_role;

-- ── 2. Internal release core (revoked from service_role too) ─────────────────
CREATE OR REPLACE FUNCTION public.fn_course_result_release_core(
    p_released_by uuid,
    p_assignment_id uuid,
    p_student_ids uuid[],
    p_level text,
    p_note text,
    p_request_key text,
    p_source text,
    p_cutoff_at timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_asg record;
    v_rank smallint;
    v_item record;
    v_existing_rank smallint;
    v_released integer := 0;
    v_upgraded integer := 0;
    v_skipped_unsub integer := 0;
    v_skipped_same integer := 0;
    v_skipped_not_in_class integer := 0;
    v_item_ids uuid[];
    v_sid uuid;
BEGIN
    IF p_assignment_id IS NULL OR p_request_key IS NULL OR pg_catalog.btrim(p_request_key) = '' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_release_argument';
    END IF;
    IF p_level IS NULL OR p_level NOT IN ('score', 'score_correctness', 'full') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_level';
    END IF;
    IF p_source NOT IN ('manual_class', 'manual_learner', 'schedule') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_source';
    END IF;
    IF p_note IS NOT NULL AND pg_catalog.char_length(p_note) > 2000 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'note_too_long';
    END IF;

    v_rank := CASE p_level
        WHEN 'score' THEN 1
        WHEN 'score_correctness' THEN 2
        ELSE 3
    END;

    -- Read assignment unlocked (mode is locked after first submission; no FOR SHARE
    -- so timed-session starts holding FOR UPDATE on items cannot deadlock).
    SELECT id, result_release_mode
      INTO v_asg
      FROM public.class_assignments
     WHERE id = p_assignment_id;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;
    IF v_asg.result_release_mode IS DISTINCT FROM 'teacher_release' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_release_mode');
    END IF;

    -- Replay guard: if this request_key already wrote rows for this assignment, return early.
    IF EXISTS (
        SELECT 1
          FROM public.course_result_releases r
         WHERE r.assignment_id = p_assignment_id
           AND r.request_key = p_request_key
    ) THEN
        RETURN pg_catalog.jsonb_build_object(
            'status', 'ok',
            'replayed', true,
            'released', (
                SELECT pg_catalog.count(*) FROM public.course_result_releases r
                 WHERE r.assignment_id = p_assignment_id AND r.request_key = p_request_key
                   AND NOT EXISTS (SELECT 1 FROM public.course_result_releases lower_r
                                    WHERE lower_r.item_id = r.item_id
                                      AND lower_r.level_rank < r.level_rank)
            ),
            'upgraded', (
                SELECT pg_catalog.count(*) FROM public.course_result_releases r
                 WHERE r.assignment_id = p_assignment_id AND r.request_key = p_request_key
                   AND EXISTS (SELECT 1 FROM public.course_result_releases lower_r
                                WHERE lower_r.item_id = r.item_id
                                  AND lower_r.level_rank < r.level_rank)
            ),
            'skipped_not_submitted', 0,
            'skipped_same_or_higher', 0,
            'skipped_not_in_class', 0
        );
    END IF;

    -- Count requested student_ids that are not in this assignment.
    IF p_student_ids IS NOT NULL THEN
        FOREACH v_sid IN ARRAY p_student_ids LOOP
            IF NOT EXISTS (
                SELECT 1
                  FROM public.class_assignment_items i
                 WHERE i.assignment_id = p_assignment_id
                   AND i.student_id = v_sid
            ) THEN
                v_skipped_not_in_class := v_skipped_not_in_class + 1;
            END IF;
        END LOOP;
    END IF;

    -- Count unsubmitted items in scope (without locking them).
    SELECT pg_catalog.count(*)::integer
      INTO v_skipped_unsub
      FROM public.class_assignment_items i
     WHERE i.assignment_id = p_assignment_id
       AND (p_student_ids IS NULL OR i.student_id = ANY(p_student_ids))
       AND i.submitted_at IS NULL;

    -- Hard lock-order rule (plan.md 5.5.2): lock ALL eligible items FIRST with
    -- FOR KEY SHARE in ascending id order, BEFORE any INSERT triggers implicit
    -- FK FOR KEY SHARE on class_assignments.
    SELECT pg_catalog.array_agg(sub.id ORDER BY sub.id)
      INTO v_item_ids
      FROM (
          SELECT i.id
            FROM public.class_assignment_items i
           WHERE i.assignment_id = p_assignment_id
             AND (p_student_ids IS NULL OR i.student_id = ANY(p_student_ids))
             AND i.submitted_at IS NOT NULL
             AND (p_cutoff_at IS NULL OR i.submitted_at <= p_cutoff_at)
           ORDER BY i.id
           FOR KEY SHARE
      ) sub;

    IF v_item_ids IS NOT NULL THEN
        FOR v_item IN
            SELECT i.id, i.student_id
              FROM public.class_assignment_items i
             WHERE i.id = ANY(v_item_ids)
             ORDER BY i.id
        LOOP
            SELECT pg_catalog.max(r.level_rank)
              INTO v_existing_rank
              FROM public.course_result_releases r
             WHERE r.item_id = v_item.id;

            IF v_existing_rank IS NOT NULL AND v_existing_rank >= v_rank THEN
                v_skipped_same := v_skipped_same + 1;
                CONTINUE;
            END IF;

            INSERT INTO public.course_result_releases (
                assignment_id, item_id, student_id, level, level_rank,
                source, note, released_by, request_key
            )
            VALUES (
                p_assignment_id, v_item.id, v_item.student_id, p_level, v_rank,
                p_source, p_note, p_released_by, p_request_key
            )
            ON CONFLICT (item_id, level_rank) DO NOTHING;

            IF NOT FOUND THEN
                v_skipped_same := v_skipped_same + 1;
            ELSIF v_existing_rank IS NULL THEN
                v_released := v_released + 1;
            ELSE
                v_upgraded := v_upgraded + 1;
            END IF;
        END LOOP;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'ok',
        'released', v_released,
        'upgraded', v_upgraded,
        'skipped_not_submitted', v_skipped_unsub,
        'skipped_same_or_higher', v_skipped_same,
        'skipped_not_in_class', v_skipped_not_in_class
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_result_release_core(uuid, uuid, uuid[], text, text, text, text, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. Public RPC: fn_course_result_release (service_role only) ──────────────
CREATE OR REPLACE FUNCTION public.fn_course_result_release(
    p_actor_user_id uuid,
    p_assignment_id uuid,
    p_student_ids uuid[],
    p_level text,
    p_note text,
    p_request_key text,
    p_source text,
    p_cutoff_at timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_role text;
    v_is_authorized boolean := false;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'insufficient_privilege';
    END IF;
    IF p_source = 'schedule' THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_source';
    END IF;

    -- Actor authorization matches staff_guard.resolve_staff + staff_scope._teacher_cohorts
    -- (public.users active & not suspended; instructor must own cohorts.instructor_id).
    SELECT u.role
      INTO v_role
      FROM public.users u
     WHERE u.id = p_actor_user_id
       AND u.is_active IS TRUE
       AND u.suspended_at IS NULL;

    IF v_role = 'admin' THEN
        v_is_authorized := true;
    ELSIF v_role = 'instructor' THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.class_assignments a
              JOIN public.cohorts c ON c.id = a.cohort_id
             WHERE a.id = p_assignment_id
               AND c.instructor_id = p_actor_user_id
        ) INTO v_is_authorized;
    END IF;

    IF NOT v_is_authorized THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;

    -- Advisory lock FIRST (before any row lock), serializing concurrent releases and schedules.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('course_release:' || p_assignment_id::text, 0)
    );

    RETURN public.fn_course_result_release_core(
        p_actor_user_id, p_assignment_id, p_student_ids, p_level,
        p_note, p_request_key, p_source, p_cutoff_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_result_release(uuid, uuid, uuid[], text, text, text, text, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_course_result_release(uuid, uuid, uuid[], text, text, text, text, timestamptz)
    TO service_role;

-- ── 4. Public RPC: fn_course_result_schedule (service_role only) ─────────────
CREATE OR REPLACE FUNCTION public.fn_course_result_schedule(
    p_actor_user_id uuid,
    p_assignment_id uuid,
    p_at timestamptz,
    p_level text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_role text;
    v_is_authorized boolean := false;
    v_asg record;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'insufficient_privilege';
    END IF;

    SELECT u.role
      INTO v_role
      FROM public.users u
     WHERE u.id = p_actor_user_id
       AND u.is_active IS TRUE
       AND u.suspended_at IS NULL;

    IF v_role = 'admin' THEN
        v_is_authorized := true;
    ELSIF v_role = 'instructor' THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.class_assignments a
              JOIN public.cohorts c ON c.id = a.cohort_id
             WHERE a.id = p_assignment_id
               AND c.instructor_id = p_actor_user_id
        ) INTO v_is_authorized;
    END IF;

    IF NOT v_is_authorized THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('course_release:' || p_assignment_id::text, 0)
    );

    SELECT id, result_release_mode
      INTO v_asg
      FROM public.class_assignments
     WHERE id = p_assignment_id;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;
    IF v_asg.result_release_mode IS DISTINCT FROM 'teacher_release' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_release_mode');
    END IF;

    IF p_at IS NULL THEN
        UPDATE public.class_assignments
           SET release_scheduled_at = NULL,
               release_schedule_level = NULL
         WHERE id = p_assignment_id;
        RETURN pg_catalog.jsonb_build_object('status', 'cancelled');
    END IF;

    IF p_level IS NULL OR p_level NOT IN ('score', 'score_correctness', 'full') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_level';
    END IF;
    IF p_at <= pg_catalog.now() THEN
        RETURN pg_catalog.jsonb_build_object('status', 'in_past');
    END IF;

    UPDATE public.class_assignments
       SET release_scheduled_at = p_at,
           release_schedule_level = p_level
     WHERE id = p_assignment_id;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'scheduled',
        'release_scheduled_at', p_at,
        'release_schedule_level', p_level
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_result_schedule(uuid, uuid, timestamptz, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_course_result_schedule(uuid, uuid, timestamptz, text)
    TO service_role;

-- ── 5. Public RPC: fn_course_result_run_schedules (service_role only) ────────
CREATE OR REPLACE FUNCTION public.fn_course_result_run_schedules(
    p_limit integer DEFAULT 200
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_ids uuid[];
    v_id uuid;
    v_at timestamptz;
    v_level text;
    v_res jsonb;
    v_assignments integer := 0;
    v_released integer := 0;
    v_failed integer := 0;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'insufficient_privilege';
    END IF;

    -- Fixed ascending id order prevents deadlocks across overlapping job runs.
    SELECT pg_catalog.array_agg(sub.id ORDER BY sub.id)
      INTO v_ids
      FROM (
          SELECT a.id
            FROM public.class_assignments a
           WHERE a.result_release_mode = 'teacher_release'
             AND a.release_scheduled_at IS NOT NULL
             AND a.release_scheduled_at <= pg_catalog.now()
           ORDER BY a.id
           LIMIT greatest(1, least(coalesce(p_limit, 200), 1000))
      ) sub;

    IF v_ids IS NOT NULL THEN
        FOREACH v_id IN ARRAY v_ids LOOP
            -- M9: isolate per-assignment failures so one bad row never aborts
            -- the whole batch or stalls course_release_job_heartbeat.
            BEGIN
                PERFORM pg_catalog.pg_advisory_xact_lock(
                    pg_catalog.hashtextextended('course_release:' || v_id::text, 0)
                );

                -- Re-read unlocked AFTER advisory lock so concurrent cancel/reschedule wins cleanly.
                SELECT a.release_scheduled_at, a.release_schedule_level
                  INTO v_at, v_level
                  FROM public.class_assignments a
                 WHERE a.id = v_id;

                IF v_at IS NULL OR v_level IS NULL OR v_at > pg_catalog.now() THEN
                    CONTINUE;
                END IF;

                v_res := public.fn_course_result_release_core(
                    NULL,
                    v_id,
                    NULL,
                    v_level,
                    NULL,
                    'schedule:' || v_id::text || ':' || extract(epoch FROM v_at)::bigint::text,
                    'schedule',
                    v_at
                );

                -- Clear schedule LAST (after inserting release rows) and CAS on exact processed version.
                UPDATE public.class_assignments
                   SET release_scheduled_at = NULL,
                       release_schedule_level = NULL
                 WHERE id = v_id
                   AND release_scheduled_at = v_at
                   AND release_schedule_level = v_level;

                v_assignments := v_assignments + 1;
                v_released := v_released
                    + coalesce((v_res ->> 'released')::integer, 0)
                    + coalesce((v_res ->> 'upgraded')::integer, 0);
            EXCEPTION WHEN OTHERS THEN
                v_failed := v_failed + 1;
                RAISE WARNING '[course-release-schedule] assignment=% sqlstate=%', v_id, SQLSTATE;
            END;
        END LOOP;
    END IF;

    INSERT INTO public.course_release_job_heartbeat (job, last_run_at)
    VALUES ('course_release_schedule', pg_catalog.now())
    ON CONFLICT (job) DO UPDATE SET last_run_at = EXCLUDED.last_run_at;

    RETURN pg_catalog.jsonb_build_object(
        'assignments', v_assignments,
        'released', v_released,
        'failed', v_failed
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_result_run_schedules(integer)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_course_result_run_schedules(integer)
    TO service_role;

-- ── 6. Public RPC: fn_course_release_mode_set (service_role only) ────────────
CREATE OR REPLACE FUNCTION public.fn_course_release_mode_set(
    p_actor_user_id uuid,
    p_assignment_id uuid,
    p_mode text,
    p_default_level text DEFAULT NULL,
    p_expected_at timestamptz DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_role text;
    v_is_authorized boolean := false;
    v_asg record;
    v_updated public.class_assignments%ROWTYPE;
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'insufficient_privilege';
    END IF;
    IF p_mode IS NULL OR p_mode NOT IN ('immediate', 'teacher_release') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_release_mode';
    END IF;
    IF p_default_level IS NOT NULL AND p_default_level NOT IN ('score', 'score_correctness', 'full') THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'invalid_level';
    END IF;

    SELECT u.role
      INTO v_role
      FROM public.users u
     WHERE u.id = p_actor_user_id
       AND u.is_active IS TRUE
       AND u.suspended_at IS NULL;

    IF v_role = 'admin' THEN
        v_is_authorized := true;
    ELSIF v_role = 'instructor' THEN
        SELECT EXISTS (
            SELECT 1
              FROM public.class_assignments a
              JOIN public.cohorts c ON c.id = a.cohort_id
             WHERE a.id = p_assignment_id
               AND c.instructor_id = p_actor_user_id
        ) INTO v_is_authorized;
    END IF;

    IF NOT v_is_authorized THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;

    -- Lock assignment row FIRST (no advisory lock here, so no lock cycle).
    SELECT *
      INTO v_asg
      FROM public.class_assignments
     WHERE id = p_assignment_id
     FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;
    IF v_asg.skill IS DISTINCT FROM 'course'
       OR (v_asg.content_config ->> 'completion_mode') IS DISTINCT FROM 'single_attempt' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'not_eligible');
    END IF;

    IF v_asg.result_release_mode IS DISTINCT FROM p_mode THEN
        IF v_asg.release_mode_locked_at IS NOT NULL OR EXISTS (
            SELECT 1
              FROM public.class_assignment_items i
             WHERE i.assignment_id = p_assignment_id
               AND i.submitted_at IS NOT NULL
        ) THEN
            RETURN pg_catalog.jsonb_build_object('status', 'locked');
        END IF;
    END IF;

    -- M11: switching to immediate clears any pending release schedule atomically.
    UPDATE public.class_assignments
       SET result_release_mode = p_mode,
           release_default_level = p_default_level,
           release_expected_at = p_expected_at,
           -- A schedule left behind would fire if the mode is switched back.
           release_scheduled_at = CASE WHEN p_mode = 'teacher_release' THEN release_scheduled_at END,
           release_schedule_level = CASE WHEN p_mode = 'teacher_release' THEN release_schedule_level END
     WHERE id = p_assignment_id
     RETURNING * INTO v_updated;

    RETURN pg_catalog.jsonb_build_object(
        'status', 'updated',
        'assignment', pg_catalog.to_jsonb(v_updated)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_release_mode_set(uuid, uuid, text, text, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_course_release_mode_set(uuid, uuid, text, text, timestamptz)
    TO service_role;

-- ── Postconditions ───────────────────────────────────────────────────────────
DO $postcondition$
DECLARE
    v_hb regclass := 'public.course_release_job_heartbeat'::regclass;
    v_core regprocedure := 'public.fn_course_result_release_core(uuid,uuid,uuid[],text,text,text,text,timestamptz)'::regprocedure;
    v_fn regprocedure;
BEGIN
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_hb) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '524 postcondition: RLS off on heartbeat';
    END IF;
    IF has_table_privilege('anon', v_hb, 'SELECT, INSERT, UPDATE, DELETE')
       OR has_table_privilege('authenticated', v_hb, 'SELECT, INSERT, UPDATE, DELETE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '524 postcondition: client privilege on heartbeat';
    END IF;

    IF has_function_privilege('anon', v_core, 'EXECUTE')
       OR has_function_privilege('authenticated', v_core, 'EXECUTE')
       OR has_function_privilege('service_role', v_core, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '524 postcondition: core RPC must not be executable by clients or service_role';
    END IF;

    FOREACH v_fn IN ARRAY ARRAY[
        v_core,
        'public.fn_course_result_release(uuid,uuid,uuid[],text,text,text,text,timestamptz)'::regprocedure,
        'public.fn_course_result_schedule(uuid,uuid,timestamptz,text)'::regprocedure,
        'public.fn_course_result_run_schedules(integer)'::regprocedure,
        'public.fn_course_release_mode_set(uuid,uuid,text,text,timestamptz)'::regprocedure
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc
             WHERE oid = v_fn
               AND prosecdef
               AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '524 postcondition: definer/search_path mismatch';
        END IF;
        IF has_function_privilege('anon', v_fn, 'EXECUTE')
           OR has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '524 postcondition: client EXECUTE grant';
        END IF;
    END LOOP;
END;
$postcondition$;

COMMIT;
