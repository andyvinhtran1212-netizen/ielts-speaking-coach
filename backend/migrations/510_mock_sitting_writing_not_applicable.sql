-- Mock sitting: Writing not applicable (owner-requested hotfix, anh Andy 2026-11-26,
-- spec MOCKLRONLY-0104).
--
-- A sequential mock always counts Writing as a section the sitting must submit
-- (mock_exam_service._configured_sections), so a sitting that only ever took
-- Listening and Reading never reaches all_submitted, never gets a review row
-- and its results cannot be released. The admin action
-- POST /admin/mock-exams/sittings/{id}/writing-not-applicable records, on that
-- one sitting, that Writing does not apply: who, when and why. Every reader
-- then drops Writing for that sitting only; every other sitting is unchanged.
--
-- Two parts:
--   1. three nullable audit columns on mock_exam_sittings (no default, no
--      backfill, no index);
--   2. fn_mark_sitting_writing_not_applicable(): the ONLY writer of those
--      columns. Eligibility is decided and the mark is written in ONE
--      transaction while the sitting row is locked FOR UPDATE and the exam row
--      FOR SHARE, so a mark that is visible to any other request is always a
--      verified one: a concurrent Writing submit, a status change, or an admin
--      reopening the room either happens before (the function then refuses) or
--      waits until the mark is committed (the readers then refuse). There is no
--      "marked but not yet verified" state to reconcile or undo.
--
-- Backend-only, same as mig 161/163/168: SECURITY DEFINER + explicit REVOKE,
-- EXECUTE for service_role only. No table privilege changes.
--
-- No apply on merge: pending_feature mock_writing_na. Apply through the
-- advisory-locked runner, staging first, only with anh Andy's own typed
-- approval; production before the matching hotfix code reaches main.
-- Rollback: rollback/510_mock_sitting_writing_not_applicable.sql. It REFUSES to
-- run once any sitting carries a mark: the reviewer uses the mark to drop
-- Writing from the required skills, so removing it would make Writing required
-- again for a sitting that is already reviewed or released. Fix forward then.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.mock_exam_sittings
    ADD COLUMN IF NOT EXISTS writing_not_applicable_at     timestamptz,
    ADD COLUMN IF NOT EXISTS writing_not_applicable_by     uuid,
    ADD COLUMN IF NOT EXISTS writing_not_applicable_reason text;

COMMENT ON COLUMN public.mock_exam_sittings.writing_not_applicable_at IS
'Set once, by fn_mark_sitting_writing_not_applicable, when an admin recorded that
this sitting took no Writing (room closed before Writing ever opened). Writing is
then not a required section or band for this sitting only. NULL = normal sitting.
Never cleared once the sitting has a review.';
COMMENT ON COLUMN public.mock_exam_sittings.writing_not_applicable_by IS
'Admin user id that recorded writing_not_applicable_at.';
COMMENT ON COLUMN public.mock_exam_sittings.writing_not_applicable_reason IS
'Admin-entered reason for writing_not_applicable_at (audit).';

