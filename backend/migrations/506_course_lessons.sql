-- ============================================================================
-- Migration 506 — course_lessons + course_lesson_progress
-- COURSELESSON-0064 T18 (G07-T18, FR-040..FR-048). File only: NOT applied by
-- this change. Apply staging-first under the advisory lock with the owner's
-- approval (forward-policy group course_lessons).
--
-- course_lessons         one lesson of an online course: stage, number, text,
--                        one video reference, optional practice bank, publish
--                        and preview flags. Written by the backend (admin routes).
-- course_lesson_progress one learner's position and completion for one lesson.
--                        Written by the backend (service_role) only.
--
-- Needs: courses (175), users, quiz_banks (118), update_updated_at_column (033).
-- Does NOT need 383/384.
--
-- The file wraps itself in BEGIN/COMMIT: the runner does not (apply_migrations.sh),
-- and without a transaction a failure half way would leave one table behind.
-- Rollback: backend/migrations/rollback/506_course_lessons.sql.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.course_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES public.courses(id) ON DELETE RESTRICT,
  stage_no int NOT NULL CHECK (stage_no > 0),
  stage_title text NOT NULL CHECK (char_length(stage_title) BETWEEN 1 AND 200),
  lesson_no int NOT NULL CHECK (lesson_no > 0),
  lesson_code text NOT NULL CHECK (lesson_code ~ '^[A-Z0-9][A-Z0-9-]{0,15}$'),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  summary text,
  body_md text,
  video_source text CHECK (video_source IN ('youtube', 'private_host')),
  video_ref text,
  video_seconds int CHECK (video_seconds IS NULL OR video_seconds > 0),
  practice_bank_id uuid REFERENCES public.quiz_banks(id) ON DELETE SET NULL,
  is_published boolean NOT NULL DEFAULT false,
  is_preview boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT course_lessons_code_key UNIQUE (course_id, lesson_code),
  CONSTRAINT course_lessons_no_key UNIQUE (course_id, lesson_no),
  CONSTRAINT course_lessons_video_pair CHECK ((video_source IS NULL) = (video_ref IS NULL)),
  -- FR-048: a preview lesson is always a published one.
  CONSTRAINT course_lessons_preview_published CHECK (NOT is_preview OR is_published)
);

DROP TRIGGER IF EXISTS update_course_lessons_updated_at ON public.course_lessons;
CREATE TRIGGER update_course_lessons_updated_at
  BEFORE UPDATE ON public.course_lessons
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE IF NOT EXISTS public.course_lesson_progress (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES public.course_lessons(id) ON DELETE CASCADE,
  video_position_seconds int NOT NULL DEFAULT 0 CHECK (video_position_seconds >= 0),
  -- Ordering of position writes, issued by the server (no device clock): each `opened` write
  -- bumps open_epoch and hands it to that page session; the session's saves carry
  -- (position_epoch, position_seq) and only a larger pair moves the resume point. A late write from
  -- an older page session, or a second tab, never replaces a newer one; rewinds inside a session work.
  open_epoch bigint NOT NULL DEFAULT 0 CHECK (open_epoch >= 0),
  position_epoch bigint NOT NULL DEFAULT 0 CHECK (position_epoch >= 0),
  position_seq bigint NOT NULL DEFAULT 0 CHECK (position_seq >= 0),
  max_position_seconds int NOT NULL DEFAULT 0 CHECK (max_position_seconds >= 0),
  completed_at timestamptz,
  opened_at timestamptz,  -- null until the lesson page rendered and sent opened: true
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lesson_id)
);

CREATE INDEX IF NOT EXISTS idx_course_lesson_progress_user_opened
  ON public.course_lesson_progress (user_id, opened_at DESC) WHERE opened_at IS NOT NULL;
-- Deleting a lesson cascades to its progress rows: find them by lesson, not by scan.
CREATE INDEX IF NOT EXISTS idx_course_lesson_progress_lesson
  ON public.course_lesson_progress (lesson_id);
CREATE INDEX IF NOT EXISTS idx_course_lessons_practice_bank
  ON public.course_lessons (practice_bank_id) WHERE practice_bank_id IS NOT NULL;

-- ── Privileges ──────────────────────────────────────────────────────────────
ALTER TABLE public.course_lessons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.course_lesson_progress ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.course_lessons, public.course_lesson_progress
  FROM PUBLIC, anon, authenticated, service_role;

-- Lessons: the backend (service_role) reads and writes them, after its own admin
-- or course-access check. No authenticated grant and no policy: migrations 108 and
-- 344 removed the client-callable admin helper and every policy that used it, and
-- the 320/335 invariant allows no authenticated write. A learner reaches a lesson
-- only through the backend, which never returns video_ref of a private_host video.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.course_lessons TO service_role;
DROP POLICY IF EXISTS course_lessons_admin_all ON public.course_lessons;
DROP POLICY IF EXISTS course_lessons_admin_select ON public.course_lessons;

-- Progress: a learner may read only their own rows and never write directly.
-- The backend writes (service_role). No DELETE: rows go with the user (CASCADE).
GRANT SELECT ON public.course_lesson_progress TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.course_lesson_progress TO service_role;
DROP POLICY IF EXISTS course_lesson_progress_own_select ON public.course_lesson_progress;
CREATE POLICY course_lesson_progress_own_select ON public.course_lesson_progress
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

COMMENT ON TABLE public.course_lessons IS
  'Bài học của khoá online (mig 506, COURSELESSON-0064). Chỉ backend (service_role) đọc và ghi; không policy cho client.';
COMMENT ON TABLE public.course_lesson_progress IS
  'Vị trí xem và hoàn thành của một học viên cho một bài (mig 506). Chỉ backend ghi.';

COMMIT;
