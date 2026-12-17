-- Migration: 507_essay_regrade_reason_code.sql
-- RESULTSHEET-0065 T21 (G07-T21): regrade request reason as a code + short note.
--
-- Adds reason_code (closed list) and note (<= 300) to essay_regrade_requests.
-- Old rows keep reason_code NULL and their free-text `reason` (50-500) verbatim.
-- New rows written with a code carry reason = Vietnamese label (or "label: note"),
-- which is shorter than 50 chars, so the 085 length CHECK is replaced by a shape
-- CHECK covering both forms. File only: applied to staging first under the
-- advisory lock with anh Andy's typed approval, never on merge.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.essay_regrade_requests
    ADD COLUMN IF NOT EXISTS reason_code text,
    ADD COLUMN IF NOT EXISTS note text;

ALTER TABLE public.essay_regrade_requests
    DROP CONSTRAINT IF EXISTS essay_regrade_reason_shape;
ALTER TABLE public.essay_regrade_requests
    ADD CONSTRAINT essay_regrade_reason_shape CHECK (
        (reason_code IS NULL AND note IS NULL
            AND char_length(reason) BETWEEN 50 AND 500)
        OR
        (reason_code IS NOT NULL
            AND reason_code IN ('score_lower', 'feedback_mismatch', 'ai_false_flag',
                         'wrong_submission', 'other')
            AND char_length(reason) BETWEEN 1 AND 500
            AND (note IS NULL OR char_length(note) BETWEEN 1 AND 300)
            AND (reason_code <> 'other' OR note IS NOT NULL))
    ) NOT VALID;

ALTER TABLE public.essay_regrade_requests
    VALIDATE CONSTRAINT essay_regrade_reason_shape;

ALTER TABLE public.essay_regrade_requests
    DROP CONSTRAINT IF EXISTS essay_regrade_reason_length;

COMMENT ON COLUMN public.essay_regrade_requests.reason_code IS
    'RESULTSHEET-0065 T21: score_lower | feedback_mismatch | ai_false_flag | wrong_submission | other. NULL for rows written before 507.';
COMMENT ON COLUMN public.essay_regrade_requests.note IS
    'RESULTSHEET-0065 T21: optional student note, <= 300 chars; required when reason_code = other.';

COMMIT;
