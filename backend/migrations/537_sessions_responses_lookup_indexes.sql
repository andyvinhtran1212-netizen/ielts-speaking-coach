-- Migration: 537_sessions_responses_lookup_indexes.sql
-- NO outer BEGIN: CREATE INDEX CONCURRENTLY cannot run in a transaction block.
-- No data change. Reads and writes keep working while the indexes build.
SET lock_timeout = '60s';       -- a build waits for older transactions; it does not block writers
SET statement_timeout = 0;

-- 1. A build that failed earlier leaves an INVALID index that IF NOT EXISTS would accept.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_index
                WHERE NOT indisvalid
                  AND indexrelid IN (to_regclass('public.idx_sessions_user_started'),
                                     to_regclass('public.idx_responses_session'))) THEN
        RAISE EXCEPTION 'migration_537_invalid_index'
            USING HINT = 'DROP INDEX CONCURRENTLY the INVALID one, then re-run 537.';
    END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_user_started
    ON public.sessions (user_id, started_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_responses_session
    ON public.responses (session_id);

-- 2. Valid, full (not partial) and exactly these columns: IF NOT EXISTS matches by name only.
DO $$
BEGIN
    IF (SELECT count(*) FROM pg_index i
         WHERE i.indisvalid AND i.indpred IS NULL
           AND ((i.indexrelid = to_regclass('public.idx_sessions_user_started')
                 AND pg_get_indexdef(i.indexrelid) LIKE '% ON public.sessions USING btree (user_id, started_at DESC)')
             OR (i.indexrelid = to_regclass('public.idx_responses_session')
                 AND pg_get_indexdef(i.indexrelid) LIKE '% ON public.responses USING btree (session_id)'))) <> 2 THEN
        RAISE EXCEPTION 'migration_537_postcondition_failed';
    END IF;
END $$;
RESET statement_timeout;
RESET lock_timeout;
