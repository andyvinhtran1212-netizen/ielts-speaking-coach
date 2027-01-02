-- Rollback for 524_course_test_release_rpcs.sql (test/CI only; never run on staging/prod).
BEGIN;
DROP FUNCTION IF EXISTS public.fn_course_release_mode_set(uuid, uuid, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.fn_course_result_run_schedules(integer);
DROP FUNCTION IF EXISTS public.fn_course_result_schedule(uuid, uuid, timestamptz, text);
DROP FUNCTION IF EXISTS public.fn_course_result_release(uuid, uuid, uuid[], text, text, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.fn_course_result_release_core(uuid, uuid, uuid[], text, text, text, text, timestamptz);
DROP TABLE IF EXISTS public.course_release_job_heartbeat;
COMMIT;
