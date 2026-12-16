-- ============================================================================
-- Rollback of 517_quiz_bank_and_listening_test_delete_guards.sql (D-247 A3).
--
-- WARNING: Restores pre-517 ON DELETE CASCADE / SET NULL foreign keys and drops
-- public.class_assignment_content_locks + the delete-guard triggers, reopening
-- the concurrent learner-start vs admin-delete TOCTOU window (#3229 / #173).
-- Only run during an emergency schema rollback after pausing admin content
-- hard-deletes; modifies zero baseline data rows and grants zero table rights.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DROP TRIGGER IF EXISTS trg_guard_class_assignment_content_target ON public.class_assignments;
DROP TRIGGER IF EXISTS trg_guard_quiz_bank_delete_references ON public.quiz_banks;
DROP TRIGGER IF EXISTS trg_guard_listening_test_delete_references ON public.listening_tests;

DROP FUNCTION IF EXISTS public.fn_guard_class_assignment_content_target();
DROP FUNCTION IF EXISTS public.fn_guard_quiz_bank_delete_references();
DROP FUNCTION IF EXISTS public.fn_guard_listening_test_delete_references();
DROP FUNCTION IF EXISTS public.fn_hard_delete_listening_test(uuid);

DROP TABLE IF EXISTS public.class_assignment_content_locks;

-- Restore pre-517 FK actions (no FK on course_writing_drafts; SET NULL on
-- course_lessons.practice_bank_id; CASCADE on the 9 learner-evidence tables).
DO $restore_fks$
DECLARE
    v_spec RECORD;
    v_child_oid pg_catalog.regclass;
    v_parent_oid pg_catalog.regclass;
    v_conname TEXT;
    v_deltype "char";
BEGIN
    IF pg_catalog.to_regclass('public.course_writing_drafts') IS NOT NULL THEN
        ALTER TABLE public.course_writing_drafts
            DROP CONSTRAINT IF EXISTS course_writing_drafts_bank_id_fkey;
    END IF;

    FOR v_spec IN
        SELECT * FROM (VALUES
            ('public.quiz_sessions', 'bank_id', 'public.quiz_banks', 'quiz_sessions_bank_id_fkey', 'c', 'CASCADE'),
            ('public.quiz_attempts', 'bank_id', 'public.quiz_banks', 'quiz_attempts_bank_id_fkey', 'c', 'CASCADE'),
            ('public.quiz_word_stats', 'bank_id', 'public.quiz_banks', 'quiz_word_stats_bank_id_fkey', 'c', 'CASCADE'),
            ('public.course_section_submissions', 'bank_id', 'public.quiz_banks', 'course_section_submissions_bank_id_fkey', 'c', 'CASCADE'),
            ('public.course_writing_submissions', 'bank_id', 'public.quiz_banks', 'course_writing_submissions_bank_id_fkey', 'c', 'CASCADE'),
            ('public.course_pronunciation_submissions', 'bank_id', 'public.quiz_banks', 'course_pronunciation_submissions_bank_id_fkey', 'c', 'CASCADE'),
            ('public.course_lessons', 'practice_bank_id', 'public.quiz_banks', 'course_lessons_practice_bank_id_fkey', 'n', 'SET NULL'),
            ('public.listening_test_attempts', 'test_id', 'public.listening_tests', 'listening_test_attempts_test_id_fkey', 'c', 'CASCADE'),
            ('public.dictation_attempts', 'test_id', 'public.listening_tests', 'dictation_attempts_test_id_fkey', 'c', 'CASCADE'),
            ('public.listening_attempts', 'exercise_id', 'public.listening_exercises', 'listening_attempts_exercise_id_fkey', 'c', 'CASCADE')
        ) AS t(child_rel, child_col, parent_rel, target_conname, target_deltype, action_sql)
    LOOP
        v_child_oid := pg_catalog.to_regclass(v_spec.child_rel);
        v_parent_oid := pg_catalog.to_regclass(v_spec.parent_rel);
        IF v_child_oid IS NULL OR v_parent_oid IS NULL THEN
            CONTINUE;
        END IF;

        SELECT c.conname, c.confdeltype
          INTO v_conname, v_deltype
          FROM pg_catalog.pg_constraint c
          JOIN pg_catalog.pg_attribute a
            ON a.attrelid = c.conrelid
           AND a.attnum = c.conkey[1]
         WHERE c.conrelid = v_child_oid
           AND c.confrelid = v_parent_oid
           AND c.contype = 'f'
           AND pg_catalog.array_length(c.conkey, 1) = 1
           AND a.attname = v_spec.child_col;

        IF v_deltype = v_spec.target_deltype THEN
            CONTINUE;
        END IF;

        IF v_conname IS NOT NULL THEN
            EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I', v_child_oid, v_conname);
        END IF;
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s(id) ON DELETE %s NOT VALID',
            v_child_oid, v_spec.target_conname, v_spec.child_col, v_parent_oid, v_spec.action_sql
        );
        EXECUTE pg_catalog.format(
            'ALTER TABLE %s VALIDATE CONSTRAINT %I',
            v_child_oid, v_spec.target_conname
        );
    END LOOP;
