-- COURSETESTRELEASE-0082 (G11-T21 / Mục 752 · D-928, D-982):
-- Split step 2 migration 2/3 — course_result_releases table + lock triggers.
--
-- PROVISIONAL NUMBER (522): check backend/migrations/, register.tsv,
-- forward-policy.tsv and all open branches/PRs right before opening the PR.
-- Highest on origin/staging@b76953b26 is 516; 517-520 noted for other CI PRs;
-- 521 is taken by CONTENT-VERSIONS-1 (item 727).
--
-- Dependencies: 473 (class_assignments columns), 504 (fn_account_erasure_row_allowed),
-- 514 (latest erasure chain). Placed in reserve band 500-999 so dependencies
-- are strictly lower-numbered.
--
-- No apply on merge: pending_feature course_test_release. Staging first under
-- the advisory lock after reviewer sign-off; production only at an authorised
-- staging-to-main promotion.
--
-- Rollback (local/CI only): rollback/522_course_result_releases.sql (drops
-- triggers and trigger functions only; keeps table and rows).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 0. Preconditions.
DO $pre$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'class_assignments'
           AND column_name = 'result_release_mode'
    ) THEN
        RAISE EXCEPTION 'class_assignments_result_release_mode_missing: apply 473 first';
    END IF;
    IF to_regprocedure('public.fn_account_erasure_row_allowed(jsonb)') IS NULL THEN
        RAISE EXCEPTION 'fn_account_erasure_row_allowed_missing: apply 504 first';
    END IF;
END;
$pre$;

-- 1. Append-only release ledger.
CREATE TABLE IF NOT EXISTS public.course_result_releases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    assignment_id uuid NOT NULL REFERENCES public.class_assignments(id) ON DELETE RESTRICT,
    item_id uuid NOT NULL REFERENCES public.class_assignment_items(id) ON DELETE RESTRICT,
    student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE RESTRICT,
    level text NOT NULL CHECK (level IN ('score', 'score_correctness', 'full')),
    level_rank smallint NOT NULL CHECK (level_rank IN (1, 2, 3)),
    source text NOT NULL CHECK (source IN ('manual_class', 'manual_learner', 'schedule')),
    note text CHECK (note IS NULL OR char_length(note) <= 2000),
    released_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
    request_key text NOT NULL CHECK (char_length(btrim(request_key)) > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT course_result_releases_level_rank_match CHECK (
        (level = 'score' AND level_rank = 1)
        OR (level = 'score_correctness' AND level_rank = 2)
        OR (level = 'full' AND level_rank = 3)
    ),
    CONSTRAINT course_result_releases_item_level_unique UNIQUE (item_id, level_rank),
    CONSTRAINT course_result_releases_request_item_unique UNIQUE (request_key, item_id)
);

CREATE INDEX IF NOT EXISTS idx_course_result_releases_assignment_item
    ON public.course_result_releases (assignment_id, item_id);
CREATE INDEX IF NOT EXISTS idx_course_result_releases_student
    ON public.course_result_releases (student_id);

-- 2. RLS + explicit backend-only privileges (no FORCE RLS, no GRANT ALL).
--    REVOKE from service_role first because Supabase grants ALL to service_role
--    by default on new tables in public.
ALTER TABLE public.course_result_releases ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.course_result_releases FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.course_result_releases TO service_role;

-- 3. Trigger functions (SECURITY DEFINER, pinned search_path, fully qualified).
CREATE OR REPLACE FUNCTION public.fn_course_result_releases_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_mode text;
    v_item_assignment uuid;
    v_item_student uuid;
    v_submitted_at timestamptz;
