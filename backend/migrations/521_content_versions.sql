-- Migration 521: content_versions + content_change_log + versioning RPCs
-- (mục 727 PR V1 · D-863, D-873, CONTENT-VERSIONS-1).
--
-- Forward-only schema + transactional version replacement RPC (replace / reuse)
-- + in-place edit logging RPC (Luật 2a · D-883) for Reading and Listening
-- (kind CHECK pre-widened for speaking_topic and writing_prompt so future work
-- needs no second migration).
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
SET search_path = pg_catalog, public, pg_temp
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
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_skill          text;
    v_table          text;
    v_deps           jsonb;
    v_new_deps       jsonb;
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
    v_new_slugs      jsonb := '[]'::jsonb;
    v_slug_item      jsonb;
    v_target_slug    text;
    v_ord            text;
    v_idx            integer := 0;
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

    -- Lock both rows in deterministic UUID order (mig 306 advisory lock + row lock).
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

    -- Migration 295 package guard forbids renaming test_id on packaged Listening tests.
    IF p_kind = 'listening_test' AND (
        NULLIF(v_old_row->>'content_package_id', '') IS NOT NULL
        OR NULLIF(v_new_row->>'content_package_id', '') IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'content_version_package_immutable'
            USING ERRCODE = '55000',
                  DETAIL = pg_catalog.jsonb_build_object(
                      'reason', 'listening_content_package_immutable',
                      'old_package_id', v_old_row->>'content_package_id',
                      'new_package_id', v_new_row->>'content_package_id'
                  )::text;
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
        -- Strict replace guard: NEW must be an unversioned, unreferenced draft.
        IF COALESCE(v_new_row->>'status', '') <> 'draft' THEN
            RAISE EXCEPTION 'content_version_conflict'
                USING ERRCODE = '23505',
                      DETAIL = pg_catalog.jsonb_build_object(
                          'reason', 'new_not_draft',
                          'new_status', v_new_row->>'status'
                      )::text;
        END IF;

        IF v_new_cv.id IS NOT NULL THEN
            RAISE EXCEPTION 'content_version_conflict'
                USING ERRCODE = '23505',
                      DETAIL = pg_catalog.jsonb_build_object(
                          'reason', 'new_already_versioned',
                          'role', v_new_cv.role,
                          'family_id', v_new_cv.family_id
                      )::text;
        END IF;

        v_new_deps := public.fn_mock_paper_dependencies(v_skill, p_new_entity_id);
        IF pg_catalog.jsonb_array_length(COALESCE(v_new_deps, '[]'::jsonb)) > 0 THEN
            RAISE EXCEPTION 'content_version_conflict'
                USING ERRCODE = '23505',
                      DETAIL = pg_catalog.jsonb_build_object(
                          'reason', 'new_has_dependencies',
                          'dependencies', v_new_deps
                      )::text;
        END IF;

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

    -- 2) Snapshot and temp-rename OLD code & passage slugs (and NEW passage slugs
    --    on replace) to avoid UNIQUE collisions during swap/adoption.
    EXECUTE format('UPDATE public.%I SET test_id = $1 WHERE id = $2', v_table)
        USING v_tmp_old_code, p_old_entity_id;

    IF p_kind = 'reading_test' THEN
        SELECT COALESCE(pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
                'id', id,
                'slug', slug,
                'passage_order', passage_order
            ) ORDER BY passage_order NULLS LAST, id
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

        IF p_mode = 'replace' THEN
            SELECT COALESCE(pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                    'id', id,
                    'slug', slug,
                    'passage_order', passage_order
                ) ORDER BY passage_order NULLS LAST, id
            ), '[]'::jsonb)
              INTO v_new_slugs
              FROM public.reading_passages
             WHERE test_id = p_new_entity_id;

            FOR v_slug_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_new_slugs)
            LOOP
                UPDATE public.reading_passages
                   SET slug = '__cv_new_tmp_' || (v_slug_item->>'id') || '__'
                 WHERE id = (v_slug_item->>'id')::uuid;
            END LOOP;
        END IF;
    END IF;

    -- 3) Promote NEW row to base code + published and assign canonical passage slugs.
    EXECUTE format('UPDATE public.%I SET test_id = $1, status = ''published'' WHERE id = $2', v_table)
        USING v_base_code, p_new_entity_id;

    IF p_kind = 'reading_test' THEN
        IF p_mode = 'reuse' THEN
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
        ELSE
            -- Replace mode: adopt old passage slug by matching passage_order;
            -- extra passages (different passage count) receive deterministic
            -- <lower(base_code)>-p<order> (or -p<idx> when passage_order is NULL).
            v_idx := 0;
            FOR v_slug_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_new_slugs)
            LOOP
                v_idx := v_idx + 1;
                v_ord := v_slug_item->>'passage_order';
                v_target_slug := NULL;

                IF v_ord IS NOT NULL THEN
                    SELECT elem->>'slug' INTO v_target_slug
                      FROM pg_catalog.jsonb_array_elements(v_old_slugs) AS elem
                     WHERE elem->>'passage_order' = v_ord
                     LIMIT 1;
                END IF;

                IF v_target_slug IS NULL THEN
                    v_target_slug := pg_catalog.lower(pg_catalog.btrim(v_base_code))
                        || '-p' || COALESCE(v_ord, v_idx::text);
                END IF;

                IF EXISTS (
                    SELECT 1 FROM public.reading_passages
                     WHERE slug = v_target_slug
                       AND id <> (v_slug_item->>'id')::uuid
                ) THEN
                    RAISE EXCEPTION 'content_version_conflict'
                        USING ERRCODE = '23505',
                              DETAIL = pg_catalog.jsonb_build_object(
                                  'reason', 'passage_slug_collision',
                                  'slug', v_target_slug
                              )::text;
                END IF;

                UPDATE public.reading_passages
                   SET slug = v_target_slug
                 WHERE id = (v_slug_item->>'id')::uuid;
            END LOOP;
        END IF;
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

