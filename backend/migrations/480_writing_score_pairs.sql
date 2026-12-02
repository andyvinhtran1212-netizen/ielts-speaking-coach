-- ============================================================================
-- Migration 480 — writing_ai_score_snapshots + writing_score_pairs
-- SCOREPAIR-0102 T001 (G12-C02, FR-001, FR-003, FR-007, FR-009..FR-012).
-- File only: NOT applied by this change. Apply staging-first under the advisory
-- lock with the owner's typed approval (forward-policy group writing_score_pairs).
--
-- writing_ai_score_snapshots  append-only copy of every AI band set, taken by a
--                             trigger on writing_feedback the moment an AI row is
--                             inserted or its bands change.
-- writing_score_pairs         append-only record written by the backend (G12-C03,
--                             a later PR) when a class Writing essay is returned:
--                             AI snapshots next to the bands the reviewer released.
-- writing_score_pairs_latest  newest pair of each essay.
--
-- The snapshot trigger never breaks a grading write (WHEN OTHERS swallowed with a
-- WARNING) and has its own kill switch, runtime_flags.writing_ai_snapshot_capture.
-- Nothing in the running code reads these objects, so applying 480 before the
-- backend PR is safe: it adds snapshots and no pairs.
--
-- Needs: writing_essays, writing_feedback (033, 109), users, runtime_flags (155).
-- Shape: ONE explicit transaction (tables, view, functions, flags, and CREATE TRIGGER as its last
-- statement, so the SHARE ROW EXCLUSIVE lock on writing_feedback lasts milliseconds), then the
-- snapshot backfill in committed batches that never block grading writes. The backfill COMMITs, so
-- run the file through the runner (psql -f), not psql -1 or the SQL editor. Read the notes above the
-- backfill for ordering against live grading and for what an interrupted run leaves behind.
-- Rollback: backend/migrations/rollback/480_writing_score_pairs.sql (refuses once
-- either table has rows; on any real database that is always, so it needs the
-- owner's approval).
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── Snapshots ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.writing_ai_score_snapshots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  essay_id uuid NOT NULL REFERENCES public.writing_essays(id) ON DELETE CASCADE,
  -- No FK: _gc_orphan_versions may delete the feedback row, the snapshot stays.
  -- No UNIQUE: a re-run of the same job snapshots the same row again.
  writing_feedback_id uuid NOT NULL,
  feedback_version int NOT NULL,
  -- Copied verbatim, deliberately no CHECK: a new AI source (e.g. ai_gpt) must
  -- still be captured instead of failing the grading write.
  source text NOT NULL,
  overall numeric(2,1) NOT NULL,
  band_main numeric(2,1),
  band_cc numeric(2,1),
  band_lr numeric(2,1),
  band_gra numeric(2,1),
  prompt_version_base text NOT NULL,
  model_used text,
  task_type text NOT NULL,
  legacy boolean NOT NULL DEFAULT false,
  captured_late boolean NOT NULL DEFAULT false,
  captured_at timestamptz NOT NULL DEFAULT now(),
  -- Target of the pair's composite FKs: a pair can only point at a snapshot of ITS OWN essay.
  CONSTRAINT writing_ai_score_snapshots_essay_id_id_key UNIQUE (essay_id, id)
);
CREATE INDEX IF NOT EXISTS idx_writing_ai_score_snapshots_feedback
  ON public.writing_ai_score_snapshots (writing_feedback_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_writing_ai_score_snapshots_essay
  ON public.writing_ai_score_snapshots (essay_id, id);

-- ── Pairs ───────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.writing_score_pairs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  essay_id uuid NOT NULL REFERENCES public.writing_essays(id) ON DELETE CASCADE,
  delivered_at timestamptz NOT NULL,
  -- review:<instructor_reviews.id>:<delivered_at> | essay:<essay_id>:<delivered_at> | pack:<id>
  delivery_key text NOT NULL,
  ai_first_snapshot_id bigint,
  ai_before_edit_snapshot_id bigint,
  teacher_overall numeric(2,1),
  teacher_main numeric(2,1),
  teacher_cc numeric(2,1),
  teacher_lr numeric(2,1),
  teacher_gra numeric(2,1),
  current_version int NOT NULL,
  current_source text,
  -- SET NULL is the only way a pair changes: the reviewer account was deleted (FR-011).
  reviewer_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  reviewer_role text NOT NULL,
  reviewer_can_edit_bands boolean NOT NULL,
  delivery_path text NOT NULL,
  context text NOT NULL,
  cohort_id uuid,
  task_type text NOT NULL,
  reconstructed boolean NOT NULL DEFAULT false,
  change_reason jsonb,
  comments_kept int,
  comments_removed int,
  comments_added int,
  review_active_seconds int,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT writing_score_pairs_delivery_key_key UNIQUE (delivery_key),
  -- Composite so a pair cannot name another essay's snapshot (which would also block that
  -- essay's hard delete and the account erasure job). MATCH SIMPLE: a NULL snapshot id is not checked.
  -- NO ACTION: checked at the end of the statement, so deleting essay + snapshots + pairs together works.
  CONSTRAINT writing_score_pairs_ai_first_fkey FOREIGN KEY (essay_id, ai_first_snapshot_id)
    REFERENCES public.writing_ai_score_snapshots (essay_id, id) ON DELETE NO ACTION,
  CONSTRAINT writing_score_pairs_ai_before_edit_fkey FOREIGN KEY (essay_id, ai_before_edit_snapshot_id)
    REFERENCES public.writing_ai_score_snapshots (essay_id, id) ON DELETE NO ACTION,
  CONSTRAINT writing_score_pairs_reviewer_role_check
    CHECK (reviewer_role IN ('admin', 'instructor', 'unknown')),
  CONSTRAINT writing_score_pairs_delivery_path_check
    CHECK (delivery_path IN ('instructor_review', 'admin_mark_delivered', 'review_pack', 'reconcile')),
  CONSTRAINT writing_score_pairs_context_check
    CHECK (context IN ('class_assignment', 'self_practice', 'mock', 'review_pack', 'unknown'))
);
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_essay
  ON public.writing_score_pairs (essay_id, delivered_at DESC);
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_delivered
  ON public.writing_score_pairs (delivered_at);
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_cohort
  ON public.writing_score_pairs (cohort_id, delivered_at);
