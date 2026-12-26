-- Fixture migration derived from 175_class_model.sql (adds cohort_id and archived_at; students never had is_active).
ALTER TABLE public.students
    ADD COLUMN IF NOT EXISTS cohort_id UUID,
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