BEGIN
    SELECT a.result_release_mode
      INTO v_mode
      FROM public.class_assignments a
     WHERE a.id = NEW.assignment_id;
    IF v_mode IS DISTINCT FROM 'teacher_release' THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'not_release_mode';
    END IF;

    SELECT i.assignment_id, i.student_id, i.submitted_at
      INTO v_item_assignment, v_item_student, v_submitted_at
      FROM public.class_assignment_items i
     WHERE i.id = NEW.item_id;
    IF v_item_assignment IS DISTINCT FROM NEW.assignment_id
       OR v_item_student IS DISTINCT FROM NEW.student_id THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'release_item_mismatch';
    END IF;
    IF v_submitted_at IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'not_submitted';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM public.course_result_releases r
         WHERE r.item_id = NEW.item_id
           AND r.level_rank >= NEW.level_rank
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'release_level_not_higher';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_course_result_releases_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- Narrow pass (plan.md 5.5.2, question #19): only the locked transaction
        -- currently erasing this learner (erasing_xact = pg_current_xact_id()).
        IF public.fn_account_erasure_row_allowed(pg_catalog.to_jsonb(OLD)) THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'course_result_releases_append_only';
    END IF;

    IF TG_OP = 'UPDATE' THEN
        -- Narrow pass for ON DELETE SET NULL on released_by when a staff user row
        -- is deleted: only released_by changes from non-NULL to NULL, all other
        -- columns stay identical, AND OLD.released_by no longer exists in users.
        IF OLD.released_by IS NOT NULL
           AND NEW.released_by IS NULL
           AND pg_catalog.to_jsonb(NEW) = pg_catalog.jsonb_set(
               pg_catalog.to_jsonb(OLD), ARRAY['released_by'], 'null'::jsonb
           )
           AND NOT EXISTS (
               SELECT 1 FROM public.users u WHERE u.id = OLD.released_by
           ) THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'course_result_releases_append_only';
    END IF;

    -- TRUNCATE and everything else.
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'course_result_releases_append_only';
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_course_release_mode_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF OLD.result_release_mode IS DISTINCT FROM NEW.result_release_mode THEN
        IF OLD.release_mode_locked_at IS NOT NULL
           OR EXISTS (
               SELECT 1
                 FROM public.class_assignment_items i
                WHERE i.assignment_id = OLD.id
                  AND i.submitted_at IS NOT NULL
           ) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'release_mode_locked';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_course_release_lock_on_submit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    UPDATE public.class_assignments
       SET release_mode_locked_at = pg_catalog.now()
     WHERE id = NEW.assignment_id
       AND result_release_mode IS NOT NULL
       AND release_mode_locked_at IS NULL;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_course_result_releases_before_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_course_result_releases_append_only() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_course_release_mode_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_course_release_lock_on_submit() FROM PUBLIC, anon, authenticated;

-- 4. Triggers.
DROP TRIGGER IF EXISTS trg_course_result_releases_before_insert ON public.course_result_releases;
CREATE TRIGGER trg_course_result_releases_before_insert
    BEFORE INSERT ON public.course_result_releases
    FOR EACH ROW EXECUTE FUNCTION public.fn_course_result_releases_before_insert();

DROP TRIGGER IF EXISTS trg_course_result_releases_append_only ON public.course_result_releases;
CREATE TRIGGER trg_course_result_releases_append_only
    BEFORE UPDATE OR DELETE ON public.course_result_releases
    FOR EACH ROW EXECUTE FUNCTION public.fn_course_result_releases_append_only();

DROP TRIGGER IF EXISTS trg_course_result_releases_no_truncate ON public.course_result_releases;
CREATE TRIGGER trg_course_result_releases_no_truncate
    BEFORE TRUNCATE ON public.course_result_releases
    FOR EACH STATEMENT EXECUTE FUNCTION public.fn_course_result_releases_append_only();

DROP TRIGGER IF EXISTS trg_course_release_mode_lock ON public.class_assignments;
CREATE TRIGGER trg_course_release_mode_lock
    BEFORE UPDATE OF result_release_mode ON public.class_assignments
    FOR EACH ROW EXECUTE FUNCTION public.fn_course_release_mode_lock();

DROP TRIGGER IF EXISTS trg_course_release_lock_on_submit ON public.class_assignment_items;
CREATE TRIGGER trg_course_release_lock_on_submit
    AFTER UPDATE OF submitted_at ON public.class_assignment_items
    FOR EACH ROW
    WHEN (OLD.submitted_at IS NULL AND NEW.submitted_at IS NOT NULL)
    EXECUTE FUNCTION public.fn_course_release_lock_on_submit();

-- 5. Postchecks (plan.md 5.5.2, FR-095).
DO $post$
DECLARE
    v_rel regclass := 'public.course_result_releases'::regclass;
    v_rls boolean;
    v_force boolean;
    v_fn text;
    v_proc regprocedure;
BEGIN
    SELECT c.relrowsecurity, c.relforcerowsecurity
      INTO v_rls, v_force
      FROM pg_class c
     WHERE c.oid = v_rel;
    IF NOT v_rls OR v_force THEN
        RAISE EXCEPTION 'course_result_releases_rls_wrong: rls=%, force=%', v_rls, v_force;
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_policies
         WHERE schemaname = 'public' AND tablename = 'course_result_releases'
    ) THEN
        RAISE EXCEPTION 'course_result_releases_has_policies';
    END IF;

    IF has_table_privilege('anon', v_rel, 'SELECT')
       OR has_table_privilege('anon', v_rel, 'INSERT')
       OR has_table_privilege('authenticated', v_rel, 'SELECT')
       OR has_table_privilege('authenticated', v_rel, 'INSERT') THEN
        RAISE EXCEPTION 'course_result_releases_client_privilege_wrong';
    END IF;

    IF NOT has_table_privilege('service_role', v_rel, 'SELECT')
       OR NOT has_table_privilege('service_role', v_rel, 'INSERT') THEN
        RAISE EXCEPTION 'course_result_releases_service_role_missing_select_insert';
    END IF;
    IF has_table_privilege('service_role', v_rel, 'UPDATE')
       OR has_table_privilege('service_role', v_rel, 'DELETE') THEN
        RAISE EXCEPTION 'course_result_releases_service_role_has_write_beyond_insert';
    END IF;

    FOREACH v_fn IN ARRAY ARRAY[
        'public.fn_course_result_releases_before_insert()',
        'public.fn_course_result_releases_append_only()',
        'public.fn_course_release_mode_lock()',
        'public.fn_course_release_lock_on_submit()'
    ] LOOP
        v_proc := v_fn::regprocedure;
        IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_proc)
           OR (SELECT p.proconfig FROM pg_proc p WHERE p.oid = v_proc)
              IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp'] THEN
            RAISE EXCEPTION 'trigger_function_definition_wrong: %', v_fn;
        END IF;
        IF has_function_privilege('anon', v_proc, 'EXECUTE')
           OR has_function_privilege('authenticated', v_proc, 'EXECUTE') THEN
            RAISE EXCEPTION 'trigger_function_client_execute: %', v_fn;
        END IF;
    END LOOP;
END;
$post$;

COMMIT;
