-- LISTENLEASE-0105: Listening answer compare-and-set and per-attempt write lease.
--
-- A resumed Listening test could lose recovered answers because
-- fn_upsert_listening_answer (161/224) is last-write-wins per q_num and the
-- "send only if the server still holds the base value" check ran in the
-- browser, where it cannot be atomic. This migration adds the server side:
--
--   * three NULLABLE columns on listening_test_attempts: write_guard_at marks
--     an attempt as guarded (set once, by take-lease), write_lease_token_sha256 and
--     write_lease_expires_at hold the current lease;
--   * fn_listening_take_write_lease / fn_listening_renew_write_lease /
--     fn_upsert_listening_answer_cas: every check and the write run inside one
--     statement on the attempt row, so two tabs, an expiry and a save are
--     serialized by the row lock;
--   * fn_upsert_listening_answer (legacy) keeps its signature and result, and
--     refuses (NULL, nothing written) once an attempt is guarded, so a guard
--     unaware writer cannot slip a write in between the router's read and the
--     write.
--
-- An attempt that never took a lease behaves exactly as before. No row is
-- changed by this migration and no privilege other than the three new
-- functions is granted (service_role only).
--
-- No apply on merge. Staging first through the advisory-locked runner, then
-- production before the code that takes leases is enabled
-- (LISTENING_WRITE_GUARD_ENABLED stays off until then), only with anh Andy's
-- own typed approval. Rollback: rollback/512_listening_answer_write_lease.sql,
-- only after the client no longer takes leases and no in-progress guarded
-- attempt remains (specs/0105-listening-answer-write-lease/rollout.md).

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE public.listening_test_attempts
    ADD COLUMN IF NOT EXISTS write_guard_at timestamptz,
    ADD COLUMN IF NOT EXISTS write_lease_token_sha256 text,
    ADD COLUMN IF NOT EXISTS write_lease_expires_at timestamptz;

COMMENT ON COLUMN public.listening_test_attempts.write_guard_at IS
'LISTENLEASE-0105: set once when the owner first takes a write lease; the attempt is then in guarded mode until it is submitted or abandoned. NULL = legacy last-write-wins.';
COMMENT ON COLUMN public.listening_test_attempts.write_lease_token_sha256 IS
'LISTENLEASE-0105: lowercase hex SHA-256 of the random token of the tab that last took the write lease. The raw token exists only in the take-lease response and is never stored, so a reader of this row (owner policy, SELECT grant) learns nothing usable. Never logged.';

