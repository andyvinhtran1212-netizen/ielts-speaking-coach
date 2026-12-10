-- Rollback of 515_writing_self_practice.sql (WRITINGSELF-0106).
-- Refuses while self-practice rows exist unless explicitly opted in at session level:
--   SET aver.allow_writing_self_practice_rollback = 'on';

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
DECLARE
    v_table text;
    v_has_rows boolean;
BEGIN
    FOREACH v_table IN ARRAY ARRAY[
        'writing_self_practice_quota_events',
        'writing_self_practice_daily_quota',
        'writing_self_practice_sessions',
        'writing_essays'
    ] LOOP
        IF pg_catalog.to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE pg_catalog.format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_table);
        END IF;
    END LOOP;

    -- M6: Never drop self_practice_committed while uncommitted provisional essays exist
    -- (even under populated rollback override), otherwise dropping the column would
    -- expose half-finished provisional rows as ordinary essays.
    IF EXISTS (
        SELECT 1 FROM public.writing_essays
         WHERE NOT self_practice_committed
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000',
            MESSAGE = 'writing_essays has uncommitted self_practice rows; clean up uncommitted rows before rolling back 515';
    END IF;

    IF COALESCE(pg_catalog.current_setting('aver.allow_writing_self_practice_rollback', true), '') <> 'on' THEN
        IF EXISTS (
            SELECT 1 FROM public.writing_essays
             WHERE is_self_practice OR self_practice_prompt_id IS NOT NULL OR NOT self_practice_committed
        ) THEN
            RAISE EXCEPTION USING ERRCODE = '55000',
                MESSAGE = 'writing_essays has self_practice rows; keep 515 or SET aver.allow_writing_self_practice_rollback = ''on''';
        END IF;
        FOREACH v_table IN ARRAY ARRAY[
            'writing_self_practice_quota_events',
            'writing_self_practice_daily_quota',
            'writing_self_practice_sessions'
        ] LOOP
            IF pg_catalog.to_regclass('public.' || v_table) IS NOT NULL THEN
                EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM public.%I)', v_table) INTO v_has_rows;
                IF v_has_rows THEN
                    RAISE EXCEPTION USING ERRCODE = '55000',
                        MESSAGE = v_table || ' has rows; keep 515 or SET aver.allow_writing_self_practice_rollback = ''on''';
                END IF;
            END IF;
        END LOOP;
    END IF;
END;
$guard$;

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
               AND (p_status IS NULL OR essay.status = p_status)
               AND (
                    p_mock IS NULL
                    OR (p_mock AND essay.sitting_id IS NOT NULL)
                    OR (NOT p_mock AND essay.sitting_id IS NULL)
               )
               AND (
                    v_query IS NULL
                    OR pg_catalog.strpos(pg_catalog.lower(student.full_name), pg_catalog.lower(v_query)) > 0
                    OR pg_catalog.strpos(pg_catalog.lower(student.student_code), pg_catalog.lower(v_query)) > 0
                    OR pg_catalog.lower(student.id::text) = pg_catalog.lower(v_query)
               )
               AND (
                    p_cohort_id IS NULL
                    OR EXISTS (
                        SELECT 1
                          FROM public.student_cohort_memberships AS membership
                         WHERE membership.student_id = essay.student_id
                           AND membership.cohort_id = p_cohort_id
                           AND membership.is_active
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

DROP FUNCTION IF EXISTS public.fn_writing_self_practice_reap_expired_reservations(integer);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_reap_orphan(uuid, timestamptz);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_commit_flagged(uuid, uuid, bigint, uuid, text);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_stage_flagged(uuid, uuid, bigint, uuid);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_claim_flagged(uuid, uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_stage_essay(uuid, bigint, uuid);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_release(uuid, bigint, uuid);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_commit(uuid, uuid, bigint, uuid, text, integer);
DROP FUNCTION IF EXISTS public.fn_writing_self_practice_reserve(uuid, uuid, uuid, integer, integer);
DROP FUNCTION IF EXISTS public.fn_admin_writing_queue_page_v2(text, uuid, boolean, text, boolean, boolean, integer, integer);

DROP TABLE IF EXISTS public.writing_self_practice_quota_events;
DROP TABLE IF EXISTS public.writing_self_practice_daily_quota;
DROP TABLE IF EXISTS public.writing_self_practice_sessions;

DROP INDEX IF EXISTS public.uq_writing_jobs_active_analyze;
DROP INDEX IF EXISTS public.idx_writing_essays_self_practice;

ALTER TABLE public.writing_essays
    DROP COLUMN IF EXISTS self_practice_committed,
    DROP COLUMN IF EXISTS self_practice_prompt_id,
    DROP COLUMN IF EXISTS is_self_practice;

COMMIT;
