-- Migration: 543_free_trial_limits.sql  (DRAFT, not applied anywhere)
--
-- FREETRIAL-0047: closes four gaps left by 371 before the flag may be switched on.
--   1. FR-004: day caps open in six 4-hour windows (window_budget + reopens_at).
--   2. FR-003: a run can be given back while the money already spent stays booked.
--      timeout_settled now returns the run; released may carry an amount.
--   3. FR-003, FR-008, FR-014: runs per IP (day and in flight) and the filtered-essay
--      quota are checked in the same transaction as the reservation.
--   4. FR-037: outcome client_disconnected is counted per account and Vietnam day; the
--      seventh cut of a day keeps the run and closes the trial until midnight.
--
-- fn_trial_reserve gains p_ip_hash: the 4-argument version is DROPPED, so older code
-- fails closed (503) instead of running without the IP limit. No route, no flag, no AI.
-- Requires 371. Apply before 471; 471 must start from the bodies in this file.
-- Apply: staging first, only after Andy types the approval for this exact file.
-- ROLLBACK: rollback/543_free_trial_limits.sql (refuses while trial_usage holds rows).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
BEGIN
    IF to_regclass('public.trial_usage') IS NULL OR to_regclass('public.trial_spend_ledger') IS NULL THEN
        RAISE EXCEPTION 'migration_371_missing';
    END IF;
END
$pre$;

-- 1. Salted hash of the caller's IP, kept 90 days (Q-17). NULL once forgotten.
ALTER TABLE public.trial_usage ADD COLUMN IF NOT EXISTS ip_hash text;
CREATE INDEX IF NOT EXISTS ix_trial_usage_ip_day ON public.trial_usage (ip_hash, vn_day) WHERE ip_hash IS NOT NULL;

