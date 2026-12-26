-- ADMIN-EXTEND-IDEMPOTENT-KEY-1 (#415, D-448, COURSEACCESS-0055, D-1353):
-- Add UUID request_key idempotency to fn_entitlement_admin_extend so double
-- clicks or network retries never extend an entitlement twice.
--
-- Apply order: requires 383, 384, and 518 (ENTITLEMENT-END-OF-DAY-VN-1, PR #3496).
-- No apply on merge: pending_feature entitlement_extend_request_key. Staging first
-- under the advisory lock with Andy's typed approval; production only after
-- staging verification with Andy's separate approval.
--
-- 1. Adds nullable public.entitlement_events.request_key (uuid) with a partial
--    unique index for action = 'extend' AND request_key IS NOT NULL. Zero
--    backfill, zero lock on historical rows, append-only trigger untouched.
-- 2. Keeps BOTH overloads during rollout:
--    - Legacy 4-arg public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
--      from migration 518 stays intact so old code keeps working with VN
--      end-of-day rounding while the new code rolls out.
--    - New 5-arg public.fn_entitlement_admin_extend(uuid, uuid, integer, text, uuid)
--      built on migration 518's exact VN end-of-day rounding body, where
--      p_request_key is REQUIRED (NULL raises 22023).
--      - Serializes concurrent retries on the same key with pg_advisory_xact_lock
--        (transaction-mode pooler safe).
--      - Same key + same (entitlement_id, admin_id, days, reason) returns
--        {'status': 'replay', 'entitlement_id', 'expires_at', 'credits_expire_at'}
--        using the original event's timestamps (never extends a second time).
--      - Same key + different payload returns {'status': 'request_key_conflict'}.
--      - Different key executes the exact 518 VN end-of-day extend logic and
--        stores request_key.
-- 3. Both signatures, SECURITY DEFINER, search_path, VN end-of-day helper usage,
--    and service_role-only EXECUTE privileges are asserted in postcondition.
--
-- Rollback: rollback/520_entitlement_extend_request_key.sql drops the 5-arg
-- overload and partial unique index, restores/keeps the exact 518 4-arg
-- function (with VN end-of-day rounding), and keeps the request_key column.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- 0. Precondition: 383/384 and 518 (VN end-of-day rounding) must exist.
DO $pre$
BEGIN
    IF to_regclass('public.entitlements') IS NULL
       OR to_regclass('public.entitlement_events') IS NULL THEN
        RAISE EXCEPTION 'entitlement_tables_missing: apply 383 first';
    END IF;
    IF to_regprocedure('public.fn_entitlement_end_of_day_vn(timestamptz)') IS NULL
       OR to_regprocedure('public.fn_entitlement_admin_extend(uuid,uuid,integer,text)') IS NULL
       OR NOT EXISTS (
           SELECT 1 FROM pg_proc
            WHERE oid = to_regprocedure('public.fn_entitlement_admin_extend(uuid,uuid,integer,text)')
              AND pg_catalog.strpos(prosrc, 'fn_entitlement_end_of_day_vn') > 0
       ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = '518_required_apply_518_first: migration 520 builds on 518 fn_entitlement_admin_extend(4-arg) with fn_entitlement_end_of_day_vn';
    END IF;
END;
$pre$;

ALTER TABLE public.entitlement_events
    ADD COLUMN IF NOT EXISTS request_key uuid;

CREATE UNIQUE INDEX IF NOT EXISTS ux_entitlement_events_extend_request_key
    ON public.entitlement_events (request_key)
    WHERE action = 'extend' AND request_key IS NOT NULL;

-- Keeps the 4-arg 518 overload intact and adds the 5-arg idempotent overload
-- built on 518's VN end-of-day rounding body.
-- Extending the course never extends the carry hold (carry_expires_at).
CREATE OR REPLACE FUNCTION public.fn_entitlement_admin_extend(
    p_admin_id uuid, p_entitlement_id uuid, p_days integer, p_reason text, p_request_key uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_ent public.entitlements%ROWTYPE;
    v_ev public.entitlement_events%ROWTYPE;
    v_before jsonb;
BEGIN
    IF p_admin_id IS NULL OR p_entitlement_id IS NULL OR p_request_key IS NULL
       OR p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'entitlement_extend_invalid_argument';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('entitlement_extend:' || p_request_key::text, 0)
    );

    SELECT * INTO v_ev
      FROM public.entitlement_events
     WHERE action = 'extend' AND request_key = p_request_key
     LIMIT 1;
    IF FOUND THEN
        IF v_ev.entitlement_id IS NOT DISTINCT FROM p_entitlement_id
           AND v_ev.actor_id IS NOT DISTINCT FROM p_admin_id
           AND (v_ev.after ->> 'days')::integer IS NOT DISTINCT FROM p_days
           AND v_ev.reason IS NOT DISTINCT FROM p_reason THEN
            RETURN jsonb_build_object(
                'status', 'replay',
                'entitlement_id', v_ev.entitlement_id,
                'expires_at', v_ev.after -> 'expires_at',
                'credits_expire_at', v_ev.after -> 'credits_expire_at'
            );
        END IF;
        RETURN jsonb_build_object('status', 'request_key_conflict');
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
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_id, actor_kind, before, after, reason, request_key)
    VALUES (v_ent.id, 'extend', p_admin_id, 'admin', v_before,
            jsonb_build_object('expires_at', v_ent.expires_at, 'credits_expire_at', v_ent.credits_expire_at,
                               'days', p_days),
            p_reason, p_request_key);
    RETURN jsonb_build_object('status', 'extended', 'entitlement_id', v_ent.id, 'expires_at', v_ent.expires_at,
                              'credits_expire_at', v_ent.credits_expire_at);
END;
$$;

REVOKE ALL ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text, uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text, uuid)
    TO service_role;

-- ── Postcondition ───────────────────────────────────────────────────────────
DO $postcondition$
DECLARE
    v_fn4 regprocedure := 'public.fn_entitlement_admin_extend(uuid,uuid,integer,text)'::regprocedure;
    v_fn5 regprocedure := 'public.fn_entitlement_admin_extend(uuid,uuid,integer,text,uuid)'::regprocedure;
    v_routine regprocedure;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_attribute
         WHERE attrelid = 'public.entitlement_events'::regclass
           AND attname = 'request_key'
           AND atttypid = 'uuid'::regtype
           AND NOT attisdropped
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 postcondition: request_key column missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_index ix
          JOIN pg_class i ON i.oid = ix.indexrelid
          JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ix.indkey[0]
         WHERE ix.indrelid = 'public.entitlement_events'::regclass
           AND i.relname = 'ux_entitlement_events_extend_request_key'
           AND ix.indisunique
           AND ix.indisvalid
           AND ix.indnkeyatts = 1
           AND a.attname = 'request_key'
           AND ix.indpred IS NOT NULL
           AND pg_catalog.pg_get_expr(ix.indpred, ix.indrelid) IN (
               '((action = ''extend''::text) AND (request_key IS NOT NULL))',
               '((request_key IS NOT NULL) AND (action = ''extend''::text))',
               '((action = ''extend'') AND (request_key IS NOT NULL))',
               '((request_key IS NOT NULL) AND (action = ''extend''))'
           )
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 postcondition: unique index missing, invalid, or wrong definition';
    END IF;
    FOREACH v_routine IN ARRAY ARRAY[v_fn4, v_fn5] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_proc
             WHERE oid = v_routine
               AND prosecdef
               AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']
               AND pg_catalog.strpos(prosrc, 'fn_entitlement_end_of_day_vn') > 0
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 postcondition: definer/search_path/518 helper ' || v_routine;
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
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 postcondition: EXECUTE privileges ' || v_routine;
        END IF;
    END LOOP;
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_entitlement_events_append_only'
           AND tgrelid = 'public.entitlement_events'::regclass
           AND tgfoid = 'public.fn_course_commerce_append_only()'::regprocedure
           AND tgenabled IN ('O', 'A')
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_trigger
         WHERE tgname = 'trg_entitlement_events_no_truncate'
           AND tgrelid = 'public.entitlement_events'::regclass
           AND tgfoid = 'public.fn_course_commerce_append_only()'::regprocedure
           AND tgenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '520 postcondition: append-only trigger missing or rebound';
    END IF;
END;
$postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
