-- ============================================================================
-- Migration 516 — quiz_sessions.course_lesson_id (COURSELESSON-0064 / D-028)
--
-- Binds each course-lesson practice quiz session on the server at start time
-- so end_session only marks the originating non-video lesson complete, shared
-- practice banks never mark sibling lessons complete, standalone library runs
-- stay NULL, and client end_session payloads cannot attach or tamper with
-- course_lesson_id (Repo Guard #2906 / D-028).
--
-- Needs: 309 (quiz_sessions grammar guard + start RPC) and 506 (course_lessons).
-- Compatible with 504 (account erasure) regardless of apply order via the
-- guarded /* ACCOUNTDATA-0100 erasure pass */ block in grammar_quiz_guard_session.
-- No apply on merge (pending_feature quiz_session_course_lesson): staging first
-- under the advisory lock with Andy's approval; production only at an
-- authorised staging-to-main promotion.
-- Rollback: backend/migrations/rollback/516_quiz_session_course_lesson.sql.
-- ============================================================================
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $$
BEGIN
    IF pg_catalog.to_regclass('public.quiz_sessions') IS NULL
       OR pg_catalog.to_regclass('public.course_lessons') IS NULL
       OR pg_catalog.to_regprocedure('public.grammar_quiz_guard_session()') IS NULL
       OR pg_catalog.to_regprocedure('public.grammar_quiz_start_service(uuid,uuid,text,text,text)') IS NULL THEN
        RAISE EXCEPTION 'migration_516_prerequisite_missing';
    END IF;
    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = 'public.quiz_sessions'::regclass
           AND t.tgfoid = 'public.grammar_quiz_guard_session()'::regprocedure
           AND NOT t.tgisinternal
           AND t.tgenabled IN ('O', 'A')
           AND (t.tgtype & 31) = 31
    ) THEN
        RAISE EXCEPTION 'migration_516_session_guard_trigger_missing_or_disabled';
    END IF;
END $$;

