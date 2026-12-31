-- Schema rollback of 546, only while it holds nothing.
-- Refuses while any package, access grant or open-log row exists, or while the
-- bucket has an object. With data present, turn the flag off instead. Delete
-- objects through the Storage API; a direct DELETE leaves the files behind.
BEGIN;
SET LOCAL lock_timeout = '5s';

LOCK TABLE public.teacher_resource_opens, public.teacher_resource_access,
           public.teacher_resource_files, public.teacher_resources IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM public.teacher_resources)
       OR EXISTS (SELECT 1 FROM public.teacher_resource_access)
       OR EXISTS (SELECT 1 FROM public.teacher_resource_opens) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Teacher resource data exists; keep the schema and turn the flag off';
    END IF;
    IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'teacher-resources') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'teacher-resources still has objects; delete them through Storage first';
    END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid);
DROP TABLE public.teacher_resource_opens;
DROP TABLE public.teacher_resource_access;
DROP TABLE public.teacher_resource_files;
DROP TABLE public.teacher_resources;
DROP POLICY IF EXISTS teacher_resources_backend_only ON storage.objects;
DELETE FROM storage.buckets WHERE id = 'teacher-resources';

NOTIFY pgrst, 'reload schema';
COMMIT;
