"""1085 · WRITE-FAILS-MAP-2 (D-1414) — single canonical route & fixture registry
for the 36 previously unmeasured learner write routes.

Rules:
- Zero paid AI / Azure / real email / outbound network (blocked at process level).
- No real exam prompts, answer keys, or learner names.
- Never mutates default flag values in product code (runtime_flags / in-process
  settings only).
- Routes verified as stateless / read-only are explicitly listed in
  ``NO_WRITE_ROUTES`` with ``file:line`` so they are reported honestly as
  ``"không ghi gì"`` instead of inventing fake DB mutations.
"""

from __future__ import annotations

import json
from typing import Any

from scripts.run_1085_pg import make_valid_pcm_wav, scoped_single_session_flags
from scripts.run_1085_seed import GRAMMAR_QUICK_LIMIT, PRACTICE_COUNTS, REWRITE_COUNT, short_admission_deadline

# Routes confirmed from source to perform zero database writes.
NO_WRITE_ROUTES: dict[str, str] = {
    "POST /api/writing/extract-text": "routers/writing_student.py:3102 (stateless .docx/.txt parser, zero DB writes)",
    "POST /api/listening/source-collections/80-days/days/{day_number}/study": "routers/listening_source_collection.py:72 -> services/listening_source_collection.py:223 (validates source_study blocks and signs URLs only, zero DB writes)",
    "POST /api/quiz/course/listening-audio": "routers/quiz.py:330 -> services/quiz_service/read_play.py:1147 (re-signs listening audio URLs only, zero DB writes)",
}

# Routes requiring multi-step live session setup (open -> answer -> submit) or
# dedicated runtime flags / fake AI hooks. Each entry documents its precondition.
ROUTE_PRECONDITIONS_1085: dict[str, str] = {
    "POST /api/account/sessions/revoke-all": "runtime_flags(single_session*)=true + POST /api/account/session/claim first",
    "POST /api/advanced-vocab/vocabulary/complete": "publish the synthetic lesson as homework; all 24 cards seen",
    "POST /api/advanced-vocab/reading": "cards, practice 1 and practice 2 done first (51 requests), then submit reading",
    "POST /api/advanced-vocab/listening": "reading and the 20-sentence rewrite done first, then submit listening",
    "POST /api/advanced-vocab/listening/guided-retry": "submit listening section with wrong item first, then retry",
    "PATCH /api/course/lessons/{lesson_id}/progress": "seed active entitlement + course + course_lessons row (video_seconds > 0)",
    "POST /api/exams/{test_id}/attempts": "seed published exam with test_id + valid answers",
    "POST /api/exercises/d1/sessions/{session_id}/complete": "open D1 session via start route + submit all exercises first",
    "POST /api/grammar/diagnostics/sessions": "runtime_flags(master30_grammar_self_serve)=true + seed grammar_content_releases + grammar_items",
    "POST /api/grammar/diagnostics/sessions/{session_id}/next": "open diagnostic session first",
    "POST /api/grammar/diagnostics/sessions/{session_id}/responses": "call /next first to obtain item_id",
    "POST /api/grammar/diagnostics/sessions/{session_id}/complete": "answer all 28 questions first",
    "POST /api/listening/skill-drill-playback/{attempt_id}": "seed active listening skill drill attempt linked to class_assignment_item_id",
    "POST /api/listening/tests/attempts/{attempt_id}/playback-started": "open listening test attempt + send playback_claim_id body",
    "POST /api/listening/tests/attempts/{attempt_id}/questions/{q_num}/reveal": "seed guided listening programme attempt with authored feedback key",
    "POST /api/listening/tests/attempts/{attempt_id}/write-lease/renew": "claim write lease first via POST .../write-lease",
    "POST /api/listening/tests/dictation/session": "seed published listening test with dictation segments (routers/listening/dictation.py:971)",
    "POST /api/me/vocabulary/recommendations/{recommendation_id}/open": "runtime_flags(vocab_unit_recommendations)=true + seed vocab_recommendations row",
    "POST /api/mock-corrections/{skill}/attempts/{attempt_id}/items/{question_number}/events": "seed submitted mock attempt + CorrectionEventBody (event_id, event_name)",
    "POST /api/quiz/course/full-retry": "finish one quiz run below the retake threshold first",
    "POST /api/quiz/course/pronunciation/submit": "seed course pronunciation bank + fake Azure pron assessment + multipart WAV",
    "POST /api/quiz/course/verdict": "open, answer and close one quiz session first",
    "POST /api/quiz/course/writing/revise": "hand in the sentence-lab writing first",
    "POST /api/vocabulary-sets/{set_id}/sessions": "seed published vocabulary_set with cards visible to learner",
    "POST /api/vocabulary-sets/sessions/{session_id}/answers": "open study set session first, then submit StudyAnswer",
    "POST /api/vocabulary-sets/sessions/{session_id}/submit": "open test set session first, then submit all TestSubmit answers",
    "POST /api/vocabulary/tasks/{task_id}/attempt": "runtime_flags(vocab_unit_attempts_write)=true + seed vocab unit + task",
    "POST /api/writing/my-assignments/{assignment_id}/baseline-entry": "seed writing_assignment with baseline entry enabled",
    "POST /api/writing/my-assignments/{assignment_id}/admissions": "seed writing_assignment ready for 2-step admission",
    "POST /api/writing/my-assignments/{assignment_id}/admissions/{command_id}/execute": "call POST .../admissions first to obtain command_id + generation",
    "POST /api/writing/my-assignments/{assignment_id}/admissions/{command_id}/reconcile": "call POST .../admissions first to obtain command_id",
    "POST /sessions/cuecard/generate": "install fake services.gemini.generate_part2_cuecard (no LLM network call)",
    "POST /sessions/{session_id}/pronunciation/full": "seed full-test speaking session + fake Azure pron assessment",
}

