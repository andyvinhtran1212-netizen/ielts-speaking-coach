-- Rollback for PAPER-LIST-READ-LOCK-1 (Mục 1185 · D-1545).
-- Restores the exact migration 306 definition of fn_mock_public_practice_allowed
-- including `PERFORM public.fn_lock_mock_paper(p_skill,p_id);`.
-- Do NOT DROP the function (views and grants depend on it).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.fn_mock_public_practice_allowed(p_skill TEXT,p_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE v JSONB; d JSONB;
BEGIN
    PERFORM public.fn_lock_mock_paper(p_skill,p_id);
    v:=public.fn_mock_paper_row(p_skill,p_id);
    IF v IS NULL OR v->>'status'<>'published' OR NOT COALESCE((v->>'is_public')::BOOLEAN,FALSE) THEN RETURN FALSE; END IF;
    d:=public.fn_mock_paper_dependencies(p_skill,p_id);
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(d) x WHERE x->>'reason' IN ('verification_unavailable','ambiguous_orphan')) THEN RETURN FALSE; END IF;
    RETURN public.fn_mock_protected_references(d)='[]'::JSONB OR COALESCE(public.fn_mock_overlap_valid(v,d),FALSE);
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
