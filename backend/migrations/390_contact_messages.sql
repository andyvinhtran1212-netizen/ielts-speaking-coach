-- 390_contact_messages.sql — ENROLL-0060 T07 (G05-T07, FR-043): "/contact" messages.
--
-- Anyone, signed in or not, may leave a question on /contact. The table holds
-- the message and who sent it; the endpoint never mails the sender and takes no
-- attachment. The only way in is the function below, which refuses a burst
-- before it writes (spec 0060 plan 5.7: 3 per hour per hashed IP, 5 per day per
-- address). Nothing is added to or changed in an existing object.
--
--   contact_messages                    RLS on, no policy, no client privilege.
--                                       service_role keeps SELECT for support.
--   fn_contact_submit(name, email, topic, body, user_id, ip_hash) → jsonb
--                                       {allowed:true,retry_after_s:0} after one
--                                       insert, or {allowed:false,retry_after_s:n}
--                                       and no insert. Advisory locks (IP key,
--                                       then address key, always in that order)
--                                       make the count-then-insert race-free
--                                       across workers. A refused call writes
--                                       nothing, so the counter cannot be
--                                       inflated by being refused.
--
-- The limits count stored rows, so an honeypot hit or a malformed request,
-- which the route answers without calling the function, never consumes a slot.
-- Message rows hold personal data (name, address, text). The retention sweep
-- has no cron yet, so rows stay until an admin or the sweep removes them.
--
-- ROLLBACK: backend/migrations/rollback/390_contact_messages.sql (function
-- first, then the table). Deploy the pre-T07 backend first: POST /api/contact
-- answers 503 contact_unavailable while the function is missing.
--
-- Postcheck (read-only; every row must be t|t|f|f|t):
--   SELECT p.proname, p.prosecdef, p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'],
--          has_function_privilege('anon', p.oid, 'EXECUTE'),
--          has_function_privilege('authenticated', p.oid, 'EXECUTE'),
--          has_function_privilege('service_role', p.oid, 'EXECUTE')
--     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
--    WHERE n.nspname = 'public' AND p.proname = 'fn_contact_submit';

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- 0. Preconditions
DO $pre$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        RAISE EXCEPTION 'service_role_missing';
    END IF;
    IF to_regclass('public.users') IS NULL THEN
        RAISE EXCEPTION 'users_table_missing';
    END IF;
END;
$pre$;

