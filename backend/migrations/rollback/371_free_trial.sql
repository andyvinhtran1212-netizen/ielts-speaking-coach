-- Rollback of 371_free_trial.sql (FREETRIAL-0047 T001, H23a).
-- Prefer rolling back CODE only: stop the trial routes and jobs and keep the
-- schema. This script refuses while any trial row or trial audio object exists
-- (the data rules of FR-033 apply first: export or delete through the approved
-- process, then run this), and it locks the tables before it checks.
--
-- It KEEPS on purpose: users.first_activated_at, trg_users_first_activated_at()
-- and trg_users_zz_first_activated_at. Dropping them would lose the monotonic
-- activation history that FR-001 relies on (plan.md "Rollback"). 371 did not
-- change fn_ai_budget_reserve, so there is no budget definition to restore.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

LOCK TABLE public.trial_accounts, public.trial_usage, public.trial_rate_events,
           public.trial_captcha_tokens, public.trial_email_tombstones,
           public.trial_writing_submissions, public.trial_speaking_results, public.trial_spend_ledger
    IN ACCESS EXCLUSIVE MODE;

DO $guard$
BEGIN
    IF EXISTS (SELECT 1 FROM public.trial_accounts)
       OR EXISTS (SELECT 1 FROM public.trial_usage)
       OR EXISTS (SELECT 1 FROM public.trial_rate_events)
       OR EXISTS (SELECT 1 FROM public.trial_captcha_tokens)
       OR EXISTS (SELECT 1 FROM public.trial_email_tombstones)
       OR EXISTS (SELECT 1 FROM public.trial_writing_submissions)
       OR EXISTS (SELECT 1 FROM public.trial_speaking_results)
       OR EXISTS (SELECT 1 FROM public.trial_spend_ledger) THEN
        RAISE EXCEPTION 'trial tables still hold rows; roll back code only or clear them by the approved process'
            USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'trial-audio') THEN
        RAISE EXCEPTION 'trial-audio still holds objects; delete them by the approved process first'
            USING ERRCODE = 'P0001';
    END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.fn_trial_settle(uuid, uuid, text, numeric, numeric);
DROP FUNCTION IF EXISTS public.fn_trial_reserve(uuid, text, uuid, jsonb);
DROP TABLE IF EXISTS public.trial_spend_ledger;
DROP TABLE IF EXISTS public.trial_speaking_results;
DROP TABLE IF EXISTS public.trial_writing_submissions;
DROP TABLE IF EXISTS public.trial_email_tombstones;
DROP TABLE IF EXISTS public.trial_captcha_tokens;
DROP TABLE IF EXISTS public.trial_rate_events;
DROP TABLE IF EXISTS public.trial_usage;
DROP TABLE IF EXISTS public.trial_accounts;
DROP VIEW IF EXISTS trial_private.v_user_activation_evidence;
DROP SCHEMA IF EXISTS trial_private;

DROP POLICY IF EXISTS trial_audio_backend_only ON storage.objects;
DELETE FROM storage.buckets WHERE id = 'trial-audio';

COMMIT;
