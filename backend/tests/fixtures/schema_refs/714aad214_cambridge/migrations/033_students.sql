-- Fixture migration derived from 033_writing_coach_tables.sql (D-291 / SCHEMA-REFS-CI-CHECK-1).
CREATE TABLE IF NOT EXISTS students (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    student_code  TEXT UNIQUE NOT NULL,
    full_name     TEXT NOT NULL,
    user_id       UUID,
    created_by    UUID,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
