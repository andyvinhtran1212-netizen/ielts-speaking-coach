-- ENTITLEMENT-END-OF-DAY-VN-1 (D-302 2B + D-303 Part B + D-406, item #275).
--
-- Problem: emails, order pages, and GOI-09 FR-09-049 promise access until the
-- end of the final calendar day in Vietnam (23:59:59 Asia/Ho_Chi_Minh), while
-- 384/511 computed expires_at = starts_at + make_interval(days => N), cutting
-- access off mid-day (e.g. 14:20).
--
-- Change: adds one shared IMMUTABLE helper public.fn_entitlement_end_of_day_vn
-- that rounds any non-NULL timestamp to 23:59:59.999999 Asia/Ho_Chi_Minh of its
-- VN calendar day (NULL -> NULL, idempotent), and CREATE OR REPLACEs the exact
-- bodies of:
--   1. public.fn_enrollment_order_confirm (from 384)
--   2. public.fn_entitlement_admin_grant (from 384)
--   3. public.fn_entitlement_admin_extend (from 384)
--   4. public.fn_access_code_entitlement_sync (from 511, NOT 383)
-- changing ONLY the expiry expressions to add days in Vietnam-local timestamp
-- (immune to session TimeZone DST shifts) and round via the shared helper.
-- SECURITY DEFINER, search_path, and REVOKE/GRANT match 384 and 511 verbatim.
--
-- No table, column, or existing row is modified (no backfill; carry_expires_at
-- untouched). Forward policy: pending_feature entitlement_end_of_day_vn.
-- No apply on merge: apply staging first after Andy typed approval, then
-- production before opening sales. Re-runnable; single transaction;
-- precondition + postcondition blocks.
-- Rollback: rollback/518_entitlement_end_of_day_vn.sql restores exact 384 + 511
-- function bodies and drops the helper.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $precondition$
BEGIN
    IF to_regclass('public.entitlements') IS NULL
       OR to_regprocedure('public.fn_enrollment_order_confirm(uuid,uuid,text,boolean,integer,integer)') IS NULL
       OR to_regprocedure('public.fn_entitlement_admin_grant(uuid,uuid,uuid,integer,integer,text,text,uuid)') IS NULL
       OR to_regprocedure('public.fn_entitlement_admin_extend(uuid,uuid,integer,text)') IS NULL
       OR to_regprocedure('public.fn_access_code_entitlement_sync()') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 needs 383, 384, and 511 first';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc
         WHERE oid = 'public.fn_access_code_entitlement_sync()'::regprocedure
           AND prosrc LIKE '%already_has_course%'
           AND prosrc LIKE '%lock_timeout%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 needs 511 fn_access_code_entitlement_sync before replacing it';
    END IF;
END;
$precondition$;

CREATE OR REPLACE FUNCTION public.fn_entitlement_end_of_day_vn(p_ts timestamptz)
RETURNS timestamptz
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN p_ts IS NULL THEN NULL
        ELSE (date_trunc('day', p_ts AT TIME ZONE 'Asia/Ho_Chi_Minh')
              + interval '1 day' - interval '1 microsecond')
             AT TIME ZONE 'Asia/Ho_Chi_Minh'
    END;
$$;

REVOKE ALL ON FUNCTION public.fn_entitlement_end_of_day_vn(timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_enrollment_order_confirm(
    p_admin_id uuid, p_order_id uuid, p_note text, p_allow_expired boolean,
    p_carry_window_days integer, p_received_vnd integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_order public.enrollment_orders%ROWTYPE;
    v_product public.course_products%ROWTYPE;
    v_ent public.entitlements%ROWTYPE;
    v_from text;
    v_suspended timestamptz;
    v_active boolean;
    v_reopened boolean := false;
    v_starts timestamptz;
    v_expires timestamptz;
    v_renews uuid;
BEGIN
    IF p_admin_id IS NULL OR p_carry_window_days IS NULL OR p_carry_window_days NOT BETWEEN 0 AND 3650
       OR (p_received_vnd IS NOT NULL AND p_received_vnd < 0)
       OR (p_note IS NOT NULL AND char_length(p_note) > 500) THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'order_confirm_invalid_argument';
    END IF;
    -- Lock order: the order row, then the user's advisory lock.
    SELECT * INTO v_order FROM public.enrollment_orders WHERE id = p_order_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;
    PERFORM public.fn_credit_lock_user(v_order.user_id);
    IF v_order.status = 'confirmed' THEN
        SELECT * INTO STRICT v_ent FROM public.entitlements WHERE id = v_order.entitlement_id;
        RETURN public.fn_enrollment_order_confirm_result('already_confirmed', v_ent,
                                                         v_order.reopened_at IS NOT NULL);
    END IF;
    IF v_order.status = 'cancelled' OR (v_order.status = 'expired' AND NOT coalesce(p_allow_expired, false)) THEN
        RETURN jsonb_build_object('status', 'invalid_transition', 'order_status', v_order.status);
    END IF;
    IF v_order.status = 'expired' THEN
        IF EXISTS (SELECT 1 FROM public.enrollment_orders
                    WHERE user_id = v_order.user_id AND product_id = v_order.product_id AND id <> v_order.id
                      AND status IN ('awaiting_transfer', 'transfer_reported', 'needs_info')) THEN
            RETURN jsonb_build_object('status', 'has_open_order');
        END IF;
        v_reopened := true;
    END IF;
    IF p_received_vnd IS NOT NULL AND p_received_vnd > v_order.tuition_vnd AND p_note IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'order_confirm_overpaid_needs_note';
    END IF;
    -- Read the suspension marker before any UPDATE (332 raises otherwise).
    SELECT suspended_at, is_active INTO v_suspended, v_active FROM public.users WHERE id = v_order.user_id;
    IF v_suspended IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'account_suspended');
    END IF;
    SELECT * INTO STRICT v_product FROM public.course_products WHERE id = v_order.product_id FOR SHARE;

    -- A renewal starts where the learner's current access to the course ends.
    SELECT greatest(statement_timestamp(), max(e.expires_at)) INTO v_starts
      FROM public.entitlements e
     WHERE e.user_id = v_order.user_id AND e.course_id = v_product.course_id AND e.status = 'active';
    v_starts := coalesce(v_starts, statement_timestamp());
    v_expires := public.fn_entitlement_end_of_day_vn(((v_starts AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => v_order.access_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh');
    -- Linked for carry-over only when the order was created inside the
    -- re-enrol window of the previous term of the same product.
    SELECT e.id INTO v_renews
      FROM public.entitlements e
     WHERE e.user_id = v_order.user_id AND e.product_id = v_order.product_id AND e.status = 'active'
       AND e.expires_at IS NOT NULL
     ORDER BY e.expires_at DESC
     LIMIT 1;
    IF v_renews IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.entitlements e
         WHERE e.id = v_renews
           AND v_order.created_at <= e.expires_at + make_interval(days => p_carry_window_days)) THEN
        v_renews := NULL;
    END IF;

    INSERT INTO public.entitlements (user_id, product_id, course_id, source, source_ref, starts_at, expires_at,
                                     credits_expire_at, renews_entitlement_id, granted_by, reason)
    VALUES (v_order.user_id, v_order.product_id, v_product.course_id, 'enrollment_order', v_order.id,
            v_starts, v_expires,
            CASE WHEN v_order.credit_valid_days IS NULL THEN NULL
                 ELSE public.fn_entitlement_end_of_day_vn(least(v_expires, public.fn_entitlement_end_of_day_vn(((v_starts AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => v_order.credit_valid_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh'))) END,
            v_renews, p_admin_id, p_note)
    RETURNING * INTO v_ent;
    IF v_order.ai_credits > 0 THEN
        INSERT INTO public.credit_ledger (user_id, entitlement_id, delta, reason, idempotency_key, actor_id)
        VALUES (v_order.user_id, v_ent.id, v_order.ai_credits, 'grant', 'order:' || v_order.id::text || ':grant',
                p_admin_id);
    END IF;
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_id, actor_kind, after, reason)
    VALUES (v_ent.id, 'grant', p_admin_id, 'admin',
            jsonb_build_object('source', 'enrollment_order', 'order_id', v_order.id, 'starts_at', v_starts,
                               'expires_at', v_expires, 'credits', v_order.ai_credits),
            p_note);
    -- Activate a deactivated (never suspended) learner; no UPDATE when active.
    IF NOT coalesce(v_active, true) THEN
        UPDATE public.users SET is_active = true
         WHERE id = v_order.user_id AND suspended_at IS NULL AND NOT is_active;
        IF NOT FOUND THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'order_confirm_user_changed';
        END IF;
    END IF;

    v_from := v_order.status;
    UPDATE public.enrollment_orders
       SET status = 'confirmed', confirmed_at = statement_timestamp(), confirmed_by = p_admin_id,
           entitlement_id = v_ent.id, received_vnd = coalesce(p_received_vnd, received_vnd),
           reopened_at = CASE WHEN v_reopened THEN statement_timestamp() ELSE reopened_at END
     WHERE id = v_order.id RETURNING * INTO v_order;
    PERFORM public.fn_enrollment_order_event(v_order, v_from, 'confirm', p_admin_id, 'admin', p_note);
    INSERT INTO public.learner_email_outbox (user_id, template, dedupe_key, payload)
    VALUES (v_order.user_id, 'order_confirmed', 'order:' || v_order.id::text || ':confirmed',
            jsonb_build_object('order_id', v_order.id, 'order_code', v_order.order_code,
                               'product_title', v_order.product_title, 'starts_at', v_starts,
                               'expires_at', v_expires, 'ai_credits', v_order.ai_credits));
    RETURN public.fn_enrollment_order_confirm_result('confirmed', v_ent, v_reopened);
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_entitlement_admin_grant(
    p_admin_id uuid, p_user_id uuid, p_product_id uuid, p_days integer, p_credits integer,
    p_review_mode text, p_reason text, p_request_key uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_product public.course_products%ROWTYPE;
    v_ent public.entitlements%ROWTYPE;
    v_days integer;
    v_credits integer;
BEGIN
    IF p_admin_id IS NULL OR p_user_id IS NULL OR p_request_key IS NULL
       OR (p_days IS NOT NULL AND p_days NOT BETWEEN 1 AND 3650)
       OR (p_credits IS NOT NULL AND p_credits NOT BETWEEN 0 AND 100000)
       OR (p_review_mode IS NOT NULL AND p_review_mode NOT IN ('ai_instant', 'teacher_review'))
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'entitlement_grant_invalid_argument';
    END IF;
    PERFORM public.fn_credit_lock_user(p_user_id);
    SELECT * INTO v_ent FROM public.entitlements
     WHERE source = 'admin_grant' AND source_ref = p_request_key AND user_id = p_user_id;
    IF FOUND THEN
        RETURN jsonb_build_object('status', 'replay', 'entitlement_id', v_ent.id);
    END IF;
    SELECT * INTO v_product FROM public.course_products WHERE id = p_product_id FOR SHARE;
    IF NOT FOUND OR v_product.archived_at IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'product_invalid');
    END IF;
    v_days := coalesce(p_days, v_product.access_days);
    v_credits := coalesce(p_credits, v_product.ai_credits);
    INSERT INTO public.entitlements (user_id, product_id, course_id, source, source_ref, starts_at, expires_at,
                                     credits_expire_at, review_mode, granted_by, reason)
    VALUES (p_user_id, v_product.id, v_product.course_id, 'admin_grant', p_request_key, statement_timestamp(),
            CASE WHEN v_days IS NULL THEN NULL
                 ELSE public.fn_entitlement_end_of_day_vn(((statement_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => v_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh') END,
            CASE WHEN v_product.credit_valid_days IS NULL THEN NULL
                 WHEN v_days IS NULL THEN public.fn_entitlement_end_of_day_vn(((statement_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => v_product.credit_valid_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh')
                 ELSE public.fn_entitlement_end_of_day_vn(((statement_timestamp() AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => least(v_days, v_product.credit_valid_days))) AT TIME ZONE 'Asia/Ho_Chi_Minh') END,
            p_review_mode, p_admin_id, p_reason)
    RETURNING * INTO v_ent;
    IF v_credits > 0 THEN
        INSERT INTO public.credit_ledger (user_id, entitlement_id, delta, reason, idempotency_key, actor_id)
        VALUES (p_user_id, v_ent.id, v_credits, 'grant', 'admin_grant:' || p_request_key::text, p_admin_id);
    END IF;
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_id, actor_kind, after, reason)
    VALUES (v_ent.id, 'grant', p_admin_id, 'admin',
            jsonb_build_object('source', 'admin_grant', 'access_days', v_days, 'credits', v_credits,
                               'review_mode', p_review_mode),
            p_reason);
    RETURN jsonb_build_object('status', 'granted', 'entitlement_id', v_ent.id, 'starts_at', v_ent.starts_at,
                              'expires_at', v_ent.expires_at, 'credits_granted', v_credits);
END;
$$;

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

CREATE OR REPLACE FUNCTION public.fn_access_code_entitlement_sync()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_product public.course_products%ROWTYPE;
    v_days integer;
    v_starts timestamptz;
    v_now timestamptz;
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

    -- FR-009, under the learner's lock: this code's first grant must not stack on
    -- another live entitlement of the same course.
    IF NOT EXISTS (SELECT 1 FROM public.entitlements
                    WHERE source = 'access_code' AND source_ref = NEW.id AND user_id = NEW.used_by) THEN
        -- Bound the wait for the learner's lock (repo convention: 5s). It lives in
        -- the function because the admin INSERT goes through PostgREST and cannot
        -- SET LOCAL itself; 55P03 is retryable (the API answers 503 grant_conflict)
        -- and rolls the statement back, so no code or grant is left behind.
        -- Only when the caller has none: a stricter bound already in force (e.g. the
        -- 3s of fn_activation_serialize, 359) must not be loosened by this trigger.
        -- set_config(..., true) is transaction-scoped: the bound stays for the rest of
        -- the transaction that fired the trigger, on the redemption path as well as the
        -- admin one (advisor decision, H37).
        IF current_setting('lock_timeout') = '0' THEN
            PERFORM set_config('lock_timeout', '5s', true);
        END IF;
        PERFORM public.fn_credit_lock_user(NEW.used_by);
        -- The clock is read AFTER the lock is held, never statement_timestamp():
        -- statements may start in the opposite order to the order in which they
        -- take the lock, and the grant just committed by the other transaction
        -- starts at a time later than this statement's start.
        v_now := clock_timestamp();
        IF EXISTS (SELECT 1 FROM public.entitlements e
                    WHERE e.user_id = NEW.used_by AND e.course_id = v_product.course_id
                      AND e.status = 'active'
                      AND e.starts_at <= v_now
                      AND (e.expires_at IS NULL OR e.expires_at > v_now)) THEN
            RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'already_has_course';
        END IF;
    END IF;

    v_days := coalesce(NEW.grant_days, v_product.access_days);
    -- A code is never used in the future: clamp a client-stamped used_at (the admin
    -- generate-and-assign path sends the app clock) to the database clock taken
    -- after the lock, so this grant is already "started" for the next one's check.
    v_now := coalesce(v_now, clock_timestamp());
    v_starts := least(coalesce(NEW.used_at, v_now), v_now);
    INSERT INTO public.entitlements (user_id, product_id, course_id, source, source_ref,
                                     starts_at, expires_at)
    VALUES (NEW.used_by, v_product.id, v_product.course_id, 'access_code', NEW.id, v_starts,
            CASE WHEN v_days IS NULL THEN NULL ELSE public.fn_entitlement_end_of_day_vn(((v_starts AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => v_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh') END)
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

REVOKE ALL ON FUNCTION public.fn_enrollment_order_confirm(uuid, uuid, text, boolean, integer, integer)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_enrollment_order_confirm(uuid, uuid, text, boolean, integer, integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_entitlement_admin_grant(uuid, uuid, uuid, integer, integer, text, text, uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_entitlement_admin_grant(uuid, uuid, uuid, integer, integer, text, text, uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_access_code_entitlement_sync()
    FROM PUBLIC, anon, authenticated, service_role;

DO $postcondition$
DECLARE
    v_helper regprocedure := 'public.fn_entitlement_end_of_day_vn(timestamptz)'::regprocedure;
    v_sync regprocedure := 'public.fn_access_code_entitlement_sync()'::regprocedure;
    v_fn regprocedure;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc
         WHERE oid = v_helper
           AND provolatile = 'i'
           AND NOT prosecdef
           AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: helper metadata';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_helper AND a.grantee = 0)
       OR has_function_privilege('anon', v_helper, 'EXECUTE')
       OR has_function_privilege('authenticated', v_helper, 'EXECUTE')
       OR has_function_privilege('service_role', v_helper, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: helper EXECUTE';
    END IF;
    IF public.fn_entitlement_end_of_day_vn('2026-12-18T07:20:00Z'::timestamptz)
           IS DISTINCT FROM '2026-12-18T16:59:59.999999Z'::timestamptz
       OR public.fn_entitlement_end_of_day_vn('2026-12-18T17:00:00Z'::timestamptz)
           IS DISTINCT FROM '2026-12-19T16:59:59.999999Z'::timestamptz
       OR public.fn_entitlement_end_of_day_vn(NULL::timestamptz) IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: helper rounding check';
    END IF;
    FOREACH v_fn IN ARRAY ARRAY[
        'public.fn_enrollment_order_confirm(uuid,uuid,text,boolean,integer,integer)'::regprocedure,
        'public.fn_entitlement_admin_grant(uuid,uuid,uuid,integer,integer,text,text,uuid)'::regprocedure,
        'public.fn_entitlement_admin_extend(uuid,uuid,integer,text)'::regprocedure
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc
             WHERE oid = v_fn AND prosecdef
               AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
               AND prosrc LIKE '%fn_entitlement_end_of_day_vn%'
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: rpc ' || v_fn;
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc p
             WHERE p.oid = v_fn
               AND has_function_privilege(p.proowner, v_helper, 'EXECUTE')
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: owner lacks helper EXECUTE for ' || v_fn;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                    WHERE p.oid = v_fn AND a.grantee = 0)
           OR has_function_privilege('anon', v_fn, 'EXECUTE')
           OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
           OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: rpc EXECUTE ' || v_fn;
        END IF;
    END LOOP;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc
         WHERE oid = v_sync AND prosecdef
           AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
           AND prosrc LIKE '%already_has_course%'
           AND prosrc LIKE '%lock_timeout%'
           AND prosrc LIKE '%fn_entitlement_end_of_day_vn%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: sync metadata/body';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
         WHERE p.oid = v_sync
           AND has_function_privilege(p.proowner, v_helper, 'EXECUTE')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: owner lacks helper EXECUTE for ' || v_sync;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_sync AND a.grantee = 0)
       OR has_function_privilege('anon', v_sync, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sync, 'EXECUTE')
       OR has_function_privilege('service_role', v_sync, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: sync EXECUTE';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_access_codes_entitlement_sync'
           AND tgrelid = 'public.access_codes'::regclass
           AND tgfoid = v_sync
           AND tgenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '518 postcondition: sync trigger';
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
