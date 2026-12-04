-- WRITINGSELF-0106 (D-020 K-D20c): Writing self-practice schema, single-executor
-- fenced submission lease, Asia/Saigon daily quota, and admin queue filter.
--
-- Option (b): self-practice essays never create `writing_assignments` or
-- `writing_drafts` rows (so class access bridges, credit classification, and
-- teacher review queues stay isolated).
--
-- No apply on merge (`forward-policy.tsv` group `writing_self_practice`).
-- Staging first under the advisory lock with anh Andy's approval before
-- enabling `WRITING_SELF_PRACTICE_ENABLED`.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- Preflight (M4): self-practice writes review_mode='ai_instant' and settles via
-- fn_deliver_writing_essay_instant(uuid), both introduced in migration 384.
DO $preflight$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'writing_essays'
           AND column_name = 'review_mode'
    ) OR pg_catalog.to_regprocedure('public.fn_deliver_writing_essay_instant(uuid)') IS NULL THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = 'Migration 515 requires migration 384 (writing_essays.review_mode and fn_deliver_writing_essay_instant(uuid))';
    END IF;
END;
$preflight$;

-- ── 1. writing_essays self-practice provenance ─────────────────────────────
ALTER TABLE public.writing_essays
    ADD COLUMN IF NOT EXISTS is_self_practice boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS self_practice_prompt_id uuid REFERENCES public.writing_prompts(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS self_practice_committed boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_writing_essays_self_practice
    ON public.writing_essays (student_id)
    WHERE is_self_practice = true AND self_practice_committed = true;

-- Ensure at most one active (queued/running) initial-analyze job per essay.
CREATE UNIQUE INDEX IF NOT EXISTS uq_writing_jobs_active_analyze
    ON public.writing_jobs (essay_id)
    WHERE job_type = 'analyze' AND status IN ('queued', 'running');

-- ── 2. Self-practice draft/submit sessions (no writing_assignments row) ─────
CREATE TABLE IF NOT EXISTS public.writing_self_practice_sessions (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id              uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    user_id                 uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    prompt_id               uuid NOT NULL REFERENCES public.writing_prompts(id) ON DELETE RESTRICT,
    status                  text NOT NULL DEFAULT 'in_progress'
                            CHECK (status IN ('in_progress', 'submitting', 'submitted', 'abandoned')),
    draft_text              text NOT NULL DEFAULT '',
    word_count              integer GENERATED ALWAYS AS (
        CASE
            WHEN draft_text IS NULL OR pg_catalog.btrim(draft_text) = '' THEN 0
            ELSE COALESCE(
                pg_catalog.array_length(
                    pg_catalog.regexp_split_to_array(pg_catalog.btrim(draft_text), '\s+'),
                    1
                ),
                0
            )
        END
    ) STORED,
    paste_events            jsonb NOT NULL DEFAULT '[]'::jsonb,
    elapsed_seconds         integer NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0),
    started_at              timestamptz NOT NULL DEFAULT now(),
    submitted_at            timestamptz,
    essay_id                uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL,
    provisional_essay_id    uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL,
    submit_request_id       uuid,
    submit_lease_expires_at timestamptz,
    submit_lease_generation bigint NOT NULL DEFAULT 0 CHECK (submit_lease_generation >= 0),
    submit_text_sha256      text,
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.writing_self_practice_sessions
    ADD COLUMN IF NOT EXISTS provisional_essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_writing_self_practice_in_progress
    ON public.writing_self_practice_sessions (student_id, prompt_id)
    WHERE status IN ('in_progress', 'submitting');

CREATE UNIQUE INDEX IF NOT EXISTS uq_writing_self_practice_submit_req
    ON public.writing_self_practice_sessions (submit_request_id)
    WHERE submit_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_writing_self_practice_sessions_student
    ON public.writing_self_practice_sessions (student_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_writing_self_practice_sessions_updated_at
    ON public.writing_self_practice_sessions;
CREATE TRIGGER trg_writing_self_practice_sessions_updated_at
    BEFORE UPDATE ON public.writing_self_practice_sessions
    FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- ── 3. Daily quota + request ledger (Asia/Saigon, no DB upper cap) ─────────
CREATE TABLE IF NOT EXISTS public.writing_self_practice_daily_quota (
    user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    quota_date date NOT NULL,
    used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, quota_date)
);

CREATE TABLE IF NOT EXISTS public.writing_self_practice_quota_events (
    request_id           uuid PRIMARY KEY,
    user_id              uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    session_id           uuid NOT NULL REFERENCES public.writing_self_practice_sessions(id) ON DELETE CASCADE,
    quota_date           date NOT NULL,
    lease_generation     bigint NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
    essay_id             uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL,
    provisional_essay_id uuid REFERENCES public.writing_essays(id) ON DELETE SET NULL,
    state                text NOT NULL CHECK (state IN ('reserved', 'committed', 'refunded')),
    created_at           timestamptz NOT NULL DEFAULT now(),
    refunded_at          timestamptz
);

CREATE INDEX IF NOT EXISTS idx_writing_self_practice_quota_events_essay
    ON public.writing_self_practice_quota_events (essay_id)
    WHERE essay_id IS NOT NULL;

-- ── 4. Atomic reserve / commit / release RPCs (fenced single-executor) ──────
CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_reserve(
    p_user_id       uuid,
    p_session_id    uuid,
    p_request_id    uuid,
    p_daily_limit   integer DEFAULT 3,
    p_lease_seconds integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sess       public.writing_self_practice_sessions%ROWTYPE;
    v_evt        public.writing_self_practice_quota_events%ROWTYPE;
    v_old_evt    public.writing_self_practice_quota_events%ROWTYPE;
    v_evt_exists boolean := false;
    v_now        timestamptz;
    v_date       date;
    v_used       integer;
    v_limit               integer := GREATEST(COALESCE(p_daily_limit, 3), 1);
    v_ttl                 integer := GREATEST(LEAST(COALESCE(p_lease_seconds, 30), 600), 5);
    v_gen                 bigint;
    v_reclaimed_essay_id  uuid;
BEGIN
    -- Serialize every concurrent submission for this learner before reading
    -- either session state or request receipts.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(p_user_id::text, 20261204)
    );

    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id
       FOR UPDATE;
    IF NOT FOUND OR v_sess.user_id IS DISTINCT FROM p_user_id THEN
        RETURN jsonb_build_object('status', 'not_owner');
    END IF;

    v_now := pg_catalog.clock_timestamp();

    IF v_sess.status = 'submitted' THEN
        IF v_sess.submit_request_id = p_request_id THEN
            RETURN jsonb_build_object(
                'status', 'already_committed',
                'essay_id', v_sess.essay_id
            );
        END IF;
        RETURN jsonb_build_object('status', 'session_already_submitted');
    END IF;

    IF v_sess.status = 'abandoned' THEN
        RETURN jsonb_build_object('status', 'session_already_submitted');
    END IF;

    IF v_sess.status = 'submitting' THEN
        IF v_sess.submit_lease_expires_at IS NOT NULL
           AND v_sess.submit_lease_expires_at > v_now THEN
            IF v_sess.submit_request_id = p_request_id THEN
                RETURN jsonb_build_object(
                    'status', 'submission_in_progress',
                    'same_request', true,
                    'session_id', p_session_id
                );
            END IF;
            RETURN jsonb_build_object(
                'status', 'session_submitting_conflict',
                'same_request', false
            );
        END IF;

        -- Expired uncommitted lease from an earlier worker: reclaim its held
        -- quota event (without resetting submit_lease_generation) so stale
        -- writes with the old generation are permanently fenced out.
        IF v_sess.submit_request_id IS NOT NULL THEN
            SELECT *
              INTO v_old_evt
              FROM public.writing_self_practice_quota_events e
             WHERE e.request_id = v_sess.submit_request_id
               FOR UPDATE;
            IF FOUND AND v_old_evt.state = 'reserved' THEN
                v_reclaimed_essay_id := v_old_evt.provisional_essay_id;
                IF v_reclaimed_essay_id IS NOT NULL THEN
                    UPDATE public.writing_essays
                       SET deleted_at = COALESCE(deleted_at, v_now)
                     WHERE id = v_reclaimed_essay_id
                       AND is_self_practice = true
                       AND self_practice_committed = false;
                END IF;
                UPDATE public.writing_self_practice_quota_events
                   SET state = 'refunded',
                       refunded_at = v_now,
                       provisional_essay_id = NULL
                 WHERE request_id = v_old_evt.request_id
                   AND state = 'reserved';
                UPDATE public.writing_self_practice_daily_quota
                   SET used_count = GREATEST(used_count - 1, 0),
                       updated_at = v_now
                 WHERE user_id = v_old_evt.user_id
                   AND quota_date = v_old_evt.quota_date;
            END IF;
        END IF;

        IF v_sess.provisional_essay_id IS NOT NULL THEN
            UPDATE public.writing_essays
               SET deleted_at = COALESCE(deleted_at, v_now)
             WHERE id = v_sess.provisional_essay_id
               AND is_self_practice = true
               AND self_practice_committed = false;
            IF v_reclaimed_essay_id IS NULL THEN
                v_reclaimed_essay_id := v_sess.provisional_essay_id;
            END IF;
        END IF;

        UPDATE public.writing_self_practice_sessions
           SET status = 'in_progress',
               submit_lease_expires_at = NULL,
               provisional_essay_id = NULL
         WHERE id = p_session_id;
    END IF;

    v_date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;

    INSERT INTO public.writing_self_practice_daily_quota (user_id, quota_date, used_count)
    VALUES (p_user_id, v_date, 0)
    ON CONFLICT DO NOTHING;

    SELECT q.used_count
      INTO v_used
      FROM public.writing_self_practice_daily_quota q
     WHERE q.user_id = p_user_id AND q.quota_date = v_date
       FOR UPDATE;

    SELECT *
      INTO v_evt
      FROM public.writing_self_practice_quota_events e
     WHERE e.request_id = p_request_id
       FOR UPDATE;

    v_evt_exists := FOUND;

    IF v_evt_exists THEN
        IF v_evt.user_id IS DISTINCT FROM p_user_id
           OR v_evt.session_id IS DISTINCT FROM p_session_id THEN
            RETURN jsonb_build_object('status', 'request_key_conflict');
        END IF;
        IF v_evt.state = 'committed' THEN
            RETURN jsonb_build_object(
                'status', 'replay',
                'essay_id', v_evt.essay_id,
                'quota_date', v_evt.quota_date
            );
        END IF;
    END IF;

    IF v_used >= v_limit THEN
        RETURN jsonb_build_object(
            'status', 'limit_reached',
            'used_count', v_used,
            'quota_date', v_date
        );
    END IF;

    v_gen := v_sess.submit_lease_generation + 1;

    UPDATE public.writing_self_practice_daily_quota
       SET used_count = v_used + 1,
           updated_at = v_now
     WHERE user_id = p_user_id AND quota_date = v_date;

    UPDATE public.writing_self_practice_sessions
       SET status = 'submitting',
           submit_request_id = p_request_id,
           submit_lease_generation = v_gen,
           submit_lease_expires_at = v_now + pg_catalog.make_interval(secs => v_ttl),
           provisional_essay_id = NULL
     WHERE id = p_session_id;

    IF v_evt_exists THEN
        UPDATE public.writing_self_practice_quota_events
           SET quota_date = v_date,
               lease_generation = v_gen,
               state = 'reserved',
               refunded_at = NULL,
               essay_id = NULL,
               provisional_essay_id = NULL
         WHERE request_id = p_request_id;
    ELSE
        INSERT INTO public.writing_self_practice_quota_events (
            request_id, user_id, session_id, quota_date, lease_generation, state
        ) VALUES (
            p_request_id, p_user_id, p_session_id, v_date, v_gen, 'reserved'
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'reserved',
        'lease_owner', true,
        'lease_generation', v_gen,
        'used_count', v_used + 1,
        'quota_date', v_date,
        'reacquired', v_evt_exists,
        'reclaimed_essay_id', v_reclaimed_essay_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_stage_essay(
    p_request_id       uuid,
    p_lease_generation bigint,
    p_essay_id         uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_evt   public.writing_self_practice_quota_events%ROWTYPE;
    v_sess  public.writing_self_practice_sessions%ROWTYPE;
    v_essay public.writing_essays%ROWTYPE;
    v_now   timestamptz;
BEGIN
    SELECT *
      INTO v_evt
      FROM public.writing_self_practice_quota_events e
     WHERE e.request_id = p_request_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(v_evt.user_id::text, 20261204)
    );

    SELECT *
      INTO v_evt
      FROM public.writing_self_practice_quota_events e
     WHERE e.request_id = p_request_id
       FOR UPDATE;

    IF v_evt.session_id IS NOT NULL THEN
        SELECT *
          INTO v_sess
          FROM public.writing_self_practice_sessions s
         WHERE s.id = v_evt.session_id
           FOR UPDATE;
    END IF;

    SELECT *
      INTO v_essay
      FROM public.writing_essays w
     WHERE w.id = p_essay_id
       FOR UPDATE;

    v_now := pg_catalog.clock_timestamp();

    IF v_evt.request_id IS NULL
       OR v_evt.state IS DISTINCT FROM 'reserved'
       OR v_evt.lease_generation IS DISTINCT FROM p_lease_generation
       OR v_sess.id IS NULL
       OR v_sess.status IS DISTINCT FROM 'submitting'
       OR v_sess.submit_request_id IS DISTINCT FROM p_request_id
       OR v_sess.submit_lease_generation IS DISTINCT FROM p_lease_generation
       OR v_sess.submit_lease_expires_at IS NULL
       OR v_sess.submit_lease_expires_at <= v_now
       OR v_essay.id IS NULL
       OR v_essay.deleted_at IS NOT NULL
       OR v_essay.is_self_practice IS DISTINCT FROM true
       OR v_essay.self_practice_committed IS TRUE
       OR v_essay.student_id IS DISTINCT FROM v_sess.student_id
       OR v_essay.self_practice_prompt_id IS DISTINCT FROM v_sess.prompt_id THEN
        RETURN jsonb_build_object('status', 'stale_lease');
    END IF;

    UPDATE public.writing_self_practice_quota_events
       SET provisional_essay_id = p_essay_id
     WHERE request_id = p_request_id;

    RETURN jsonb_build_object('status', 'staged');
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_commit(
    p_session_id       uuid,
    p_request_id       uuid,
    p_lease_generation bigint,
    p_essay_id         uuid,
    p_text_sha256      text,
    p_max_attempts     integer DEFAULT 3
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sess   public.writing_self_practice_sessions%ROWTYPE;
    v_evt    public.writing_self_practice_quota_events%ROWTYPE;
    v_essay  public.writing_essays%ROWTYPE;
    v_now    timestamptz;
    v_job_id uuid;
BEGIN
    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(v_sess.user_id::text, 20261204)
    );

    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id
       FOR UPDATE;

    SELECT *
      INTO v_evt
      FROM public.writing_self_practice_quota_events e
     WHERE e.request_id = p_request_id
       FOR UPDATE;

    SELECT *
      INTO v_essay
      FROM public.writing_essays w
     WHERE w.id = p_essay_id
       FOR UPDATE;

    v_now := pg_catalog.clock_timestamp();

    IF v_sess.status IS DISTINCT FROM 'submitting'
       OR v_sess.submit_request_id IS DISTINCT FROM p_request_id
       OR v_sess.submit_lease_generation IS DISTINCT FROM p_lease_generation
       OR v_sess.submit_lease_expires_at IS NULL
       OR v_sess.submit_lease_expires_at <= v_now
       OR v_evt.request_id IS NULL
       OR v_evt.state IS DISTINCT FROM 'reserved'
       OR v_evt.lease_generation IS DISTINCT FROM p_lease_generation
       OR v_evt.provisional_essay_id IS DISTINCT FROM p_essay_id
       OR v_essay.id IS NULL
       OR v_essay.is_self_practice IS DISTINCT FROM true
       OR v_essay.self_practice_committed IS TRUE
       OR v_essay.deleted_at IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'stale_lease');
    END IF;

    UPDATE public.writing_essays
       SET self_practice_committed = true
     WHERE id = p_essay_id;

    UPDATE public.writing_self_practice_sessions
       SET status = 'submitted',
           submitted_at = v_now,
           essay_id = p_essay_id,
           submit_text_sha256 = p_text_sha256,
           submit_lease_expires_at = NULL
     WHERE id = p_session_id;

    UPDATE public.writing_self_practice_quota_events
       SET state = 'committed',
           essay_id = p_essay_id,
           provisional_essay_id = NULL
     WHERE request_id = p_request_id;

    INSERT INTO public.writing_jobs (essay_id, job_type, status, max_attempts)
    VALUES (
        p_essay_id,
        'analyze',
        'queued',
        GREATEST(COALESCE(p_max_attempts, 3), 1)
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_job_id;

    IF v_job_id IS NULL THEN
        SELECT j.id
          INTO v_job_id
          FROM public.writing_jobs j
         WHERE j.essay_id = p_essay_id
           AND j.job_type = 'analyze'
           AND j.status IN ('queued', 'running')
         LIMIT 1;
    END IF;

    RETURN jsonb_build_object(
        'status', 'committed',
        'essay_id', p_essay_id,
        'job_id', v_job_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_release(
    p_request_id       uuid,
    p_lease_generation bigint DEFAULT NULL,
    p_essay_id         uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_evt  public.writing_self_practice_quota_events%ROWTYPE;
    v_sess public.writing_self_practice_sessions%ROWTYPE;
    v_now  timestamptz;
BEGIN
    IF p_request_id IS NOT NULL THEN
        SELECT * INTO v_evt
          FROM public.writing_self_practice_quota_events e
         WHERE e.request_id = p_request_id;
    ELSIF p_essay_id IS NOT NULL THEN
        SELECT * INTO v_evt
          FROM public.writing_self_practice_quota_events e
         WHERE e.essay_id = p_essay_id
         ORDER BY e.created_at DESC
         LIMIT 1;
    END IF;

    IF v_evt.request_id IS NULL THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(v_evt.user_id::text, 20261204)
    );

    SELECT *
      INTO v_evt
      FROM public.writing_self_practice_quota_events e
     WHERE e.request_id = v_evt.request_id
       FOR UPDATE;

    IF v_evt.state = 'refunded' THEN
        RETURN jsonb_build_object('status', 'already_refunded');
    END IF;

    v_now := pg_catalog.clock_timestamp();

    -- Path A: pre-commit SAGA rollback — strictly fenced by p_lease_generation.
    IF p_lease_generation IS NOT NULL THEN
        SELECT *
          INTO v_sess
          FROM public.writing_self_practice_sessions s
         WHERE s.id = v_evt.session_id
           FOR UPDATE;

        IF v_evt.state IS DISTINCT FROM 'reserved'
           OR v_evt.lease_generation IS DISTINCT FROM p_lease_generation
           OR v_sess.submit_lease_generation IS DISTINCT FROM p_lease_generation THEN
            RETURN jsonb_build_object('status', 'stale_lease');
        END IF;

        IF v_sess.status = 'submitting' THEN
            UPDATE public.writing_self_practice_sessions
               SET status = 'in_progress',
                   submit_request_id = NULL,
                   submit_lease_expires_at = NULL
             WHERE id = v_sess.id;
        END IF;

    -- Path B: post-commit terminal AI failure — refund quota without reopening session.
    ELSIF p_essay_id IS NOT NULL THEN
        IF v_evt.state IS DISTINCT FROM 'committed'
           OR v_evt.essay_id IS DISTINCT FROM p_essay_id THEN
            RETURN jsonb_build_object('status', 'stale_lease');
        END IF;
    ELSE
        RETURN jsonb_build_object('status', 'stale_lease');
    END IF;

    UPDATE public.writing_self_practice_quota_events
       SET state = 'refunded',
           refunded_at = v_now
     WHERE request_id = v_evt.request_id;

    UPDATE public.writing_self_practice_daily_quota
       SET used_count = GREATEST(used_count - 1, 0),
           updated_at = v_now
     WHERE user_id = v_evt.user_id
       AND quota_date = v_evt.quota_date;

    RETURN jsonb_build_object(
        'status', 'refunded',
        'quota_date', v_evt.quota_date
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_claim_flagged(
    p_user_id       uuid,
    p_session_id    uuid,
    p_request_id    uuid,
    p_lease_seconds integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sess               public.writing_self_practice_sessions%ROWTYPE;
    v_old_evt            public.writing_self_practice_quota_events%ROWTYPE;
    v_now                timestamptz;
    v_ttl                integer := GREATEST(LEAST(COALESCE(p_lease_seconds, 30), 600), 5);
    v_gen                bigint;
    v_reclaimed_essay_id uuid;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(p_user_id::text, 20261204)
    );

    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id
       FOR UPDATE;
    IF NOT FOUND OR v_sess.user_id IS DISTINCT FROM p_user_id THEN
        RETURN jsonb_build_object('status', 'not_owner');
    END IF;

    v_now := pg_catalog.clock_timestamp();

    IF v_sess.status = 'submitted' THEN
        IF v_sess.submit_request_id = p_request_id THEN
            RETURN jsonb_build_object(
                'status', 'already_committed',
                'essay_id', v_sess.essay_id
            );
        END IF;
        RETURN jsonb_build_object('status', 'session_already_submitted');
    END IF;

    IF v_sess.status = 'abandoned' THEN
        RETURN jsonb_build_object('status', 'session_already_submitted');
    END IF;

    IF v_sess.status = 'submitting' THEN
        IF v_sess.submit_lease_expires_at IS NOT NULL
           AND v_sess.submit_lease_expires_at > v_now THEN
            IF v_sess.submit_request_id = p_request_id THEN
                RETURN jsonb_build_object(
                    'status', 'submission_in_progress',
                    'same_request', true,
                    'session_id', p_session_id
                );
            END IF;
            RETURN jsonb_build_object(
                'status', 'session_submitting_conflict',
                'same_request', false
            );
        END IF;

        IF v_sess.submit_request_id IS NOT NULL THEN
            SELECT *
              INTO v_old_evt
              FROM public.writing_self_practice_quota_events e
             WHERE e.request_id = v_sess.submit_request_id
               FOR UPDATE;
            IF FOUND AND v_old_evt.state = 'reserved' THEN
                v_reclaimed_essay_id := v_old_evt.provisional_essay_id;
                IF v_reclaimed_essay_id IS NOT NULL THEN
                    UPDATE public.writing_essays
                       SET deleted_at = COALESCE(deleted_at, v_now)
                     WHERE id = v_reclaimed_essay_id
                       AND is_self_practice = true
                       AND self_practice_committed = false;
                END IF;
                UPDATE public.writing_self_practice_quota_events
                   SET state = 'refunded',
                       refunded_at = v_now,
                       provisional_essay_id = NULL
                 WHERE request_id = v_old_evt.request_id
                   AND state = 'reserved';
                UPDATE public.writing_self_practice_daily_quota
                   SET used_count = GREATEST(used_count - 1, 0),
                       updated_at = v_now
                 WHERE user_id = v_old_evt.user_id
                   AND quota_date = v_old_evt.quota_date;
            END IF;
        END IF;

        IF v_sess.provisional_essay_id IS NOT NULL THEN
            UPDATE public.writing_essays
               SET deleted_at = COALESCE(deleted_at, v_now)
             WHERE id = v_sess.provisional_essay_id
               AND is_self_practice = true
               AND self_practice_committed = false;
            IF v_reclaimed_essay_id IS NULL THEN
                v_reclaimed_essay_id := v_sess.provisional_essay_id;
            END IF;
        END IF;
    END IF;

    v_gen := v_sess.submit_lease_generation + 1;

    UPDATE public.writing_self_practice_sessions
       SET status = 'submitting',
           submit_request_id = p_request_id,
           submit_lease_generation = v_gen,
           submit_lease_expires_at = v_now + pg_catalog.make_interval(secs => v_ttl),
           provisional_essay_id = NULL
     WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'status', 'claimed',
        'lease_owner', true,
        'lease_generation', v_gen,
        'reclaimed_essay_id', v_reclaimed_essay_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_stage_flagged(
    p_session_id       uuid,
    p_request_id       uuid,
    p_lease_generation bigint,
    p_essay_id         uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sess  public.writing_self_practice_sessions%ROWTYPE;
    v_essay public.writing_essays%ROWTYPE;
    v_now   timestamptz;
BEGIN
    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(v_sess.user_id::text, 20261204)
    );

    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id
       FOR UPDATE;

    SELECT *
      INTO v_essay
      FROM public.writing_essays w
     WHERE w.id = p_essay_id
       FOR UPDATE;

    v_now := pg_catalog.clock_timestamp();

    IF v_sess.status IS DISTINCT FROM 'submitting'
       OR v_sess.submit_request_id IS DISTINCT FROM p_request_id
       OR v_sess.submit_lease_generation IS DISTINCT FROM p_lease_generation
       OR v_sess.submit_lease_expires_at IS NULL
       OR v_sess.submit_lease_expires_at <= v_now
       OR v_essay.id IS NULL
       OR v_essay.deleted_at IS NOT NULL
       OR v_essay.is_self_practice IS DISTINCT FROM true
       OR v_essay.self_practice_committed IS TRUE
       OR v_essay.student_id IS DISTINCT FROM v_sess.student_id
       OR v_essay.self_practice_prompt_id IS DISTINCT FROM v_sess.prompt_id THEN
        RETURN jsonb_build_object('status', 'stale_lease');
    END IF;

    UPDATE public.writing_self_practice_sessions
       SET provisional_essay_id = p_essay_id
     WHERE id = p_session_id;

    RETURN jsonb_build_object('status', 'staged');
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_commit_flagged(
    p_session_id       uuid,
    p_request_id       uuid,
    p_lease_generation bigint,
    p_essay_id         uuid,
    p_text_sha256      text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_sess  public.writing_self_practice_sessions%ROWTYPE;
    v_essay public.writing_essays%ROWTYPE;
    v_now   timestamptz;
BEGIN
    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(v_sess.user_id::text, 20261204)
    );

    SELECT *
      INTO v_sess
      FROM public.writing_self_practice_sessions s
     WHERE s.id = p_session_id
       FOR UPDATE;

    SELECT *
      INTO v_essay
      FROM public.writing_essays w
     WHERE w.id = p_essay_id
       FOR UPDATE;

    v_now := pg_catalog.clock_timestamp();

    IF v_sess.status IS DISTINCT FROM 'submitting'
       OR v_sess.submit_request_id IS DISTINCT FROM p_request_id
       OR v_sess.submit_lease_generation IS DISTINCT FROM p_lease_generation
       OR v_sess.submit_lease_expires_at IS NULL
       OR v_sess.submit_lease_expires_at <= v_now
       OR v_sess.provisional_essay_id IS DISTINCT FROM p_essay_id
       OR v_essay.id IS NULL
       OR v_essay.is_self_practice IS DISTINCT FROM true
       OR v_essay.self_practice_committed IS TRUE
       OR v_essay.deleted_at IS NOT NULL THEN
        RETURN jsonb_build_object(
            'status', 'stale_lease',
            'session_status', v_sess.status,
            'winning_essay_id', v_sess.essay_id,
            'same_request', (v_sess.submit_request_id = p_request_id)
        );
    END IF;

    UPDATE public.writing_essays
       SET self_practice_committed = true
     WHERE id = p_essay_id
       AND is_self_practice = true;

    UPDATE public.writing_self_practice_sessions
       SET status = 'submitted',
           submitted_at = v_now,
           essay_id = p_essay_id,
           provisional_essay_id = NULL,
           submit_text_sha256 = p_text_sha256,
           submit_lease_expires_at = NULL
     WHERE id = p_session_id;

    RETURN jsonb_build_object(
        'status', 'committed',
        'essay_id', p_essay_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_reap_orphan(
    p_essay_id uuid,
    p_cutoff   timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_essay        public.writing_essays%ROWTYPE;
    v_user_id      uuid;
    v_sess         public.writing_self_practice_sessions%ROWTYPE;
    v_evt          public.writing_self_practice_quota_events%ROWTYPE;
    v_now          timestamptz;
    v_same_attempt boolean := false;
BEGIN
    SELECT e.*
      INTO v_essay
      FROM public.writing_essays e
     WHERE e.id = p_essay_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    SELECT s.user_id
      INTO v_user_id
      FROM public.students s
     WHERE s.id = v_essay.student_id;

    IF v_user_id IS NOT NULL THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended(v_user_id::text, 20261204)
        );
    END IF;

    SELECT e.*
      INTO v_essay
      FROM public.writing_essays e
     WHERE e.id = p_essay_id
       FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    END IF;

    IF v_essay.is_self_practice IS DISTINCT FROM true
       OR v_essay.self_practice_committed IS TRUE THEN
        RETURN jsonb_build_object('status', 'already_committed');
    END IF;

    IF p_cutoff IS NOT NULL AND v_essay.created_at >= p_cutoff THEN
        RETURN jsonb_build_object('status', 'not_expired');
    END IF;

    v_now := pg_catalog.clock_timestamp();

    SELECT q.*
      INTO v_evt
      FROM public.writing_self_practice_quota_events q
     WHERE q.provisional_essay_id = p_essay_id
     ORDER BY q.created_at DESC
     LIMIT 1
       FOR UPDATE;

    IF v_evt.session_id IS NOT NULL THEN
        SELECT sp.*
          INTO v_sess
          FROM public.writing_self_practice_sessions sp
         WHERE sp.id = v_evt.session_id
           FOR UPDATE;
    ELSE
        SELECT sp.*
          INTO v_sess
          FROM public.writing_self_practice_sessions sp
         WHERE sp.provisional_essay_id = p_essay_id
         ORDER BY sp.updated_at DESC
         LIMIT 1
           FOR UPDATE;
    END IF;

    v_same_attempt := (
        v_sess.id IS NOT NULL
        AND (
            v_sess.provisional_essay_id = p_essay_id
            OR (v_evt.request_id IS NOT NULL AND v_sess.submit_request_id = v_evt.request_id)
        )
    );

    IF v_same_attempt
       AND v_sess.status = 'submitting'
       AND v_sess.submit_lease_expires_at IS NOT NULL
       AND v_sess.submit_lease_expires_at > v_now THEN
        RETURN jsonb_build_object('status', 'lease_active');
    END IF;

    IF v_evt.request_id IS NULL
       AND v_same_attempt
       AND v_sess.submit_request_id IS NOT NULL
       AND v_sess.status = 'submitting' THEN
        SELECT q.*
          INTO v_evt
          FROM public.writing_self_practice_quota_events q
         WHERE q.request_id = v_sess.submit_request_id
           FOR UPDATE;
    END IF;

    IF v_evt.request_id IS NOT NULL AND v_evt.state = 'reserved' THEN
        UPDATE public.writing_self_practice_quota_events
           SET state = 'refunded',
               refunded_at = v_now,
               provisional_essay_id = NULL
         WHERE request_id = v_evt.request_id
           AND state = 'reserved';
        UPDATE public.writing_self_practice_daily_quota
           SET used_count = GREATEST(used_count - 1, 0),
               updated_at = v_now
         WHERE user_id = v_evt.user_id
           AND quota_date = v_evt.quota_date;
    ELSIF v_evt.request_id IS NOT NULL AND v_evt.provisional_essay_id = p_essay_id THEN
        UPDATE public.writing_self_practice_quota_events
           SET provisional_essay_id = NULL
         WHERE request_id = v_evt.request_id;
    END IF;

    IF v_same_attempt THEN
        UPDATE public.writing_self_practice_sessions
           SET status = CASE WHEN status = 'submitting' THEN 'in_progress' ELSE status END,
               submit_request_id = CASE WHEN status = 'submitting' THEN NULL ELSE submit_request_id END,
               submit_lease_expires_at = CASE WHEN status = 'submitting' THEN NULL ELSE submit_lease_expires_at END,
               provisional_essay_id = NULL
         WHERE id = v_sess.id;
    END IF;

    UPDATE public.writing_essays
       SET deleted_at = COALESCE(deleted_at, v_now)
     WHERE id = p_essay_id
       AND is_self_practice = true
       AND self_practice_committed = false;

    RETURN jsonb_build_object('status', 'reaped', 'essay_id', p_essay_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_writing_self_practice_reap_expired_reservations(
    p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_lim       integer := GREATEST(LEAST(COALESCE(p_limit, 50), 200), 1);
    v_cand      record;
    v_evt       public.writing_self_practice_quota_events%ROWTYPE;
    v_sess      public.writing_self_practice_sessions%ROWTYPE;
    v_now       timestamptz;
    v_refunded  integer := 0;
    v_essay_ids uuid[] := ARRAY[]::uuid[];
BEGIN
    v_now := pg_catalog.clock_timestamp();

    FOR v_cand IN
        SELECT q.request_id, q.user_id
          FROM public.writing_self_practice_quota_events q
          LEFT JOIN public.writing_self_practice_sessions s
                 ON s.id = q.session_id
         WHERE q.state = 'reserved'
           AND (
               s.id IS NULL
               OR s.status IS DISTINCT FROM 'submitting'
               OR s.submit_request_id IS DISTINCT FROM q.request_id
               OR s.submit_lease_expires_at IS NULL
               OR s.submit_lease_expires_at <= v_now
           )
         ORDER BY q.user_id ASC, q.created_at ASC, q.request_id ASC
         LIMIT v_lim
    LOOP
        PERFORM pg_catalog.pg_advisory_xact_lock(
            pg_catalog.hashtextextended(v_cand.user_id::text, 20261204)
        );

        SELECT q.*
          INTO v_evt
          FROM public.writing_self_practice_quota_events q
         WHERE q.request_id = v_cand.request_id
           FOR UPDATE;
        IF NOT FOUND OR v_evt.state IS DISTINCT FROM 'reserved' THEN
            CONTINUE;
        END IF;

        IF v_evt.session_id IS NOT NULL THEN
            SELECT s.*
              INTO v_sess
              FROM public.writing_self_practice_sessions s
             WHERE s.id = v_evt.session_id
               FOR UPDATE;
        END IF;

        v_now := pg_catalog.clock_timestamp();

        IF v_evt.session_id IS NOT NULL
           AND v_sess.id IS NOT NULL
           AND v_sess.status = 'submitting'
           AND v_sess.submit_request_id = v_evt.request_id
           AND v_sess.submit_lease_expires_at IS NOT NULL
           AND v_sess.submit_lease_expires_at > v_now THEN
            CONTINUE;
        END IF;

        IF v_evt.provisional_essay_id IS NOT NULL THEN
            UPDATE public.writing_essays
               SET deleted_at = COALESCE(deleted_at, v_now)
             WHERE id = v_evt.provisional_essay_id
               AND is_self_practice = true
               AND self_practice_committed = false;
            IF FOUND THEN
                v_essay_ids := pg_catalog.array_append(v_essay_ids, v_evt.provisional_essay_id);
            END IF;
        END IF;

        UPDATE public.writing_self_practice_quota_events
           SET state = 'refunded',
               refunded_at = v_now,
               provisional_essay_id = NULL
         WHERE request_id = v_evt.request_id
           AND state = 'reserved';

        UPDATE public.writing_self_practice_daily_quota
           SET used_count = GREATEST(used_count - 1, 0),
               updated_at = v_now
         WHERE user_id = v_evt.user_id
           AND quota_date = v_evt.quota_date;

        IF v_evt.session_id IS NOT NULL
           AND v_sess.id IS NOT NULL
           AND v_sess.status = 'submitting'
           AND v_sess.submit_request_id = v_evt.request_id THEN
            UPDATE public.writing_self_practice_sessions
               SET status = 'in_progress',
                   submit_request_id = NULL,
                   submit_lease_expires_at = NULL,
                   provisional_essay_id = NULL
             WHERE id = v_sess.id;
        END IF;

        v_refunded := v_refunded + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'refunded_count', v_refunded,
        'essay_ids', COALESCE(pg_catalog.to_jsonb(v_essay_ids), '[]'::jsonb)
    );
END;
$$;

-- ── 5. Admin writing queue snapshot: keep 7-arg signature + add v2 filter ───
CREATE OR REPLACE FUNCTION public.fn_admin_writing_queue_page(
    p_status     text DEFAULT NULL,
    p_cohort_id  uuid DEFAULT NULL,
    p_mock       boolean DEFAULT NULL,
    p_query      text DEFAULT NULL,
    p_overdue    boolean DEFAULT false,
    p_limit      integer DEFAULT 25,
    p_offset     integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
    RETURN public.fn_admin_writing_queue_page_v2(
        p_status => p_status,
        p_cohort_id => p_cohort_id,
        p_mock => p_mock,
        p_query => p_query,
        p_overdue => p_overdue,
        p_self_practice => NULL,
        p_limit => p_limit,
        p_offset => p_offset
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_admin_writing_queue_page_v2(
    p_status        text DEFAULT NULL,
    p_cohort_id     uuid DEFAULT NULL,
    p_mock          boolean DEFAULT NULL,
    p_query         text DEFAULT NULL,
    p_overdue       boolean DEFAULT false,
    p_self_practice boolean DEFAULT NULL,
    p_limit         integer DEFAULT 25,
    p_offset        integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_limit  integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
    v_query  text := NULLIF(pg_catalog.btrim(COALESCE(p_query, '')), '');
BEGIN
    IF p_status IS NOT NULL AND p_status NOT IN (
        'pending', 'grading', 'graded', 'reviewed', 'delivered', 'failed'
    ) THEN
        RAISE EXCEPTION 'invalid_writing_queue_status'
            USING ERRCODE = '22023';
    END IF;

    RETURN (
        WITH filtered AS MATERIALIZED (
            SELECT essay.id, essay.created_at
              FROM public.writing_essays AS essay
              JOIN public.students AS student ON student.id = essay.student_id
             WHERE essay.deleted_at IS NULL
               AND (NOT essay.is_self_practice OR essay.self_practice_committed)
               AND (p_status IS NULL OR essay.status = p_status)
               AND (
                    p_mock IS NULL
                    OR (p_mock AND essay.sitting_id IS NOT NULL)
                    OR (NOT p_mock AND essay.sitting_id IS NULL)
               )
               AND (
                    p_self_practice IS NULL
                    OR essay.is_self_practice = p_self_practice
               )
               AND (
                    v_query IS NULL
                    OR pg_catalog.strpos(
                        pg_catalog.lower(student.full_name),
                        pg_catalog.lower(v_query)
                    ) > 0
                    OR pg_catalog.strpos(
                        pg_catalog.lower(student.student_code),
                        pg_catalog.lower(v_query)
                    ) > 0
                    OR pg_catalog.lower(student.id::text) = pg_catalog.lower(v_query)
               )
               AND (
                    p_cohort_id IS NULL
                    OR (
                        NOT essay.is_self_practice
                        AND EXISTS (
                            SELECT 1
                              FROM public.student_cohort_memberships AS membership
                             WHERE membership.student_id = essay.student_id
                               AND membership.cohort_id = p_cohort_id
                               AND membership.is_active
                        )
                    )
               )
               AND (
                    NOT COALESCE(p_overdue, false)
                    OR (
                        essay.status <> 'delivered'
                        AND EXISTS (
                            SELECT 1
                              FROM public.writing_assignments AS assignment
                             WHERE assignment.essay_id = essay.id
                               AND assignment.deadline < pg_catalog.now()
                        )
                    )
               )
        ), page AS (
            SELECT filtered.id, filtered.created_at
              FROM filtered
             ORDER BY filtered.created_at DESC, filtered.id DESC
             LIMIT v_limit OFFSET v_offset
        ), page_rows AS (
            SELECT essay.id, essay.student_id, essay.task_type, essay.status,
                   essay.analysis_level, essay.selected_model, essay.word_count,
                   essay.created_at, essay.delivered_at, essay.error_message,
                   essay.sitting_id, essay.grading_skipped_at,
                   essay.is_self_practice,
                   student.full_name AS student_full_name,
                   student.student_code,
                   (SELECT pg_catalog.min(assignment.deadline)
                      FROM public.writing_assignments AS assignment
                     WHERE assignment.essay_id = essay.id) AS deadline
              FROM page
              JOIN public.writing_essays AS essay ON essay.id = page.id
              JOIN public.students AS student ON student.id = essay.student_id
        )
        SELECT pg_catalog.jsonb_build_object(
            'essay_ids', COALESCE(
                (SELECT pg_catalog.jsonb_agg(page.id ORDER BY page.created_at DESC, page.id DESC)
                   FROM page),
                '[]'::jsonb
            ),
            'essay_rows', COALESCE(
                (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(page_rows)
                    ORDER BY page_rows.created_at DESC, page_rows.id DESC)
                   FROM page_rows),
                '[]'::jsonb
            ),
            'total', (SELECT pg_catalog.count(*) FROM filtered)
        )
    );
END;
$$;

-- ── 6. Privileges (service_role only, zero direct client access) ────────────
ALTER TABLE public.writing_self_practice_sessions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writing_self_practice_daily_quota ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writing_self_practice_quota_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.writing_self_practice_sessions,
                    public.writing_self_practice_daily_quota,
                    public.writing_self_practice_quota_events
    FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.writing_self_practice_sessions,
                                              public.writing_self_practice_daily_quota,
                                              public.writing_self_practice_quota_events
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_reserve(uuid, uuid, uuid, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_reserve(uuid, uuid, uuid, integer, integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_commit(uuid, uuid, bigint, uuid, text, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_commit(uuid, uuid, bigint, uuid, text, integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_release(uuid, bigint, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_release(uuid, bigint, uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_stage_essay(uuid, bigint, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_stage_essay(uuid, bigint, uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_claim_flagged(uuid, uuid, uuid, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_claim_flagged(uuid, uuid, uuid, integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_stage_flagged(uuid, uuid, bigint, uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_stage_flagged(uuid, uuid, bigint, uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_commit_flagged(uuid, uuid, bigint, uuid, text)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_commit_flagged(uuid, uuid, bigint, uuid, text)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_reap_orphan(uuid, timestamptz)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_reap_orphan(uuid, timestamptz)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_writing_self_practice_reap_expired_reservations(integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_writing_self_practice_reap_expired_reservations(integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_admin_writing_queue_page(text, uuid, boolean, text, boolean, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_admin_writing_queue_page(text, uuid, boolean, text, boolean, integer, integer)
    TO service_role;

REVOKE ALL ON FUNCTION public.fn_admin_writing_queue_page_v2(text, uuid, boolean, text, boolean, boolean, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_admin_writing_queue_page_v2(text, uuid, boolean, text, boolean, boolean, integer, integer)
    TO service_role;

COMMIT;
