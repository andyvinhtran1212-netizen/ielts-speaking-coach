-- Rollback of 545, only while the private-content bucket is empty: the guard
-- policy must not go while a file it protects is still stored. Delete the
-- objects through the Storage API first; a direct DELETE on storage.objects
-- leaves the files behind. Where storage.protect_delete() blocks a direct
-- delete on storage.buckets (SQLSTATE 42501), the empty private bucket row is
-- left for the Storage API or Dashboard after a NOTICE.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- A role that RLS applies to must fail here, not count the hidden files as zero.
SET LOCAL row_security = off;

LOCK TABLE storage.objects IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'private-content') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'private-content still has objects; delete them through Storage first';
    END IF;
    BEGIN
        DELETE FROM storage.buckets WHERE id = 'private-content';
    EXCEPTION
        WHEN insufficient_privilege THEN
            IF SQLERRM NOT ILIKE '%Direct deletion from storage tables is not allowed%' THEN
                RAISE;
            END IF;
            RAISE NOTICE 'delete the empty bucket private-content through the Storage API or Dashboard (%)', SQLERRM;
    END;
END;
$$;

DROP POLICY IF EXISTS private_content_backend_only ON storage.objects;
COMMIT;
