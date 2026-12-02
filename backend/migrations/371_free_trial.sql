-- Migration: 371_free_trial.sql
--
-- FREETRIAL-0047 T001 (H23a, plan "Persistence và migration 371"). The database
-- foundation of the free trial grading: eligibility mark, trial tables, reserve
-- and settle functions, a private evidence view and a private audio bucket.
-- No route, no flag, no AI call: nothing here is reachable from the product
-- until T002+ ship, and free_trial_enabled stays OFF.
--
--   users.first_activated_at   monotonic mark, NULL -> value only (trigger
--                              trg_users_zz_first_activated_at, truth table in
--                              plan.md). Backfilled from the evidence view.
--   trial_private.v_user_activation_evidence(user_id, earliest)
--                              hand-written allowlist of tables only an activated
--                              account can write (plan.md, SA N21-N23). The
--                              mark of an old account is its users.created_at.
--   trial_accounts, trial_usage, trial_rate_events, trial_captcha_tokens,
--   trial_email_tombstones, trial_writing_submissions, trial_speaking_results,
--   trial_spend_ledger         RLS on, no policy, no client privilege. The ledger
--                              holds the site's spend per day and names no user,
--                              so erasing an account never lowers it.
--   fn_trial_reserve / fn_trial_settle
--                              SECURITY DEFINER, service_role only. The trial
--                              caps (per-account day and total counts, site day
--                              and total USD) are enforced HERE. Every limit
--                              arrives in p_limits and a missing one refuses
--                              (fail closed); the safe defaults live in the
--                              service (T002), not in this function.
--   storage bucket trial-audio private, restrictive storage guard (the 500
--                              account-exports pattern).
--
-- SPEC DRIFT (advisor-accepted 2026-12-01, SA must confirm): plan.md allows 371
-- to change fn_ai_budget_reserve (scopes trial_*, period kind total). This
-- migration does NOT touch the shared budget function of the class grading path
-- (333/340/367): the trial caps live in fn_trial_reserve, per provider (anthropic,
-- openai) and combined (FR-004), read from an anonymous ledger; trial spend never
-- draws on the platform's own anthropic/openai/total budgets. Configurable
-- caps (0080 / migration 471) build on this later. Hence the rollback has no
-- budget function to restore. Second drift: `earliest` of the evidence view is
-- the account's created_at (no per-table timestamp is assumed), not the minimum
-- of per-table timestamps.
--
-- Apply: staging first through the advisory-locked runner after Andy types the
-- approval for this exact apply; production needs a separate approval. Not applied
-- by the PR. The ALTER TABLE takes ACCESS EXCLUSIVE on users until commit: run at
-- a quiet hour. lock_timeout and statement_timeout abort the whole migration.
--
-- ROLLBACK: backend/migrations/rollback/371_free_trial.sql. Prefer rolling back
-- code only. The script refuses while any trial row or trial audio object exists,
-- and keeps users.first_activated_at, its function and its trigger on purpose.
--
-- Postcheck (read-only; every row must be t|t|f|f|t):
--   SELECT p.proname, p.prosecdef, p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'],
--          has_function_privilege('anon', p.oid, 'EXECUTE'),
--          has_function_privilege('authenticated', p.oid, 'EXECUTE'),
--          has_function_privilege('service_role', p.oid, 'EXECUTE')
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname IN ('fn_trial_reserve', 'fn_trial_settle');

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- 0. Preconditions
DO $pre$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        RAISE EXCEPTION 'service_role_missing';
    END IF;
    IF to_regclass('public.users') IS NULL THEN
        RAISE EXCEPTION 'users_missing';
    END IF;
END
$pre$;

-- 1. The mark (ADD COLUMN holds ACCESS EXCLUSIVE until commit; see header).
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS first_activated_at timestamptz;
LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE;

-- 2. Evidence view: private schema, hand-written allowlist.
CREATE SCHEMA IF NOT EXISTS trial_private;
REVOKE ALL ON SCHEMA trial_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA trial_private TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA trial_private REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

