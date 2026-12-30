-- Rollback of 543_free_trial_limits.sql: restores the 371 bodies of reserve and settle.
-- Prefer rolling back code only. Refuses while trial_usage holds rows: the 371 functions
-- would count those rows without the IP, filter and disconnect limits. Run before the
-- rollback of 371.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
LOCK TABLE public.trial_usage IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM public.trial_usage) THEN
        RAISE EXCEPTION 'trial_usage still holds rows; roll back code only' USING ERRCODE = 'P0001';
    END IF;
END
$guard$;
DROP FUNCTION IF EXISTS public.fn_trial_forget_ip();
DROP FUNCTION IF EXISTS public.fn_trial_reserve(uuid, text, uuid, text, jsonb);
DROP INDEX IF EXISTS public.ix_trial_usage_ip_day;
ALTER TABLE public.trial_usage DROP COLUMN IF EXISTS ip_hash;

-- 6. Reserve (all caps enforced here; a missing limit refuses). p_limits keys:
--    day_count, total_count, in_flight_hours,
--    reserve_anthropic_usd, reserve_openai_usd (what this run holds),
--    day_cap_anthropic, day_cap_openai, day_cap_total,
--    total_cap_anthropic, total_cap_openai, total_cap_total (USD, site wide).
CREATE OR REPLACE FUNCTION public.fn_trial_reserve(
    p_user_id uuid, p_kind text, p_request_key uuid, p_limits jsonb)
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
        v_window    := pg_catalog.make_interval(hours => (p_limits ->> 'in_flight_hours')::integer);
    EXCEPTION WHEN others THEN
        RETURN pg_catalog.jsonb_build_object('granted', false, 'reason', 'limits_invalid');
    END;
    IF v_lim_day IS NULL OR v_lim_total IS NULL OR v_window IS NULL
       OR v_res_a IS NULL OR v_res_o IS NULL OR v_dcap_a IS NULL OR v_dcap_o IS NULL OR v_dcap_t IS NULL
       OR v_tcap_a IS NULL OR v_tcap_o IS NULL OR v_tcap_t IS NULL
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

    INSERT INTO public.trial_usage (user_id, kind, vn_day, status, request_key,
                                    reserved_anthropic_usd, reserved_openai_usd, reserved_usd)
    VALUES (p_user_id, p_kind, v_day, 'reserved', p_request_key, v_res_a, v_res_o, v_res_a + v_res_o)
    RETURNING id INTO v_id;
    INSERT INTO public.trial_spend_ledger (vn_day, provider, spent_usd) VALUES
        (v_day, 'anthropic', v_res_a), (v_day, 'openai', v_res_o)
    ON CONFLICT (vn_day, provider) DO UPDATE SET spent_usd = public.trial_spend_ledger.spent_usd + EXCLUDED.spent_usd;
    RETURN pg_catalog.jsonb_build_object('granted', true, 'reason', 'ok', 'reservation_id', v_id);
END $$;

REVOKE ALL ON FUNCTION public.fn_trial_reserve(uuid, text, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_trial_reserve(uuid, text, uuid, jsonb) TO service_role;

-- 7. Settle: by reservation id AND user AND status, never by request key alone.
--    An actual left NULL means "the provider cost what it reserved".
CREATE OR REPLACE FUNCTION public.fn_trial_settle(
    p_user_id uuid, p_reservation_id uuid, p_outcome text,
    p_actual_anthropic_usd numeric DEFAULT NULL, p_actual_openai_usd numeric DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    v_row public.trial_usage%ROWTYPE;
    v_eff_a numeric;
    v_eff_o numeric;
    v_nan numeric[] := ARRAY['NaN', 'Infinity', '-Infinity']::numeric[];
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('settled', 'released', 'timeout_settled') THEN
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
    UPDATE public.trial_usage
       SET status     = CASE WHEN p_outcome = 'released' THEN 'released' ELSE 'consumed' END,
           reason     = CASE WHEN p_outcome = 'timeout_settled' THEN 'timeout_settled' ELSE reason END,
           actual_anthropic_usd = CASE WHEN p_outcome = 'released' THEN NULL ELSE p_actual_anthropic_usd END,
           actual_openai_usd    = CASE WHEN p_outcome = 'released' THEN NULL ELSE p_actual_openai_usd END,
           actual_usd = CASE WHEN p_outcome = 'released'
                              OR (p_actual_anthropic_usd IS NULL AND p_actual_openai_usd IS NULL) THEN NULL
                             ELSE coalesce(p_actual_anthropic_usd, reserved_anthropic_usd)
                                + coalesce(p_actual_openai_usd, reserved_openai_usd) END,
           settled_at = pg_catalog.now()
     WHERE id = p_reservation_id AND user_id = p_user_id AND status = 'reserved'
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'reservation_not_found' USING ERRCODE = 'P0002';
    END IF;
    -- The ledger held reserved amounts; a settled line costs at most that, a released one nothing.
    IF v_row.status = 'released' THEN
        v_eff_a := 0;
        v_eff_o := 0;
    ELSE
        v_eff_a := least(coalesce(v_row.actual_anthropic_usd, v_row.reserved_anthropic_usd), v_row.reserved_anthropic_usd);
        v_eff_o := least(coalesce(v_row.actual_openai_usd, v_row.reserved_openai_usd), v_row.reserved_openai_usd);
    END IF;
    UPDATE public.trial_spend_ledger
       SET spent_usd = greatest(0, spent_usd - CASE provider WHEN 'anthropic' THEN v_row.reserved_anthropic_usd
                                                             ELSE v_row.reserved_openai_usd END
                       + CASE provider WHEN 'anthropic' THEN v_eff_a ELSE v_eff_o END)
     WHERE vn_day = v_row.vn_day;
    RETURN pg_catalog.jsonb_build_object(
        'status', v_row.status,
        'reserved_usd', v_row.reserved_usd,
        'overrun', coalesce(v_row.actual_anthropic_usd > v_row.reserved_anthropic_usd, false)
                OR coalesce(v_row.actual_openai_usd > v_row.reserved_openai_usd, false));
END $$;

REVOKE ALL ON FUNCTION public.fn_trial_settle(uuid, uuid, text, numeric, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_trial_settle(uuid, uuid, text, numeric, numeric) TO service_role;

COMMIT;
