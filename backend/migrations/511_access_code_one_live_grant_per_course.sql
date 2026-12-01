-- COURSEACCESS-0055 FR-009 (G04-T06), one live grant per course for access codes.
--
-- Problem: the "you already have this course" check in /auth/activate and in
-- generate-and-assign runs before the writing transaction. 383's grant trigger
-- only deduplicates per code (UNIQUE (source, source_ref, user_id)), so two
-- different codes for the same course, used at the same time, both passed the
-- check and both granted an entitlement plus credits (Repo Guard HOLD and Codex
-- P2 on #2768).
--
-- Change: fn_access_code_entitlement_sync (383) now, before it grants, takes the
-- learner's credit lock (fn_credit_lock_user, the lock of every 384/385/387
-- grant, confirm and reserve) and refuses with MESSAGE 'already_has_course' when
-- the learner holds ANOTHER live entitlement of the same course. "Live" is the
-- same test as services/entitlements.has_course_entitlement: status 'active',
-- started, not expired. Only the grant is guarded:
--   * an expired, revoked or not-yet-started entitlement does not block, so a
--     valid renewal (order confirm, a code after expiry) is not tightened;
--   * the check runs only when this code has no entitlement of its own yet, so
--     later UPDATEs of an already-used code (revoke, edit) never raise;
--   * enrollment_order / admin_grant / class_conversion paths are not touched.
-- The error aborts the statement that used the code, so the code stays unused
-- (fn_activation_serialize returns activation_error; the API answers 409), and
-- no credit is written.
--
-- Time: both sides of "live" and the start of the new grant use clock_timestamp()
-- read after the lock is held (not statement_timestamp()), and a client-stamped
-- used_at is clamped to that clock, so a grant committed by the lock's previous
-- holder always counts as started, whatever order the statements began in.
--
-- Lock order note: fn_activation_serialize (359) holds the user row FOR UPDATE,
-- then this advisory lock; an admin grant holds the advisory lock, then its
-- entitlement INSERT takes KEY SHARE on the same user row. Two such calls for one
-- learner can therefore meet in a deadlock; PostgreSQL aborts one (40P01), which
-- 359 reports as activation_conflict (503, code unused, safe to retry).
--
-- No table, column or row is created or changed. Forward: pending_feature
-- access_code_one_live_grant (own group, so a course_commerce run of 383 + 384
-- never picks it up). No apply on merge: staging first under the advisory-locked
-- runner after SA review and Andy's typed approval; production only at an
-- authorised staging-to-main promotion, after 383 and 384. Re-runnable; one
-- transaction; postcondition block.
-- Rollback: rollback/511_access_code_one_live_grant_per_course.sql restores the
-- 383 body (the API then still answers 409 from its pre-check, without the
-- concurrency guarantee). Entitlements and ledger rows are never touched.
-- Rolling the app back does not make the rollback safe (an older build still
-- redeems through the shared RPC and 383's trigger still grants); see the header
-- of the rollback file for the evidence required before running it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $precondition$
BEGIN
    IF to_regprocedure('public.fn_access_code_entitlement_sync()') IS NULL
       OR to_regprocedure('public.fn_access_code_entitlement_revoke(uuid,uuid,text)') IS NULL
       OR to_regprocedure('public.fn_credit_lock_user(uuid)') IS NULL
       OR to_regclass('public.entitlements') IS NULL
       OR to_regclass('public.course_products') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '511 needs 383 and 384 first';
    END IF;
END;
$precondition$;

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
DECLARE
    v_fn regprocedure := 'public.fn_access_code_entitlement_sync()'::regprocedure;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_fn AND prosecdef
                      AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
                      AND prosrc LIKE '%already_has_course%' AND prosrc LIKE '%lock_timeout%') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '511 postcondition: definer/search_path/body';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_fn AND a.grantee = 0)
       OR has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '511 postcondition: EXECUTE';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_access_codes_entitlement_sync'
                      AND tgrelid = 'public.access_codes'::regclass AND tgfoid = v_fn) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '511 postcondition: trigger';
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