-- The FK checks and the cascade look rows up by snapshot id.
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_ai_first
  ON public.writing_score_pairs (ai_first_snapshot_id) WHERE ai_first_snapshot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_ai_before
  ON public.writing_score_pairs (ai_before_edit_snapshot_id) WHERE ai_before_edit_snapshot_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_writing_score_pairs_reviewer
  ON public.writing_score_pairs (reviewer_id) WHERE reviewer_id IS NOT NULL;

CREATE OR REPLACE VIEW public.writing_score_pairs_latest AS
  SELECT DISTINCT ON (essay_id) *
    FROM public.writing_score_pairs
   ORDER BY essay_id, delivered_at DESC, id DESC;
ALTER VIEW public.writing_score_pairs_latest SET (security_invoker = on);

-- ── Privileges ──────────────────────────────────────────────────────────────
-- Backend only (service_role). No policy for anon or authenticated, no UPDATE or
-- DELETE for anyone. RLS is on as a second line behind the revoked grants.
ALTER TABLE public.writing_ai_score_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writing_score_pairs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.writing_ai_score_snapshots FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.writing_score_pairs FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.writing_score_pairs_latest FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.writing_ai_score_snapshots TO service_role;
GRANT SELECT, INSERT ON public.writing_score_pairs TO service_role;
GRANT SELECT ON public.writing_score_pairs_latest TO service_role;

-- ── Append-only guard (FR-003, FR-011, FR-012) ──────────────────────────────
-- SECURITY DEFINER so the parent-row checks see public.users and
-- public.writing_essays whichever role caused the FK action, and a session
-- search_path can never point the names at a fake table: every table is
-- schema-qualified and the path is pinned.
-- Exceptions, each tied to the parent of the row being touched, never to a
-- transaction-wide flag:
--   DELETE: only when the essay of that very row is gone (hard delete cascade).
--   UPDATE of writing_score_pairs: only reviewer_id -> NULL while that reviewer
--           account is gone, every other column unchanged (SET NULL action).
-- pg_trigger_depth() > 1 is an extra AND (the statement must come from inside a
-- foreign-key action), never enough alone.
CREATE OR REPLACE FUNCTION public.fn_writing_score_pairs_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_expected public.writing_score_pairs;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF pg_trigger_depth() > 1
           AND NOT EXISTS (SELECT 1 FROM public.writing_essays WHERE id = OLD.essay_id) THEN
            RETURN OLD;
        END IF;
    ELSIF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'writing_score_pairs' THEN
        IF pg_trigger_depth() > 1
           AND OLD.reviewer_id IS NOT NULL
           AND NEW.reviewer_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = OLD.reviewer_id) THEN
            v_expected := OLD;
            v_expected.reviewer_id := NULL;
            IF NEW IS NOT DISTINCT FROM v_expected THEN
                RETURN NEW;
            END IF;
        END IF;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'P0001',
        MESSAGE = TG_TABLE_NAME || '_append_only';
