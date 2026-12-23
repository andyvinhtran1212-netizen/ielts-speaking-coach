-- Rollback for 470_learner_notifications.sql (G11-T08 / NOTIFY-0079).
-- Refuses once any broadcast row has status = 'sent' unless the operator
-- runs SET aver.allow_notify_rollback = 'on' at session level BEFORE running
-- this file (the file opens its own BEGIN).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
BEGIN
    IF pg_catalog.to_regclass('public.notification_broadcasts') IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.notification_broadcasts WHERE status = 'sent')
       AND COALESCE(pg_catalog.current_setting('aver.allow_notify_rollback', true), '') <> 'on' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE =
            'notification_broadcasts has sent rows; set aver.allow_notify_rollback=on to override';
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.fn_notifications_purge(integer);
DROP FUNCTION IF EXISTS public.fn_notify_batch(jsonb);
DROP FUNCTION IF EXISTS public.fn_notify(uuid, text, text, jsonb, jsonb, text, text, uuid);

DROP TABLE IF EXISTS public.notification_event_keys;
DROP TABLE IF EXISTS public.learner_notifications;
DROP TABLE IF EXISTS public.notification_email_prefs;
DROP TABLE IF EXISTS public.notification_broadcasts;

COMMIT;
