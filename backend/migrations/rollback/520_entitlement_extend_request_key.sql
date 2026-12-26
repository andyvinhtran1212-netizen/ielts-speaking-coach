-- Rollback of 520 (ADMIN-EXTEND-IDEMPOTENT-KEY-1, #415, D-1353): drops the
-- 5-arg overload and partial unique index, restores/keeps the exact migration
-- 518 4-arg public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
-- (preserving VN end-of-day rounding), and keeps entitlement_events.request_key
-- so recorded audit data is never destroyed.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
BEGIN
    IF to_regprocedure('public.fn_entitlement_end_of_day_vn(timestamptz)') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = '518_required_apply_518_first: rollback of 520 restores migration 518 body which requires fn_entitlement_end_of_day_vn';
    END IF;
END;
$pre$;

DROP FUNCTION IF EXISTS public.fn_entitlement_admin_extend(uuid, uuid, integer, text, uuid);
DROP INDEX IF EXISTS public.ux_entitlement_events_extend_request_key;

-- Restores exact migration 518 4-arg body (VN end-of-day rounding).
-- Extending the course never extends the carry hold (carry_expires_at).
CREATE OR REPLACE FUNCTION public.fn_entitlement_admin_extend(
    p_admin_id uuid, p_entitlement_id uuid, p_days integer, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_ent public.entitlements%ROWTYPE;
    v_before jsonb;
BEGIN
    IF p_admin_id IS NULL OR p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'entitlement_extend_invalid_argument';
    END IF;
    SELECT * INTO v_ent FROM public.entitlements WHERE id = p_entitlement_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    ELSIF v_ent.status = 'revoked' THEN
        RETURN jsonb_build_object('status', 'revoked', 'entitlement_id', v_ent.id);
    ELSIF v_ent.expires_at IS NULL THEN
        RETURN jsonb_build_object('status', 'no_expiry', 'entitlement_id', v_ent.id);
    ELSIF v_ent.credits_closed_at IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'credits_closed', 'entitlement_id', v_ent.id);
    END IF;
    v_before := jsonb_build_object('expires_at', v_ent.expires_at, 'credits_expire_at', v_ent.credits_expire_at);
    UPDATE public.entitlements
       SET expires_at = public.fn_entitlement_end_of_day_vn(((greatest(expires_at, statement_timestamp()) AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => p_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh'),
           credits_expire_at = public.fn_entitlement_end_of_day_vn(((credits_expire_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => p_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh')
     WHERE id = v_ent.id RETURNING * INTO v_ent;
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_id, actor_kind, before, after, reason)
    VALUES (v_ent.id, 'extend', p_admin_id, 'admin', v_before,
            jsonb_build_object('expires_at', v_ent.expires_at, 'credits_expire_at', v_ent.credits_expire_at,
                               'days', p_days),
            p_reason);
    RETURN jsonb_build_object('status', 'extended', 'entitlement_id', v_ent.id, 'expires_at', v_ent.expires_at,
                              'credits_expire_at', v_ent.credits_expire_at);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    TO service_role;

DO $postcondition$
DECLARE
    v_routine regprocedure := 'public.fn_entitlement_admin_extend(uuid,uuid,integer,text)'::regprocedure;
BEGIN
    IF to_regprocedure('public.fn_entitlement_admin_extend(uuid,uuid,integer,text,uuid)') IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 rollback postcondition: 5-arg overload still exists';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_routine AND prosecdef
                      AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
                      AND pg_catalog.strpos(prosrc, 'fn_entitlement_end_of_day_vn') > 0) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 rollback postcondition: definer/search_path/518 helper ' || v_routine;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_routine
                  AND a.privilege_type = 'EXECUTE'
                  AND (a.grantee = 0
                       OR (a.grantee <> p.proowner
                           AND a.grantee <> coalesce((SELECT oid FROM pg_roles WHERE rolname = 'service_role'), 0))))
       OR has_function_privilege('anon', v_routine, 'EXECUTE')
       OR has_function_privilege('authenticated', v_routine, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_routine, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 rollback postcondition: EXECUTE privileges ' || v_routine;
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