-- 1. Messages
CREATE TABLE IF NOT EXISTS public.contact_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CONSTRAINT contact_messages_name_check
        CHECK (char_length(name) BETWEEN 1 AND 120),
    email text NOT NULL CONSTRAINT contact_messages_email_check
        CHECK (char_length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
    topic text NOT NULL CONSTRAINT contact_messages_topic_check
        CHECK (topic IN ('enrollment', 'account', 'content', 'other')),
    body text NOT NULL CONSTRAINT contact_messages_body_check
        CHECK (char_length(body) BETWEEN 10 AND 4000),
    user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
    ip_hash text CONSTRAINT contact_messages_ip_hash_check
        CHECK (ip_hash IS NULL OR char_length(ip_hash) BETWEEN 1 AND 128),
    status text NOT NULL DEFAULT 'new' CONSTRAINT contact_messages_status_check
        CHECK (status IN ('new', 'resolved')),
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    CONSTRAINT contact_messages_resolved_consistent
        CHECK ((status = 'resolved') = (resolved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ix_contact_messages_ip_recent
    ON public.contact_messages (ip_hash, created_at) WHERE ip_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_contact_messages_email_recent
    ON public.contact_messages (lower(email), created_at);
CREATE INDEX IF NOT EXISTS ix_contact_messages_created
    ON public.contact_messages (created_at);
CREATE INDEX IF NOT EXISTS ix_contact_messages_status
    ON public.contact_messages (status, created_at DESC);

ALTER TABLE public.contact_messages ENABLE ROW LEVEL SECURITY;
-- No policy. The only write is fn_contact_submit; service_role keeps SELECT for
-- support queries (RLSCLEANUP-0039 / SECWRITE-0022 pattern).
REVOKE ALL ON public.contact_messages FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.contact_messages TO service_role;

-- 2. Submit (limit, then insert, under advisory locks)
CREATE OR REPLACE FUNCTION public.fn_contact_submit(
    p_name text, p_email text, p_topic text, p_body text, p_user_id uuid, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    c_ip_window    CONSTANT interval := interval '1 hour';
    c_ip_max       CONSTANT integer  := 3;
    c_email_window CONSTANT interval := interval '1 day';
    c_email_max    CONSTANT integer  := 5;
    c_site_window  CONSTANT interval := interval '1 hour';
    c_site_max     CONSTANT integer  := 300;
    v_now        timestamptz;
    v_count      integer;
    v_free_at    timestamptz;
    v_retry      integer := 0;
    v_email_key  text;
BEGIN
    IF p_email IS NULL OR p_email = '' THEN
        RAISE EXCEPTION 'contact_email_required' USING ERRCODE = '22004';
    END IF;
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'contact_submit_requires_read_committed';
    END IF;
    v_email_key := pg_catalog.lower(p_email);

    -- Always IP first, then address: two callers never wait on each other in a cycle.
    IF p_ip_hash IS NOT NULL THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended('contact-ip:' || p_ip_hash, 0));
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('contact-email:' || v_email_key, 0));
    v_now := pg_catalog.clock_timestamp();

    IF p_ip_hash IS NOT NULL THEN
        SELECT count(*) INTO v_count
          FROM public.contact_messages
         WHERE ip_hash = p_ip_hash AND created_at > v_now - c_ip_window;
        IF v_count >= c_ip_max THEN
            SELECT created_at + c_ip_window INTO v_free_at
              FROM public.contact_messages
             WHERE ip_hash = p_ip_hash AND created_at > v_now - c_ip_window
             ORDER BY created_at
             OFFSET v_count - c_ip_max LIMIT 1;
            v_retry := GREATEST(v_retry, pg_catalog.ceil(EXTRACT(EPOCH FROM v_free_at - v_now))::integer);
        END IF;
    END IF;

    SELECT count(*) INTO v_count
      FROM public.contact_messages
     WHERE pg_catalog.lower(email) = v_email_key AND created_at > v_now - c_email_window;
    IF v_count >= c_email_max THEN
        SELECT created_at + c_email_window INTO v_free_at
          FROM public.contact_messages
         WHERE pg_catalog.lower(email) = v_email_key AND created_at > v_now - c_email_window
         ORDER BY created_at
         OFFSET v_count - c_email_max LIMIT 1;
        v_retry := GREATEST(v_retry, pg_catalog.ceil(EXTRACT(EPOCH FROM v_free_at - v_now))::integer);
    END IF;

    -- Site-wide ceiling (SA M1): many addresses and many networks cannot grow
    -- the table or flood the support inbox without bound. Counted without a
    -- lock on purpose: a few extra rows at the boundary are harmless.
    SELECT count(*) INTO v_count
      FROM public.contact_messages
     WHERE created_at > v_now - c_site_window;
    IF v_count >= c_site_max THEN
        SELECT created_at + c_site_window INTO v_free_at
          FROM public.contact_messages
         WHERE created_at > v_now - c_site_window
         ORDER BY created_at
         OFFSET v_count - c_site_max LIMIT 1;
        v_retry := GREATEST(v_retry, pg_catalog.ceil(EXTRACT(EPOCH FROM v_free_at - v_now))::integer);
    END IF;

    IF v_retry > 0 THEN
        RETURN pg_catalog.jsonb_build_object('allowed', false, 'retry_after_s', GREATEST(1, v_retry));
    END IF;

    -- SA L2: a valid sign-in without a public.users row must not lose the message.
    IF p_user_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id) THEN
        p_user_id := NULL;
    END IF;

    INSERT INTO public.contact_messages (name, email, topic, body, user_id, ip_hash, created_at)
    VALUES (p_name, p_email, p_topic, p_body, p_user_id, p_ip_hash, v_now);
    RETURN pg_catalog.jsonb_build_object('allowed', true, 'retry_after_s', 0);
END $$;

REVOKE ALL ON FUNCTION public.fn_contact_submit(text, text, text, text, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_contact_submit(text, text, text, text, uuid, text) TO service_role;

-- 3. Postcheck (fails the transaction on a privilege leak)
DO $post$
DECLARE
    v_fn regprocedure := 'public.fn_contact_submit(text,text,text,text,uuid,text)'::regprocedure;
BEGIN
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.contact_messages'::regclass) THEN
        RAISE EXCEPTION 'rls_off: contact_messages';
    END IF;
    IF has_table_privilege('anon', 'public.contact_messages', 'SELECT')
       OR has_table_privilege('authenticated', 'public.contact_messages', 'SELECT')
       OR has_table_privilege('service_role', 'public.contact_messages', 'INSERT')
       OR has_table_privilege('service_role', 'public.contact_messages', 'UPDATE')
       OR has_table_privilege('service_role', 'public.contact_messages', 'DELETE') THEN
        RAISE EXCEPTION 'table_privilege_leak: contact_messages';
    END IF;
    IF has_function_privilege('anon', v_fn, 'EXECUTE') OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'function_privilege_wrong: fn_contact_submit';
    END IF;
END;
$post$;

COMMIT;
