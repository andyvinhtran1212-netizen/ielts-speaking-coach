-- TEACHERKIT-0111. Teacher resource library: four tables and a private bucket.
-- No apply on merge: pending_feature teacher_resources. Staging first under the
-- advisory lock after Andy's typed approval; production needs its own approval.
--
-- Staff columns (created_by, uploaded_by, granted_by, revoked_by) are history
-- only: ON DELETE SET NULL, and no CHECK depends on them.
-- All tables are RLS-enabled with no client policy and no client grant: every
-- read and write goes through FastAPI as service_role. View access is its own
-- table, never users.role (the instructor role can mint learner codes).
-- The bucket is private; a RESTRICTIVE storage.objects policy keeps client
-- roles out even when a broad permissive policy exists.
-- Re-runnable: IF NOT EXISTS / ON CONFLICT, postconditions at the end.
-- Rollback: rollback/546_teacher_resources.sql (refuses while any data exists).

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.teacher_resources (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title          text NOT NULL CONSTRAINT teacher_resources_title
                   CHECK (char_length(btrim(title)) BETWEEN 3 AND 120),
    skill          text CONSTRAINT teacher_resources_skill
                   CHECK (skill IN ('speaking', 'writing', 'reading', 'listening')),
    target_band    numeric(2, 1) CONSTRAINT teacher_resources_band
                   CHECK (target_band BETWEEN 4 AND 9 AND target_band * 2 = trunc(target_band * 2)),
    minutes        smallint CONSTRAINT teacher_resources_minutes CHECK (minutes BETWEEN 15 AND 240),
    summary        text CONSTRAINT teacher_resources_summary CHECK (char_length(summary) <= 300),
    teaching_idea  text CONSTRAINT teacher_resources_idea CHECK (char_length(teaching_idea) <= 4000),
    source_kind    text CONSTRAINT teacher_resources_source
                   CHECK (source_kind IN ('self_written', 'permitted', 'page_reference')),
    source_note    text CONSTRAINT teacher_resources_source_note CHECK (char_length(source_note) <= 500),
    internal_note  text CONSTRAINT teacher_resources_internal_note CHECK (char_length(internal_note) <= 2000),
    published      boolean NOT NULL DEFAULT false,
    published_at   timestamptz,
    created_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    -- coalesce: a CHECK that evaluates to NULL passes.
    CONSTRAINT teacher_resources_published_complete CHECK (
        NOT published OR (
            skill IS NOT NULL AND target_band IS NOT NULL AND minutes IS NOT NULL
            AND coalesce(btrim(summary), '') <> '' AND source_kind IS NOT NULL
            AND (source_kind = 'self_written' OR coalesce(btrim(source_note), '') <> '')
        )
    )
);

CREATE INDEX IF NOT EXISTS ix_teacher_resources_listing
    ON public.teacher_resources (published, skill, published_at DESC);

-- One row per file slot, switched only by replace_teacher_resource_file below,
-- so a published package never has a moment without the file.
CREATE TABLE IF NOT EXISTS public.teacher_resource_files (
    resource_id  uuid NOT NULL REFERENCES public.teacher_resources(id) ON DELETE CASCADE,
    kind         text NOT NULL CONSTRAINT teacher_resource_files_kind
                 CHECK (kind IN ('slides_pptx', 'slides_pdf', 'handout_pdf', 'teacher_pdf')),
    object_path  text NOT NULL UNIQUE,
    filename     text NOT NULL CONSTRAINT teacher_resource_files_filename
                 CHECK (char_length(filename) BETWEEN 1 AND 150),
    size_bytes   bigint NOT NULL CONSTRAINT teacher_resource_files_size
                 CHECK (size_bytes BETWEEN 1 AND 52428800),
    sha256       text NOT NULL CONSTRAINT teacher_resource_files_sha CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    uploaded_by  uuid REFERENCES public.users(id) ON DELETE SET NULL,
    uploaded_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (resource_id, kind)
);

-- One row per person and source, so a rental that ends never closes a manual
-- grant. Granting again after a revoke reuses the row.
CREATE TABLE IF NOT EXISTS public.teacher_resource_access (
    user_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    source      text NOT NULL CONSTRAINT teacher_resource_access_source
                CHECK (source IN ('manual', 'rental')),
    expires_at  timestamptz,
    granted_by  uuid REFERENCES public.users(id) ON DELETE SET NULL,
    granted_at  timestamptz NOT NULL DEFAULT now(),
    revoked_by  uuid REFERENCES public.users(id) ON DELETE SET NULL,
    revoked_at  timestamptz,
    PRIMARY KEY (user_id, source)
);