CREATE OR REPLACE FUNCTION public.fn_mark_sitting_writing_not_applicable(
    p_sitting_id uuid,
    p_admin_id   uuid,
    p_reason     text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    s       public.mock_exam_sittings%ROWTYPE;
    e       public.mock_exams%ROWTYPE;
    v_found boolean;
    v_stat  text;
    v_any   boolean := false;
BEGIN
    IF p_reason IS NULL OR btrim(p_reason) = '' THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'reason_required');
    END IF;

    SELECT * INTO s FROM public.mock_exam_sittings
     WHERE id = p_sitting_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('outcome', 'not_found');
    END IF;
    -- First decision wins: a retry never rewrites the audit fields.
    IF s.writing_not_applicable_at IS NOT NULL THEN
        RETURN jsonb_build_object('outcome', 'already_marked');
    END IF;

    -- FOR SHARE: set_open / advance / mode changes (UPDATE mock_exams) wait for
    -- this transaction, so the room cannot reopen between the check and the write.
    SELECT * INTO e FROM public.mock_exams
     WHERE id = s.mock_exam_id FOR SHARE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'exam_missing');
    END IF;

    IF e.exam_mode IN ('retake', 'self_paced') THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'self_paced');
    END IF;
    IF e.is_open IS TRUE THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'room_open');
    END IF;
    IF e.writing_started_at IS NOT NULL THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'writing_started');
    END IF;
    IF s.status::text NOT IN ('lrw_in_progress', 'lrw_submitted') THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'bad_status');
    END IF;
    IF s.writing_submitted_at IS NOT NULL
       OR s.essay_task1_id IS NOT NULL
       OR s.essay_task2_id IS NOT NULL
       OR COALESCE(btrim(s.writing_submission -> 'task1' ->> 'text'), '') <> ''
       OR COALESCE(btrim(s.writing_submission -> 'task2' ->> 'text'), '') <> '' THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'has_writing');
    END IF;

    IF e.listening_test_id IS NOT NULL THEN
        v_any := true;
        SELECT a.status::text, true INTO v_stat, v_found
          FROM public.listening_test_attempts a
         WHERE a.id = s.listening_attempt_id;
        IF s.listening_submitted_at IS NULL THEN
            RETURN jsonb_build_object('outcome', 'refused', 'reason', 'listening_not_submitted');
        END IF;
        IF v_found IS NOT TRUE OR v_stat IS DISTINCT FROM 'submitted' THEN
            RETURN jsonb_build_object('outcome', 'refused', 'reason', 'listening_attempt_not_submitted');
        END IF;
    END IF;
    IF e.reading_test_id IS NOT NULL THEN
        v_any := true;
        v_found := NULL; v_stat := NULL;
        SELECT a.status::text, true INTO v_stat, v_found
          FROM public.reading_test_attempts a
         WHERE a.id = s.reading_attempt_id;
        IF s.reading_submitted_at IS NULL THEN
            RETURN jsonb_build_object('outcome', 'refused', 'reason', 'reading_not_submitted');
        END IF;
        IF v_found IS NOT TRUE OR v_stat IS DISTINCT FROM 'submitted' THEN
            RETURN jsonb_build_object('outcome', 'refused', 'reason', 'reading_attempt_not_submitted');
        END IF;
    END IF;
    IF NOT v_any THEN
        RETURN jsonb_build_object('outcome', 'refused', 'reason', 'no_lr_configured');
    END IF;

    UPDATE public.mock_exam_sittings
       SET writing_not_applicable_at     = now(),
           writing_not_applicable_by     = p_admin_id,
           writing_not_applicable_reason = btrim(p_reason)
     WHERE id = p_sitting_id;
    RETURN jsonb_build_object('outcome', 'marked');
END;
$$;

REVOKE EXECUTE ON FUNCTION public.fn_mark_sitting_writing_not_applicable(uuid, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.fn_mark_sitting_writing_not_applicable(uuid, uuid, text)
    TO service_role;

COMMENT ON FUNCTION public.fn_mark_sitting_writing_not_applicable(uuid, uuid, text) IS
'MOCKLRONLY-0104. Atomically verify and record that Writing does not apply to ONE
closed sequential mock sitting. Returns {outcome: marked | already_marked |
not_found | refused, reason}. service_role ONLY: SECURITY DEFINER, bypasses RLS.';

DO $$
BEGIN
    IF (SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'mock_exam_sittings'
           AND column_name IN ('writing_not_applicable_at',
                               'writing_not_applicable_by',
                               'writing_not_applicable_reason')) <> 3 THEN
        RAISE EXCEPTION '510_postcondition: writing_not_applicable columns missing';
    END IF;
    IF to_regprocedure('public.fn_mark_sitting_writing_not_applicable(uuid,uuid,text)') IS NULL THEN
        RAISE EXCEPTION '510_postcondition: fn_mark_sitting_writing_not_applicable missing';
    END IF;
END;
$$;

COMMIT;
