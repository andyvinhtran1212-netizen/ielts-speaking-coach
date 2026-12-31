-- PAPER-LIST-READ-LOCK-1 (Mục 1185 · D-1545).
-- File only: do NOT apply without Andy's explicit approval per environment.
--
-- Ordering note:
--   Should be applied BEFORE migration 446 (446 updates multiple mock exams in
--   one statement and can deadlock against the old locking catalog read).
--   No dependency on migrations 447, 448, or 531.
--
-- Change vs migration 306:
--   CREATE OR REPLACE public.fn_mock_public_practice_allowed(text, uuid)
--   removing ONLY `PERFORM public.fn_lock_mock_paper(p_skill, p_id);`.
--   Do NOT DROP the function (views and grants depend on it).
--   All privileges and the remaining function body are preserved verbatim.
--
-- Rollback: backend/migrations/rollback/536_paper_list_read_no_lock.sql

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
    IF to_regprocedure('public.fn_mock_public_practice_allowed(text,uuid)') IS NULL THEN
        RAISE EXCEPTION 'paper_list_536_missing_306_fn';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_mock_public_practice_allowed(p_skill TEXT,p_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v JSONB; d JSONB;
BEGIN
    v:=public.fn_mock_paper_row(p_skill,p_id);
    IF v IS NULL OR v->>'status'<>'published' OR NOT COALESCE((v->>'is_public')::BOOLEAN,FALSE) THEN RETURN FALSE; END IF;
    d:=public.fn_mock_paper_dependencies(p_skill,p_id);
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(d) x WHERE x->>'reason' IN ('verification_unavailable','ambiguous_orphan')) THEN RETURN FALSE; END IF;
    RETURN public.fn_mock_protected_references(d)='[]'::JSONB OR COALESCE(public.fn_mock_overlap_valid(v,d),FALSE);
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
