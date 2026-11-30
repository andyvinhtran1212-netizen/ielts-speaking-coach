-- Rollback of 511_access_code_one_live_grant_per_course.sql (COURSEACCESS-0055
-- FR-009, G04-T06). Restores the 383 body of fn_access_code_entitlement_sync, so
-- a code is again deduplicated per code only. Touches no table or row: every
-- entitlement and ledger line written meanwhile stays. The API pre-check still
-- answers 409 for the sequential case.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_access_code_entitlement_sync()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_product public.course_products%ROWTYPE;
    v_days integer;
    v_starts timestamptz;
    v_entitlement uuid;
    v_revoked boolean := coalesce(NEW.is_revoked, false) OR NOT coalesce(NEW.is_active, true);
BEGIN
    IF v_revoked THEN
        PERFORM public.fn_access_code_entitlement_revoke(NEW.id, NULL, 'code_revoked');
        RETURN NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.used_by IS NOT NULL
       AND OLD.used_by IS DISTINCT FROM NEW.used_by THEN
        PERFORM public.fn_access_code_entitlement_revoke(NEW.id, OLD.used_by, 'code_reassigned');
    END IF;
    IF NOT coalesce(NEW.is_used, false) OR NEW.used_by IS NULL THEN
        RETURN NULL;
    END IF;

    SELECT * INTO STRICT v_product FROM public.course_products WHERE id = NEW.product_id FOR SHARE;
    -- Defence in depth for FR-010: a code never grants an online course.
    IF v_product.kind NOT IN ('class', 'repractice') THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'access_code_product_kind';
    END IF;
    v_days := coalesce(NEW.grant_days, v_product.access_days);
    v_starts := coalesce(NEW.used_at, statement_timestamp());
    INSERT INTO public.entitlements (user_id, product_id, course_id, source, source_ref,
                                     starts_at, expires_at)
    VALUES (NEW.used_by, v_product.id, v_product.course_id, 'access_code', NEW.id, v_starts,
            CASE WHEN v_days IS NULL THEN NULL ELSE v_starts + make_interval(days => v_days) END)
    ON CONFLICT (source, source_ref, user_id) DO NOTHING
    RETURNING id INTO v_entitlement;
    IF v_entitlement IS NULL THEN
        RETURN NULL;  -- already granted (or revoked earlier): never twice
    END IF;

    IF coalesce(NEW.grant_credits, 0) > 0 THEN
        -- credit_ledger is created by M2; this file must not depend on it.
        IF to_regclass('public.credit_ledger') IS NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'credit_ledger_missing';
        END IF;
        EXECUTE 'INSERT INTO public.credit_ledger (user_id, entitlement_id, delta, reason, idempotency_key)
                 VALUES ($1, $2, $3, ''grant'', $4) ON CONFLICT (idempotency_key) DO NOTHING'
          USING NEW.used_by, v_entitlement, NEW.grant_credits,
                'code:' || NEW.id::text || ':' || NEW.used_by::text || ':grant';
    END IF;
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_kind, after)
    VALUES (v_entitlement, 'grant', 'system',
            jsonb_build_object('source', 'access_code', 'starts_at', v_starts,
                               'access_days', v_days, 'credits', coalesce(NEW.grant_credits, 0)));
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_access_code_entitlement_sync() FROM PUBLIC, anon, authenticated, service_role;

DO $postcondition$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.fn_access_code_entitlement_sync()'::regprocedure
                      AND prosecdef AND prosrc NOT LIKE '%already_has_course%') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '511 rollback postcondition failed';
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
