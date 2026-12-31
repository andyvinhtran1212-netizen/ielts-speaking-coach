-- Local/CI rollback for 522_course_result_releases.sql.
-- Drops triggers and trigger functions only; keeps public.course_result_releases
-- and all recorded rows intact (plan.md 5.5.2).
-- Never run on staging or production.
BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS trg_course_release_lock_on_submit ON public.class_assignment_items;
DROP TRIGGER IF EXISTS trg_course_release_mode_lock ON public.class_assignments;
DROP TRIGGER IF EXISTS trg_course_result_releases_no_truncate ON public.course_result_releases;
DROP TRIGGER IF EXISTS trg_course_result_releases_append_only ON public.course_result_releases;
DROP TRIGGER IF EXISTS trg_course_result_releases_before_insert ON public.course_result_releases;

DROP FUNCTION IF EXISTS public.fn_course_release_lock_on_submit();
DROP FUNCTION IF EXISTS public.fn_course_release_mode_lock();
DROP FUNCTION IF EXISTS public.fn_course_result_releases_append_only();
DROP FUNCTION IF EXISTS public.fn_course_result_releases_before_insert();

COMMIT;
