-- Rollback of 510_mock_sitting_writing_not_applicable.sql.
--
-- REFUSES once any sitting carries the mark. The review workflow reads the mark
-- to drop Writing from that sitting's required skills, so removing the columns
-- (or reverting the readers) would make Writing required again for a sitting
-- that may already be reviewed or released. In that case keep the schema and
-- the compatible readers, stop the action (revert only the route/UI), and fix
-- forward. Dropping is allowed only while no sitting has been marked, or under
-- a separately reviewed, data-preserving plan that has been approved.
-- The table is locked FIRST and the lock is held to COMMIT, so a mark that is
-- still in flight (it holds a row lock on the sitting) finishes before the
-- "no mark" check runs, and no new mark can start between the check and the
-- DROP COLUMN. Run it only after the route/UI stopped accepting new requests.
-- Needs the same typed approval as the forward apply.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

LOCK TABLE public.mock_exam_sittings IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
    IF to_regclass('public.mock_exam_sittings') IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = 'public'
                      AND table_name = 'mock_exam_sittings'
                      AND column_name = 'writing_not_applicable_at') THEN
        IF EXISTS (SELECT 1 FROM public.mock_exam_sittings
                    WHERE writing_not_applicable_at IS NOT NULL) THEN
            RAISE EXCEPTION 'rollback_510_refused: % sitting(s) already marked Writing not applicable; fix forward instead',
                (SELECT count(*) FROM public.mock_exam_sittings
                  WHERE writing_not_applicable_at IS NOT NULL);
        END IF;
    END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.fn_mark_sitting_writing_not_applicable(uuid, uuid, text);

ALTER TABLE public.mock_exam_sittings
    DROP COLUMN IF EXISTS writing_not_applicable_reason,
    DROP COLUMN IF EXISTS writing_not_applicable_by,
    DROP COLUMN IF EXISTS writing_not_applicable_at;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND table_name = 'mock_exam_sittings'
                  AND column_name LIKE 'writing_not_applicable_%') THEN
        RAISE EXCEPTION 'rollback_510_postcondition: columns still present';
    END IF;
    IF to_regprocedure('public.fn_mark_sitting_writing_not_applicable(uuid,uuid,text)') IS NOT NULL THEN
        RAISE EXCEPTION 'rollback_510_postcondition: function still present';
    END IF;
END;
$$;

COMMIT;
