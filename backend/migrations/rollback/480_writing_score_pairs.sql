-- Rollback of 480_writing_score_pairs.sql (SCOREPAIR-0102 T001).
-- Preferred undo is NOT this file: switch writing_score_pairs_record or
-- writing_ai_snapshot_capture off, or revert the code, and keep the tables.
-- This drops the snapshot trigger, the view and both tables, so it refuses while
-- EITHER table holds a row (on any real database the snapshot table always does:
-- the migration backfills it), unless the operator opts in first, at session
-- level, after the owner's typed approval:
--   SET aver.allow_score_pairs_rollback = 'on';
-- WITH the flag this destroys every AI score snapshot and pair, which cannot be
-- rebuilt once the AI rows are gone: back up both tables first.
-- Run it when nothing is writing; on 'deadlock detected' or a lock timeout run it again.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
DECLARE
    v_table text;
    v_has_rows boolean;
BEGIN
    -- Take every lock first, in a fixed order, and keep them to COMMIT, so a
    -- writer that commits after the check but before the DROP cannot slip in:
    -- writing_feedback (the snapshot trigger's table, locked by DROP TRIGGER
    -- anyway, and the entry of every snapshot writer), then pairs, then
    -- snapshots (the FK direction). lock_timeout above bounds the wait.
    -- Dynamic SQL: a static statement on a table that is already gone fails at
    -- plan time, which would break re-running this file.
    FOREACH v_table IN ARRAY ARRAY['writing_feedback', 'writing_score_pairs', 'writing_ai_score_snapshots'] LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_table);
        END IF;
    END LOOP;
    IF coalesce(current_setting('aver.allow_score_pairs_rollback', true), '') <> 'on' THEN
        FOREACH v_table IN ARRAY ARRAY['writing_score_pairs', 'writing_ai_score_snapshots'] LOOP
            IF to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)', v_table) INTO v_has_rows;
                IF v_has_rows THEN
                    RAISE EXCEPTION USING ERRCODE = '55000',
                        MESSAGE = v_table || ' has rows; keep 480 or SET aver.allow_score_pairs_rollback = ''on''';
                END IF;
            END IF;
        END LOOP;
    END IF;
END;
$guard$;

DROP TRIGGER IF EXISTS trg_writing_feedback_ai_snapshot ON public.writing_feedback;
DROP VIEW IF EXISTS public.writing_score_pairs_latest;
DROP TABLE IF EXISTS public.writing_score_pairs;
DROP TABLE IF EXISTS public.writing_ai_score_snapshots;
DROP FUNCTION IF EXISTS public.fn_writing_feedback_ai_snapshot();
DROP FUNCTION IF EXISTS public.fn_writing_score_pairs_append_only();
DELETE FROM public.runtime_flags
 WHERE key IN ('writing_score_pairs_record', 'writing_ai_snapshot_capture');

COMMIT;