END;
$restore_fks$;

-- Drop only indexes stamped with 'aver:migration=517' whose definition matches
-- 517; preserve any pre-existing or unowned index untouched (even if same-named).
DO $drop_indexes$
DECLARE
    v_idx RECORD;
    v_idx_oid pg_catalog.regclass;
BEGIN
    FOR v_idx IN
        SELECT * FROM (VALUES
            ('idx_517_quiz_word_stats_bank', 'public.quiz_word_stats', 'bank_id'),
            ('idx_517_course_writing_submissions_bank', 'public.course_writing_submissions', 'bank_id'),
            ('idx_517_course_writing_drafts_bank', 'public.course_writing_drafts', 'bank_id'),
            ('idx_517_course_section_submissions_bank', 'public.course_section_submissions', 'bank_id'),
            ('idx_517_dictation_attempts_test', 'public.dictation_attempts', 'test_id'),
            ('idx_517_listening_attempts_exercise', 'public.listening_attempts', 'exercise_id')
        ) AS t(idx_name, table_rel, col_name)
    LOOP
        v_idx_oid := pg_catalog.to_regclass('public.' || v_idx.idx_name);
        IF v_idx_oid IS NOT NULL
           AND pg_catalog.obj_description(v_idx_oid, 'pg_class') = 'aver:migration=517'
           AND EXISTS (
            SELECT 1
              FROM pg_catalog.pg_index i
              JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
              JOIN pg_catalog.pg_am am ON am.oid = ic.relam
              JOIN pg_catalog.pg_attribute a
                ON a.attrelid = i.indrelid
               AND a.attnum = i.indkey[0]
             WHERE i.indexrelid = v_idx_oid
               AND i.indrelid = pg_catalog.to_regclass(v_idx.table_rel)
               AND i.indnkeyatts = 1
               AND i.indnatts = 1
               AND NOT i.indisunique
               AND i.indpred IS NULL
               AND i.indexprs IS NULL
               AND am.amname = 'btree'
               AND a.attname = v_idx.col_name
        ) THEN
            EXECUTE pg_catalog.format('DROP INDEX %s', v_idx_oid);
        END IF;
    END LOOP;
END;
$drop_indexes$;

-- Postconditions
DO $postconditions$
BEGIN
    IF pg_catalog.to_regclass('public.class_assignment_content_locks') IS NOT NULL THEN
        RAISE EXCEPTION 'rollback_517_lock_table_remains' USING ERRCODE = '55000';
    END IF;
    IF pg_catalog.to_regprocedure('public.fn_guard_class_assignment_content_target()') IS NOT NULL
       OR pg_catalog.to_regprocedure('public.fn_guard_quiz_bank_delete_references()') IS NOT NULL
       OR pg_catalog.to_regprocedure('public.fn_guard_listening_test_delete_references()') IS NOT NULL
       OR pg_catalog.to_regprocedure('public.fn_hard_delete_listening_test(uuid)') IS NOT NULL THEN
        RAISE EXCEPTION 'rollback_517_functions_remain' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid IN (
             pg_catalog.to_regclass('public.class_assignments'),
             pg_catalog.to_regclass('public.quiz_banks'),
             pg_catalog.to_regclass('public.listening_tests')
         )
           AND t.tgname IN (
             'trg_guard_class_assignment_content_target',
             'trg_guard_quiz_bank_delete_references',
             'trg_guard_listening_test_delete_references'
         )
           AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'rollback_517_triggers_remain' USING ERRCODE = '55000';
    END IF;
END;
$postconditions$;

NOTIFY pgrst, 'reload schema';
COMMIT;
