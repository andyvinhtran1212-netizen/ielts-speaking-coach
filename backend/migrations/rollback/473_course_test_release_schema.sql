-- Local/CI rollback stub for 473_course_test_release_schema.sql.
-- Per spec 0082 plan.md 5.5.2 and rollout.md:
--   - Does NOT drop columns on class_assignments (nullable, inert when unused).
--   - Does NOT restore quiz_attempts_select / quiz_sessions_select /
--     quiz_word_stats_select or re-grant client SELECT (closing direct-read
--     leak is permanent).
-- Never run on staging or production.
BEGIN;
SELECT 1;
COMMIT;