-- A row means a short-lived link was issued, not that a download finished.
-- Filename and hash are copied: they still describe the file after a replace.
CREATE TABLE IF NOT EXISTS public.teacher_resource_opens (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    resource_id  uuid NOT NULL REFERENCES public.teacher_resources(id) ON DELETE CASCADE,
    kind         text NOT NULL,
    mode         text NOT NULL CONSTRAINT teacher_resource_opens_mode CHECK (mode IN ('view', 'download')),
    filename     text NOT NULL,
    sha256       text NOT NULL,
    opened_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ix_teacher_resource_opens_recent
    ON public.teacher_resource_opens (opened_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS ix_teacher_resource_opens_user
    ON public.teacher_resource_opens (user_id);
CREATE INDEX IF NOT EXISTS ix_teacher_resource_opens_resource
    ON public.teacher_resource_opens (resource_id);

ALTER TABLE public.teacher_resources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_resource_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_resource_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teacher_resource_opens ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.teacher_resources, public.teacher_resource_files, public.teacher_resource_access, public.teacher_resource_opens
    FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.teacher_resources, public.teacher_resource_files, public.teacher_resource_access, public.teacher_resource_opens
    TO service_role;
REVOKE ALL ON SEQUENCE public.teacher_resource_opens_id_seq FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SEQUENCE public.teacher_resource_opens_id_seq TO service_role;

-- Switches one file slot and returns the object it replaced (NULL for a first
-- upload). The package row lock makes two replaces of one package run one after
-- the other, so each caller gets, and deletes, a different object.
CREATE OR REPLACE FUNCTION public.replace_teacher_resource_file(
    p_resource_id uuid, p_kind text, p_object_path text, p_filename text,
    p_size_bytes bigint, p_sha256 text, p_uploaded_by uuid
) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    replaced text;
BEGIN
    PERFORM 1 FROM public.teacher_resources WHERE id = p_resource_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'teacher_resource_not_found';
    END IF;
    SELECT object_path INTO replaced FROM public.teacher_resource_files
     WHERE resource_id = p_resource_id AND kind = p_kind;
    INSERT INTO public.teacher_resource_files AS f
        (resource_id, kind, object_path, filename, size_bytes, sha256, uploaded_by, uploaded_at)
    VALUES (p_resource_id, p_kind, p_object_path, p_filename, p_size_bytes, p_sha256, p_uploaded_by, now())
    ON CONFLICT (resource_id, kind) DO UPDATE
        SET object_path = EXCLUDED.object_path, filename = EXCLUDED.filename,
            size_bytes = EXCLUDED.size_bytes, sha256 = EXCLUDED.sha256,
            uploaded_by = EXCLUDED.uploaded_by, uploaded_at = EXCLUDED.uploaded_at;
    RETURN replaced;
END;
$$;
REVOKE ALL ON FUNCTION public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid)
    TO service_role;

-- 50 MiB is the PPTX cap; the 20 MiB PDF cap is in services/storage_limits.py.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('teacher-resources', 'teacher-resources', false, 52428800,
        ARRAY['application/pdf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'])
ON CONFLICT (id) DO UPDATE
    SET public = false,
        file_size_limit = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS teacher_resources_backend_only ON storage.objects;
CREATE POLICY teacher_resources_backend_only ON storage.objects
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (bucket_id IS DISTINCT FROM 'teacher-resources')
    WITH CHECK (bucket_id IS DISTINCT FROM 'teacher-resources');

DO $$
DECLARE
    tbl regclass;
    role_name text;
    privilege text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'public.teacher_resources'::regclass,
        'public.teacher_resource_files'::regclass,
        'public.teacher_resource_access'::regclass,
        'public.teacher_resource_opens'::regclass
    ] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = tbl AND relrowsecurity)
           OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = tbl)
           OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                       WHERE c.oid = tbl AND a.grantee <> c.relowner
                         AND (a.grantee <> 'service_role'::regrole OR a.is_grantable)) THEN
            RAISE EXCEPTION USING ERRCODE = '55000',
                MESSAGE = format('546 teacher resource table RLS, policy or grant postcondition failed: %s', tbl);
        END IF;
        FOREACH privilege IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
            IF has_table_privilege('service_role', tbl, privilege)
               IS DISTINCT FROM (privilege IN ('SELECT','INSERT','UPDATE','DELETE')) THEN
                RAISE EXCEPTION USING ERRCODE = '55000',
                    MESSAGE = format('546 service role access is incorrect: %s %s', tbl, privilege);
            END IF;
            FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
                IF has_table_privilege(role_name, tbl, privilege) THEN
                    RAISE EXCEPTION USING ERRCODE = '55000',
                        MESSAGE = format('546 browser role has teacher resource table access: %s %s %s', role_name, tbl, privilege);
                END IF;
            END LOOP;
        END LOOP;
    END LOOP;

    IF has_function_privilege('anon', 'public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid)', 'EXECUTE')
       OR NOT has_function_privilege('service_role', 'public.replace_teacher_resource_file(uuid, text, text, text, bigint, text, uuid)', 'EXECUTE') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '546 replace_teacher_resource_file grants are incorrect';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM storage.buckets
         WHERE id = 'teacher-resources' AND public = false
           AND file_size_limit = 52428800
           AND allowed_mime_types = ARRAY['application/pdf', 'application/vnd.openxmlformats-officedocument.presentationml.presentation']
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '546 teacher-resources bucket postcondition failed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class
                    WHERE oid = 'storage.objects'::regclass AND relrowsecurity)
       OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy p
         WHERE p.polrelid = 'storage.objects'::regclass AND p.polname = 'teacher_resources_backend_only'
           AND NOT p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[0::oid]
           AND pg_get_expr(p.polqual, p.polrelid) LIKE '%IS DISTINCT FROM%teacher-resources%'
           AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%IS DISTINCT FROM%teacher-resources%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '546 teacher-resources restrictive storage guard missing';
    END IF;
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies
         WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'PERMISSIVE'
           AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) LIKE '%teacher-resources%'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '546 a permissive storage.objects policy names teacher-resources';
    END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
