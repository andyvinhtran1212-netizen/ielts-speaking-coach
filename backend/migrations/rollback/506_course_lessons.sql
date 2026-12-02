-- Rollback of 506_course_lessons.sql (COURSELESSON-0064 T18).
-- Drops course_lesson_progress then course_lessons. Refuses while either table
-- holds rows (lessons are typed in by admins, progress is the learners' record),
-- unless the operator opts in first, at session level, before running this file.
-- WITH the flag this destroys every lesson and every learner's progress: back up first.
--   SET aver.allow_course_lessons_rollback = 'on';
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
DECLARE
    v_table text;
    v_has_rows boolean;
BEGIN
    -- Take both locks first, in a fixed order (progress before lessons, the DROP
    -- order), and keep them to COMMIT: a writer that commits after the check but
    -- before the DROP can no longer slip in. lock_timeout above bounds the wait.
    -- Dynamic SQL: a static statement on a table that is already gone fails at
    -- plan time, which would break re-running this file.
    FOREACH v_table IN ARRAY ARRAY['course_lesson_progress', 'course_lessons'] LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_table);
        END IF;
    END LOOP;
    IF coalesce(current_setting('aver.allow_course_lessons_rollback', true), '') <> 'on' THEN
        FOREACH v_table IN ARRAY ARRAY['course_lesson_progress', 'course_lessons'] LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', v_table) INTO v_has_rows;
                IF v_has_rows THEN
                    RAISE EXCEPTION USING ERRCODE = '55000',
                        MESSAGE = v_table || ' has rows; keep 506 or SET aver.allow_course_lessons_rollback = ''on''';
                END IF;
            END IF;
        END LOOP;
    END IF;
END;
$guard$;

DROP TABLE IF EXISTS public.course_lesson_progress;
DROP TABLE IF EXISTS public.course_lessons;

COMMIT;