END;
$$;
REVOKE ALL ON FUNCTION public.fn_writing_score_pairs_append_only()
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER trg_writing_ai_score_snapshots_append_only
    BEFORE UPDATE OR DELETE ON public.writing_ai_score_snapshots
    FOR EACH ROW EXECUTE FUNCTION public.fn_writing_score_pairs_append_only();
CREATE OR REPLACE TRIGGER trg_writing_ai_score_snapshots_no_truncate
    BEFORE TRUNCATE ON public.writing_ai_score_snapshots
    FOR EACH STATEMENT EXECUTE FUNCTION public.fn_writing_score_pairs_append_only();
CREATE OR REPLACE TRIGGER trg_writing_score_pairs_append_only
    BEFORE UPDATE OR DELETE ON public.writing_score_pairs
    FOR EACH ROW EXECUTE FUNCTION public.fn_writing_score_pairs_append_only();
CREATE OR REPLACE TRIGGER trg_writing_score_pairs_no_truncate
    BEFORE TRUNCATE ON public.writing_score_pairs
    FOR EACH STATEMENT EXECUTE FUNCTION public.fn_writing_score_pairs_append_only();

-- ── AI snapshot trigger (FR-001, FR-009, FR-010) ────────────────────────────
-- Fires only for AI sources (ai_pro, ai_flash, any future ai_*). The whole body,
-- the kill-switch read included, sits in one WHEN OTHERS block: a failure costs
-- one snapshot (the reconcile script backfills it), never the grading write.
-- query_canceled and assert_failure are not caught, on purpose.
CREATE OR REPLACE FUNCTION public.fn_writing_feedback_ai_snapshot()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    BEGIN
        -- Kill switch: read the row itself, never a backend cache. A missing row
        -- means on; only an explicit false stops the capture.
        IF EXISTS (SELECT 1 FROM public.runtime_flags
                    WHERE key = 'writing_ai_snapshot_capture' AND enabled = false) THEN
            RETURN NEW;
        END IF;
        -- UPDATE only when a band moved (a prompt_version-only update is no event).
        IF TG_OP = 'UPDATE'
           AND NEW.overall_band_score IS NOT DISTINCT FROM OLD.overall_band_score
           AND NEW.band_main_criterion IS NOT DISTINCT FROM OLD.band_main_criterion
           AND NEW.band_coherence_cohesion IS NOT DISTINCT FROM OLD.band_coherence_cohesion
           AND NEW.band_lexical_resource IS NOT DISTINCT FROM OLD.band_lexical_resource
           AND NEW.band_grammatical_range IS NOT DISTINCT FROM OLD.band_grammatical_range THEN
            RETURN NEW;
        END IF;
        INSERT INTO public.writing_ai_score_snapshots
            (essay_id, writing_feedback_id, feedback_version, source,
             overall, band_main, band_cc, band_lr, band_gra,
             prompt_version_base, model_used, task_type)
        SELECT NEW.essay_id, NEW.id, NEW.version, NEW.source,
               NEW.overall_band_score, NEW.band_main_criterion, NEW.band_coherence_cohesion,
               NEW.band_lexical_resource, NEW.band_grammatical_range,
               regexp_replace(NEW.prompt_version, '(-instructor-pending|-instructor|-composed)+$', ''),
               NEW.model_used, e.task_type
          FROM public.writing_essays e
         WHERE e.id = NEW.essay_id;
    EXCEPTION WHEN OTHERS THEN
        RAISE WARNING '[score-snapshot] failed feedback=%', NEW.id;
    END;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_writing_feedback_ai_snapshot()
    FROM PUBLIC, anon, authenticated, service_role;

-- ── Flags (FR-007, FR-010) ──────────────────────────────────────────────────
INSERT INTO public.runtime_flags (key, enabled, note) VALUES
    ('writing_score_pairs_record', false,
     'SCOREPAIR-0102: record a score pair when a class Writing essay is returned. Off until the owner enables it.'),
    ('writing_ai_snapshot_capture', true,
     'SCOREPAIR-0102: false stops the writing_feedback AI snapshot trigger from capturing, effective at the next write.')
ON CONFLICT (key) DO NOTHING;

-- The trigger goes last: CREATE TRIGGER holds SHARE ROW EXCLUSIVE on writing_feedback
-- (blocking grading writes) until COMMIT, so nothing slow may follow it in this
-- transaction. lock_timeout above bounds the wait to acquire it.
CREATE OR REPLACE TRIGGER trg_writing_feedback_ai_snapshot
    AFTER INSERT OR UPDATE OF overall_band_score, band_main_criterion, band_coherence_cohesion,
                              band_lexical_resource, band_grammatical_range
    ON public.writing_feedback
    FOR EACH ROW
    WHEN (NEW.source LIKE 'ai\_%')
    EXECUTE FUNCTION public.fn_writing_feedback_ai_snapshot();