DROP VIEW IF EXISTS trial_private.v_user_activation_evidence;
CREATE VIEW trial_private.v_user_activation_evidence
WITH (security_invoker = true) AS
WITH evidence(user_id) AS (
    SELECT u.id FROM public.users u
     WHERE u.is_active
        OR u.access_code_used IS NOT NULL
        OR (u.permissions IS NOT NULL AND pg_catalog.to_jsonb(u.permissions) <> '[]'::jsonb
            AND pg_catalog.to_jsonb(u.permissions) <> 'null'::jsonb)
        OR u.suspended_at IS NOT NULL
        OR u.role IN ('instructor', 'admin')
    UNION SELECT user_id FROM public.user_code_assignments WHERE user_id IS NOT NULL
    UNION SELECT used_by FROM public.access_codes WHERE used_by IS NOT NULL
    UNION SELECT target_user_id FROM public.access_code_audit
           WHERE target_user_id IS NOT NULL
             AND action NOT IN ('promote_role_rejected', 'enroll_reassign_rejected', 'enroll_rejected_cohort_archived')
    UNION SELECT target_user_id FROM public.staff_security_audit
           WHERE event = 'active_changed' AND (after ->> 'is_active') = 'true'
    UNION SELECT user_id FROM public.students WHERE user_id IS NOT NULL
    UNION SELECT s.user_id FROM public.student_cohort_memberships t JOIN public.students s ON s.id = t.student_id
    UNION SELECT s.user_id FROM public.class_assignment_items t JOIN public.students s ON s.id = t.student_id
    UNION SELECT s.user_id FROM public.writing_essays t JOIN public.students s ON s.id = t.student_id
    UNION SELECT s.user_id FROM public.writing_drafts t JOIN public.students s ON s.id = t.student_id
    UNION SELECT s.user_id FROM public.writing_assignments t JOIN public.students s ON s.id = t.student_id
    UNION SELECT s.user_id FROM public.essay_regrade_requests t JOIN public.students s ON s.id = t.student_id
    UNION SELECT user_id FROM public.sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.quiz_sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.quiz_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.vocabulary_exercise_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.vocabulary_set_sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.vocab_unit_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.advanced_vocab_question_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.flashcard_reviews WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.reading_test_attempts WHERE user_id IS NOT NULL AND share_token IS NULL
    UNION SELECT user_id FROM public.listening_test_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.listening_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.listening_sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.exam_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.mock_exam_sittings WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.mock_exam_assignments WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.dictation_sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.grammar_diagnostic_sessions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.grammar_lesson_attempts WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.course_writing_submissions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.course_section_submissions WHERE user_id IS NOT NULL
    UNION SELECT user_id FROM public.course_pronunciation_submissions WHERE user_id IS NOT NULL
)
SELECT e.user_id,
       coalesce(u.created_at, pg_catalog.now()) AS earliest
  FROM evidence e
  JOIN public.users u ON u.id = e.user_id
 WHERE e.user_id IS NOT NULL;

REVOKE ALL ON trial_private.v_user_activation_evidence FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON trial_private.v_user_activation_evidence TO service_role;

-- 3. Trigger: NULL -> value only (truth table in plan.md, rows 1-13).
CREATE OR REPLACE FUNCTION public.trg_users_first_activated_at()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.first_activated_at := coalesce(NEW.first_activated_at,
                                           CASE WHEN NEW.is_active THEN now() END);
    ELSE
        NEW.first_activated_at := coalesce(OLD.first_activated_at, NEW.first_activated_at,
                                           CASE WHEN NEW.is_active THEN now() END);
    END IF;
    RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.trg_users_first_activated_at() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_users_zz_first_activated_at ON public.users;
CREATE TRIGGER trg_users_zz_first_activated_at
    BEFORE INSERT OR UPDATE OF is_active, first_activated_at ON public.users
    FOR EACH ROW EXECUTE FUNCTION public.trg_users_first_activated_at();
REVOKE UPDATE (first_activated_at) ON public.users FROM anon, authenticated;

-- 4. Backfill through the trigger (rows 7 and 8): the earliest mark stays.
UPDATE public.users u
   SET first_activated_at = e.earliest
  FROM trial_private.v_user_activation_evidence e
 WHERE e.user_id = u.id AND u.first_activated_at IS NULL;

DO $post_mark$
BEGIN
    IF EXISTS (SELECT 1 FROM public.users u
                WHERE u.first_activated_at IS NULL
                  AND (u.is_active OR EXISTS (SELECT 1 FROM trial_private.v_user_activation_evidence e
                                               WHERE e.user_id = u.id))) THEN
        RAISE EXCEPTION 'first_activated_at_backfill_incomplete' USING ERRCODE = '55000';
    END IF;
END
$post_mark$;

-- 5. Trial tables
CREATE TABLE IF NOT EXISTS public.trial_accounts (
    user_id         uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
    activated_at    timestamptz NOT NULL DEFAULT now(),
    email_norm_hash text NOT NULL UNIQUE,
    device_hash     text,
    ip_hash         text,
    blocked         boolean NOT NULL DEFAULT false,
    blocked_reason  text
);

