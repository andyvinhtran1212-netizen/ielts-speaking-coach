-- COMMERCE-RETENTION-GAPS-1 (#309, D-336 q6 / D-406, ACCOUNTDATA-0100):
-- Learner actions on enrollment orders stop copying free-text p_note into the
-- append-only enrollment_order_events.note column.
--
-- No apply on merge: pending_feature account_data_rights, after 383 and 384.
-- Staging first under the advisory lock with MIGRATION_FEATURES=account_data_rights
-- after SA review and Andy's typed approval; production only at an authorised
-- staging-to-main promotion.
--
-- 1. Only fn_enrollment_order_learner_action(uuid, text, text, text) changes.
--    The body is the 384 body verbatim except that fn_enrollment_order_event
--    receives NULL instead of p_note. Learner text remains on
--    enrollment_orders.learner_note (anonymized by account erasure) and, on
--    cancel, on enrollment_orders.cancel_reason (currently kept in
--    account_data_inventory.py as a separate follow-up); append-only triggers
--    on enrollment_order_events are untouched.
-- 2. Signature, owner, SECURITY DEFINER, search_path and service_role-only
--    EXECUTE grants are preserved and asserted in the postcondition block.
-- 3. No historical rows are backfilled, no rows are deleted, and
--    fn_course_commerce_append_only is not modified.
--
-- Rollback: rollback/519_commerce_retention_gaps.sql restores the 384 body
-- verbatim (passing p_note).
--
-- Postcheck (read-only; expect t|t|f|f|t|t|t):
--   SELECT p.prosecdef,
--          p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'],
--          has_function_privilege('anon', p.oid, 'EXECUTE'),
--          has_function_privilege('authenticated', p.oid, 'EXECUTE'),
--          has_function_privilege('service_role', p.oid, 'EXECUTE'),
--          p.prosrc LIKE '%''learner'', NULL%',
--          p.prosrc NOT LIKE '%''learner'', p_note%'
--     FROM pg_proc p
--    WHERE p.oid = 'public.fn_enrollment_order_learner_action(uuid,text,text,text)'::regprocedure;
BEGIN;
SET LOCAL lock_timeout = '5s';

-- 0. Precondition: the 384 function must exist before replacing it.
DO $pre$
BEGIN
    IF to_regprocedure('public.fn_enrollment_order_learner_action(uuid,text,text,text)') IS NULL THEN
        RAISE EXCEPTION 'fn_enrollment_order_learner_action_missing: apply 384 first';
    END IF;
END;
$pre$;

-- Learner actions write events only, never the outbox. Someone else's order is
-- not_found, so its existence is not revealed. Event notes receive NULL so
-- learner free text stays only on enrollment_orders.learner_note.
CREATE OR REPLACE FUNCTION public.fn_enrollment_order_learner_action(
    p_user_id uuid, p_order_code text, p_action text, p_note text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_order public.enrollment_orders%ROWTYPE;
    v_from text;
    v_late boolean := false;
BEGIN
    IF p_action IS NULL OR p_action NOT IN ('report_transfer', 'cancel', 'supplement')
       OR (p_note IS NOT NULL AND char_length(p_note) > 1000)
       OR (p_action = 'supplement' AND (p_note IS NULL OR char_length(p_note) < 3)) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'order_learner_action_invalid_argument';
    END IF;
    SELECT * INTO v_order FROM public.enrollment_orders
     WHERE order_code = p_order_code AND user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;
    v_from := v_order.status;
    IF p_action = 'report_transfer' AND v_order.status = 'awaiting_transfer' THEN
        UPDATE public.enrollment_orders
           SET status = 'transfer_reported', transfer_reported_at = statement_timestamp(),
               learner_note = coalesce(p_note, learner_note)
         WHERE id = v_order.id RETURNING * INTO v_order;
    ELSIF p_action = 'report_transfer' AND v_order.status = 'expired' THEN
        UPDATE public.enrollment_orders
           SET late_transfer_reported_at = statement_timestamp(), learner_note = coalesce(p_note, learner_note)
         WHERE id = v_order.id RETURNING * INTO v_order;
        v_late := true;
    ELSIF p_action = 'cancel' AND v_order.status IN ('awaiting_transfer', 'transfer_reported', 'needs_info') THEN
        UPDATE public.enrollment_orders
           SET status = 'cancelled', cancelled_at = statement_timestamp(), cancelled_by = p_user_id,
               cancel_reason = left(p_note, 500)
         WHERE id = v_order.id RETURNING * INTO v_order;
    ELSIF p_action = 'supplement' AND v_order.status = 'needs_info' THEN
        UPDATE public.enrollment_orders
           SET status = 'transfer_reported', transfer_reported_at = statement_timestamp(), learner_note = p_note
         WHERE id = v_order.id RETURNING * INTO v_order;
    ELSE
        RETURN jsonb_build_object('status', 'invalid_transition', 'order_status', v_order.status);
    END IF;
    PERFORM public.fn_enrollment_order_event(v_order, v_from, p_action, p_user_id, 'learner', NULL);
    RETURN jsonb_build_object('status', 'ok', 'late', v_late, 'order', to_jsonb(v_order));
END;
$$;

REVOKE ALL ON FUNCTION public.fn_enrollment_order_learner_action(uuid, text, text, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_enrollment_order_learner_action(uuid, text, text, text)
    TO service_role;

-- ── Postcondition ───────────────────────────────────────────────────────────
DO $postcondition$
DECLARE
    v_routine regprocedure := 'public.fn_enrollment_order_learner_action(uuid,text,text,text)'::regprocedure;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_routine AND prosecdef
                      AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '519 postcondition: definer/search_path ' || v_routine;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_routine AND a.grantee = 0)
       OR has_function_privilege('anon', v_routine, 'EXECUTE')
       OR has_function_privilege('authenticated', v_routine, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_routine, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '519 postcondition: EXECUTE privileges ' || v_routine;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_routine
                      AND prosrc LIKE '%''learner'', NULL%'
                      AND prosrc NOT LIKE '%''learner'', p_note%') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '519 postcondition: event note must be NULL';
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
