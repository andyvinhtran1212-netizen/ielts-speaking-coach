-- ============================================================================
-- Migration 517 — Atomic DB-level delete guards for quiz_banks & listening_tests
-- (D-247 A3: #3229 QUIZ-BANK-DELETE-GUARD-1 / D-169 + #173 LIS-HARD-DELETE-GUARD-1 / D-211)
--
-- Closes the application-level check-then-delete TOCTOU race window when an
-- admin deletes a Quick-Check / Course quiz_banks row or hard-deletes a
-- listening_tests bundle while a learner concurrently starts an attempt or a
-- teacher creates, schedules, publishes, or extends a class assignment:
--
--   1. Converts cascading learner-evidence / course FKs to ON DELETE NO ACTION
--      (so PostgreSQL native C RI_FKey_check FOR KEY SHARE locks and
--      RI_FKey_noaction_del LatestSnapshot/crosscheck checks serialize
--      concurrent child inserts against parent deletes across READ COMMITTED,
--      REPEATABLE READ, and SERIALIZABLE, while single-statement user/cohort
--      cascades and unused content cascades still succeed):
--        - quiz_sessions.bank_id                    -> quiz_banks(id)
--        - quiz_attempts.bank_id                    -> quiz_banks(id)
--        - quiz_word_stats.bank_id                  -> quiz_banks(id)
--        - course_section_submissions.bank_id       -> quiz_banks(id)
--        - course_writing_submissions.bank_id       -> quiz_banks(id)
--        - course_pronunciation_submissions.bank_id -> quiz_banks(id)
--        - course_writing_drafts.bank_id            -> quiz_banks(id) (adds missing FK)
--        - course_lessons.practice_bank_id          -> quiz_banks(id) (was SET NULL)
--        - listening_test_attempts.test_id          -> listening_tests(id)
--        - dictation_attempts.test_id               -> listening_tests(id)
--        - listening_attempts.exercise_id           -> listening_exercises(id)
--
--   2. Creates migration-owned idx_517_* B-tree indexes only where no
--      pre-existing leading B-tree index already covers the FK column, and
--      rejects any mismatched same-named index definition so rollback ownership
--      is unambiguous.
--
--   3. Materializes polymorphic class_assignments references into a backend-only
--      FK-backed lock table public.class_assignment_content_locks (with native
--      ON DELETE NO ACTION FKs to quiz_banks and listening_tests):
--        - skill='course' across all assignment statuses -> quiz_bank_id
--        - skill='listening' AND status='published' (including scheduled future
--          publish_at) with due_at IS NULL OR due_at >= clock_timestamp()
--          -> listening_test_id
--      Maintained by trg_guard_class_assignment_content_target on
--      public.class_assignments and pruned for naturally expired listening
--      deadlines by trg_guard_listening_test_delete_references (BEFORE DELETE
--      on public.listening_tests, which also enforces package immutability when
--      content_package_id IS NOT NULL). Because parent deletion is gated by
--      PostgreSQL's native RI_FKey_noaction_del, concurrent assignment writes
--      and parent deletes cannot both commit even under REPEATABLE READ.
--
-- No apply on merge (forward-policy.tsv: pending_feature content_delete_guards).
-- Rollback: backend/migrations/rollback/517_quiz_bank_and_listening_test_delete_guards.sql.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- ── 1. Preflight: required tables, columns, and zero orphans on existing FKs ─
DO $preflight$
DECLARE
    v_item RECORD;
    v_orphans BIGINT;
BEGIN
    FOR v_item IN
        SELECT * FROM (VALUES
            ('public.quiz_banks', 'id'),
            ('public.quiz_sessions', 'bank_id'),
            ('public.quiz_attempts', 'bank_id'),
            ('public.quiz_word_stats', 'bank_id'),
            ('public.course_section_submissions', 'bank_id'),
            ('public.course_writing_submissions', 'bank_id'),
            ('public.course_pronunciation_submissions', 'bank_id'),
            ('public.course_writing_drafts', 'bank_id'),
            ('public.course_lessons', 'practice_bank_id'),
            ('public.class_assignments', 'id'),
            ('public.class_assignments', 'skill'),
            ('public.class_assignments', 'content_id'),
            ('public.class_assignments', 'status'),
            ('public.class_assignments', 'publish_at'),
            ('public.class_assignments', 'due_at'),
            ('public.listening_tests', 'id'),
            ('public.listening_tests', 'content_package_id'),
            ('public.listening_content', 'test_id'),
            ('public.listening_exercises', 'content_id'),
            ('public.listening_test_attempts', 'test_id'),
            ('public.dictation_attempts', 'test_id'),
            ('public.listening_attempts', 'exercise_id')
        ) AS t(rel_name, col_name)
    LOOP
        IF pg_catalog.to_regclass(v_item.rel_name) IS NULL THEN
            RAISE EXCEPTION 'migration_517_prerequisite_missing'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format('missing table %s', v_item.rel_name);
        END IF;
        IF NOT EXISTS (
            SELECT 1
              FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = pg_catalog.to_regclass(v_item.rel_name)
               AND a.attname = v_item.col_name
               AND NOT a.attisdropped
        ) THEN
            RAISE EXCEPTION 'migration_517_prerequisite_missing'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format('missing column %s.%s', v_item.rel_name, v_item.col_name);
        END IF;
    END LOOP;

    -- Tables that already carried FK constraints must have 0 orphans before VALIDATE.
    FOR v_item IN
        SELECT * FROM (VALUES
            ('public.quiz_sessions', 'bank_id', 'public.quiz_banks'),
            ('public.quiz_attempts', 'bank_id', 'public.quiz_banks'),
            ('public.quiz_word_stats', 'bank_id', 'public.quiz_banks'),
            ('public.course_section_submissions', 'bank_id', 'public.quiz_banks'),
            ('public.course_writing_submissions', 'bank_id', 'public.quiz_banks'),
            ('public.course_pronunciation_submissions', 'bank_id', 'public.quiz_banks'),
            ('public.course_lessons', 'practice_bank_id', 'public.quiz_banks'),
            ('public.listening_test_attempts', 'test_id', 'public.listening_tests'),
            ('public.dictation_attempts', 'test_id', 'public.listening_tests'),
            ('public.listening_attempts', 'exercise_id', 'public.listening_exercises')
        ) AS t(child_rel, child_col, parent_rel)
    LOOP
        EXECUTE pg_catalog.format(
            'SELECT pg_catalog.count(*) FROM %s c WHERE c.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM %s p WHERE p.id = c.%I)',
            pg_catalog.to_regclass(v_item.child_rel),
            v_item.child_col,
            pg_catalog.to_regclass(v_item.parent_rel),
            v_item.child_col
        ) INTO v_orphans;
        IF v_orphans > 0 THEN
            RAISE EXCEPTION 'migration_517_orphans_exist'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format(
                          '%s.%s has %s orphan rows referencing missing %s',
                          v_item.child_rel, v_item.child_col, v_orphans, v_item.parent_rel
                      );
        END IF;
    END LOOP;
END;
$preflight$;

-- ── 2. Migration-owned indexes for O(log N) parent-delete FK checks ──────────
DO $indexes$
DECLARE
    v_idx RECORD;
    v_table_oid pg_catalog.regclass;
    v_idx_oid pg_catalog.regclass;
BEGIN
    FOR v_idx IN
        SELECT * FROM (VALUES
            ('idx_517_quiz_word_stats_bank', 'public.quiz_word_stats', 'bank_id'),
            ('idx_517_course_writing_submissions_bank', 'public.course_writing_submissions', 'bank_id'),
            ('idx_517_course_writing_drafts_bank', 'public.course_writing_drafts', 'bank_id'),
            ('idx_517_course_section_submissions_bank', 'public.course_section_submissions', 'bank_id'),
            ('idx_517_dictation_attempts_test', 'public.dictation_attempts', 'test_id'),
            ('idx_517_listening_attempts_exercise', 'public.listening_attempts', 'exercise_id')
        ) AS t(idx_name, table_rel, col_name)
    LOOP
        v_table_oid := pg_catalog.to_regclass(v_idx.table_rel);
        v_idx_oid := pg_catalog.to_regclass('public.' || v_idx.idx_name);

        IF v_idx_oid IS NOT NULL THEN
            -- Reject any pre-existing same-named index whose table, key, or
            -- predicate differs. If an identically defined pre-existing index
            -- already exists without our ownership comment, leave its comment
            -- untouched so rollback preserves it.
            IF NOT EXISTS (
                SELECT 1
                  FROM pg_catalog.pg_index i
                  JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
                  JOIN pg_catalog.pg_am am ON am.oid = ic.relam
                  JOIN pg_catalog.pg_attribute a
                    ON a.attrelid = i.indrelid
                   AND a.attnum = i.indkey[0]
                 WHERE i.indexrelid = v_idx_oid
                   AND i.indrelid = v_table_oid
                   AND i.indnkeyatts = 1
                   AND i.indnatts = 1
                   AND i.indisvalid
                   AND NOT i.indisunique
                   AND i.indpred IS NULL
                   AND i.indexprs IS NULL
                   AND am.amname = 'btree'
                   AND a.attname = v_idx.col_name
            ) THEN
                RAISE EXCEPTION 'migration_517_index_definition_mismatch'
                    USING ERRCODE = '55000',
                          DETAIL = pg_catalog.format(
                              'existing index %s does not match expected (%s.%s) btree definition',
                              v_idx.idx_name, v_idx.table_rel, v_idx.col_name
                          );
            END IF;
        ELSIF NOT EXISTS (
            -- Preserve pre-existing baseline indexes that already lead with col_name.
            SELECT 1
              FROM pg_catalog.pg_index i
              JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
              JOIN pg_catalog.pg_am am ON am.oid = ic.relam
              JOIN pg_catalog.pg_attribute a
                ON a.attrelid = i.indrelid
               AND a.attnum = i.indkey[0]
             WHERE i.indrelid = v_table_oid
               AND i.indisvalid
               AND i.indpred IS NULL
               AND i.indexprs IS NULL
               AND am.amname = 'btree'
               AND a.attname = v_idx.col_name
        ) THEN
            EXECUTE pg_catalog.format(
                'CREATE INDEX %I ON %s (%I)',
                v_idx.idx_name, v_table_oid, v_idx.col_name
            );
            EXECUTE pg_catalog.format(
                'COMMENT ON INDEX %s IS %L',
                pg_catalog.to_regclass('public.' || v_idx.idx_name),
                'aver:migration=517'
            );
        END IF;
    END LOOP;
END;
$indexes$;

-- ── 3. Convert learner-evidence & lesson FKs to ON DELETE NO ACTION ─────────
DO $fks$
DECLARE
    v_spec RECORD;
    v_child_oid pg_catalog.regclass;
    v_parent_oid pg_catalog.regclass;
    v_match_count INTEGER;
    v_conname TEXT;
    v_deltype "char";
    v_validated BOOLEAN;
    v_orphans BIGINT;
BEGIN
    FOR v_spec IN
        SELECT * FROM (VALUES
            ('public.quiz_sessions', 'bank_id', 'public.quiz_banks', 'quiz_sessions_bank_id_fkey', 'c', TRUE),
            ('public.quiz_attempts', 'bank_id', 'public.quiz_banks', 'quiz_attempts_bank_id_fkey', 'c', TRUE),
            ('public.quiz_word_stats', 'bank_id', 'public.quiz_banks', 'quiz_word_stats_bank_id_fkey', 'c', TRUE),
            ('public.course_section_submissions', 'bank_id', 'public.quiz_banks', 'course_section_submissions_bank_id_fkey', 'c', TRUE),
            ('public.course_writing_submissions', 'bank_id', 'public.quiz_banks', 'course_writing_submissions_bank_id_fkey', 'c', TRUE),
            ('public.course_pronunciation_submissions', 'bank_id', 'public.quiz_banks', 'course_pronunciation_submissions_bank_id_fkey', 'c', TRUE),
            ('public.course_writing_drafts', 'bank_id', 'public.quiz_banks', 'course_writing_drafts_bank_id_fkey', 'c', FALSE),
            ('public.course_lessons', 'practice_bank_id', 'public.quiz_banks', 'course_lessons_practice_bank_id_fkey', 'n', TRUE),
            ('public.listening_test_attempts', 'test_id', 'public.listening_tests', 'listening_test_attempts_test_id_fkey', 'c', TRUE),
            ('public.dictation_attempts', 'test_id', 'public.listening_tests', 'dictation_attempts_test_id_fkey', 'c', TRUE),
            ('public.listening_attempts', 'exercise_id', 'public.listening_exercises', 'listening_attempts_exercise_id_fkey', 'c', TRUE)
        ) AS t(child_rel, child_col, parent_rel, target_conname, expected_old_deltype, must_validate)
    LOOP
        v_child_oid := pg_catalog.to_regclass(v_spec.child_rel);
        v_parent_oid := pg_catalog.to_regclass(v_spec.parent_rel);

        SELECT pg_catalog.count(*),
               pg_catalog.min(c.conname),
               pg_catalog.min(c.confdeltype::TEXT)::"char",
               pg_catalog.bool_and(c.convalidated)
          INTO v_match_count, v_conname, v_deltype, v_validated
          FROM pg_catalog.pg_constraint c
          JOIN pg_catalog.pg_attribute a
            ON a.attrelid = c.conrelid
           AND a.attnum = c.conkey[1]
         WHERE c.conrelid = v_child_oid
           AND c.confrelid = v_parent_oid
           AND c.contype = 'f'
           AND pg_catalog.array_length(c.conkey, 1) = 1
           AND a.attname = v_spec.child_col;

        IF v_match_count > 1 THEN
            RAISE EXCEPTION 'migration_517_duplicate_fk_constraints'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format('multiple FKs on %s.%s', v_spec.child_rel, v_spec.child_col);
        END IF;

        IF v_match_count = 1 AND v_deltype = 'a' AND v_conname = v_spec.target_conname THEN
            -- Already ON DELETE NO ACTION under the canonical constraint name.
            NULL;
        ELSIF v_match_count = 0 OR v_deltype IN ('a', v_spec.expected_old_deltype) THEN
            IF v_conname IS NOT NULL THEN
                EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I', v_child_oid, v_conname);
            END IF;
            EXECUTE pg_catalog.format(
                'ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %s(id) ON DELETE NO ACTION NOT VALID',
                v_child_oid, v_spec.target_conname, v_spec.child_col, v_parent_oid
            );
            v_validated := FALSE;
        ELSE
            RAISE EXCEPTION 'migration_517_unexpected_fk_action'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format(
                          '%s.%s (%s) has confdeltype=%s; expected %s or a',
                          v_spec.child_rel, v_spec.child_col, v_conname, v_deltype, v_spec.expected_old_deltype
                      );
        END IF;

        IF NOT COALESCE(v_validated, FALSE) THEN
            IF v_spec.must_validate THEN
                EXECUTE pg_catalog.format(
                    'ALTER TABLE %s VALIDATE CONSTRAINT %I',
                    v_child_oid, v_spec.target_conname
                );
            ELSE
                EXECUTE pg_catalog.format(
                    'SELECT pg_catalog.count(*) FROM %s c WHERE NOT EXISTS (SELECT 1 FROM %s p WHERE p.id = c.%I)',
                    v_child_oid, v_parent_oid, v_spec.child_col
                ) INTO v_orphans;
                IF v_orphans = 0 THEN
                    EXECUTE pg_catalog.format(
                        'ALTER TABLE %s VALIDATE CONSTRAINT %I',
                        v_child_oid, v_spec.target_conname
                    );
                ELSE
                    RAISE WARNING '517: % pre-existing orphan course_writing_drafts rows left NOT VALID; live quiz_banks deletes and new drafts remain enforced', v_orphans;
                END IF;
            END IF;
        END IF;
    END LOOP;
END;
$fks$;

-- ── 4. FK-backed polymorphic class_assignments locks & package delete guard ──
CREATE TABLE IF NOT EXISTS public.class_assignment_content_locks (
    assignment_id     UUID PRIMARY KEY
                      REFERENCES public.class_assignments(id) ON DELETE CASCADE,
    quiz_bank_id      UUID,
    listening_test_id UUID,
    listening_due_at  TIMESTAMPTZ,
    CONSTRAINT class_assignment_content_locks_quiz_bank_id_fkey
        FOREIGN KEY (quiz_bank_id) REFERENCES public.quiz_banks(id) ON DELETE NO ACTION,
    CONSTRAINT class_assignment_content_locks_listening_test_id_fkey
        FOREIGN KEY (listening_test_id) REFERENCES public.listening_tests(id) ON DELETE NO ACTION,
    CONSTRAINT class_assignment_content_locks_exactly_one_target_check CHECK (
        (quiz_bank_id IS NOT NULL AND listening_test_id IS NULL AND listening_due_at IS NULL)
        OR (quiz_bank_id IS NULL AND listening_test_id IS NOT NULL)
    )
);

ALTER TABLE public.class_assignment_content_locks
    ADD COLUMN IF NOT EXISTS listening_due_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_517_class_assignment_locks_quiz_bank
    ON public.class_assignment_content_locks (quiz_bank_id)
    WHERE quiz_bank_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_517_class_assignment_locks_listening_test
    ON public.class_assignment_content_locks (listening_test_id)
    WHERE listening_test_id IS NOT NULL;

ALTER TABLE public.class_assignment_content_locks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.class_assignment_content_locks
    FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.class_assignment_content_locks TO service_role;
DROP POLICY IF EXISTS deny_client_class_assignment_content_locks
    ON public.class_assignment_content_locks;
CREATE POLICY deny_client_class_assignment_content_locks
    ON public.class_assignment_content_locks
    FOR ALL TO anon, authenticated
    USING (false)
    WITH CHECK (false);

COMMENT ON TABLE public.class_assignment_content_locks IS
    'FK-backed polymorphic delete-guard locks for class_assignments (mig 517, D-247 A3). Maintained by SECURITY DEFINER triggers only.';

CREATE OR REPLACE FUNCTION public.fn_guard_class_assignment_content_target()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NEW.content_id IS NULL THEN
        DELETE FROM public.class_assignment_content_locks
         WHERE assignment_id = NEW.id;
        RETURN NEW;
    END IF;

    -- Course class assignments reference public.quiz_banks(id) across all
    -- assignment statuses (#3229 / D-169). Writing into the native FK-backed
    -- lock table engages PostgreSQL's C RI_FKey_check / RI_FKey_noaction_del,
    -- which prevents concurrent assignment writes and bank deletes from both
    -- committing under READ COMMITTED, REPEATABLE READ, and SERIALIZABLE.
    IF NEW.skill = 'course' THEN
        IF TG_OP = 'INSERT'
           OR NEW.skill IS DISTINCT FROM OLD.skill
           OR NEW.content_id IS DISTINCT FROM OLD.content_id
           OR EXISTS (SELECT 1 FROM public.quiz_banks b WHERE b.id = NEW.content_id) THEN
            INSERT INTO public.class_assignment_content_locks (
                assignment_id, quiz_bank_id, listening_test_id, listening_due_at
            )
            VALUES (NEW.id, NEW.content_id, NULL, NULL)
            ON CONFLICT (assignment_id) DO UPDATE
                SET quiz_bank_id = EXCLUDED.quiz_bank_id,
                    listening_test_id = NULL,
                    listening_due_at = NULL;
        END IF;
        RETURN NEW;
    END IF;

    -- Published Listening class assignments (including scheduled future
    -- publish_at) that have not passed due_at bind content_id to
    -- public.listening_tests(id) (#173 / D-211 / mig 306). Store due_at
    -- directly on the lock row so BEFORE DELETE pruning checks ONLY the lock
    -- tuple itself (making PostgreSQL EvalPlanQual rechecks under READ
    -- COMMITTED and tuple-update conflict checks under REPEATABLE READ 100%
    -- race-free during concurrent deadline extensions).
    IF NEW.skill = 'listening'
       AND NEW.status = 'published'
       AND (NEW.due_at IS NULL OR NEW.due_at >= pg_catalog.clock_timestamp()) THEN
        INSERT INTO public.class_assignment_content_locks (
            assignment_id, quiz_bank_id, listening_test_id, listening_due_at
        )
        VALUES (NEW.id, NULL, NEW.content_id, NEW.due_at)
        ON CONFLICT (assignment_id) DO UPDATE
            SET quiz_bank_id = NULL,
                listening_test_id = EXCLUDED.listening_test_id,
                listening_due_at = EXCLUDED.listening_due_at;
        RETURN NEW;
    END IF;

    DELETE FROM public.class_assignment_content_locks
     WHERE assignment_id = NEW.id;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_guard_listening_test_delete_references()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF OLD.content_package_id IS NOT NULL THEN
        RAISE EXCEPTION 'listening_package_child_immutable'
            USING ERRCODE = '55000',
                  DETAIL = 'listening_tests row belongs to a content package';
    END IF;

    -- Prune lock rows whose stored deadline has elapsed by wall-clock time.
    -- Checking l.listening_due_at directly on the target tuple ensures
    -- PostgreSQL EvalPlanQual re-evaluates the newly committed listening_due_at
    -- if a concurrent UPDATE extended the deadline while this DELETE waited.
    DELETE FROM public.class_assignment_content_locks l
     WHERE l.listening_test_id = OLD.id
       AND l.listening_due_at IS NOT NULL
       AND l.listening_due_at < pg_catalog.clock_timestamp();

    RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_hard_delete_listening_test(p_test_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_test_id IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Acquire migration 306's paper transaction advisory lock BEFORE
    -- ExecDelete locks the listening_tests tuple so hard-delete uses the exact
    -- same Advisory Lock -> Tuple Lock order as 306's BEFORE INSERT/UPDATE
    -- triggers on class_assignments and listening_test_attempts (preventing
    -- AB-BA 40P01 deadlocks).
    IF pg_catalog.to_regprocedure('public.fn_lock_mock_paper(text,uuid)') IS NOT NULL THEN
        PERFORM public.fn_lock_mock_paper('listening', p_test_id);
    END IF;

    DELETE FROM public.listening_tests
     WHERE id = p_test_id;

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_guard_class_assignment_content_target()
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_guard_listening_test_delete_references()
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_hard_delete_listening_test(uuid)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_hard_delete_listening_test(uuid)
    TO service_role;

DROP TRIGGER IF EXISTS trg_guard_quiz_bank_delete_references ON public.quiz_banks;
DROP FUNCTION IF EXISTS public.fn_guard_quiz_bank_delete_references();

DROP TRIGGER IF EXISTS trg_guard_class_assignment_content_target ON public.class_assignments;
CREATE TRIGGER trg_guard_class_assignment_content_target
    AFTER INSERT OR UPDATE OF skill, content_id, status, publish_at, due_at
    ON public.class_assignments
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_guard_class_assignment_content_target();

DROP TRIGGER IF EXISTS trg_guard_listening_test_delete_references ON public.listening_tests;
CREATE TRIGGER trg_guard_listening_test_delete_references
    BEFORE DELETE ON public.listening_tests
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_guard_listening_test_delete_references();

-- Idempotent backfill of existing live class_assignments into the lock table.
DO $backfill_locks$
DECLARE
    v_skipped_orphans BIGINT;
BEGIN
    DELETE FROM public.class_assignment_content_locks l
     WHERE NOT EXISTS (
         SELECT 1
           FROM public.class_assignments ca
          WHERE ca.id = l.assignment_id
            AND ca.content_id IS NOT NULL
            AND (
                (ca.skill = 'course'
                 AND l.quiz_bank_id = ca.content_id
                 AND l.listening_test_id IS NULL)
                OR
                (ca.skill = 'listening'
                 AND ca.status = 'published'
                 AND (ca.due_at IS NULL OR ca.due_at >= pg_catalog.clock_timestamp())
                 AND l.listening_test_id = ca.content_id
                 AND l.quiz_bank_id IS NULL)
            )
     );

    INSERT INTO public.class_assignment_content_locks (
        assignment_id, quiz_bank_id, listening_test_id, listening_due_at
    )
    SELECT ca.id, ca.content_id, NULL, NULL
      FROM public.class_assignments ca
     WHERE ca.skill = 'course'
       AND ca.content_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM public.quiz_banks b WHERE b.id = ca.content_id)
    ON CONFLICT (assignment_id) DO UPDATE
        SET quiz_bank_id = EXCLUDED.quiz_bank_id,
            listening_test_id = NULL,
            listening_due_at = NULL;

    INSERT INTO public.class_assignment_content_locks (
        assignment_id, quiz_bank_id, listening_test_id, listening_due_at
    )
    SELECT ca.id, NULL, ca.content_id, ca.due_at
      FROM public.class_assignments ca
     WHERE ca.skill = 'listening'
       AND ca.content_id IS NOT NULL
       AND ca.status = 'published'
       AND (ca.due_at IS NULL OR ca.due_at >= pg_catalog.clock_timestamp())
       AND EXISTS (SELECT 1 FROM public.listening_tests t WHERE t.id = ca.content_id)
    ON CONFLICT (assignment_id) DO UPDATE
        SET quiz_bank_id = NULL,
            listening_test_id = EXCLUDED.listening_test_id,
            listening_due_at = EXCLUDED.listening_due_at;

    SELECT pg_catalog.count(*) INTO v_skipped_orphans
      FROM public.class_assignments ca
     WHERE ca.content_id IS NOT NULL
       AND (
           (ca.skill = 'course'
            AND NOT EXISTS (SELECT 1 FROM public.quiz_banks b WHERE b.id = ca.content_id))
           OR
           (ca.skill = 'listening'
            AND ca.status = 'published'
            AND (ca.due_at IS NULL OR ca.due_at >= pg_catalog.clock_timestamp())
            AND NOT EXISTS (SELECT 1 FROM public.listening_tests t WHERE t.id = ca.content_id))
       );
    IF v_skipped_orphans > 0 THEN
        RAISE WARNING '517: % historical class_assignments rows reference already-deleted content and were skipped during lock backfill', v_skipped_orphans;
    END IF;
END;
$backfill_locks$;

-- ── 5. Postconditions ───────────────────────────────────────────────────────
DO $postconditions$
DECLARE
    v_fk RECORD;
    v_fn_name TEXT;
    v_fn_oid pg_catalog.regprocedure;
    v_role TEXT;
    v_draft_orphans BIGINT;
BEGIN
    SELECT pg_catalog.count(*) INTO v_draft_orphans
      FROM public.course_writing_drafts d
     WHERE NOT EXISTS (SELECT 1 FROM public.quiz_banks b WHERE b.id = d.bank_id);

    FOR v_fk IN
        SELECT * FROM (VALUES
            ('public.quiz_sessions', 'quiz_sessions_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.quiz_attempts', 'quiz_attempts_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.quiz_word_stats', 'quiz_word_stats_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.course_section_submissions', 'course_section_submissions_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.course_writing_submissions', 'course_writing_submissions_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.course_pronunciation_submissions', 'course_pronunciation_submissions_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.course_writing_drafts', 'course_writing_drafts_bank_id_fkey', 'public.quiz_banks', v_draft_orphans = 0),
            ('public.course_lessons', 'course_lessons_practice_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.listening_test_attempts', 'listening_test_attempts_test_id_fkey', 'public.listening_tests', TRUE),
            ('public.dictation_attempts', 'dictation_attempts_test_id_fkey', 'public.listening_tests', TRUE),
            ('public.listening_attempts', 'listening_attempts_exercise_id_fkey', 'public.listening_exercises', TRUE),
            ('public.class_assignment_content_locks', 'class_assignment_content_locks_quiz_bank_id_fkey', 'public.quiz_banks', TRUE),
            ('public.class_assignment_content_locks', 'class_assignment_content_locks_listening_test_id_fkey', 'public.listening_tests', TRUE)
        ) AS t(child_rel, con_name, parent_rel, require_valid)
    LOOP
        IF NOT EXISTS (
            SELECT 1
              FROM pg_catalog.pg_constraint c
             WHERE c.conrelid = pg_catalog.to_regclass(v_fk.child_rel)
               AND c.conname = v_fk.con_name
               AND c.confrelid = pg_catalog.to_regclass(v_fk.parent_rel)
               AND c.contype = 'f'
               AND c.confdeltype = 'a'
               AND (NOT v_fk.require_valid OR c.convalidated)
        ) THEN
            RAISE EXCEPTION 'migration_517_fk_postcondition_failed'
                USING ERRCODE = '55000',
                      DETAIL = pg_catalog.format('invalid FK state on %s.%s', v_fk.child_rel, v_fk.con_name);
        END IF;
    END LOOP;

    -- No cascading child FK may remain on listening_exercises.
    IF EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint c
         WHERE c.contype = 'f'
           AND c.confrelid = pg_catalog.to_regclass('public.listening_exercises')
           AND c.confdeltype = 'c'
    ) THEN
        RAISE EXCEPTION 'migration_517_listening_exercises_still_has_cascading_child'
            USING ERRCODE = '55000';
    END IF;

    -- Verify RLS is enabled and anon/authenticated cannot write class_assignment_content_locks.
    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_class cls
         WHERE cls.oid = pg_catalog.to_regclass('public.class_assignment_content_locks')
           AND cls.relrowsecurity
    ) THEN
        RAISE EXCEPTION 'migration_517_lock_table_rls_missing'
            USING ERRCODE = '55000';
    END IF;

    -- Verify both triggers exist and are enabled.
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.class_assignments')
           AND t.tgname = 'trg_guard_class_assignment_content_target'
           AND NOT t.tgisinternal
           AND t.tgenabled IN ('O', 'A')
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = pg_catalog.to_regclass('public.listening_tests')
           AND t.tgname = 'trg_guard_listening_test_delete_references'
           AND NOT t.tgisinternal
           AND t.tgenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION 'migration_517_trigger_postcondition_failed'
            USING ERRCODE = '55000';
    END IF;

    -- Verify SECURITY DEFINER, pinned search_path, and role EXECUTE privileges on all 517 functions.
    FOREACH v_fn_name IN ARRAY ARRAY[
        'public.fn_guard_class_assignment_content_target()',
        'public.fn_guard_listening_test_delete_references()',
        'public.fn_hard_delete_listening_test(uuid)'
    ] LOOP
        v_fn_oid := pg_catalog.to_regprocedure(v_fn_name);
        IF v_fn_oid IS NULL OR NOT EXISTS (
            SELECT 1
              FROM pg_catalog.pg_proc p
             WHERE p.oid = v_fn_oid
               AND p.prosecdef
               AND p.proconfig IS NOT NULL
               AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)
        ) THEN
            RAISE EXCEPTION 'migration_517_function_config_postcondition_failed'
                USING ERRCODE = '55000',
                      DETAIL = v_fn_name;
        END IF;

        IF EXISTS (
            SELECT 1
              FROM pg_catalog.pg_proc p,
                   pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
             WHERE p.oid = v_fn_oid
               AND acl.grantee = 0
               AND acl.privilege_type = 'EXECUTE'
        ) THEN
            RAISE EXCEPTION 'migration_517_function_public_execute_exposed'
                USING ERRCODE = '55000',
                      DETAIL = v_fn_name;
        END IF;

        FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
            IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role)
               AND pg_catalog.has_function_privilege(v_role, v_fn_oid, 'EXECUTE') THEN
                RAISE EXCEPTION 'migration_517_function_role_execute_exposed'
                    USING ERRCODE = '55000',
                          DETAIL = pg_catalog.format('%s exposed to %s', v_fn_name, v_role);
            END IF;
        END LOOP;

        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
            IF v_fn_name = 'public.fn_hard_delete_listening_test(uuid)' THEN
                IF NOT pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
                    RAISE EXCEPTION 'migration_517_rpc_service_role_execute_missing'
                        USING ERRCODE = '55000',
                              DETAIL = v_fn_name;
                END IF;
            ELSIF pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
                RAISE EXCEPTION 'migration_517_function_role_execute_exposed'
                    USING ERRCODE = '55000',
                          DETAIL = pg_catalog.format('%s exposed to service_role', v_fn_name);
            END IF;
        END IF;
    END LOOP;
END;
$postconditions$;

NOTIFY pgrst, 'reload schema';
COMMIT;
