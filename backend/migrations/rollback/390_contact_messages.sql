-- Rollback of 390_contact_messages.sql (ENROLL-0060 T07, FR-043).
-- Prefer rolling back CODE only: deploy the pre-T07 backend (POST /api/contact
-- stops calling the function) and KEEP the table. Rolling back the schema is
-- refused while any message is stored, because the table holds the only copy of
-- what visitors wrote. The table is locked first so no message can arrive
-- between the check and the drop. Deleting stored messages is a separate,
-- approved deletion that first makes a secure copy; it is not part of this script.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

LOCK TABLE public.contact_messages IN ACCESS EXCLUSIVE MODE;

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.contact_messages) THEN
    RAISE EXCEPTION 'contact_messages still holds messages; keep the table and roll back code only'
      USING ERRCODE = 'P0001';
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.fn_contact_submit(text, text, text, text, uuid, text);
DROP TABLE IF EXISTS public.contact_messages;

COMMIT;