-- Legacy save: unchanged except that a guarded attempt is refused (NULL).
CREATE OR REPLACE FUNCTION public.fn_upsert_listening_answer(
    p_attempt_id uuid, p_q_num integer, p_user_answer text
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
    UPDATE public.listening_test_attempts a
       SET answers = (
           SELECT COALESCE(jsonb_agg(s.x ORDER BY
               CASE WHEN s.x->>'q_num' ~ '^[0-9]+$'
                    THEN (s.x->>'q_num')::int ELSE 2147483647 END), '[]'::jsonb)
             FROM (
                 SELECT e AS x FROM jsonb_array_elements(a.answers) AS e
                  WHERE e->>'q_num' IS DISTINCT FROM p_q_num::text
                 UNION ALL
                 SELECT jsonb_build_object('q_num', p_q_num,
                     'user_answer', COALESCE(p_user_answer, ''),
                     'answered_at', to_jsonb(now()))
             ) s
       )
     WHERE a.id = p_attempt_id AND a.status = 'in_progress'
       AND a.resume_expires_at > now()
       AND a.write_guard_at IS NULL
    RETURNING jsonb_array_length(a.answers) INTO v_count;
    RETURN v_count;
END;
$$;

-- Time rule for the three functions below: PostgreSQL's now() is fixed at the
-- start of the TRANSACTION, so a call that waited on the attempt row lock would
-- judge expiry (and promise a TTL) from before the wait. Each function takes
-- the row lock FIRST, then reads clock_timestamp() once (v_now) and uses that
-- one instant for every check and for the new expiry.

-- Take (or re-take) the write lease. p_allow_new = the admission setting:
-- when false an attempt that is not yet guarded stays legacy (NULL result).
CREATE OR REPLACE FUNCTION public.fn_listening_take_write_lease(
    p_attempt_id uuid, p_user_id uuid, p_ttl_seconds integer, p_allow_new boolean
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_status text; v_resume timestamptz; v_guard timestamptz;
    v_token uuid; v_expires timestamptz; v_ttl integer; v_now timestamptz;
BEGIN
    v_ttl := GREATEST(5, LEAST(COALESCE(p_ttl_seconds, 60), 600));
    SELECT a.status, a.resume_expires_at, a.write_guard_at
      INTO v_status, v_resume, v_guard
      FROM public.listening_test_attempts a
     WHERE a.id = p_attempt_id AND a.user_id = p_user_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    v_now := clock_timestamp();
    IF v_status IS DISTINCT FROM 'in_progress' OR v_resume IS NULL OR v_resume <= v_now
       OR (v_guard IS NULL AND NOT COALESCE(p_allow_new, false)) THEN
        RETURN NULL;
    END IF;
    v_token := gen_random_uuid();
    v_expires := v_now + make_interval(secs => v_ttl);
    UPDATE public.listening_test_attempts a
       SET write_guard_at = COALESCE(a.write_guard_at, v_now),
           write_lease_token_sha256 = encode(sha256(convert_to(v_token::text, 'UTF8')), 'hex'),
           write_lease_expires_at = v_expires
     WHERE a.id = p_attempt_id;
    RETURN jsonb_build_object('lease_token', v_token, 'expires_at', v_expires);
END;
$$;

-- Renew succeeds only while the caller's token is still the stored one, even
-- if it expired: expiry is not takeover. Once another tab took the lease the
-- old token can never renew.
CREATE OR REPLACE FUNCTION public.fn_listening_renew_write_lease(
    p_attempt_id uuid, p_user_id uuid, p_token uuid, p_ttl_seconds integer
)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_status text; v_resume timestamptz; v_guard timestamptz; v_token text;
    v_expires timestamptz; v_ttl integer; v_now timestamptz;
BEGIN
    IF p_token IS NULL THEN
        RETURN NULL;
    END IF;
    v_ttl := GREATEST(5, LEAST(COALESCE(p_ttl_seconds, 60), 600));
    SELECT a.status, a.resume_expires_at, a.write_guard_at, a.write_lease_token_sha256
      INTO v_status, v_resume, v_guard, v_token
      FROM public.listening_test_attempts a
     WHERE a.id = p_attempt_id AND a.user_id = p_user_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    v_now := clock_timestamp();
    IF v_status IS DISTINCT FROM 'in_progress' OR v_resume IS NULL OR v_resume <= v_now
       OR v_guard IS NULL OR v_token IS DISTINCT FROM encode(sha256(convert_to(p_token::text, 'UTF8')), 'hex') THEN
        RETURN NULL;
    END IF;
    v_expires := v_now + make_interval(secs => v_ttl);
    UPDATE public.listening_test_attempts a
       SET write_lease_expires_at = v_expires
     WHERE a.id = p_attempt_id;
    RETURN v_expires;
END;
$$;

-- Guarded save: status, token, expiry, already-applied and base_value checks
-- and the write, all under one row lock. Nothing is written unless ok.
-- Result: {"ok": true, "answer_count": n, "applied": true|false}
--      or {"ok": false, "reason": "...", "stored_value": ...}.
-- Reasons: not_found, not_open (not in progress or past its resume expiry),
-- not_guarded, lease_required, lease_lost, lease_expired, answer_conflict.
CREATE OR REPLACE FUNCTION public.fn_upsert_listening_answer_cas(
    p_attempt_id uuid, p_user_id uuid, p_q_num integer, p_user_answer text,
    p_base_value text, p_token uuid, p_ttl_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_status text; v_resume timestamptz; v_guard timestamptz;
    v_token text; v_lease_exp timestamptz; v_answers jsonb;
    v_stored text; v_has boolean; v_count integer; v_ttl integer; v_now timestamptz;
BEGIN
    v_ttl := GREATEST(5, LEAST(COALESCE(p_ttl_seconds, 60), 600));
    SELECT a.status, a.resume_expires_at, a.write_guard_at,
           a.write_lease_token_sha256, a.write_lease_expires_at, a.answers
      INTO v_status, v_resume, v_guard, v_token, v_lease_exp, v_answers
      FROM public.listening_test_attempts a
     WHERE a.id = p_attempt_id AND a.user_id = p_user_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
    END IF;
    v_now := clock_timestamp();      -- after the lock: the instant every check below uses
    IF v_status IS DISTINCT FROM 'in_progress' OR v_resume IS NULL OR v_resume <= v_now THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'not_open');
    END IF;
    IF v_guard IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'not_guarded');
    END IF;
    IF p_token IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'lease_required');
    END IF;
    IF v_token IS DISTINCT FROM encode(sha256(convert_to(p_token::text, 'UTF8')), 'hex') THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'lease_lost');
    END IF;
    IF v_lease_exp IS NULL OR v_lease_exp <= v_now THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'lease_expired');
    END IF;

    SELECT true, e->>'user_answer' INTO v_has, v_stored
      FROM jsonb_array_elements(COALESCE(v_answers, '[]'::jsonb)) AS e
     WHERE e->>'q_num' IS NOT DISTINCT FROM p_q_num::text
     LIMIT 1;
    v_has := COALESCE(v_has, false);
    IF NOT v_has THEN
        v_stored := NULL;
    END IF;

    -- Already applied (a retry after a lost response): acknowledge, write
    -- nothing, still count as an accepted call that extends the lease.
    IF v_has AND v_stored IS NOT DISTINCT FROM COALESCE(p_user_answer, '') THEN
        UPDATE public.listening_test_attempts a
           SET write_lease_expires_at = v_now + make_interval(secs => v_ttl)
         WHERE a.id = p_attempt_id;
        RETURN jsonb_build_object('ok', true, 'applied', false,
            'answer_count', jsonb_array_length(COALESCE(v_answers, '[]'::jsonb)));
    END IF;
    IF v_stored IS DISTINCT FROM p_base_value THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'answer_conflict',
                                  'stored_value', v_stored);
    END IF;

    UPDATE public.listening_test_attempts a
       SET write_lease_expires_at = v_now + make_interval(secs => v_ttl),
           answers = (
           SELECT COALESCE(jsonb_agg(s.x ORDER BY
               CASE WHEN s.x->>'q_num' ~ '^[0-9]+$'
                    THEN (s.x->>'q_num')::int ELSE 2147483647 END), '[]'::jsonb)
             FROM (
                 SELECT e AS x FROM jsonb_array_elements(COALESCE(a.answers, '[]'::jsonb)) AS e
                  WHERE e->>'q_num' IS DISTINCT FROM p_q_num::text
                 UNION ALL
                 SELECT jsonb_build_object('q_num', p_q_num,
                     'user_answer', COALESCE(p_user_answer, ''),
                     'answered_at', to_jsonb(v_now))
             ) s
       )
     WHERE a.id = p_attempt_id
    RETURNING jsonb_array_length(a.answers) INTO v_count;
    RETURN jsonb_build_object('ok', true, 'applied', true, 'answer_count', v_count);
END;
$$;

-- The legacy save is replaced above, so restate its 224 grants: service_role only.
REVOKE ALL ON FUNCTION public.fn_upsert_listening_answer(uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_upsert_listening_answer(uuid, integer, text) TO service_role;
REVOKE ALL ON FUNCTION public.fn_listening_take_write_lease(uuid, uuid, integer, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_listening_renew_write_lease(uuid, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_listening_take_write_lease(uuid, uuid, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_listening_renew_write_lease(uuid, uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer) TO service_role;

DO $$
BEGIN
    IF to_regprocedure('public.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer)') IS NULL
       OR to_regprocedure('public.fn_listening_take_write_lease(uuid, uuid, integer, boolean)') IS NULL
       OR to_regprocedure('public.fn_listening_renew_write_lease(uuid, uuid, uuid, integer)') IS NULL THEN
        RAISE EXCEPTION 'migration_512_postcondition: a lease function is missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'listening_test_attempts'
           AND column_name = 'write_guard_at') THEN
        RAISE EXCEPTION 'migration_512_postcondition: write_guard_at missing';
    END IF;
END;
$$;

COMMIT;