CREATE TABLE IF NOT EXISTS public.trial_usage (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    kind         text NOT NULL CHECK (kind IN ('speaking', 'writing')),
    vn_day       date NOT NULL,
    status       text NOT NULL DEFAULT 'reserved'
                     CHECK (status IN ('reserved', 'consumed', 'released', 'filtered')),
    request_key  uuid NOT NULL,
    reason       text,
    -- Spend per provider (FR-004): reserved_usd is always the sum of the two.
    reserved_anthropic_usd numeric(10, 4) NOT NULL DEFAULT 0 CHECK (reserved_anthropic_usd >= 0 AND reserved_anthropic_usd <> 'NaN'),
    reserved_openai_usd    numeric(10, 4) NOT NULL DEFAULT 0 CHECK (reserved_openai_usd >= 0 AND reserved_openai_usd <> 'NaN'),
    reserved_usd numeric(10, 4) NOT NULL CHECK (reserved_usd >= 0 AND reserved_usd <> 'NaN'),
    actual_anthropic_usd   numeric(10, 4) CHECK (actual_anthropic_usd IS NULL OR (actual_anthropic_usd >= 0 AND actual_anthropic_usd <> 'NaN')),
    actual_openai_usd      numeric(10, 4) CHECK (actual_openai_usd IS NULL OR (actual_openai_usd >= 0 AND actual_openai_usd <> 'NaN')),
    actual_usd   numeric(10, 4) CHECK (actual_usd IS NULL OR (actual_usd >= 0 AND actual_usd <> 'NaN')),
    CONSTRAINT trial_usage_reserved_is_sum CHECK (reserved_usd = reserved_anthropic_usd + reserved_openai_usd),
    created_at   timestamptz NOT NULL DEFAULT now(),
    settled_at   timestamptz,
    CONSTRAINT trial_usage_user_request_key UNIQUE (user_id, request_key),
    CONSTRAINT trial_usage_settled_consistent CHECK ((status = 'reserved') = (settled_at IS NULL))
);
CREATE INDEX IF NOT EXISTS ix_trial_usage_user_kind_day ON public.trial_usage (user_id, kind, vn_day);
CREATE INDEX IF NOT EXISTS ix_trial_usage_day ON public.trial_usage (vn_day) WHERE status IN ('reserved', 'consumed');

CREATE TABLE IF NOT EXISTS public.trial_rate_events (
    key_hash     text NOT NULL,
    kind         text NOT NULL CHECK (kind IN ('activation_ip', 'grading_ip', 'activation_global', 'config_ip', 'read_user')),
    vn_day       date NOT NULL,
    window_start timestamptz NOT NULL,
    count        integer NOT NULL DEFAULT 0 CHECK (count >= 0),
    PRIMARY KEY (key_hash, kind, window_start)
);

