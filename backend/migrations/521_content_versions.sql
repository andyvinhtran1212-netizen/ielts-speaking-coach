-- Migration 521: content_versions + content_change_log + fn_replace_content_version
-- (mục 727 PR V1 · D-863, D-873, CONTENT-VERSIONS-1).
--
-- Forward-only schema + transactional version replacement RPC for Reading and
-- Listening (with kind CHECK pre-widened for speaking_topic and writing_prompt
-- so future work needs no second migration).
-- NEVER applied automatically on merge; staging and prod each require explicit
-- approval from Andy.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, public;

-- ── 1. content_versions ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.content_versions (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    kind        text        NOT NULL CHECK (kind IN (
        'reading_test', 'listening_test', 'speaking_topic', 'writing_prompt'
    )),
    entity_id   uuid        NOT NULL,
    family_id   uuid        NOT NULL,
    version_no  integer     NOT NULL CHECK (version_no >= 1),
    role        text        NOT NULL CHECK (role IN ('current', 'old', 'exam_copy')),
    replaced_by uuid,
    reason      text,
    actor_id    uuid        REFERENCES public.users(id) ON DELETE SET NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_content_versions_entity UNIQUE (kind, entity_id),
    CONSTRAINT uq_content_versions_family_version UNIQUE (family_id, version_no)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_content_versions_family_current
    ON public.content_versions (family_id)
    WHERE role = 'current';

CREATE INDEX IF NOT EXISTS idx_content_versions_family
    ON public.content_versions (family_id, version_no DESC);

ALTER TABLE public.content_versions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.content_versions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.content_versions TO service_role;

COMMENT ON TABLE public.content_versions IS
    'Backend-only version lineage for exam/content items (CONTENT-VERSIONS-1). At most one role=current per family_id.';

-- ── 2. content_change_log ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.content_change_log (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    kind           text        NOT NULL CHECK (kind IN (
        'reading_test', 'listening_test', 'speaking_topic', 'writing_prompt'
    )),
    entity_id      uuid        NOT NULL,
    change_type    text        NOT NULL DEFAULT 'in_place_edit',
    before         jsonb       NOT NULL,
    changed_fields text[]      NOT NULL DEFAULT '{}'::text[],
    reason         text,
    actor_id       uuid        REFERENCES public.users(id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_content_change_log_entity
    ON public.content_change_log (kind, entity_id, created_at DESC);

ALTER TABLE public.content_change_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.content_change_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.content_change_log TO service_role;

COMMENT ON TABLE public.content_change_log IS
    'Backend-only before-images for in-place edits (contains answer keys; never exposed to anon/authenticated or list APIs).';

-- ── 3. Helper: versioned code suffix ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_content_version_suffixed_code(
    p_base_code text,
    p_version_no integer
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
    SELECT pg_catalog.btrim(p_base_code) || '-V' || p_version_no::text;
$$;

REVOKE ALL ON FUNCTION public.fn_content_version_suffixed_code(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_content_version_suffixed_code(text, integer) TO service_role;

-- ── 4. RPC: fn_replace_content_version ───────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fn_replace_content_version(
    p_kind text,
    p_old_entity_id uuid,
    p_new_entity_id uuid,
    p_actor_id uuid DEFAULT NULL,
    p_reason text DEFAULT NULL,
    p_mode text DEFAULT 'replace'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_skill          text;
    v_table          text;
    v_deps           jsonb;
    v_old_row        jsonb;
    v_new_row        jsonb;
    v_old_code       text;
    v_new_code_prev  text;
    v_base_code      text;
    v_old_ver_code   text;
    v_tmp_old_code   text;
    v_tmp_fb_code    text;
    v_old_cv         public.content_versions%ROWTYPE;
    v_new_cv         public.content_versions%ROWTYPE;
    v_family_id      uuid;
    v_old_ver        integer;
    v_new_ver        integer;
    v_next_ver       integer;
    v_new_suffix     text;
    v_old_slugs      jsonb := '[]'::jsonb;
    v_slug_item      jsonb;
    v_slug_rec       record;
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('reading_test', 'listening_test') THEN
        RAISE EXCEPTION 'content_version_invalid_kind' USING ERRCODE = '22023';
    END IF;
    IF p_mode IS NULL OR p_mode NOT IN ('replace', 'reuse') THEN
        RAISE EXCEPTION 'content_version_invalid_mode' USING ERRCODE = '22023';
    END IF;
    IF p_old_entity_id IS NULL OR p_new_entity_id IS NULL OR p_old_entity_id = p_new_entity_id THEN
        RAISE EXCEPTION 'content_version_invalid_entities' USING ERRCODE = '22023';
    END IF;

    v_skill := CASE WHEN p_kind = 'reading_test' THEN 'reading' ELSE 'listening' END;
    v_table := CASE WHEN p_kind = 'reading_test' THEN 'reading_tests' ELSE 'listening_tests' END;

    IF p_old_entity_id < p_new_entity_id THEN
        PERFORM public.fn_lock_mock_paper(v_skill, p_old_entity_id);
        PERFORM public.fn_lock_mock_paper(v_skill, p_new_entity_id);
        EXECUTE format('SELECT 1 FROM public.%I WHERE id = $1 FOR UPDATE', v_table) USING p_old_entity_id;
        EXECUTE format('SELECT 1 FROM public.%I WHERE id = $1 FOR UPDATE', v_table) USING p_new_entity_id;
    ELSE
        PERFORM public.fn_lock_mock_paper(v_skill, p_new_entity_id);
        PERFORM public.fn_lock_mock_paper(v_skill, p_old_entity_id);
        EXECUTE format('SELECT 1 FROM public.%I WHERE id = $1 FOR UPDATE', v_table) USING p_new_entity_id;
        EXECUTE format('SELECT 1 FROM public.%I WHERE id = $1 FOR UPDATE', v_table) USING p_old_entity_id;
    END IF;

    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = $1', v_table)
        INTO v_old_row USING p_old_entity_id;
    EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE t.id = $1', v_table)
        INTO v_new_row USING p_new_entity_id;

    IF v_old_row IS NULL OR v_new_row IS NULL THEN
        RAISE EXCEPTION 'content_version_entity_not_found' USING ERRCODE = 'P0002';
    END IF;

    IF COALESCE(v_old_row->>'status', '') <> 'published' THEN
        RAISE EXCEPTION 'content_version_conflict'
            USING ERRCODE = '23505',
                  DETAIL = pg_catalog.jsonb_build_object(
                      'reason', 'old_not_published',
                      'old_status', v_old_row->>'status'
                  )::text;
    END IF;

    v_deps := public.fn_mock_paper_dependencies(v_skill, p_old_entity_id);
    IF pg_catalog.jsonb_array_length(COALESCE(v_deps, '[]'::jsonb)) > 0 THEN
        RAISE EXCEPTION 'content_version_blocked'
            USING ERRCODE = '55000',
                  DETAIL = v_deps::text;
    END IF;

    v_old_code := v_old_row->>'test_id';
    v_new_code_prev := v_new_row->>'test_id';
    IF COALESCE(pg_catalog.btrim(v_old_code), '') = '' THEN
        RAISE EXCEPTION 'content_version_missing_code' USING ERRCODE = '22023';
    END IF;
    v_base_code := v_old_code;

    SELECT * INTO v_old_cv
      FROM public.content_versions
     WHERE kind = p_kind AND entity_id = p_old_entity_id
       FOR UPDATE;

    SELECT * INTO v_new_cv
      FROM public.content_versions
     WHERE kind = p_kind AND entity_id = p_new_entity_id
       FOR UPDATE;

    IF v_old_cv.id IS NOT NULL AND v_old_cv.role <> 'current' THEN
        RAISE EXCEPTION 'content_version_conflict'
            USING ERRCODE = '23505',
                  DETAIL = pg_catalog.jsonb_build_object('reason', 'old_not_current', 'role', v_old_cv.role)::text;
    END IF;

    IF p_mode = 'reuse' THEN
        IF v_old_cv.id IS NULL OR v_new_cv.id IS NULL
           OR v_old_cv.family_id <> v_new_cv.family_id
           OR v_new_cv.role <> 'old' THEN
            RAISE EXCEPTION 'content_version_invalid_reuse' USING ERRCODE = '22023';
        END IF;
        v_family_id := v_old_cv.family_id;
        v_old_ver := v_old_cv.version_no;
        v_new_ver := v_new_cv.version_no;
    ELSE
        IF v_old_cv.id IS NULL THEN
            v_family_id := p_old_entity_id;
            v_old_ver := 1;
            INSERT INTO public.content_versions (
                kind, entity_id, family_id, version_no, role, actor_id, reason
            ) VALUES (
                p_kind, p_old_entity_id, v_family_id, v_old_ver, 'current', p_actor_id, 'initial'
            ) RETURNING * INTO v_old_cv;
        ELSE
            v_family_id := v_old_cv.family_id;
            v_old_ver := v_old_cv.version_no;
        END IF;

        IF v_new_cv.id IS NOT NULL AND v_new_cv.role = 'current' THEN
            RAISE EXCEPTION 'content_version_conflict'
                USING ERRCODE = '23505',
                      DETAIL = pg_catalog.jsonb_build_object('reason', 'new_already_current')::text;
        END IF;

        SELECT COALESCE(MAX(version_no), 0) + 1 INTO v_next_ver
          FROM public.content_versions
         WHERE family_id = v_family_id;
        v_new_ver := v_next_ver;
    END IF;

    v_old_ver_code := public.fn_content_version_suffixed_code(v_base_code, v_old_ver);
    v_tmp_old_code := '__cv_tmp_' || p_old_entity_id::text || '__';
    v_tmp_fb_code  := '__cv_fb_tmp_' || p_old_entity_id::text || '__';

    PERFORM pg_catalog.set_config('mock_paper.actor', COALESCE(p_actor_id::text, ''), true);
    PERFORM pg_catalog.set_config('mock_paper.operation', 'content_version_' || p_mode, true);

    -- 1) Archive OLD row FIRST (trigger 306 validates zero dependencies before
    --    any test_id/slug rename triggers mock_content_revision bump).
    EXECUTE format('UPDATE public.%I SET status = ''archived'' WHERE id = $1', v_table)
        USING p_old_entity_id;

    -- 2) Snapshot and temp-rename OLD code & passage slugs to avoid UNIQUE collisions.
    EXECUTE format('UPDATE public.%I SET test_id = $1 WHERE id = $2', v_table)
        USING v_tmp_old_code, p_old_entity_id;

    IF p_kind = 'reading_test' THEN
        SELECT COALESCE(pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object('id', id, 'slug', slug) ORDER BY id
        ), '[]'::jsonb)
          INTO v_old_slugs
          FROM public.reading_passages
         WHERE test_id = p_old_entity_id;

        FOR v_slug_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_old_slugs)
        LOOP
            UPDATE public.reading_passages
               SET slug = '__cv_tmp_' || (v_slug_item->>'id') || '__'
             WHERE id = (v_slug_item->>'id')::uuid;
        END LOOP;
    END IF;

    -- 3) Promote NEW row to base code + published (and restore its passage slugs on reuse).
    EXECUTE format('UPDATE public.%I SET test_id = $1, status = ''published'' WHERE id = $2', v_table)
        USING v_base_code, p_new_entity_id;

    IF p_kind = 'reading_test' AND p_mode = 'reuse' THEN
        v_new_suffix := '-V' || v_new_ver::text;
        FOR v_slug_rec IN
            SELECT id, slug FROM public.reading_passages WHERE test_id = p_new_entity_id ORDER BY id
        LOOP
            IF pg_catalog.right(v_slug_rec.slug, pg_catalog.length(v_new_suffix)) = v_new_suffix THEN
                UPDATE public.reading_passages
                   SET slug = pg_catalog.left(
                       v_slug_rec.slug,
                       pg_catalog.length(v_slug_rec.slug) - pg_catalog.length(v_new_suffix)
                   )
                 WHERE id = v_slug_rec.id;
            END IF;
        END LOOP;
    END IF;

    -- 4) Finalize OLD row's <base>-V<old_ver> code and passage slugs.
    EXECUTE format('UPDATE public.%I SET test_id = $1 WHERE id = $2', v_table)
        USING v_old_ver_code, p_old_entity_id;

    IF p_kind = 'reading_test' THEN
        FOR v_slug_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_old_slugs)
        LOOP
            UPDATE public.reading_passages
               SET slug = public.fn_content_version_suffixed_code(v_slug_item->>'slug', v_old_ver)
             WHERE id = (v_slug_item->>'id')::uuid;
        END LOOP;
    END IF;

    -- 5) Move user_feedback text anchors in the SAME transaction.
    IF p_mode = 'reuse' THEN
        UPDATE public.user_feedback
           SET test_id = v_tmp_fb_code
         WHERE skill = v_skill AND test_id = v_old_code;

        UPDATE public.user_feedback
           SET test_id = v_base_code
         WHERE skill = v_skill AND test_id = v_new_code_prev;

        UPDATE public.user_feedback
           SET test_id = v_old_ver_code
         WHERE skill = v_skill AND test_id = v_tmp_fb_code;
    ELSE
        UPDATE public.user_feedback
           SET test_id = v_old_ver_code
         WHERE skill = v_skill AND test_id = v_old_code;
    END IF;

    -- 6) Flip content_versions roles (old first so partial UNIQUE current holds).
    UPDATE public.content_versions
       SET role = 'old',
           replaced_by = p_new_entity_id,
           reason = COALESCE(p_reason, reason),
           actor_id = COALESCE(p_actor_id, actor_id)
     WHERE id = v_old_cv.id;

    IF p_mode = 'reuse' THEN
        UPDATE public.content_versions
           SET role = 'current',
               replaced_by = NULL,
               reason = p_reason,
               actor_id = p_actor_id
         WHERE id = v_new_cv.id;
    ELSE
        INSERT INTO public.content_versions (
            kind, entity_id, family_id, version_no, role, replaced_by, reason, actor_id
        ) VALUES (
            p_kind, p_new_entity_id, v_family_id, v_new_ver, 'current', NULL, p_reason, p_actor_id
        );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
        'family_id',      v_family_id,
        'kind',           p_kind,
        'mode',           p_mode,
        'old_entity_id',  p_old_entity_id,
        'old_version_no', v_old_ver,
        'old_code',       v_old_ver_code,
        'new_entity_id',  p_new_entity_id,
        'new_version_no', v_new_ver,
        'new_code',       v_base_code
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_replace_content_version(text, uuid, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_replace_content_version(text, uuid, uuid, uuid, text, text) TO service_role;

-- ── 5. Update fn_admin_exam_content_page_ids (301) to hide non-current rows ──
-- Rows with NO content_versions entry are treated as current so nothing disappears.

CREATE OR REPLACE FUNCTION public.fn_admin_exam_content_page_ids(
    p_kind text,
    p_course_level text DEFAULT NULL,
    p_cohort_id uuid DEFAULT NULL,
    p_exam_only boolean DEFAULT NULL,
    p_is_public boolean DEFAULT NULL,
    p_query text DEFAULT NULL,
    p_attention text DEFAULT 'all',
    p_limit integer DEFAULT 25,
    p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_result jsonb;
    v_query text := NULLIF(pg_catalog.btrim(COALESCE(p_query, '')), '');
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('reading', 'listening', 'writing')
       OR p_attention IS NULL OR p_attention NOT IN ('all', 'action', 'unassigned', 'no-level', 'draft')
       OR p_limit IS NULL OR p_limit < 0 OR p_limit > 100
       OR p_offset IS NULL OR p_offset < 0
       OR pg_catalog.length(COALESCE(v_query, '')) > 100 THEN
        RAISE EXCEPTION 'invalid_admin_exam_content_page_query' USING ERRCODE = '22023';
    END IF;

    WITH source AS (
        SELECT 'reading'::text AS kind, paper.id, paper.test_id AS code,
               paper.title, paper.course_level, paper.status,
               paper.exam_only, paper.is_public,
               paper.public_practice_enabled, paper.web_explanation_mode::text,
               paper.test_type::text, paper.passage_count, paper.total_questions,
               NULL::text AS audio_assembly_mode,
               NULL::text AS full_audio_storage_path,
               NULL::text AS assembled_audio_storage_path,
               CASE WHEN paper.test_type = 'mini'
                    THEN paper.passage_count = 1 AND paper.total_questions >= 1
                    ELSE paper.passage_count = 3 AND paper.total_questions = 40
               END AS publish_ready
          FROM public.reading_tests AS paper
         WHERE p_kind = 'reading'
           AND NOT EXISTS (
               SELECT 1 FROM public.content_versions AS cv
                WHERE cv.kind = 'reading_test'
                  AND cv.entity_id = paper.id
                  AND cv.role <> 'current'
           )
        UNION ALL
        SELECT 'listening'::text, paper.id, paper.test_id,
               paper.title, paper.course_level, paper.status,
               paper.exam_only, paper.is_public,
               paper.public_practice_enabled, paper.web_explanation_mode::text,
               paper.test_type::text, NULL::integer, NULL::integer,
               paper.audio_assembly_mode::text,
               paper.full_audio_storage_path, paper.assembled_audio_storage_path,
               ((paper.audio_assembly_mode = 'full_premixed'
                   AND COALESCE(paper.full_audio_storage_path, '') <> '')
                OR (paper.audio_assembly_mode = 'parts_auto_assembled'
                   AND COALESCE(paper.assembled_audio_storage_path, '') <> ''))
          FROM public.listening_tests AS paper
         WHERE p_kind = 'listening'
           AND NOT EXISTS (
               SELECT 1 FROM public.content_versions AS cv
                WHERE cv.kind = 'listening_test'
                  AND cv.entity_id = paper.id
                  AND cv.role <> 'current'
           )
        UNION ALL
        SELECT 'writing'::text, prompt.id, NULL::text,
               prompt.title, prompt.course_level,
               CASE WHEN prompt.is_active THEN 'published' ELSE 'archived' END,
               prompt.exam_only, NULL::boolean,
               NULL::boolean, NULL::text, NULL::text,
               NULL::integer, NULL::integer,
               NULL::text, NULL::text, NULL::text, false
          FROM public.writing_prompts AS prompt
         WHERE p_kind = 'writing'
           AND NOT EXISTS (
               SELECT 1 FROM public.content_versions AS cv
                WHERE cv.kind = 'writing_prompt'
                  AND cv.entity_id = prompt.id
                  AND cv.role <> 'current'
           )
    ), scoped AS (
        SELECT source.*,
               EXISTS (
                   SELECT 1 FROM public.exam_content_cohorts AS link
                    WHERE link.content_kind = source.kind
                      AND link.content_id = source.id
               ) AS has_cohort,
               EXISTS (
                   SELECT 1 FROM public.exam_content_cohorts AS link
                    WHERE link.content_kind = source.kind
                      AND link.content_id = source.id
                      AND link.cohort_id = p_cohort_id
               ) AS in_cohort,
               EXISTS (
                   SELECT 1 FROM public.mock_exams AS exam
                    WHERE (source.kind = 'reading' AND exam.reading_test_id = source.id)
                       OR (source.kind = 'listening' AND exam.listening_test_id = source.id)
                       OR (source.kind = 'writing' AND (
                           exam.writing_task1_prompt_id = source.id
                           OR exam.writing_task2_prompt_id = source.id))
               ) AS in_mock
          FROM source
    ), filtered AS MATERIALIZED (
        SELECT scoped.*
          FROM scoped
         WHERE (p_course_level IS NULL
                OR COALESCE(scoped.course_level, '') = p_course_level)
           AND (p_cohort_id IS NULL OR scoped.in_cohort)
           AND (p_exam_only IS NULL OR COALESCE(scoped.exam_only, false) = p_exam_only)
           AND (p_is_public IS NULL OR (scoped.kind <> 'writing'
                AND COALESCE(scoped.is_public, false) = p_is_public))
           AND (v_query IS NULL OR
                pg_catalog.strpos(pg_catalog.lower(scoped.id::text), pg_catalog.lower(v_query)) > 0 OR
                pg_catalog.strpos(pg_catalog.lower(COALESCE(scoped.code, '')), pg_catalog.lower(v_query)) > 0 OR
                pg_catalog.strpos(pg_catalog.lower(COALESCE(scoped.title, '')), pg_catalog.lower(v_query)) > 0 OR
                pg_catalog.strpos(pg_catalog.lower(COALESCE(scoped.course_level, '')), pg_catalog.lower(v_query)) > 0)
           AND CASE p_attention
               WHEN 'no-level' THEN COALESCE(scoped.course_level, '') = ''
               WHEN 'draft' THEN scoped.status = 'draft'
               WHEN 'unassigned' THEN NOT scoped.in_mock
               WHEN 'action' THEN scoped.status <> 'archived' AND (
                   (scoped.kind <> 'writing' AND
                    (scoped.status <> 'published' OR NOT COALESCE(scoped.publish_ready, false)))
                   OR COALESCE(scoped.course_level, '') = ''
                   OR NOT scoped.has_cohort)
               ELSE true
           END
    ), page AS (
        SELECT filtered.*
          FROM filtered
         ORDER BY pg_catalog.lower(COALESCE(filtered.code, filtered.title, '')),
                  filtered.id
         LIMIT p_limit OFFSET p_offset
    ), page_rows AS (
        SELECT page.*,
               COALESCE((
                   SELECT pg_catalog.jsonb_agg(link.cohort_id ORDER BY link.cohort_id)
                     FROM public.exam_content_cohorts AS link
                    WHERE link.content_kind = page.kind
                      AND link.content_id = page.id
               ), '[]'::jsonb) AS cohort_ids,
               COALESCE((
                   SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                       'id', exam.id, 'code', exam.code,
                       'title', exam.title, 'status', exam.status
                   ) ORDER BY exam.created_at DESC, exam.id DESC)
                     FROM public.mock_exams AS exam
                    WHERE (page.kind = 'reading' AND exam.reading_test_id = page.id)
                       OR (page.kind = 'listening' AND exam.listening_test_id = page.id)
                       OR (page.kind = 'writing' AND (
                           exam.writing_task1_prompt_id = page.id
                           OR exam.writing_task2_prompt_id = page.id))
               ), '[]'::jsonb) AS mock_exams
          FROM page
    )
    SELECT pg_catalog.jsonb_build_object(
        'ids', COALESCE((SELECT pg_catalog.jsonb_agg(page.id ORDER BY
            pg_catalog.lower(COALESCE(page.code, page.title, '')), page.id)
            FROM page), '[]'::jsonb),
        'rows', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(page_rows) ORDER BY
            pg_catalog.lower(COALESCE(page_rows.code, page_rows.title, '')), page_rows.id)
            FROM page_rows), '[]'::jsonb),
        'total', (SELECT pg_catalog.count(*) FROM filtered)
    ) INTO v_result;
    RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_admin_exam_content_page_ids(
    text, text, uuid, boolean, boolean, text, text, integer, integer
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_admin_exam_content_page_ids(
    text, text, uuid, boolean, boolean, text, text, integer, integer
) TO service_role;

COMMENT ON FUNCTION public.fn_admin_exam_content_page_ids(
    text, text, uuid, boolean, boolean, text, text, integer, integer
) IS 'Backend-only bounded admin catalog (migration 521 hides non-current content_versions; rows without content_versions remain visible).';

-- ── 6. Conservative backfill (never guesses ambiguous records) ───────────────

DO $$
DECLARE
    v_rec           record;
    v_old_id        uuid;
    v_new_id        uuid;
    v_family_id     uuid;
    v_ver_no        integer;
    v_new_code      text;
    v_unlinked_fb   bigint := 0;
BEGIN
    -- 6a) Exam draft copies (metadata.mock_draft_copy or C5-MOCK1 manual clones).
    INSERT INTO public.content_versions (kind, entity_id, family_id, version_no, role, reason)
    SELECT 'reading_test', r.id, r.id, 1, 'exam_copy', 'backfill_exam_copy'
      FROM public.reading_tests r
     WHERE (r.metadata ? 'mock_draft_copy'
            AND r.metadata->>'mock_draft_copy' IS NOT NULL
            AND r.metadata->>'mock_draft_copy' NOT IN ('', '{}', '[]', 'false'))
        OR r.test_id = 'C5-MOCK1-20261011-READING'
    ON CONFLICT (kind, entity_id) DO NOTHING;

    INSERT INTO public.content_versions (kind, entity_id, family_id, version_no, role, reason)
    SELECT 'listening_test', l.id, l.id, 1, 'exam_copy', 'backfill_exam_copy'
      FROM public.listening_tests l
     WHERE (l.metadata ? 'mock_draft_copy'
            AND l.metadata->>'mock_draft_copy' IS NOT NULL
            AND l.metadata->>'mock_draft_copy' NOT IN ('', '{}', '[]', 'false'))
        OR l.test_id = 'C5-MOCK1-20261011-LISTENING'
    ON CONFLICT (kind, entity_id) DO NOTHING;

    -- 6b) Unambiguous pairs recorded in mock_correction_release_events (dup_cleanup_R / dup_cleanup_L).
    FOR v_rec IN
        SELECT scope_type, scope_id, action, new_state->>'thay_bang' AS repl_code
          FROM public.mock_correction_release_events
         WHERE action IN ('dup_cleanup_R', 'dup_cleanup_L')
           AND scope_type IN ('reading_test', 'listening_test')
           AND COALESCE(pg_catalog.btrim(new_state->>'thay_bang'), '') <> ''
         ORDER BY created_at, id
    LOOP
        IF v_rec.scope_type = 'reading_test' THEN
            SELECT CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(id))[1] END INTO v_old_id
              FROM public.reading_tests WHERE test_id = v_rec.scope_id;
            SELECT CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(id))[1] END INTO v_new_id
              FROM public.reading_tests WHERE test_id = v_rec.repl_code;
        ELSE
            SELECT CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(id))[1] END INTO v_old_id
              FROM public.listening_tests WHERE test_id = v_rec.scope_id;
            SELECT CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(id))[1] END INTO v_new_id
              FROM public.listening_tests WHERE test_id = v_rec.repl_code;
        END IF;

        IF v_old_id IS NULL OR v_new_id IS NULL OR v_old_id = v_new_id THEN
            RAISE NOTICE '521 backfill skipped ambiguous % % -> %',
                v_rec.scope_type, v_rec.scope_id, v_rec.repl_code;
            CONTINUE;
        END IF;

        INSERT INTO public.content_versions (kind, entity_id, family_id, version_no, role, reason)
        VALUES (v_rec.scope_type, v_new_id, v_new_id, 2, 'current', 'backfill_' || v_rec.action)
        ON CONFLICT (kind, entity_id) DO NOTHING;

        SELECT family_id INTO v_family_id
          FROM public.content_versions
         WHERE kind = v_rec.scope_type AND entity_id = v_new_id;

        INSERT INTO public.content_versions (
            kind, entity_id, family_id, version_no, role, replaced_by, reason
        ) VALUES (
            v_rec.scope_type, v_old_id, COALESCE(v_family_id, v_new_id), 1, 'old', v_new_id, 'backfill_' || v_rec.action
        ) ON CONFLICT DO NOTHING;
    END LOOP;

    -- 6c) Archived Listening tests sharing a test_id with exactly one non-archived row.
    --     Relink user_feedback rows ONLY when attempt_id resolves to that archived test;
    --     feedback without attempt_id is left untouched and counted via RAISE NOTICE.
    FOR v_rec IN
        SELECT l.id, l.test_id, cur.id AS current_id
          FROM public.listening_tests l
          JOIN (
              SELECT test_id, (ARRAY_AGG(id))[1] AS id
                FROM public.listening_tests
               WHERE status <> 'archived'
               GROUP BY test_id
              HAVING COUNT(*) = 1
          ) cur ON cur.test_id = l.test_id
         WHERE l.status = 'archived'
           AND NOT EXISTS (
               SELECT 1 FROM public.content_versions cv
                WHERE cv.kind = 'listening_test' AND cv.entity_id = l.id
           )
         ORDER BY l.created_at, l.id
    LOOP
        INSERT INTO public.content_versions (kind, entity_id, family_id, version_no, role, reason)
        VALUES ('listening_test', v_rec.current_id, v_rec.current_id, 1, 'current', 'backfill_listening_shared_code')
        ON CONFLICT (kind, entity_id) DO NOTHING;

        SELECT family_id INTO v_family_id
          FROM public.content_versions
         WHERE kind = 'listening_test' AND entity_id = v_rec.current_id;

        SELECT COALESCE(MAX(version_no), 0) + 1 INTO v_ver_no
          FROM public.content_versions
         WHERE family_id = v_family_id;

        v_new_code := public.fn_content_version_suffixed_code(v_rec.test_id, v_ver_no);
        IF EXISTS (SELECT 1 FROM public.listening_tests WHERE test_id = v_new_code) THEN
            RAISE NOTICE '521 backfill skipped listening archived % (code collision %)',
                v_rec.id, v_new_code;
            CONTINUE;
        END IF;

        UPDATE public.listening_tests SET test_id = v_new_code WHERE id = v_rec.id;

        UPDATE public.user_feedback fb
           SET test_id = v_new_code
          FROM public.listening_test_attempts att
         WHERE fb.skill = 'listening'
           AND fb.test_id = v_rec.test_id
           AND fb.attempt_id = att.id
           AND att.test_id = v_rec.id;

        SELECT COUNT(*) INTO v_unlinked_fb
          FROM public.user_feedback
         WHERE skill = 'listening' AND test_id = v_rec.test_id AND attempt_id IS NULL;
        IF v_unlinked_fb > 0 THEN
            RAISE NOTICE '521 backfill left % listening feedback row(s) without attempt_id on %',
                v_unlinked_fb, v_rec.test_id;
        END IF;

        INSERT INTO public.content_versions (
            kind, entity_id, family_id, version_no, role, replaced_by, reason
        ) VALUES (
            'listening_test', v_rec.id, v_family_id, v_ver_no, 'old', v_rec.current_id, 'backfill_listening_shared_code'
        ) ON CONFLICT (kind, entity_id) DO NOTHING;
    END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