ALL_TARGET_ROUTES_1085: tuple[str, ...] = tuple(sorted({*NO_WRITE_ROUTES, *ROUTE_PRECONDITIONS_1085}))


def install_fake_ai_and_azure() -> None:
    """Disable every outbound AI/STT/Azure/TTS call in-process (incl. gRPC)."""
    import google.generativeai as gg

    def _blocked(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError("AI bị tắt trong lượt đo 1085")

    async def _blocked_async(*_a: Any, **_k: Any) -> Any:
        _blocked()

    gg.GenerativeModel.generate_content = _blocked
    gg.GenerativeModel.generate_content_async = _blocked_async
    gg.GenerativeModel.count_tokens = _blocked
    gg.GenerativeModel.start_chat = _blocked
    gg.embed_content = _blocked
    gg.upload_file = _blocked

    from services import azure_pronunciation, claude_grader, course_pronunciation as cp_svc
    from services import course_writing_grader, essay_service, gemini as gemini_svc
    from services import advanced_vocab_rewrite_grader, sentence_lab_grader
    import routers.grading as rg
    import routers.pronunciation as pronunciation_router

    async def _noop(*_a: Any, **_k: Any) -> Any:
        return None

    async def _fake_batch(batch: list[dict[str, Any]], **_k: Any) -> tuple[list[dict[str, Any]], str, Any]:
        return (
            [
                {
                    "qid": item.get("qid", "q1"),
                    "prompt": item.get("prompt", ""),
                    "answer": item.get("answer", ""),
                    "corrected": item.get("answer", ""),
                    "issues": [],
                    "ok": True,
                }
                for item in batch
            ],
            "gia-1085",
            None,
        )

    async def _fake_stt(*_a: Any, **_k: Any) -> dict[str, Any]:
        return {
            "transcript": "This is a synthetic sample speaking answer for testing only.",
            "duration_seconds": 32.0,
            "confidence": 0.95,
            "transcript_model": "whisper-1",
            "segments": [{"start": 0, "end": 32, "avg_logprob": -0.1, "no_speech_prob": 0.01, "text": "sample"}],
            "words": [],
        }

    async def _fake_grade(**_k: Any) -> dict[str, Any]:
        return {
            "overall_band": 6.5,
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.5,
            "band_p": None,
            "strengths": ["Trả lời đúng trọng tâm."],
            "improvements": ["Mở rộng ví dụ."],
            "grammar_issues": [],
            "vocabulary_issues": [],
            "corrections": [],
            "sample_answer": "Sample synthetic answer.",
            "feedback": "Nhận xét mẫu.",
            "overall_feedback": "Nhận xét mẫu.",
            "grammar_recommendations": [],
            "tokens_used": 10,
        }

    class _NoopSvc:
        async def judge(self, **_k: Any) -> Any:
            return None

        async def check(self, *_a: Any, **_k: Any) -> Any:
            return None

    async def _fake_cuecard_model(*_a: Any, **_k: Any) -> dict[str, Any]:
        return {
            "question_text": "Describe a synthetic topic inspired by testing.",
            "cue_card_bullets": [
                "what it is",
                "when you encountered it",
                "why it is useful for testing",
            ],
            "cue_card_reflection": "And explain what you learned from this synthetic example.",
        }

    async def _fake_azure_pron(*_a: Any, **_k: Any) -> dict[str, Any]:
        return {
            "accuracy_score": 82.0,
            "fluency_score": 80.0,
            "completeness_score": 90.0,
            "prosody_score": 78.0,
            "pronunciation_score": 82.0,
            "short_summary": [],
            "words": [{"word": "sample", "accuracy_score": 82.0, "error_type": "None", "phonemes": []}],
            "raw_payload": {"NBest": []},
        }

    async def _fake_rewrite_feedback(*_a: Any, **_k: Any) -> tuple[dict[str, Any], str, None]:
        return {"results": [], "overall": {"strengths": [], "focus": []}}, "gia-1085", None

    async def _fake_sentence_lab(entries: list[dict[str, Any]], *, mode: str, **_k: Any) -> tuple[list[dict[str, Any]], str]:
        feedback = {"status": "accepted", "total": 4, "errors": [], "minimal_correction": None}
        return [sentence_lab_grader._result_row(entry, mode, feedback) for entry in entries], "gia-1085"

    async def _fake_recording(*_a: Any, **_k: Any) -> tuple[bytes, str]:
        return make_valid_pcm_wav(duration_ms=20_000), "audio/wav"

    # The private recordings bucket does not exist next to a throwaway Postgres.
    pronunciation_router._download_audio_bytes = _fake_recording
    advanced_vocab_rewrite_grader.grade_rewrites = _fake_rewrite_feedback
    sentence_lab_grader.grade = _fake_sentence_lab
    sentence_lab_grader.ensure_enabled = lambda: None
    essay_service._bg_grade_essay = _noop
    course_writing_grader._grade_batch = _fake_batch
    rg.transcribe_from_bytes = _fake_stt
    claude_grader.grade_response = _fake_grade
    rg.get_judge = _NoopSvc
    rg.get_grammar_check_service = _NoopSvc
    rg._assess_pronunciation_safe = _noop
    # C2 (1085-soat): stub ONLY the internal LLM call so generate_part2_cuecard still writes question_cache.
    if not hasattr(gemini_svc, "_call_gemini"):
        raise RuntimeError("services.gemini._call_gemini missing or renamed")
    gemini_svc._call_gemini = _fake_cuecard_model
    azure_pronunciation.assess_pronunciation = _fake_azure_pron
    cp_svc.azure_pronunciation.assess_pronunciation = _fake_azure_pron


def build_them_entries_1085(
    p: dict[str, Any],
    *,
    ids: dict[str, str],
    wav_bytes: bytes | None = None,
) -> dict[str, dict[str, Any]]:
    """Single canonical executable registry for all 33 writable routes in 1085.md.

    Each ``steps`` item is a structured dict: ``method``, ``url``, ``body``, and
    optional ``extract`` mapping ``{response_key: state_key}`` so target paths
    and bodies receive real server-returned values (e.g. ``lease_token``).
    """
    audio = wav_bytes if wav_bytes is not None else make_valid_pcm_wav()

    def step(method: str, url: str, body: Any = None, extract: dict[str, str] | None = None) -> dict[str, Any]:
        return {"method": method, "url": url, "body": body, "extract": extract or {}}

    # Advanced vocabulary: cards -> practice 1 -> practice 2 -> reading -> rewrite -> listening.
    av = {"bank_id": ids["av_bank"], "item_id": ids["av_item"]}
    av_cards = {**av, "seen_lexeme_ids": [f"lex-mau{n:02d}" for n in range(1, 25)]}
    av_practised = [step("POST", "/api/advanced-vocab/vocabulary/complete", av_cards)]
    for stage, count in PRACTICE_COUNTS.items():
        av_practised.append(step("POST", "/api/advanced-vocab/practice/start", {**av, "stage": stage}))
        av_practised += [
            step("POST", "/api/advanced-vocab/practice/answer", {**av, "stage": stage, "qid": f"{stage}-{n:02d}", "answer": "0"})
            for n in range(1, count + 1)
        ]
    av_section = {**av, "answers": {"1": "A"}, "duration_sec": 30}
    av_rewritten = [
        *av_practised,
        step("POST", "/api/advanced-vocab/reading", av_section),
        step("POST", "/api/advanced-vocab/controlled-rewrite/complete", {
            **av, "answers": {f"rewrite-{n:02d}": "Một câu viết lại." for n in range(1, REWRITE_COUNT + 1)},
        }),
    ]
    av_first_listening = {**av_section, "answers": {"1": "B"}}

    # Grammar Check-up: open -> (next -> answer) x 28.
    gd = "/api/grammar/diagnostics/sessions"
    gd_open = step("POST", gd, {"test_length": "QUICK"}, {"id": "session_id"})
    gd_next = step("POST", gd + "/{session_id}/next", None, {"item.item_id": "gd_item"})
    gd_answer = {"item_id": "{gd_item}", "selected_option": 0, "response_time_ms": 1200}
    gd_response = step("POST", gd + "/{session_id}/responses", gd_answer)

    # Course quiz: open a session, save two answers, close it.
    def quiz_run(answer: int) -> list[dict[str, Any]]:
        return [
            step("POST", "/api/quiz/sessions", {"bank_id": ids["quiz_bank"], "class_item": ids["quiz_class_item"]},
                 {"session_id": "quiz_session"}),
            step("POST", "/api/quiz/sessions/{quiz_session}/progress", {"attempts": [
                {"client_id": ids[f"quiz_answer_{n}"], "item_key": f"q{n}", "qid": f"q{n}", "type": "mcq",
                 "skill": "grammar", "is_correct": False, "answer_given": answer, "attempt_no": 1}
                for n in (1, 2)
            ]}),
            step("PATCH", "/api/quiz/sessions/{quiz_session}", {"ended_by": "completed", "duration_sec": 60, "total_questions": 2}),
        ]

    quiz_verdict = {
        "bank_id": ids["quiz_bank"], "class_item": ids["quiz_class_item"],
        "session_ids": ["{quiz_session}"], "timed_out": False,
    }

    def open_vocab_set(mode: str) -> dict[str, Any]:
        return step("POST", f"/api/vocabulary-sets/{ids['vset']}/sessions",
                    {"client_id": ids["vset_open_client"], "mode": mode}, {"id": "session_id"})

    # The editor claims the assignment first; without that lease /execute answers 410.
    step_wa_claim = step(
        "POST", "/api/writing/my-assignments/{assignment_id}/renderer-affinity", {"renderer_affinity": "next"},
    )
    step_wa_admit = {
        "method": "POST",
        "url": "/api/writing/my-assignments/{assignment_id}/admissions",
        "body": {"protocol": "admission-v1", "launch_nonce": ids["wa_adm_nonce"]},
        "extract": {"command.command_id": "command_id", "command.generation": "generation"},
    }
    return {
        "POST /api/account/sessions/revoke-all": {
            "url": "/api/account/sessions/revoke-all",
            "body": None,
            # The sign-in itself belongs to Supabase Auth, so its row is put back before every run.
            "prep_sql": [(
                "INSERT INTO auth.sessions (id, user_id) VALUES ($1::uuid, $2::uuid) ON CONFLICT (id) DO NOTHING",
                (ids["auth_session"], ids["user"]),
            )],
            "steps": [step("GET", "/api/account/session/status")],
            "flag_scope": scoped_single_session_flags,
        },
        "POST /api/advanced-vocab/vocabulary/complete": {"body": av_cards},
        "POST /api/advanced-vocab/reading": {"body": av_section, "steps": av_practised},
        "POST /api/advanced-vocab/listening": {"body": av_first_listening, "steps": av_rewritten},
        "POST /api/advanced-vocab/listening/guided-retry": {
            "body": {**av_section, "duration_sec": 15},
            "steps": [*av_rewritten, step("POST", "/api/advanced-vocab/listening", av_first_listening)],
        },
        "PATCH /api/course/lessons/{lesson_id}/progress": {
            "thay": {"lesson_id": ids["course_lesson"]},
            "body": {"completed": True},
        },
        "POST /api/exams/{test_id}/attempts": {
            "thay": {"test_id": ids["exam_test"]},
            "body": {"answers": [{"q_num": 1, "user_answer": "A"}]},
        },
        "POST /api/exercises/d1/sessions/{session_id}/complete": {
            "thay": {"session_id": ids["d1_session"]},
            "body": None,
        },
        "POST /api/grammar/diagnostics/sessions": {"body": {"test_length": "QUICK"}},
        "POST /api/grammar/diagnostics/sessions/{session_id}/next": {
            "body": None, "steps": [gd_open],
            "random_columns": {"grammar_exposure_events": {"item_id", "stimulus_family"}},
        },
        "POST /api/grammar/diagnostics/sessions/{session_id}/responses": {
            "body": gd_answer, "steps": [gd_open, gd_next],
            "random_columns": {"grammar_diagnostic_responses": {"item_id", "process_facet"}},
        },
        "POST /api/grammar/diagnostics/sessions/{session_id}/complete": {
            "body": None,
            "steps": [gd_open, *([gd_next, gd_response] * GRAMMAR_QUICK_LIMIT)],
            # Measured, not assumed: the runner reports this only when the clean run answers 2xx and changes nothing.
            "no_write_reason": (
                "services/grammar_diagnostic_service.py record_response: câu cuối đã lưu và chốt phiên trong một lệnh "
                "(record_and_finalize_grammar_diagnostic_session), nên /complete chỉ đọc lại báo cáo"
            ),
        },
        "POST /api/listening/skill-drill-playback/{attempt_id}": {
            "thay": {"attempt_id": ids["drill_attempt"]},
            "body": {"stage": "listening", "page_id": ids["drill_page"], "plays": 1, "played_ms": 5000},
        },
        "POST /api/listening/tests/attempts/{attempt_id}/playback-started": {
            "thay": {"attempt_id": ids["lis_once_attempt"]},
            "body": {"playback_claim_id": ids["claim_id"]},
        },
        "POST /api/listening/tests/attempts/{attempt_id}/questions/{q_num}/reveal": {
            "thay": {"attempt_id": ids["lis_guided_attempt"], "q_num": "1"},
            "body": None,
        },
        "POST /api/listening/tests/attempts/{attempt_id}/write-lease/renew": {
            "thay": {"attempt_id": ids["lis_attempt"], "lease_token": ids["lease_token"]},
            "body": {"lease_token": "{lease_token}"},
            "steps": [
                {
                    "method": "POST",
                    "url": "/api/listening/tests/attempts/{attempt_id}/write-lease",
                    "body": None,
                    "extract": {"lease_token": "lease_token"},
                }
            ],
        },
        "POST /api/listening/tests/dictation/session": {
            "body": {
                "test_id": ids["lis_test"],
                "section_num": 1,
                "client_request_id": ids["dict_req"],
                "sentences": [{"sentence_idx": 0, "user_transcript": "Synthetic sentence."}],
            },
        },
        "POST /api/me/vocabulary/recommendations/{recommendation_id}/open": {
            "thay": {"recommendation_id": ids["vocab_rec"]},
            "body": {"unit_slug": "mau-unit-1085"},
        },
        "POST /api/mock-corrections/{skill}/attempts/{attempt_id}/items/{question_number}/events": {
            "thay": {"skill": "reading", "attempt_id": ids["corr_attempt"], "question_number": "1"},
            "body": {
                "event_id": ids["corr_event"], "event_name": "evidence_attempt_submitted",
                "payload": {"evidence_response": "Đoạn mẫu có câu trả lời."},
            },
            "steps": [step("POST", "/api/mock-corrections/reading/attempts/{attempt_id}/post-test-capture", {
                "items": [{"question_number": n, "confidence": 3} for n in range(1, 41)],
            })],
        },
        "POST /api/quiz/course/full-retry": {
            "body": {"bank_id": ids["quiz_bank"], "class_item": ids["quiz_class_item"]},
            "steps": [*quiz_run(1), step("POST", "/api/quiz/course/verdict", quiz_verdict)],
        },
        "POST /api/quiz/course/pronunciation/submit": {
            "data": {
                "bank_id": ids["speak_bank"],
                "class_item": ids["speak_item"],
                "client_id": ids["pron_client"],
                "sentence_ids": json.dumps([ids["pron_sentence"]]),
            },
            "files": {"recordings": ("mau-1085.wav", audio, "audio/wav")},
        },
        "POST /api/quiz/course/verdict": {"body": quiz_verdict, "steps": quiz_run(0)},
        "POST /api/quiz/course/writing/revise": {
            "body": {"bank_id": ids["lab_bank"], "class_item": ids["lab_item"], "answers": {"w1": "Câu tự viết lại."}},
            "steps": [step("POST", "/api/quiz/course/writing", {
                "bank_id": ids["lab_bank"], "class_item": ids["lab_item"], "answers": {"w1": "Câu viết lần đầu."},
            })],
        },
        "POST /api/vocabulary-sets/{set_id}/sessions": {
            "thay": {"set_id": ids["vset"]},
            "body": {"client_id": ids["vset_client"], "mode": "flashcards"},
        },
        "POST /api/vocabulary-sets/sessions/{session_id}/answers": {
            "steps": [open_vocab_set("flashcards")],
            "body": {"client_id": ids["vset_ans_client"], "index": 0, "answer": "resilient", "rating": "good"},
        },
        "POST /api/vocabulary-sets/sessions/{session_id}/submit": {
            "steps": [open_vocab_set("test")],
            "body": {"client_id": ids["vset_sub_client"], "answers": ["resilient"]},
        },
        "POST /api/vocabulary/tasks/{task_id}/attempt": {
            "thay": {"task_id": ids["vocab_task"]},
            "body": {"attempt_id": ids["vocab_att"], "response": {"answer": "resilient"}},
        },
        "POST /api/writing/my-assignments/{assignment_id}/baseline-entry": {
            "thay": {"assignment_id": ids["wa_base"]},
            "body": {"protocol": "baseline-v1", "launch_nonce": ids["wa_nonce"], "allow_start": True},
        },
        "POST /api/writing/my-assignments/{assignment_id}/admissions": {
            "thay": {"assignment_id": ids["wa_id"]},
            "body": {"protocol": "admission-v1", "launch_nonce": ids["wa_adm_nonce"]},
        },
        "POST /api/writing/my-assignments/{assignment_id}/admissions/{command_id}/execute": {
            "thay": {"assignment_id": ids["wa_id"], "command_id": ids["wa_cmd"], "generation": 1},
            "body": {"protocol": "admission-v1", "generation": "{generation}"},
            "steps": [step_wa_claim, step_wa_admit],
        },
        "POST /api/writing/my-assignments/{assignment_id}/admissions/{command_id}/reconcile": {
            "thay": {"assignment_id": ids["wa_id"], "command_id": ids["wa_cmd"]},
            "body": {"protocol": "admission-v1"},
            # It writes only once the command is past its deadline, so let the deadline pass for real.
            "steps": [step_wa_claim, {**step_wa_admit, "wait_seconds": 0.7}],
            "flag_scope": short_admission_deadline,
        },
        "POST /sessions/cuecard/generate": {
            "body": {"trigger": "Describe a synthetic park"},
        },
        "POST /sessions/{session_id}/pronunciation/full": {
            "thay": {"session_id": ids["spk_full_session"]},
            "body": {"extra_session_ids": []},
        },
    }