-- Anonymous spend ledger (Repo Guard HOLD on #2793). Money already paid or held
-- for the site outlives any one learner: erasing an account deletes its
-- trial_usage rows, never this ledger, which names no user. One row per Vietnam
-- day: spent_usd = what reservations hold plus what settled lines cost (never more
-- than they reserved). The day and total caps are read from here. One row per
-- day and provider, so FR-004 caps hold per provider and in total (the trial
-- never draws on the platform's own anthropic/openai/total budgets).
CREATE TABLE IF NOT EXISTS public.trial_spend_ledger (
    vn_day    date NOT NULL,
    provider  text NOT NULL CHECK (provider IN ('anthropic', 'openai')),
    spent_usd numeric(12, 4) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0 AND spent_usd <> 'NaN'),
    PRIMARY KEY (vn_day, provider)
);

CREATE TABLE IF NOT EXISTS public.trial_captcha_tokens (
    token_hash text PRIMARY KEY,
    used_at    timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS public.trial_email_tombstones (
    email_norm_hash text PRIMARY KEY,
    ever_activated  boolean NOT NULL DEFAULT false,
    ever_trial      boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.trial_writing_submissions (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    request_key     uuid NOT NULL,
    prompt_id       text,
    task            smallint NOT NULL CHECK (task IN (1, 2)),
    essay_text      text NOT NULL,
    word_count      integer CHECK (word_count IS NULL OR word_count >= 0),
    input_log       jsonb,
    forensic_score  numeric,
    filter_result   text,
    grading         jsonb,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT trial_writing_user_request_key UNIQUE (user_id, request_key)
);

CREATE TABLE IF NOT EXISTS public.trial_speaking_results (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
    request_key uuid NOT NULL,
    question_id text,
    transcript  text,
    grading     jsonb,
    audio_path  text CHECK (audio_path IS NULL OR audio_path NOT LIKE '%://%'),
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT trial_speaking_user_request_key UNIQUE (user_id, request_key)
);

-- RLS on, spelled out per table (the repo guard reads these lines).
ALTER TABLE public.trial_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_rate_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_captcha_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_email_tombstones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_writing_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_speaking_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trial_spend_ledger ENABLE ROW LEVEL SECURITY;

DO $rls$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['trial_accounts', 'trial_usage', 'trial_rate_events', 'trial_captcha_tokens',
                             'trial_email_tombstones', 'trial_writing_submissions', 'trial_speaking_results',
                             'trial_spend_ledger'] LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', t);
        -- Money tables are written only through the SECURITY DEFINER functions below.
        IF t IN ('trial_usage', 'trial_spend_ledger') THEN
            EXECUTE format('GRANT SELECT ON public.%I TO service_role', t);
        ELSE
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
        END IF;
    END LOOP;
END
$rls$;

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

-- 8. Private audio bucket (FR-033), guarded like account-exports (500).
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('trial-audio', 'trial-audio', false, 10485760,
        ARRAY['audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg'])
ON CONFLICT (id) DO UPDATE
    SET public = false,
        file_size_limit = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS trial_audio_backend_only ON storage.objects;
CREATE POLICY trial_audio_backend_only ON storage.objects
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (bucket_id IS DISTINCT FROM 'trial-audio')
    WITH CHECK (bucket_id IS DISTINCT FROM 'trial-audio');

-- 9. Postcheck: any leak fails the whole transaction.
DO $post$
DECLARE
    t text;
    p text;
    r text;
    v_fn regprocedure;
BEGIN
    FOREACH t IN ARRAY ARRAY['trial_accounts', 'trial_usage', 'trial_rate_events', 'trial_captcha_tokens',
                             'trial_email_tombstones', 'trial_writing_submissions', 'trial_speaking_results',
                             'trial_spend_ledger'] LOOP
        IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN
            RAISE EXCEPTION 'rls_off: %', t;
        END IF;
        FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            FOREACH p IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
                IF has_table_privilege(r, 'public.' || t, p) THEN
                    RAISE EXCEPTION 'table_privilege_leak: % % %', r, t, p;
                END IF;
            END LOOP;
        END LOOP;
    END LOOP;
    IF has_table_privilege('service_role', 'public.trial_usage', 'INSERT')
       OR has_table_privilege('service_role', 'public.trial_usage', 'UPDATE')
       OR has_table_privilege('service_role', 'public.trial_usage', 'DELETE')
       OR has_table_privilege('service_role', 'public.trial_spend_ledger', 'INSERT')
       OR has_table_privilege('service_role', 'public.trial_spend_ledger', 'UPDATE')
       OR has_table_privilege('service_role', 'public.trial_spend_ledger', 'DELETE') THEN
        RAISE EXCEPTION 'money_table_service_role_write';
    END IF;
    IF has_schema_privilege('anon', 'trial_private', 'USAGE')
       OR has_schema_privilege('authenticated', 'trial_private', 'USAGE')
       OR has_table_privilege('anon', 'trial_private.v_user_activation_evidence', 'SELECT')
       OR has_table_privilege('authenticated', 'trial_private.v_user_activation_evidence', 'SELECT') THEN
        RAISE EXCEPTION 'evidence_view_privilege_leak';
    END IF;
    IF NOT (has_schema_privilege('service_role', 'trial_private', 'USAGE')
            AND has_table_privilege('service_role', 'trial_private.v_user_activation_evidence', 'SELECT')) THEN
        RAISE EXCEPTION 'evidence_view_service_role_missing';
    END IF;
    FOREACH t IN ARRAY ARRAY['fn_trial_reserve(uuid,text,uuid,jsonb)', 'fn_trial_settle(uuid,uuid,text,numeric,numeric)'] LOOP
        v_fn := ('public.' || t)::regprocedure;
        IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn)
           OR (SELECT proconfig FROM pg_proc WHERE oid = v_fn) IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
           OR has_function_privilege('anon', v_fn, 'EXECUTE')
           OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
           OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
            RAISE EXCEPTION 'function_privilege_leak: %', t;
        END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'trial-audio' AND public = false) THEN
        RAISE EXCEPTION 'trial_audio_bucket_not_private';
    END IF;
END
$post$;

COMMIT;