-- 2. Reserve. New p_limits keys: ip_day_count, ip_in_flight, filtered_day_count; a
--    missing one refuses, like every key of 371.
DROP FUNCTION IF EXISTS public.fn_trial_reserve(uuid, text, uuid, jsonb);
CREATE OR REPLACE FUNCTION public.fn_trial_reserve(
    p_user_id uuid, p_kind text, p_request_key uuid, p_ip_hash text, p_limits jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_day          date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
    v_account      public.trial_accounts%ROWTYPE;
    v_existing     public.trial_usage%ROWTYPE;
    v_day_count    integer;
    v_total_count  integer;
    v_lim_day      integer;
    v_lim_total    integer;
    v_res_a        numeric;
    v_res_o        numeric;
    v_dcap_a       numeric;
    v_dcap_o       numeric;
    v_dcap_t       numeric;
    v_tcap_a       numeric;
    v_tcap_o       numeric;
    v_tcap_t       numeric;
    v_day_a        numeric;
    v_day_o        numeric;
    v_tot_a        numeric;
    v_tot_o        numeric;
    v_window       interval;
    v_lim_ip       integer;
    v_lim_ip_run   integer;
    v_lim_filter   integer;
    -- Four-hour windows (FR-004): window 1..6 of the Vietnam day. The part of the day
    -- cap open so far is slot/6, which is "one sixth plus what earlier windows left".
    v_slot         integer := 1 + pg_catalog.date_part('hour', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::integer / 4;
    v_id           uuid;
    v_nan          numeric[] := ARRAY['NaN', 'Infinity', '-Infinity']::numeric[];
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('speaking', 'writing') THEN
        RAISE EXCEPTION 'trial_invalid_kind' USING ERRCODE = '22023';
    END IF;
    IF p_user_id IS NULL OR p_request_key IS NULL THEN
        RAISE EXCEPTION 'trial_missing_argument' USING ERRCODE = '22004';
    END IF;
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'trial_reserve_requires_read_committed';
    END IF;

    -- Fail closed: every limit must be present and a finite non-negative number.
    BEGIN
        v_lim_day   := (p_limits ->> 'day_count')::integer;
        v_lim_total := (p_limits ->> 'total_count')::integer;
        v_res_a     := (p_limits ->> 'reserve_anthropic_usd')::numeric;
        v_res_o     := (p_limits ->> 'reserve_openai_usd')::numeric;
        v_dcap_a    := (p_limits ->> 'day_cap_anthropic')::numeric;
        v_dcap_o    := (p_limits ->> 'day_cap_openai')::numeric;
        v_dcap_t    := (p_limits ->> 'day_cap_total')::numeric;
        v_tcap_a    := (p_limits ->> 'total_cap_anthropic')::numeric;
        v_tcap_o    := (p_limits ->> 'total_cap_openai')::numeric;
        v_tcap_t    := (p_limits ->> 'total_cap_total')::numeric;
        v_lim_ip     := (p_limits ->> 'ip_day_count')::integer;
        v_lim_ip_run := (p_limits ->> 'ip_in_flight')::integer;
        v_lim_filter := (p_limits ->> 'filtered_day_count')::integer;
        v_window    := pg_catalog.make_interval(hours => (p_limits ->> 'in_flight_hours')::integer);
    EXCEPTION WHEN others THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'limits_invalid');
    END;
    IF v_lim_day IS NULL OR v_lim_total IS NULL OR v_window IS NULL
       OR v_res_a IS NULL OR v_res_o IS NULL OR v_dcap_a IS NULL OR v_dcap_o IS NULL OR v_dcap_t IS NULL
       OR v_tcap_a IS NULL OR v_tcap_o IS NULL OR v_tcap_t IS NULL
       OR v_lim_ip IS NULL OR v_lim_ip_run IS NULL OR v_lim_filter IS NULL
       OR v_lim_ip < 0 OR v_lim_ip_run < 0 OR v_lim_filter < 0
       OR v_lim_day < 0 OR v_lim_total < 0 OR v_window < interval '0'
       OR v_res_a < 0 OR v_res_o < 0 OR v_dcap_a < 0 OR v_dcap_o < 0 OR v_dcap_t < 0
       OR v_tcap_a < 0 OR v_tcap_o < 0 OR v_tcap_t < 0
       OR v_dcap_a > 10000000 OR v_dcap_o > 10000000 OR v_dcap_t > 10000000
       OR v_tcap_a > 10000000 OR v_tcap_o > 10000000 OR v_tcap_t > 10000000
       OR v_res_a = ANY (v_nan) OR v_res_o = ANY (v_nan)
       OR v_dcap_a = ANY (v_nan) OR v_dcap_o = ANY (v_nan) OR v_dcap_t = ANY (v_nan)
       OR v_tcap_a = ANY (v_nan) OR v_tcap_o = ANY (v_nan) OR v_tcap_t = ANY (v_nan) THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'limits_invalid');
    END IF;

    -- The salted hash only (64 hex characters), never a raw address; no hash, no run.
    IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'ip_missing');
    END IF;

    -- Money is stored with 4 decimals: round each provider's hold once, here, and use
    -- exactly these two values for the cap checks, the total, the usage row and the ledger.
    -- A hold the column cannot store is refused instead of failing mid-reservation.
    IF v_res_a > 100000 OR v_res_o > 100000 THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'limits_invalid');
    END IF;
    v_res_a := pg_catalog.round(v_res_a, 4);
    v_res_o := pg_catalog.round(v_res_o, 4);

    -- One lock order for every caller: site, then the account row.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('trial-site-caps', 0));
    SELECT * INTO v_account FROM public.trial_accounts WHERE user_id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'no_account');
    END IF;
    IF v_account.blocked THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'blocked');
    END IF;

    -- Idempotent retry: only this caller's own key ever answers.
    SELECT * INTO v_existing FROM public.trial_usage
     WHERE user_id = p_user_id AND request_key = p_request_key;
    IF FOUND THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'duplicate',
            'reservation_id', v_existing.id, 'status', v_existing.status);
    END IF;

    -- One run at a time per account; a zero window turns the rule off (tests, tools).
    IF v_window > interval '0' AND EXISTS (SELECT 1 FROM public.trial_usage
                WHERE user_id = p_user_id AND status = 'reserved'
                  AND created_at > pg_catalog.now() - v_window) THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'in_flight');
    END IF;

    -- More than six runs cut by the learner's own client today: closed until midnight (FR-037).
    IF (SELECT count(*) FROM public.trial_usage
         WHERE user_id = p_user_id AND vn_day = v_day AND reason = 'client_disconnected') > 6 THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'disconnect_limit');
    END IF;

    SELECT count(*) FILTER (WHERE vn_day = v_day), count(*)
      INTO v_day_count, v_total_count
      FROM public.trial_usage
     WHERE user_id = p_user_id AND kind = p_kind AND status IN ('reserved', 'consumed');
    IF v_day_count >= v_lim_day THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'daily_limit');
    END IF;
    IF v_total_count >= v_lim_total THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'total_limit');
    END IF;

    -- Per IP (FR-003, FR-008): runs open now, then runs graded today. A run cut by the
    -- client still counts here; a system failure or a filtered essay does not.
    IF v_window > interval '0' AND (SELECT count(*) FROM public.trial_usage
         WHERE ip_hash = p_ip_hash AND status = 'reserved'
           AND created_at > pg_catalog.now() - v_window) >= v_lim_ip_run THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'ip_in_flight');
    END IF;
    IF (SELECT count(*) FROM public.trial_usage
         WHERE ip_hash = p_ip_hash AND vn_day = v_day
           AND (status IN ('reserved', 'consumed') OR reason = 'client_disconnected')) >= v_lim_ip THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'ip_daily_limit');
    END IF;

    -- Filtered essays have their own daily quota (FR-014); they never cost a graded run.
    IF p_kind = 'writing' AND (SELECT count(*) FROM public.trial_usage
         WHERE user_id = p_user_id AND kind = 'writing' AND vn_day = v_day AND status = 'filtered') >= v_lim_filter THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'filter_limit');
    END IF;

    -- Site USD per provider from the anonymous ledger, so erasing an account never lowers it.
    SELECT coalesce(sum(spent_usd) FILTER (WHERE provider = 'anthropic' AND vn_day = v_day), 0),
           coalesce(sum(spent_usd) FILTER (WHERE provider = 'openai' AND vn_day = v_day), 0),
           coalesce(sum(spent_usd) FILTER (WHERE provider = 'anthropic'), 0),
           coalesce(sum(spent_usd) FILTER (WHERE provider = 'openai'), 0)
      INTO v_day_a, v_day_o, v_tot_a, v_tot_o
      FROM public.trial_spend_ledger;
    IF v_day_a + v_res_a > v_dcap_a OR v_day_o + v_res_o > v_dcap_o
       OR v_day_a + v_day_o + v_res_a + v_res_o > v_dcap_t THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'day_budget');
    END IF;
    IF v_tot_a + v_res_a > v_tcap_a OR v_tot_o + v_res_o > v_tcap_o
       OR v_tot_a + v_tot_o + v_res_a + v_res_o > v_tcap_t THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'total_budget');
    END IF;

    -- Checked last, so a day or programme cap is never reported as a passing window.
    IF (v_day_a + v_res_a) * 6 > v_dcap_a * v_slot OR (v_day_o + v_res_o) * 6 > v_dcap_o * v_slot
       OR (v_day_a + v_day_o + v_res_a + v_res_o) * 6 > v_dcap_t * v_slot THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'window_budget',
            'reopens_at', (v_day::timestamp + pg_catalog.make_interval(hours => v_slot * 4)) AT TIME ZONE 'Asia/Ho_Chi_Minh');
    END IF;

    INSERT INTO public.trial_usage (user_id, kind, vn_day, status, request_key,
                                    ip_hash, reserved_anthropic_usd, reserved_openai_usd, reserved_usd)
    VALUES (p_user_id, p_kind, v_day, 'reserved', p_request_key, p_ip_hash, v_res_a, v_res_o, v_res_a + v_res_o)
    RETURNING id INTO v_id;
    INSERT INTO public.trial_spend_ledger (vn_day, provider, spent_usd) VALUES
        (v_day, 'anthropic', v_res_a), (v_day, 'openai', v_res_o)
    ON CONFLICT (vn_day, provider) DO UPDATE SET spent_usd = public.trial_spend_ledger.spent_usd + EXCLUDED.spent_usd;
    RETURN pg_catalog.jsonb_build_object('granted', true, 'reason', 'ok', 'reservation_id', v_id);
