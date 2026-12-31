-- Private Storage bucket for lesson content (docs/PRIVATE_CONTENT.md).
-- No apply on merge: pending_feature private_content_bucket. Staging first
-- under the advisory lock with MIGRATION_FEATURES=private_content_bucket;
-- staging and production each need a separate typed approval from Andy.
--
-- The backend reads the bucket as service_role and never signs a URL for it.
-- No table, column or function changes. Limits match BUCKET_OPTIONS in
-- backend/scripts/publish_private_content.py, which uploads the files later.
-- Re-runnable: ON CONFLICT / DROP POLICY IF EXISTS, postconditions at the end.
-- Rollback: rollback/545_private_content_bucket.sql (only while the bucket is empty).

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Fail-closed guard, created before the bucket: a RESTRICTIVE policy is ANDed
-- with every permissive policy, so no client policy on storage.objects can
-- reach this bucket. service_role bypasses RLS and keeps backend access.
DROP POLICY IF EXISTS private_content_backend_only ON storage.objects;
CREATE POLICY private_content_backend_only ON storage.objects
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (bucket_id IS DISTINCT FROM 'private-content')
    WITH CHECK (bucket_id IS DISTINCT FROM 'private-content');

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('private-content', 'private-content', false, 20971520, ARRAY['application/gzip'])
ON CONFLICT (id) DO UPDATE
    SET public = false,
        file_size_limit = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM storage.buckets
         WHERE id = 'private-content' AND public = false
           AND file_size_limit = 20971520
           AND allowed_mime_types = ARRAY['application/gzip']
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '545 private-content bucket postcondition failed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class
                    WHERE oid = 'storage.objects'::regclass AND relrowsecurity) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '545 row level security is off on storage.objects';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p
         WHERE p.polrelid = 'storage.objects'::regclass AND p.polname = 'private_content_backend_only'
           AND NOT p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[0::oid]
           AND pg_get_expr(p.polqual, p.polrelid) LIKE '%IS DISTINCT FROM%private-content%'
           AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%IS DISTINCT FROM%private-content%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '545 private-content restrictive storage guard missing';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
         WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'PERMISSIVE'
           AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) LIKE '%private-content%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '545 a permissive storage.objects policy names private-content';
    END IF;
END;
$$;

COMMIT;