-- ── 5. RPC: fn_apply_content_in_place_edit (Luật 2a · D-883) ────────────────
-- Logs the complete `before` JSONB snapshot into content_change_log BEFORE
-- applying in-place answer/payload fixes in a single atomic transaction.
-- If logging fails, zero updates run; if any update fails, the log rolls back.

CREATE OR REPLACE FUNCTION public.fn_apply_content_in_place_edit(
    p_kind text,
    p_entity_id uuid,
    p_updates jsonb,
    p_changed_fields text[] DEFAULT ARRAY['answer']::text[],
    p_change_type text DEFAULT 'answer_key_fix',
    p_reason text DEFAULT NULL,
    p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_skill       text;
    v_before      jsonb := '[]'::jsonb;
    v_elem        jsonb;
    v_row_id      uuid;
    v_row_before  jsonb;
    v_log_id      uuid;
    v_updated     integer := 0;
    v_table       text;
BEGIN
    IF p_kind IS NULL OR p_kind NOT IN ('reading_test', 'listening_test') THEN
        RAISE EXCEPTION 'content_version_invalid_kind' USING ERRCODE = '22023';
    END IF;
    IF p_entity_id IS NULL THEN
        RAISE EXCEPTION 'content_version_invalid_entities' USING ERRCODE = '22023';
    END IF;
    IF p_change_type IS NULL OR p_change_type NOT IN ('in_place_edit', 'answer_key_fix') THEN
        RAISE EXCEPTION 'content_change_invalid_type' USING ERRCODE = '22023';
    END IF;
    IF p_updates IS NULL
       OR pg_catalog.jsonb_typeof(p_updates) <> 'array'
       OR pg_catalog.jsonb_array_length(p_updates) = 0 THEN
        RAISE EXCEPTION 'content_change_empty_updates' USING ERRCODE = '22023';
    END IF;

    v_skill := CASE WHEN p_kind = 'reading_test' THEN 'reading' ELSE 'listening' END;
    v_table := CASE WHEN p_kind = 'reading_test' THEN 'reading_tests' ELSE 'listening_tests' END;

    PERFORM public.fn_lock_mock_paper(v_skill, p_entity_id);
    -- Lock and confirm parent exists BEFORE snapshotting/logging/updating.
    EXECUTE format('SELECT 1 FROM public.%I WHERE id = $1 FOR UPDATE', v_table)
        INTO v_updated USING p_entity_id;
    IF v_updated IS NULL THEN
        RAISE EXCEPTION 'content_version_entity_not_found' USING ERRCODE = 'P0002';
    END IF;
    v_updated := 0;

    FOR v_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(p_updates)
    LOOP
        IF pg_catalog.jsonb_typeof(v_elem) <> 'object' THEN
            RAISE EXCEPTION 'content_version_invalid_in_place_fields' USING ERRCODE = '22023';
        END IF;
        IF NULLIF(v_elem->>'id', '') IS NULL THEN
            RAISE EXCEPTION 'content_change_invalid_target' USING ERRCODE = '22023';
        END IF;
        IF EXISTS (
            SELECT 1
              FROM pg_catalog.jsonb_object_keys(v_elem) AS k(key)
             WHERE k.key <> ALL (
                 CASE WHEN p_kind = 'reading_test'
                      THEN ARRAY['id', 'answer', 'explanation', 'solution']::text[]
                      ELSE ARRAY['id', 'payload']::text[]
                 END
             )
        ) THEN
            RAISE EXCEPTION 'content_version_invalid_in_place_fields' USING ERRCODE = '22023';
        END IF;
        IF (p_kind = 'reading_test' AND NOT (v_elem ? 'answer' OR v_elem ? 'explanation' OR v_elem ? 'solution'))
           OR (p_kind = 'listening_test' AND NOT (v_elem ? 'payload')) THEN
            RAISE EXCEPTION 'content_version_invalid_in_place_fields' USING ERRCODE = '22023';
        END IF;
        v_row_id := (v_elem->>'id')::uuid;
        v_row_before := NULL;

        IF p_kind = 'reading_test' THEN
            SELECT to_jsonb(q)
              INTO v_row_before
              FROM public.reading_questions q
              JOIN public.reading_passages p ON p.id = q.passage_id
             WHERE q.id = v_row_id
               AND p.test_id = p_entity_id
               FOR UPDATE OF q;
        ELSE
            SELECT to_jsonb(e)
              INTO v_row_before
              FROM public.listening_exercises e
              JOIN public.listening_content c ON c.id = e.content_id
             WHERE e.id = v_row_id
               AND c.test_id = p_entity_id
               FOR UPDATE OF e;
        END IF;

        IF v_row_before IS NULL THEN
            RAISE EXCEPTION 'content_change_target_not_found'
                USING ERRCODE = 'P0002',
                      DETAIL = pg_catalog.jsonb_build_object('target_id', v_row_id)::text;
        END IF;

        v_before := v_before || pg_catalog.jsonb_build_array(v_row_before);
    END LOOP;

    -- 1) Log `before` snapshot FIRST. Any failure aborts before touching content rows.
    INSERT INTO public.content_change_log (
        kind, entity_id, change_type, before, changed_fields, reason, actor_id
    ) VALUES (
        p_kind,
        p_entity_id,
        p_change_type,
        v_before,
        COALESCE(p_changed_fields, ARRAY[]::text[]),
        p_reason,
        p_actor_id
    ) RETURNING id INTO v_log_id;

    -- 2) Apply allow-listed in-place changes inside the same transaction.
    FOR v_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(p_updates)
    LOOP
        v_row_id := (v_elem->>'id')::uuid;
        IF p_kind = 'reading_test' THEN
            UPDATE public.reading_questions
               SET answer = CASE WHEN v_elem ? 'answer' THEN v_elem->'answer' ELSE answer END,
                   explanation = CASE WHEN v_elem ? 'explanation' THEN v_elem->>'explanation' ELSE explanation END,
                   payload = CASE
                       WHEN v_elem ? 'solution'
                           THEN pg_catalog.jsonb_set(
                               CASE
                                   WHEN payload IS NOT NULL AND pg_catalog.jsonb_typeof(payload) = 'object' THEN payload
                                   ELSE '{}'::jsonb
                               END,
                               ARRAY['solution'],
                               v_elem->'solution',
                               true
                           )
                       ELSE payload
                   END
             WHERE id = v_row_id;
        ELSE
            UPDATE public.listening_exercises
               SET payload = CASE WHEN v_elem ? 'payload' THEN v_elem->'payload' ELSE payload END
             WHERE id = v_row_id;
        END IF;
        v_updated := v_updated + 1;
    END LOOP;

    RETURN pg_catalog.jsonb_build_object(
        'log_id',        v_log_id,
        'kind',          p_kind,
        'entity_id',     p_entity_id,
        'change_type',   p_change_type,
        'updated_count', v_updated
    );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_apply_content_in_place_edit(text, uuid, jsonb, text[], text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_apply_content_in_place_edit(text, uuid, jsonb, text[], text, text, uuid) TO service_role;

-- ── 6. Update fn_admin_exam_content_page_ids (301) to hide non-current rows ──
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
SET search_path = pg_catalog, public, pg_temp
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

-- ── 7. Conservative backfill (never guesses ambiguous records) ───────────────

DO $$
DECLARE
    v_grp           record;
    v_rec           record;
    v_family_id     uuid;
    v_ver_no        integer;
    v_new_code      text;
    v_unlinked_fb   bigint := 0;
    v_skipped_6b    bigint := 0;
    v_skipped_pkg   bigint := 0;
    v_has_pkg_col   boolean := false;
    v_old_count     integer;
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

    -- 6b) Unambiguous, non-reverted pairs from mock_correction_release_events
    --     (dup_cleanup_R / dup_cleanup_L). Both scope_id and new_state->>'thay_bang'
    --     store row UUIDs -> compare against id::text. Skip reverted pairs where a
    --     dup_cleanup_{R,L}_hoan_lai row points previous_state->>'su_kien' to the
    --     original event id. Only backfill when old.status = 'archived' AND
    --     new.status <> 'archived'; skip and count all others via RAISE NOTICE.
    --     Group by (kind, new_id) so multiple old rows pointing at one new row
    --     receive sequential version_no 1..N while current gets N+1.
    WITH active_events AS (
        SELECT e.id, e.scope_type, e.scope_id, e.action,
               pg_catalog.btrim(e.new_state->>'thay_bang') AS repl_id_text,
               e.created_at
          FROM public.mock_correction_release_events e
         WHERE e.action IN ('dup_cleanup_R', 'dup_cleanup_L')
           AND e.scope_type IN ('reading_test', 'listening_test')
           AND COALESCE(pg_catalog.btrim(e.scope_id), '') <> ''
           AND COALESCE(pg_catalog.btrim(e.new_state->>'thay_bang'), '') <> ''
           AND NOT EXISTS (
               SELECT 1
                 FROM public.mock_correction_release_events rev
                WHERE rev.action IN ('dup_cleanup_R_hoan_lai', 'dup_cleanup_L_hoan_lai')
                  AND rev.previous_state->>'su_kien' = e.id::text
           )
    ), all_pairs AS (
        SELECT ae.scope_type AS kind,
               r_old.id AS old_id,
               r_old.status AS old_status,
               r_new.status AS new_status
          FROM active_events ae
          JOIN public.reading_tests r_old
            ON ae.scope_type = 'reading_test' AND r_old.id::text = ae.scope_id
          JOIN public.reading_tests r_new
            ON ae.scope_type = 'reading_test' AND r_new.id::text = ae.repl_id_text
         WHERE r_old.id <> r_new.id
        UNION ALL
        SELECT ae.scope_type AS kind,
               l_old.id AS old_id,
               l_old.status AS old_status,
               l_new.status AS new_status
          FROM active_events ae
          JOIN public.listening_tests l_old
            ON ae.scope_type = 'listening_test' AND l_old.id::text = ae.scope_id
          JOIN public.listening_tests l_new
            ON ae.scope_type = 'listening_test' AND l_new.id::text = ae.repl_id_text
         WHERE l_old.id <> l_new.id
    )
    SELECT COUNT(*) INTO v_skipped_6b
      FROM all_pairs ap
     WHERE (ap.old_status IS DISTINCT FROM 'archived'
            OR ap.new_status IS NULL
            OR ap.new_status = 'archived')
       AND NOT EXISTS (
           SELECT 1 FROM public.content_versions cv
            WHERE cv.kind = ap.kind AND cv.entity_id = ap.old_id
       );

    IF v_skipped_6b > 0 THEN
        RAISE NOTICE '521 backfill 6b skipped % pair(s) (old not archived or new archived)',
            v_skipped_6b;
    END IF;

    FOR v_grp IN
        WITH active_events AS (
            SELECT e.id, e.scope_type, e.scope_id, e.action,
                   pg_catalog.btrim(e.new_state->>'thay_bang') AS repl_id_text,
                   e.created_at
              FROM public.mock_correction_release_events e
             WHERE e.action IN ('dup_cleanup_R', 'dup_cleanup_L')
               AND e.scope_type IN ('reading_test', 'listening_test')
               AND COALESCE(pg_catalog.btrim(e.scope_id), '') <> ''
               AND COALESCE(pg_catalog.btrim(e.new_state->>'thay_bang'), '') <> ''
               AND NOT EXISTS (
                   SELECT 1
                     FROM public.mock_correction_release_events rev
                    WHERE rev.action IN ('dup_cleanup_R_hoan_lai', 'dup_cleanup_L_hoan_lai')
                      AND rev.previous_state->>'su_kien' = e.id::text
               )
        ), resolved_pairs AS (
            SELECT ae.scope_type AS kind,
                   r_old.id AS old_id,
                   r_new.id AS new_id,
                   ae.action,
                   ae.created_at,
                   ae.id AS event_id
              FROM active_events ae
              JOIN public.reading_tests r_old
                ON ae.scope_type = 'reading_test' AND r_old.id::text = ae.scope_id
              JOIN public.reading_tests r_new
                ON ae.scope_type = 'reading_test' AND r_new.id::text = ae.repl_id_text
             WHERE r_old.id <> r_new.id
               AND r_old.status = 'archived'
               AND r_new.status <> 'archived'
            UNION ALL
            SELECT ae.scope_type AS kind,
                   l_old.id AS old_id,
                   l_new.id AS new_id,
                   ae.action,
                   ae.created_at,
                   ae.id AS event_id
              FROM active_events ae
              JOIN public.listening_tests l_old
                ON ae.scope_type = 'listening_test' AND l_old.id::text = ae.scope_id
              JOIN public.listening_tests l_new
                ON ae.scope_type = 'listening_test' AND l_new.id::text = ae.repl_id_text
             WHERE l_old.id <> l_new.id
               AND l_old.status = 'archived'
               AND l_new.status <> 'archived'
        ), dedup_old AS (
            SELECT DISTINCT ON (kind, old_id)
                   kind, old_id, new_id, action, created_at, event_id
              FROM resolved_pairs
             WHERE NOT EXISTS (
                 SELECT 1 FROM public.content_versions cv
                  WHERE cv.kind = resolved_pairs.kind AND cv.entity_id = resolved_pairs.old_id
             )
             ORDER BY kind, old_id, created_at, event_id
        )
        SELECT kind, new_id, COUNT(*)::integer AS old_cnt
          FROM dedup_old
         GROUP BY kind, new_id
         ORDER BY kind, new_id
    LOOP
        SELECT family_id INTO v_family_id
          FROM public.content_versions
         WHERE kind = v_grp.kind AND entity_id = v_grp.new_id;

        IF v_family_id IS NULL THEN
            v_family_id := v_grp.new_id;
            v_ver_no := 0;
        ELSE
            SELECT COALESCE(MAX(version_no), 0) INTO v_ver_no
              FROM public.content_versions
             WHERE family_id = v_family_id;
        END IF;

        -- Insert OLD rows first (1..N in chronological order), then CURRENT as largest (N+1).
        FOR v_rec IN
            WITH active_events AS (
                SELECT e.id, e.scope_type, e.scope_id, e.action,
                       pg_catalog.btrim(e.new_state->>'thay_bang') AS repl_id_text,
                       e.created_at
                  FROM public.mock_correction_release_events e
                 WHERE e.action IN ('dup_cleanup_R', 'dup_cleanup_L')
                   AND e.scope_type = v_grp.kind
                   AND pg_catalog.btrim(e.new_state->>'thay_bang') = v_grp.new_id::text
                   AND NOT EXISTS (
                       SELECT 1
                         FROM public.mock_correction_release_events rev
                        WHERE rev.action IN ('dup_cleanup_R_hoan_lai', 'dup_cleanup_L_hoan_lai')
                          AND rev.previous_state->>'su_kien' = e.id::text
                   )
            ), dedup_group AS (
                SELECT DISTINCT ON (old_id) old_id, action, created_at, event_id
                  FROM (
                      SELECT r_old.id AS old_id, ae.action, ae.created_at, ae.id AS event_id
                        FROM active_events ae
                        JOIN public.reading_tests r_old
                          ON v_grp.kind = 'reading_test' AND r_old.id::text = ae.scope_id
                       WHERE r_old.id <> v_grp.new_id
                         AND r_old.status = 'archived'
                      UNION ALL
                      SELECT l_old.id AS old_id, ae.action, ae.created_at, ae.id AS event_id
                        FROM active_events ae
                        JOIN public.listening_tests l_old
                          ON v_grp.kind = 'listening_test' AND l_old.id::text = ae.scope_id
                       WHERE l_old.id <> v_grp.new_id
                         AND l_old.status = 'archived'
                  ) s
                 WHERE NOT EXISTS (
                     SELECT 1 FROM public.content_versions cv
                      WHERE cv.kind = v_grp.kind AND cv.entity_id = s.old_id
                 )
                 ORDER BY old_id, created_at, event_id
            )
            SELECT old_id, action, created_at, event_id
              FROM dedup_group
             ORDER BY created_at, event_id, old_id
        LOOP
            v_ver_no := v_ver_no + 1;
            INSERT INTO public.content_versions (
                kind, entity_id, family_id, version_no, role, replaced_by, reason
            ) VALUES (
                v_grp.kind, v_rec.old_id, v_family_id, v_ver_no, 'old', v_grp.new_id, 'backfill_' || v_rec.action
            ) ON CONFLICT (kind, entity_id) DO NOTHING;
        END LOOP;

        INSERT INTO public.content_versions (
            kind, entity_id, family_id, version_no, role, reason
        ) VALUES (
            v_grp.kind, v_grp.new_id, v_family_id, v_ver_no + 1, 'current', 'backfill_dup_cleanup'
        ) ON CONFLICT (kind, entity_id) DO NOTHING;
    END LOOP;

    -- 6c) Archived Listening tests sharing a test_id with exactly one non-archived row.
    --     Skip rows carrying content_package_id (migration 295 forbids renaming them)
    --     and count them via RAISE NOTICE.
    --     Number old rows 1..N FIRST (chronologically), and give the current row the
    --     LARGEST version_no (N+1).
    --     Relink user_feedback rows ONLY when attempt_id resolves to that archived test;
    --     feedback without attempt_id is left untouched and counted via RAISE NOTICE.
    SELECT EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'listening_tests'
           AND column_name = 'content_package_id'
    ) INTO v_has_pkg_col;

    IF v_has_pkg_col THEN
        EXECUTE $q$
            SELECT COUNT(*)
              FROM public.listening_tests l
              JOIN (
                  SELECT test_id
                    FROM public.listening_tests
                   WHERE status <> 'archived'
                   GROUP BY test_id
                  HAVING COUNT(*) = 1
              ) cur ON cur.test_id = l.test_id
             WHERE l.status = 'archived'
               AND l.content_package_id IS NOT NULL
        $q$ INTO v_skipped_pkg;

        IF v_skipped_pkg > 0 THEN
            RAISE NOTICE '521 backfill skipped % archived listening row(s) with content_package_id (migration 295 immutable)',
                v_skipped_pkg;
        END IF;
    END IF;

    FOR v_grp IN
        SELECT cur.id AS current_id, cur.test_id
          FROM (
              SELECT test_id, (ARRAY_AGG(id))[1] AS id
                FROM public.listening_tests
               WHERE status <> 'archived'
               GROUP BY test_id
              HAVING COUNT(*) = 1
          ) cur
         WHERE EXISTS (
             SELECT 1 FROM public.listening_tests l
              WHERE l.test_id = cur.test_id
                AND l.status = 'archived'
                AND (NOT v_has_pkg_col OR (to_jsonb(l)->>'content_package_id') IS NULL)
                AND NOT EXISTS (
                    SELECT 1 FROM public.content_versions cv
                     WHERE cv.kind = 'listening_test' AND cv.entity_id = l.id
                )
         )
         ORDER BY cur.test_id
    LOOP
        SELECT family_id INTO v_family_id
          FROM public.content_versions
         WHERE kind = 'listening_test' AND entity_id = v_grp.current_id;

        IF v_family_id IS NULL THEN
            v_family_id := v_grp.current_id;
            v_ver_no := 0;
        ELSE
            SELECT COALESCE(MAX(version_no), 0) INTO v_ver_no
              FROM public.content_versions
             WHERE family_id = v_family_id;
        END IF;

        v_old_count := 0;
        FOR v_rec IN
            SELECT l.id, l.test_id
              FROM public.listening_tests l
             WHERE l.test_id = v_grp.test_id
               AND l.status = 'archived'
               AND (NOT v_has_pkg_col OR (to_jsonb(l)->>'content_package_id') IS NULL)
               AND NOT EXISTS (
                   SELECT 1 FROM public.content_versions cv
                    WHERE cv.kind = 'listening_test' AND cv.entity_id = l.id
               )
             ORDER BY l.created_at, l.id
        LOOP
            v_ver_no := v_ver_no + 1;
            v_new_code := public.fn_content_version_suffixed_code(v_rec.test_id, v_ver_no);
            IF EXISTS (SELECT 1 FROM public.listening_tests WHERE test_id = v_new_code) THEN
                RAISE NOTICE '521 backfill skipped listening archived % (code collision %)',
                    v_rec.id, v_new_code;
                v_ver_no := v_ver_no - 1;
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

            INSERT INTO public.content_versions (
                kind, entity_id, family_id, version_no, role, replaced_by, reason
            ) VALUES (
                'listening_test', v_rec.id, v_family_id, v_ver_no, 'old', v_grp.current_id, 'backfill_listening_shared_code'
            ) ON CONFLICT (kind, entity_id) DO NOTHING;

            v_old_count := v_old_count + 1;
        END LOOP;

        IF v_old_count > 0 THEN
            SELECT COUNT(*) INTO v_unlinked_fb
              FROM public.user_feedback
             WHERE skill = 'listening' AND test_id = v_grp.test_id AND attempt_id IS NULL;
            IF v_unlinked_fb > 0 THEN
                RAISE NOTICE '521 backfill left % listening feedback row(s) without attempt_id on %',
                    v_unlinked_fb, v_grp.test_id;
            END IF;

            INSERT INTO public.content_versions (
                kind, entity_id, family_id, version_no, role, reason
            ) VALUES (
                'listening_test', v_grp.current_id, v_family_id, v_ver_no + 1, 'current', 'backfill_listening_shared_code'
            ) ON CONFLICT (kind, entity_id) DO NOTHING;
        END IF;
    END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
COMMIT;