COMMIT;

-- ── Backfill: one snapshot for every AI (and pre-109 legacy) row that has none ──
-- Runs AFTER the trigger transaction above has committed, in short batches, each
-- its own transaction (a DO block may COMMIT because it is not inside BEGIN here).
-- Why not one transaction: CREATE TRIGGER's SHARE ROW EXCLUSIVE lock on
-- writing_feedback would block grading writes for the whole backfill if the two were
-- together, and a single long transaction would also hold row locks for its whole run.
--
-- Ordering against live grading (the trigger is already on):
--   Each batch selects its rows FOR SHARE. A concurrent re-grade that has not
--   committed makes the batch wait for it (lock_timeout bounds the wait); one that
--   committed after the batch's statement snapshot is re-read by READ COMMITTED
--   row re-checking, so the snapshot the backfill writes carries the CURRENT band, never
--   a stale one. A re-grade that arrives after the row is locked waits for the batch
--   (at most one batch, about batch_size rows) and its trigger snapshot gets the higher id.
--   So "newest snapshot by id" is the newest band. The one benign leftover: a batch
--   can write a snapshot with the same bands as one the trigger just wrote.
-- Rows with a snapshot already are skipped (NOT EXISTS), so re-running adds nothing.
-- Legacy rows (source NULL) get source='legacy', legacy=true.
--
-- Interrupted run (timeout, lost connection, lock_timeout): the first transaction has
-- committed and the trigger is live, the batches that finished stay committed, and the
-- runner has NOT recorded 480 in the ledger (it records only after this file ends
-- successfully). Run the file again: the DDL is idempotent, the flags use ON CONFLICT
-- DO NOTHING (an operator's flipped flag is kept), and the backfill resumes where
-- NOT EXISTS says. It converges to one snapshot per row and 480 is recorded only then.
-- Do not treat the migration as applied until the runner reports it.
-- statement_timeout bounds the WHOLE backfill (one DO statement), not each batch: 30 minutes is far
-- above the measured pace (about 5 s for 300k rows); a timeout is the interrupted-run case above.
-- lock_timeout bounds each wait for a row held by a writer.
-- The DO block COMMITs, so the file must run through the runner (psql -f). psql -1, the Supabase
-- SQL editor or any wrapper that opens a transaction fails at the first COMMIT.
-- aver.score_snapshot_backfill_batch (default 5000) exists for the tests.
SET statement_timeout = '30min';
SET lock_timeout = '5s';

DO $backfill$
DECLARE
    v_batch int := coalesce(nullif(current_setting('aver.score_snapshot_backfill_batch', true), '')::int, 5000);
    v_last uuid := '00000000-0000-0000-0000-000000000000';
    v_max uuid;
BEGIN
    LOOP
        -- uuid has no max(): the last id of the batch is the largest one.
        SELECT b.id INTO v_max
          FROM (SELECT id FROM public.writing_feedback WHERE id > v_last ORDER BY id LIMIT v_batch) b
         ORDER BY b.id DESC LIMIT 1;
        EXIT WHEN v_max IS NULL;
        INSERT INTO public.writing_ai_score_snapshots
            (essay_id, writing_feedback_id, feedback_version, source, overall,
             band_main, band_cc, band_lr, band_gra, prompt_version_base, model_used,
             task_type, legacy)
        SELECT f.essay_id, f.id, f.version, coalesce(f.source, 'legacy'), f.overall_band_score,
               f.band_main_criterion, f.band_coherence_cohesion, f.band_lexical_resource,
               f.band_grammatical_range,
               regexp_replace(f.prompt_version, '(-instructor-pending|-instructor|-composed)+$', ''),
               f.model_used, e.task_type, (f.source IS NULL)
          FROM public.writing_feedback f
          JOIN public.writing_essays e ON e.id = f.essay_id
         WHERE f.id > v_last AND f.id <= v_max
           AND (f.source LIKE 'ai\_%' OR f.source IS NULL)
           AND NOT EXISTS (SELECT 1 FROM public.writing_ai_score_snapshots s
                            WHERE s.writing_feedback_id = f.id)
           FOR SHARE OF f;
        v_last := v_max;
        COMMIT;
    END LOOP;
END;
$backfill$;

RESET statement_timeout;
RESET lock_timeout;