END $$;

REVOKE ALL ON FUNCTION public.fn_trial_reserve(uuid, text, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_trial_reserve(uuid, text, uuid, text, jsonb) TO service_role;

-- 3. Settle: same signature as 371, two more outcomes.
CREATE OR REPLACE FUNCTION public.fn_trial_settle(
    p_user_id uuid, p_reservation_id uuid, p_outcome text,
    p_actual_anthropic_usd numeric DEFAULT NULL, p_actual_openai_usd numeric DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_row public.trial_usage%ROWTYPE;
    v_eff_a numeric;
    v_eff_o numeric;
    v_cut   integer;
    v_nan numeric[] := ARRAY['NaN', 'Infinity', '-Infinity']::numeric[];
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('settled', 'released', 'timeout_settled', 'client_disconnected', 'filtered') THEN
        RAISE EXCEPTION 'trial_invalid_outcome' USING ERRCODE = '22023';
    END IF;
    IF (p_actual_anthropic_usd IS NOT NULL AND (p_actual_anthropic_usd < 0 OR p_actual_anthropic_usd = ANY (v_nan)))
       OR (p_actual_openai_usd IS NOT NULL AND (p_actual_openai_usd < 0 OR p_actual_openai_usd = ANY (v_nan))) THEN
        RAISE EXCEPTION 'trial_invalid_amount' USING ERRCODE = '22023';
    END IF;
    IF p_actual_anthropic_usd > 100000 OR p_actual_openai_usd > 100000 THEN
        RAISE EXCEPTION 'trial_invalid_amount' USING ERRCODE = '22023';
    END IF;
    p_actual_anthropic_usd := pg_catalog.round(p_actual_anthropic_usd, 4);
    p_actual_openai_usd    := pg_catalog.round(p_actual_openai_usd, 4);
    -- Same lock order as reserve (site lock first), so the two ledger rows are never
    -- locked in opposite orders by a reserve and a settle.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('trial-site-caps', 0));
    -- 'released' with no amount means nothing was sent to a provider. Every other outcome
    -- with no amount costs what it reserved, so an unknown cost is never booked as free.
    IF p_outcome = 'released' THEN
        p_actual_anthropic_usd := coalesce(p_actual_anthropic_usd, 0);
        p_actual_openai_usd    := coalesce(p_actual_openai_usd, 0);
    END IF;
    -- Runs of this account cut by its own client on the day of this reservation (FR-037).
    SELECT count(*) INTO v_cut
      FROM public.trial_usage u
      JOIN public.trial_usage mine ON mine.id = p_reservation_id AND mine.user_id = p_user_id
     WHERE u.user_id = p_user_id AND u.vn_day = mine.vn_day AND u.reason = 'client_disconnected';
    UPDATE public.trial_usage
       SET status     = CASE p_outcome WHEN 'settled' THEN 'consumed'
                                       WHEN 'filtered' THEN 'filtered'
                                       -- The seventh cut of a day is no longer given back.
                                       WHEN 'client_disconnected' THEN CASE WHEN v_cut >= 6 THEN 'consumed' ELSE 'released' END
                                       ELSE 'released' END,
           reason     = CASE WHEN p_outcome IN ('timeout_settled', 'client_disconnected') THEN p_outcome ELSE reason END,
           actual_anthropic_usd = p_actual_anthropic_usd,
           actual_openai_usd    = p_actual_openai_usd,
           actual_usd = CASE WHEN p_actual_anthropic_usd IS NULL AND p_actual_openai_usd IS NULL THEN NULL
                             ELSE coalesce(p_actual_anthropic_usd, reserved_anthropic_usd)
                                + coalesce(p_actual_openai_usd, reserved_openai_usd) END,
           settled_at = pg_catalog.now()
     WHERE id = p_reservation_id AND user_id = p_user_id AND status = 'reserved'
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'reservation_not_found' USING ERRCODE = 'P0002';
    END IF;
    -- The ledger held reserved amounts; whatever happens to the slot, the money spent stays,
    -- up to what was reserved.
    v_eff_a := least(coalesce(v_row.actual_anthropic_usd, v_row.reserved_anthropic_usd), v_row.reserved_anthropic_usd);
    v_eff_o := least(coalesce(v_row.actual_openai_usd, v_row.reserved_openai_usd), v_row.reserved_openai_usd);
    UPDATE public.trial_spend_ledger
       SET spent_usd = greatest(0, spent_usd - CASE provider WHEN 'anthropic' THEN v_row.reserved_anthropic_usd
                                                             ELSE v_row.reserved_openai_usd END
                       + CASE provider WHEN 'anthropic' THEN v_eff_a ELSE v_eff_o END)
     WHERE vn_day = v_row.vn_day;
    RETURN pg_catalog.jsonb_build_object(
        'status', v_row.status,
        'reserved_usd', v_row.reserved_usd,
        'disconnects_today', v_cut + CASE WHEN p_outcome = 'client_disconnected' THEN 1 ELSE 0 END,
        'overrun', coalesce(v_row.actual_anthropic_usd > v_row.reserved_anthropic_usd, false)
                OR coalesce(v_row.actual_openai_usd > v_row.reserved_openai_usd, false));
END $$;

REVOKE ALL ON FUNCTION public.fn_trial_settle(uuid, uuid, text, numeric, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_trial_settle(uuid, uuid, text, numeric, numeric) TO service_role;

-- 4. The money table stays closed to service_role; the 90-day job forgets IPs through here.
CREATE OR REPLACE FUNCTION public.fn_trial_forget_ip()
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_rows integer;
BEGIN
    UPDATE public.trial_usage SET ip_hash = NULL
     WHERE ip_hash IS NOT NULL AND created_at < pg_catalog.now() - interval '90 days';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows;
END $$;

REVOKE ALL ON FUNCTION public.fn_trial_forget_ip() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_trial_forget_ip() TO service_role;

-- 5. Postcheck: any leak fails the whole transaction.
DO $post$
DECLARE
    t text;
    v_fn regprocedure;
BEGIN
    IF to_regprocedure('public.fn_trial_reserve(uuid,text,uuid,jsonb)') IS NOT NULL THEN
        RAISE EXCEPTION 'old_reserve_still_present';
    END IF;
    FOREACH t IN ARRAY ARRAY['fn_trial_reserve(uuid,text,uuid,text,jsonb)', 'fn_trial_settle(uuid,uuid,text,numeric,numeric)',
                             'fn_trial_forget_ip()'] LOOP
        v_fn := ('public.' || t)::regprocedure;
        IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn)
           OR (SELECT proconfig FROM pg_proc WHERE oid = v_fn) IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
           OR has_function_privilege('anon', v_fn, 'EXECUTE')
           OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
           OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
            RAISE EXCEPTION 'function_privilege_leak: %', t;
        END IF;
    END LOOP;
    IF has_table_privilege('service_role', 'public.trial_usage', 'INSERT')
       OR has_any_column_privilege('service_role', 'public.trial_usage', 'UPDATE')
       OR has_table_privilege('service_role', 'public.trial_usage', 'DELETE')
       OR has_any_column_privilege('anon', 'public.trial_usage', 'SELECT')
       OR has_any_column_privilege('authenticated', 'public.trial_usage', 'SELECT') THEN
        RAISE EXCEPTION 'trial_usage_privilege_leak';
    END IF;
END
$post$;

COMMIT;
