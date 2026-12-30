-- Rollback for 537_sessions_responses_lookup_indexes.sql
-- NO outer BEGIN: DROP INDEX CONCURRENTLY cannot run in a transaction block.
-- IMPORTANT: sau khi lùi xong, phải gỡ luôn dòng 537 trong `_schema_migrations`,
-- nếu không lần chạy migration tiếp theo sẽ bỏ qua 537.
DROP INDEX CONCURRENTLY IF EXISTS public.idx_responses_session;
DROP INDEX CONCURRENTLY IF EXISTS public.idx_sessions_user_started;