ALTER TABLE public.quiz_sessions
    ADD COLUMN IF NOT EXISTS course_lesson_id uuid REFERENCES public.course_lessons(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.quiz_sessions.course_lesson_id IS
'COURSELESSON-0064 (D-028): server-verified course_lessons.id captured at session start. Immutable after insert; NULL for standalone library, review, or classroom assignment sessions.';

CREATE INDEX IF NOT EXISTS idx_quiz_sessions_course_lesson
    ON public.quiz_sessions (course_lesson_id)
    WHERE course_lesson_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.grammar_quiz_guard_session()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE b public.quiz_banks%ROWTYPE; c JSONB := public.grammar_quiz_operation_context(); s public.quiz_sessions%ROWTYPE;
  bid UUID;
  immutable TEXT[] := ARRAY['id','user_id','bank_id','code','class_assignment_item_id','course_lesson_id','kind',
    'started_at','created_at','grammar_revision','grammar_admission_kind','grammar_predecessor_session_id','grammar_reset_at'];
BEGIN
  bid := CASE WHEN TG_OP='DELETE' THEN OLD.bank_id ELSE NEW.bank_id END;
  SELECT * INTO b FROM public.quiz_banks WHERE id=bid;
  IF TG_OP='UPDATE' AND OLD.bank_id<>NEW.bank_id AND EXISTS(
    SELECT 1 FROM public.quiz_banks WHERE id=OLD.bank_id AND grammar_canonical_code IS NOT NULL) THEN
    RAISE EXCEPTION 'grammar_managed_session_immutable' USING ERRCODE='55000';
  END IF;
  -- Allow Postgres FK ON DELETE SET NULL cascade only after the referenced lesson row is deleted;
  -- direct client/caller updates while the lesson exists remain strictly immutable below.
  IF TG_OP='UPDATE'
     AND NEW.course_lesson_id IS NULL
     AND OLD.course_lesson_id IS NOT NULL
     AND (to_jsonb(NEW)-'course_lesson_id')=(to_jsonb(OLD)-'course_lesson_id')
     AND NOT EXISTS(SELECT 1 FROM public.course_lessons WHERE id=OLD.course_lesson_id) THEN
    RETURN NEW;
  END IF;
  IF b.grammar_canonical_code IS NULL THEN
    IF TG_OP='INSERT' AND COALESCE(b.meta ? 'text_match_by_qid',FALSE) THEN
      PERFORM public.grammar_quiz_text_policy(bid);
    END IF;
    IF TG_OP<>'DELETE' AND (NEW.grammar_revision IS NOT NULL OR NEW.grammar_admission_kind IS NOT NULL
        OR NEW.grammar_predecessor_session_id IS NOT NULL OR NEW.grammar_mastery_completed_at IS NOT NULL
        OR NEW.grammar_reset_at IS NOT NULL) THEN
      RAISE EXCEPTION 'grammar_session_scope_invalid' USING ERRCODE='55000';
    END IF;
    IF TG_OP='UPDATE' AND NEW.course_lesson_id IS DISTINCT FROM OLD.course_lesson_id THEN
      RAISE EXCEPTION 'quiz_session_course_lesson_immutable' USING ERRCODE='55000';
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN
    IF public.grammar_quiz_erased_owner(OLD.user_id) THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'grammar_managed_history_retained' USING ERRCODE='55000';
  END IF;
  IF NOT COALESCE(c->>'bank'=bid::TEXT AND c->>'code'=b.grammar_canonical_code AND c->>'actor'=NEW.user_id::TEXT,FALSE) THEN
    RAISE EXCEPTION 'grammar_managed_write_required' USING ERRCODE='55000';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NOT COALESCE(c->>'action'='start' AND NEW.grammar_revision=b.grammar_revision
      AND NEW.grammar_admission_kind=c->>'admission_kind' AND NEW.kind='run'
      AND NEW.class_assignment_item_id IS NULL AND NEW.grammar_mastery_completed_at IS NULL
      AND NEW.grammar_reset_at IS NULL
      AND NEW.course_lesson_id IS NOT DISTINCT FROM NULLIF(c->>'course_lesson_id','')::UUID
      AND (NEW.grammar_admission_kind <> 'review' OR NEW.course_lesson_id IS NULL)
      AND NEW.ended_at IS NULL AND NEW.ended_by IS NULL
      AND NEW.total_questions=0 AND NEW.total_correct=0 AND NEW.total_wrong=0
      AND NEW.accuracy IS NULL AND NEW.words_mastered=0 AND NEW.words_carried_over=0,FALSE) THEN
      RAISE EXCEPTION 'grammar_session_admission_invalid' USING ERRCODE='55000';
    END IF;
    PERFORM public.grammar_quiz_receipt_data(CASE WHEN b.grammar_is_current THEN b.grammar_predecessor_bank_id ELSE b.id END);
    IF COALESCE(public.grammar_quiz_text_policy(bid),'{}'::JSONB)<>'{}'::JSONB
      AND c->>'text_match_policy' IS DISTINCT FROM 'qid-exact-v1' THEN
      RAISE EXCEPTION 'grammar_text_match_policy_required' USING ERRCODE='55000';
    END IF;
    IF NEW.grammar_predecessor_session_id IS NOT NULL THEN
      SELECT * INTO s FROM public.quiz_sessions WHERE id=NEW.grammar_predecessor_session_id;
      IF s.id IS NULL OR s.user_id<>NEW.user_id OR s.bank_id<>NEW.bank_id THEN
        RAISE EXCEPTION 'grammar_session_predecessor_invalid' USING ERRCODE='55000';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF c->>'action'='reset' AND b.grammar_is_current
    AND OLD.grammar_reset_at IS NULL AND NEW.grammar_reset_at=transaction_timestamp()
    AND (to_jsonb(NEW)-'grammar_reset_at')=(to_jsonb(OLD)-'grammar_reset_at') THEN
    RETURN NEW;
  END IF;
  IF c->>'session' IS DISTINCT FROM NEW.id::TEXT OR
    (SELECT jsonb_object_agg(key,value) FROM jsonb_each(to_jsonb(NEW)) WHERE key=ANY(immutable)) IS DISTINCT FROM
    (SELECT jsonb_object_agg(key,value) FROM jsonb_each(to_jsonb(OLD)) WHERE key=ANY(immutable)) THEN
    RAISE EXCEPTION 'grammar_managed_session_immutable' USING ERRCODE='55000';
  END IF;
  IF OLD.grammar_mastery_completed_at IS NOT NULL AND NEW.grammar_mastery_completed_at IS DISTINCT FROM OLD.grammar_mastery_completed_at THEN
    RAISE EXCEPTION 'grammar_mastery_completion_retained' USING ERRCODE='55000';
  END IF;
  IF c->>'action'='progress' AND OLD.grammar_reset_at IS NULL AND OLD.ended_at IS NULL AND OLD.ended_by IS NULL
    AND OLD.grammar_mastery_completed_at IS NULL AND NEW.grammar_mastery_completed_at IS NOT NULL
    AND (to_jsonb(NEW)-'grammar_mastery_completed_at')=(to_jsonb(OLD)-'grammar_mastery_completed_at')
    AND (public.grammar_quiz_mastery(NEW.user_id,NEW.bank_id)->>'remaining')::INTEGER=0 THEN
    RETURN NEW;
  END IF;
  IF c->>'action'='end' AND OLD.ended_at IS NULL AND OLD.ended_by IS NULL
    AND NEW.ended_at IS NOT NULL AND NEW.ended_by IN ('completed','paused','time_cap')
    AND NEW.grammar_mastery_completed_at IS NOT DISTINCT FROM OLD.grammar_mastery_completed_at
    AND (to_jsonb(NEW)-ARRAY['ended_at','ended_by','duration_sec','total_questions','total_correct',
      'total_wrong','accuracy','words_mastered','words_carried_over'])=
      (to_jsonb(OLD)-ARRAY['ended_at','ended_by','duration_sec','total_questions','total_correct',
      'total_wrong','accuracy','words_mastered','words_carried_over']) THEN
    IF OLD.grammar_admission_kind='review' AND (NEW.total_questions<>0 OR NEW.total_correct<>0
      OR NEW.total_wrong<>0 OR NEW.accuracy IS NOT NULL OR NEW.words_mastered<>0 OR NEW.words_carried_over<>0) THEN
      RAISE EXCEPTION 'grammar_review_read_only' USING ERRCODE='55000';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'grammar_managed_history_retained' USING ERRCODE='55000';
END $$;

-- Re-install the exact 504 ACCOUNTDATA-0100 erasure pass ONLY if 504 is active
-- (fn_account_erasure_row_allowed(jsonb) exists), verbatim so rollback/504 strips it cleanly.
DO $$
DECLARE
    def text;
    patched text;
    delete_pass CONSTANT text := ' /* ACCOUNTDATA-0100 erasure pass */ IF TG_OP = ''DELETE'' AND '
        'coalesce(current_setting(''aver.account_erasure_user'', true), '''') <> '''' THEN '
        'IF public.fn_account_erasure_row_allowed(to_jsonb(OLD)) THEN RETURN OLD; END IF; END IF;';
BEGIN
    IF to_regprocedure('public.fn_account_erasure_row_allowed(jsonb)') IS NOT NULL THEN
        def := pg_get_functiondef('public.grammar_quiz_guard_session()'::regprocedure);
        IF position('ACCOUNTDATA-0100 erasure pass' IN def) = 0 THEN
            patched := regexp_replace(def, '((\$[A-Za-z_]*\$|\n)\s*)BEGIN\M', '\1BEGIN' || delete_pass, 'i');
            IF patched = def THEN
                RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '516: no BEGIN found in grammar_quiz_guard_session';
            END IF;
            EXECUTE patched;
        END IF;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.grammar_quiz_start_service(
  p_user UUID,
  p_bank UUID,
  p_revision TEXT,
  p_admission_kind TEXT,
  p_text_match_policy TEXT,
  p_course_lesson_id UUID
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE b public.quiz_banks%ROWTYPE := public.grammar_quiz_lock_bank(p_bank);
  proof JSONB; mastery JSONB; policy JSONB; admission TEXT; predecessor UUID; sid UUID; resume JSONB; previous_context TEXT;
  v_course_lesson_id UUID;
BEGIN
  IF public.grammar_quiz_erased_owner(p_user) THEN RAISE EXCEPTION 'grammar_session_not_owned' USING ERRCODE='42501'; END IF;
  IF p_text_match_policy IS NOT NULL AND p_text_match_policy<>'qid-exact-v1' THEN
    RAISE EXCEPTION 'grammar_text_match_policy_invalid' USING ERRCODE='22023';
  END IF;
  IF NOT b.is_published OR p_admission_kind IS NOT NULL AND p_admission_kind NOT IN ('run','review') THEN
    RAISE EXCEPTION 'grammar_session_admission_invalid' USING ERRCODE='22023';
  END IF;
  IF p_course_lesson_id IS NOT NULL THEN
    IF b.skill_area = 'course' OR NOT EXISTS (
      SELECT 1 FROM public.course_lessons l
      WHERE l.id = p_course_lesson_id
        AND l.practice_bank_id = p_bank
        AND l.is_published
    ) THEN
      RAISE EXCEPTION 'grammar_course_lesson_invalid' USING ERRCODE='22023';
    END IF;
  END IF;
  PERFORM public.grammar_quiz_receipt_data(CASE WHEN b.grammar_is_current THEN b.grammar_predecessor_bank_id ELSE b.id END);
  mastery := public.grammar_quiz_mastery(p_user,p_bank);
  policy := public.grammar_quiz_text_policy(p_bank);
  IF COALESCE(policy,'{}'::JSONB)<>'{}'::JSONB AND p_text_match_policy IS DISTINCT FROM 'qid-exact-v1' THEN
    RAISE EXCEPTION 'grammar_text_match_policy_required' USING ERRCODE='55000';
  END IF;
  IF b.grammar_is_current THEN
    IF p_revision IS DISTINCT FROM b.grammar_revision THEN RAISE EXCEPTION 'grammar_content_revised' USING ERRCODE='55000'; END IF;
    predecessor := public.grammar_quiz_current_predecessor(p_user,p_bank);
    IF NOT b.grammar_new_starts_enabled THEN
      IF predecessor IS NULL OR p_admission_kind='review' THEN
        RAISE EXCEPTION 'grammar_new_starts_paused' USING ERRCODE='55000';
      END IF;
      admission := 'continuation';
    ELSE
      admission := CASE WHEN p_admission_kind='review' THEN 'review'
        WHEN predecessor IS NOT NULL THEN 'continuation' ELSE 'run' END;
    END IF;
  ELSE
    proof := public.grammar_quiz_owner_proof(p_user,p_bank);
    IF p_admission_kind='review' THEN
      IF proof IS NULL OR p_revision IS DISTINCT FROM b.grammar_revision THEN
        RAISE EXCEPTION 'grammar_content_revised' USING ERRCODE='55000';
      END IF;
      admission := 'review';
    ELSE
      IF proof IS NULL OR proof->'eligible' IS DISTINCT FROM 'true'::JSONB
        OR (mastery->>'completion_recorded')::BOOLEAN OR (mastery->>'remaining')::INTEGER=0
        OR p_revision IS NOT NULL AND p_revision IS DISTINCT FROM b.grammar_revision THEN
        RAISE EXCEPTION 'grammar_content_revised' USING ERRCODE='55000';
      END IF;
      -- An N-1 {bank_id} request derives continuation and frozen revision here.
      admission := 'continuation';
      SELECT id INTO predecessor FROM public.quiz_sessions WHERE user_id=p_user AND bank_id=p_bank
        AND (grammar_admission_kind IN ('run','continuation') AND grammar_revision=b.grammar_revision
          OR id::TEXT=proof->>'predecessor_session_id')
        ORDER BY started_at DESC,id DESC LIMIT 1;
    END IF;
  END IF;
  IF admission='review' THEN
    predecessor := NULL;
    v_course_lesson_id := NULL;
  ELSE
    v_course_lesson_id := p_course_lesson_id;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('item_key',item_key,'correct_count',correct_count,
    'wrong_count',wrong_count,'first_try_correct',first_try_correct,'attempts_to_master',attempts_to_master,
    'status',status,'is_difficult',is_difficult,'skills_passed',skills_passed,'provisional_skill',provisional_skill,
    'production_done',production_done,'credit_count',credit_count) ORDER BY item_key),'[]'::JSONB)
    INTO resume FROM public.quiz_word_stats WHERE user_id=p_user AND bank_id=p_bank;
  previous_context := current_setting('aver.grammar_quiz_context',true);
  PERFORM set_config('aver.grammar_quiz_context',jsonb_build_object('action','start','actor',p_user,
    'code',b.grammar_canonical_code,'bank',p_bank,'admission_kind',admission,
    'text_match_policy',p_text_match_policy,'course_lesson_id',v_course_lesson_id)::TEXT,TRUE);
  INSERT INTO public.quiz_sessions(user_id,bank_id,code,kind,grammar_revision,grammar_admission_kind,
    grammar_predecessor_session_id,course_lesson_id)
    VALUES(p_user,p_bank,b.code,'run',b.grammar_revision,admission,predecessor,v_course_lesson_id)
    RETURNING id INTO sid;
  PERFORM set_config('aver.grammar_quiz_context',COALESCE(previous_context,''),TRUE);
  RETURN jsonb_build_object('session_id',sid,'resume',resume,'grammar',public.grammar_quiz_state(p_user,p_bank));
END $$;

CREATE OR REPLACE FUNCTION public.grammar_quiz_start_service(
  p_user UUID,p_bank UUID,p_revision TEXT,p_admission_kind TEXT,p_text_match_policy TEXT)
RETURNS JSONB LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT public.grammar_quiz_start_service(p_user,p_bank,p_revision,p_admission_kind,p_text_match_policy,NULL::UUID)
$$;

CREATE OR REPLACE FUNCTION public.grammar_quiz_start_service(
  p_user UUID,p_bank UUID,p_revision TEXT DEFAULT NULL,p_admission_kind TEXT DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY DEFINER SET search_path=public,pg_temp AS $$
  SELECT public.grammar_quiz_start_service(p_user,p_bank,p_revision,p_admission_kind,NULL::TEXT,NULL::UUID)
$$;

REVOKE ALL ON FUNCTION public.grammar_quiz_guard_session() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT,TEXT) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT,TEXT,UUID) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT,TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.grammar_quiz_start_service(UUID,UUID,TEXT,TEXT,TEXT,UUID) TO service_role;

NOTIFY pgrst,'reload schema';
COMMIT;
