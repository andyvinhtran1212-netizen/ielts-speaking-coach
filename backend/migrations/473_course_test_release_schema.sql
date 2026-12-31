-- COURSETESTRELEASE-0082 (G11-T21 / Mục 752 · D-928, D-982):
-- Split step 2 migration 1/3 — class_assignments columns + direct-read revokes.
--
-- Scope (per updated plan.md 5.5.2):
--   1. Add the 10 nullable columns + CHECK constraints + self-FK retake_of on
--      public.class_assignments so legacy assignments (NULL) keep current
--      behavior unchanged.
--   2. Conditionally drop quiz_attempts_select, quiz_sessions_select and
--      quiz_word_stats_select and revoke direct SELECT from anon/authenticated
--      on those three tables.
--
-- Does NOT create course_result_releases or any trigger depending on 504/514;
-- those live in 522_course_result_releases.sql (provisional number) and
-- 523_account_erasure_course_result_releases.sql (provisional number).
--
-- No apply on merge: pending_feature course_test_release. Staging first under
-- the advisory lock after reviewer sign-off; production only at an authorised
-- staging-to-main promotion.
--
-- Rollback (local/CI only): rollback/473_course_test_release_schema.sql.
-- Direct-read revocation is never reversed.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. Nullable columns on public.class_assignments.
ALTER TABLE public.class_assignments
    ADD COLUMN IF NOT EXISTS result_release_mode text,
    ADD COLUMN IF NOT EXISTS release_default_level text,
    ADD COLUMN IF NOT EXISTS release_scheduled_at timestamptz,
    ADD COLUMN IF NOT EXISTS release_schedule_level text,
    ADD COLUMN IF NOT EXISTS release_expected_at timestamptz,
    ADD COLUMN IF NOT EXISTS release_mode_locked_at timestamptz,
    ADD COLUMN IF NOT EXISTS opens_at timestamptz,
    ADD COLUMN IF NOT EXISTS late_until timestamptz,
    ADD COLUMN IF NOT EXISTS retake_of uuid,
    ADD COLUMN IF NOT EXISTS retake_kind text;

-- 2. Constraints (idempotent via pg_constraint lookup).
DO $constraints$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_retake_of_fkey'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_retake_of_fkey
            FOREIGN KEY (retake_of) REFERENCES public.class_assignments(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_result_release_mode_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_result_release_mode_check
            CHECK (result_release_mode IS NULL OR result_release_mode IN ('immediate', 'teacher_release'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_release_default_level_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_release_default_level_check
            CHECK (release_default_level IS NULL OR release_default_level IN ('score', 'score_correctness', 'full'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_release_schedule_level_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_release_schedule_level_check
            CHECK (release_schedule_level IS NULL OR release_schedule_level IN ('score', 'score_correctness', 'full'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_release_schedule_pair_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_release_schedule_pair_check
            CHECK ((release_scheduled_at IS NULL) = (release_schedule_level IS NULL));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_late_until_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_late_until_check
            CHECK (late_until IS NULL OR (due_at IS NOT NULL AND late_until > due_at));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_retake_not_self_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_retake_not_self_check
            CHECK (retake_of IS NULL OR retake_of <> id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_retake_kind_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_retake_kind_check
            CHECK (retake_kind IS NULL OR retake_kind IN ('makeup', 'retake'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_retake_pair_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_retake_pair_check
            CHECK ((retake_of IS NULL) = (retake_kind IS NULL));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.class_assignments'::regclass
           AND conname = 'class_assignments_release_mode_single_attempt_check'
    ) THEN
        ALTER TABLE public.class_assignments
            ADD CONSTRAINT class_assignments_release_mode_single_attempt_check
            CHECK (
                result_release_mode IS NULL
                OR (skill = 'course' AND content_config->>'completion_mode' IS NOT DISTINCT FROM 'single_attempt')
            );
    END IF;
END;
$constraints$;

-- 3. Conditional direct-read revocation on quiz tables (never reversed).
DO $revoke$
BEGIN
    IF to_regclass('public.quiz_attempts') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'quiz_attempts'
               AND policyname = 'quiz_attempts_select'
        ) THEN
            DROP POLICY quiz_attempts_select ON public.quiz_attempts;
        END IF;
        REVOKE SELECT ON TABLE public.quiz_attempts FROM anon, authenticated;
    END IF;

    IF to_regclass('public.quiz_sessions') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'quiz_sessions'
               AND policyname = 'quiz_sessions_select'
        ) THEN
            DROP POLICY quiz_sessions_select ON public.quiz_sessions;
        END IF;
        REVOKE SELECT ON TABLE public.quiz_sessions FROM anon, authenticated;
    END IF;

    IF to_regclass('public.quiz_word_stats') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'quiz_word_stats'
               AND policyname = 'quiz_word_stats_select'
        ) THEN
            DROP POLICY quiz_word_stats_select ON public.quiz_word_stats;
        END IF;
        REVOKE SELECT ON TABLE public.quiz_word_stats FROM anon, authenticated;
    END IF;
END;
$revoke$;

-- 4. Postchecks.
DO $post$
DECLARE
    col_count int;
    tbl text;
    pol text;
BEGIN
    SELECT count(*) INTO col_count
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'class_assignments'
       AND column_name = ANY(ARRAY[
           'result_release_mode',
           'release_default_level',
           'release_scheduled_at',
           'release_schedule_level',
           'release_expected_at',
           'release_mode_locked_at',
           'opens_at',
           'late_until',
           'retake_of',
           'retake_kind'
       ]);
    IF col_count <> 10 THEN
        RAISE EXCEPTION 'class_assignments_columns_missing: expected 10, got %', col_count;
    END IF;

    FOREACH tbl IN ARRAY ARRAY['quiz_attempts', 'quiz_sessions', 'quiz_word_stats'] LOOP
        IF to_regclass('public.' || tbl) IS NOT NULL THEN
            pol := tbl || '_select';
            IF EXISTS (
                SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = tbl AND policyname = pol
            ) THEN
                RAISE EXCEPTION 'quiz_select_policy_remains: %.%', tbl, pol;
            END IF;
            IF has_table_privilege('anon', 'public.' || tbl, 'SELECT')
               OR has_table_privilege('authenticated', 'public.' || tbl, 'SELECT') THEN
                RAISE EXCEPTION 'quiz_client_select_remains: %', tbl;
            END IF;
        END IF;
    END LOOP;
END;
$post$;

COMMIT;
