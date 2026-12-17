-- Rollback of 507_essay_regrade_reason_code.sql (RESULTSHEET-0065 T21).
-- Refuses once any request was written with a reason_code: those rows carry a
-- short label as `reason` and would violate the restored 085 length CHECK, and
-- dropping the columns would lose the student's chosen code.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.essay_regrade_requests WHERE reason_code IS NOT NULL) THEN
        RAISE EXCEPTION 'rollback 507 refused: essay_regrade_requests rows with reason_code exist';
    END IF;
END$$;

ALTER TABLE public.essay_regrade_requests
    DROP CONSTRAINT IF EXISTS essay_regrade_reason_shape;
ALTER TABLE public.essay_regrade_requests
    ADD CONSTRAINT essay_regrade_reason_length
    CHECK (char_length(reason) BETWEEN 50 AND 500);
ALTER TABLE public.essay_regrade_requests
    DROP COLUMN IF EXISTS note,
    DROP COLUMN IF EXISTS reason_code;

COMMIT;
