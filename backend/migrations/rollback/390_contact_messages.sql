-- Rollback of 390_contact_messages.sql (ENROLL-0060 T07, FR-043).
-- Run only after the pre-T07 backend is deployed (POST /api/contact then stops
-- calling the function). Drops the function first, then the table. Messages are
-- not accounting evidence, but they are the only copy of what visitors wrote:
-- export them before running this if any are still unanswered:
--   SELECT id, name, email, topic, body, created_at FROM public.contact_messages
--    WHERE status = 'new' ORDER BY created_at;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DROP FUNCTION IF EXISTS public.fn_contact_submit(text, text, text, text, uuid, text);
DROP TABLE IF EXISTS public.contact_messages;

COMMIT;
