-- Rollback of 512_listening_answer_write_lease.sql (LISTENLEASE-0105).
-- Run ONLY after the client no longer takes leases and no in-progress guarded
-- attempt remains (rollout.md stage 3). The guard below refuses otherwise,
-- because dropping the columns would silently turn a protected attempt back
-- into last-write-wins. Restores the mig 224 body of fn_upsert_listening_answer.
-- Needs the same typed approval as the forward apply. Remove the ledger row
-- only under a separately reviewed decision.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.listening_test_attempts
                WHERE write_guard_at IS NOT NULL AND status = 'in_progress'
                  AND resume_expires_at > now()) THEN
        RAISE EXCEPTION 'rollback_512_guarded_attempts_in_progress';
    END IF;
END;
$$;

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
    RETURNING jsonb_array_length(a.answers) INTO v_count;
    RETURN v_count;
END;
$$;

DROP FUNCTION IF EXISTS public.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer);
DROP FUNCTION IF EXISTS public.fn_listening_renew_write_lease(uuid, uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.fn_listening_take_write_lease(uuid, uuid, integer, boolean);

ALTER TABLE public.listening_test_attempts
    DROP COLUMN IF EXISTS write_lease_expires_at,
    DROP COLUMN IF EXISTS write_lease_token,
    DROP COLUMN IF EXISTS write_guard_at;

DO $$
BEGIN
    IF to_regprocedure('public.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer)') IS NOT NULL THEN
        RAISE EXCEPTION 'rollback_512_postcondition: cas function still present';
    END IF;
END;
$$;

COMMIT;
