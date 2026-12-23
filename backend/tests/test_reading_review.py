"""reading-rich Part C — post-submit chữa-bài review endpoint.

GET /api/reading/test/attempts/{attempt_id}/review:
  • HARD-gates on status == 'submitted' (409 otherwise) — the rich solution is
    stripped during the test (Part A) and must never leak to an in-progress /
    abandoned attempt.
  • merges grading_details (user vs correct) + payload.solution (revealed) +
    per-passage translation, and rolls up by_part.
  • 403 when the attempt belongs to another user.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

_AUTH = {"Authorization": "Bearer fake.user.jwt"}
_USER = {"id": "00000000-0000-0000-0000-00000000bbbb", "email": "u@x"}
_OTHER = {"id": "00000000-0000-0000-0000-0000000cccccc", "email": "o@x"}
_ATTEMPT_ID = "11111111-1111-4111-8111-111111111101"


def _client():
    from main import app
    return TestClient(app, raise_server_exceptions=False)


class _Chain:
    """A permissive query-chain stub: every builder method returns self;
    .execute() yields the configured data."""
    def __init__(self, data):
        self._data = data
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def execute(self): return MagicMock(data=self._data)


def _db(tables):
    db = MagicMock()
    db.table.side_effect = lambda name: _Chain(tables.get(name, []))
    return db


_SUBMITTED_ATTEMPT = {
    "id": _ATTEMPT_ID, "user_id": _USER["id"], "test_id": "t-uuid",
    "status": "submitted", "score": 1, "band_estimate": 5.0,
    "skill_breakdown": {"vocabulary_in_context": {"correct": 1, "total": 1}},
    "grading_details": [
        {"q_num": 1, "correct": True, "user_answer": "gravity", "expected": "gravity",
         "skill_tag": "vocabulary_in_context", "passage_order": 1,
         "explanation": "Submission-time explanation stays immutable."},
    ],
}
_TEST_ROW = {"test_id": "TEST_06", "title": "Test 6", "module": "academic"}
_PASSAGES = [
    {"id": "p1", "slug": "p1", "title": "Water", "body_markdown": "Body…",
     "passage_order": 1, "metadata": {"translation_vi": "Bản dịch.", "img_prompts": []}},
]
_QUESTIONS = [
    {"q_num": 1, "question_type": "diagram_label_completion", "prompt": "Label 1 ____",
     "explanation": "Gravity is named directly in the source sentence.",
     "payload": {"solution": {"band": 5, "steps": "Định vị…", "source_excerpt": "…gravity…",
                              "vocab": ["gravity = trọng lực"], "trap_analysis": "Bẫy: gradient",
                              "tips": "Dự đoán từ loại"}},
     "passage_id": "p1"},
]


def test_review_gated_to_submitted_attempts():
    """An in-progress attempt must NOT leak the solution → 409."""
    in_progress = dict(_SUBMITTED_ATTEMPT, status="in_progress")
    db = _db({"reading_test_attempts": [in_progress]})
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r.status_code == 409


def test_review_403_for_other_users_attempt():
    db = _db({"reading_test_attempts": [_SUBMITTED_ATTEMPT]})
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OTHER)), \
         patch("routers.reading_student.supabase_admin", db):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r.status_code == 403


def test_review_merges_solution_translation_and_by_part():
    db = _db({
        "reading_test_attempts": [_SUBMITTED_ATTEMPT],
        "reading_tests":         [_TEST_ROW],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert r.status_code == 200
    body = r.json()
    assert body["score"] == 1 and body["band_estimate"] == 5.0
    assert body["max_score"] == 1
    assert body["by_part"]["p1"] == {"correct": 1, "total": 1}
    # passage translation surfaced, raw metadata dropped
    p = body["passages"][0]
    assert p["translation_vi"] == "Bản dịch." and "metadata" not in p
    # per-Q grading merged with the REVEALED rich solution + prompt
    item = body["review"][0]
    assert item["correct"] is True and item["user_answer"] == "gravity"
    assert item["prompt"] == "Label 1 ____"
    assert item["explanation"] == "Submission-time explanation stays immutable."
    assert item["solution"]["steps"] == "Định vị…"
    assert item["solution"]["trap_analysis"].startswith("Bẫy")


def test_review_legacy_grading_row_falls_back_to_current_explanation():
    legacy_row = {
        key: value for key, value in _SUBMITTED_ATTEMPT["grading_details"][0].items()
        if key != "explanation"
    }
    attempt = dict(_SUBMITTED_ATTEMPT, grading_details=[legacy_row])
    db = _db({
        "reading_test_attempts": [attempt],
        "reading_tests":         [_TEST_ROW],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert r.status_code == 200
    assert r.json()["review"][0]["explanation"].startswith("Gravity is named")


def test_grouped_mcq_review_uses_matched_answer_rationale_not_display_slot():
    attempt = dict(_SUBMITTED_ATTEMPT, score=2, grading_details=[
        {
            "q_num": 21, "correct": True, "user_answer": "B", "expected": "B, D",
            "skill_tag": "detail", "passage_order": 1,
            "explanation": "Rationale for B.", "group": "grouped_mcq_single",
            "rationale_q_num": 22,
        },
        {
            "q_num": 22, "correct": True, "user_answer": "D", "expected": "B, D",
            "skill_tag": "detail", "passage_order": 1,
            "explanation": "Rationale for D.", "group": "grouped_mcq_single",
            "rationale_q_num": 21,
        },
    ])
    questions = [
        {
            "q_num": 21, "question_type": "mcq_single", "prompt": "Which TWO?",
            "explanation": "Rationale for D.",
            "payload": {"solution": {"steps": "Rich solution for D."}},
            "passage_id": "p1",
        },
        {
            "q_num": 22, "question_type": "mcq_single", "prompt": "Which TWO?",
            "explanation": "Rationale for B.",
            "payload": {"solution": {"steps": "Rich solution for B."}},
            "passage_id": "p1",
        },
    ]
    db = _db({
        "reading_test_attempts": [attempt],
        "reading_tests": [_TEST_ROW],
        "reading_passages": _PASSAGES,
        "reading_questions": questions,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        response = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert response.status_code == 200
    review = response.json()["review"]
    assert review[0]["explanation"] == "Rationale for B."
    assert review[0]["solution"]["steps"] == "Rich solution for B."
    assert review[1]["explanation"] == "Rationale for D."
    assert review[1]["solution"]["steps"] == "Rich solution for D."


def test_grouped_mcq_review_wrong_picks_keep_authored_rich_solutions():
    attempt = dict(_SUBMITTED_ATTEMPT, score=0, grading_details=[
        {
            "q_num": 21, "correct": False, "user_answer": "A", "expected": "B, D",
            "skill_tag": "detail", "passage_order": 1,
            "explanation": "Rationale for D.", "group": "grouped_mcq_single",
            "rationale_q_num": 21,
        },
        {
            "q_num": 22, "correct": False, "user_answer": "C", "expected": "B, D",
            "skill_tag": "detail", "passage_order": 1,
            "explanation": "Rationale for B.", "group": "grouped_mcq_single",
            "rationale_q_num": 22,
        },
    ])
    questions = [
        {
            "q_num": 21, "question_type": "mcq_single", "prompt": "Which TWO?",
            "payload": {"solution": {"steps": "Rich solution for D."}},
            "passage_id": "p1",
        },
        {
            "q_num": 22, "question_type": "mcq_single", "prompt": "Which TWO?",
            "payload": {"solution": {"steps": "Rich solution for B."}},
            "passage_id": "p1",
        },
    ]
    db = _db({
        "reading_test_attempts": [attempt],
        "reading_tests": [_TEST_ROW],
        "reading_passages": _PASSAGES,
        "reading_questions": questions,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        response = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert response.status_code == 200
    review = response.json()["review"]
    assert [row["solution"]["steps"] for row in review] == [
        "Rich solution for D.", "Rich solution for B.",
    ]


def test_admin_preview_grouped_mcq_keeps_each_authored_rich_solution():
    synthetic = {
        "test_id": "t-uuid",
        "_admin_preview": True,
        "status": "submitted",
        "score": None,
        "band_estimate": None,
        "skill_breakdown": {},
        "grading_details": [
            {
                "q_num": 21, "correct": False, "user_answer": "", "expected": "B, D",
                "skill_tag": "detail", "passage_order": 1,
                "explanation": "Combined rationale.", "group": "grouped_mcq_single",
                "rationale_q_num": None,
            },
            {
                "q_num": 22, "correct": False, "user_answer": "", "expected": "B, D",
                "skill_tag": "detail", "passage_order": 1,
                "explanation": "Combined rationale.", "group": "grouped_mcq_single",
                "rationale_q_num": None,
            },
        ],
    }
    questions = [
        {
            "q_num": 21, "question_type": "mcq_single", "prompt": "Which TWO?",
            "payload": {"solution": {"steps": "Authored solution for D."}},
            "passage_id": "p1",
        },
        {
            "q_num": 22, "question_type": "mcq_single", "prompt": "Which TWO?",
            "payload": {"solution": {"steps": "Authored solution for B."}},
            "passage_id": "p1",
        },
    ]
    db = _db({
        "reading_tests": [_TEST_ROW],
        "reading_passages": _PASSAGES,
        "reading_questions": questions,
    })

    with patch("routers.reading_student.supabase_admin", db):
        from routers.reading_student import _assemble_reading_review
        review = _assemble_reading_review(synthetic, None)["review"]

    assert review[0]["solution"]["steps"] == "Authored solution for D."
    assert review[1]["solution"]["steps"] == "Authored solution for B."


def test_review_requires_auth():
    assert _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review").status_code == 401


def test_review_admin_bypasses_ownership_and_seal():
    """2026-07-12: an admin may open ANOTHER user's submitted attempt, even a
    still-sealed 4-skill mock — the mock-review console reuses this endpoint
    while deciding the band, before the sitting is released."""
    sealed_attempt = dict(_SUBMITTED_ATTEMPT, sitting_id="sit-1")
    db = _db({
        "reading_test_attempts": [sealed_attempt],
        "reading_tests":         [_TEST_ROW],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
        "users":                 [{"id": _OTHER["id"], "role": "admin"}],
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OTHER)), \
         patch("routers.admin.get_supabase_user", new=AsyncMock(return_value=_OTHER)), \
         patch("routers.admin.supabase_admin", db), \
         patch("routers.reading_student.supabase_admin", db), \
         patch("services.mock_exam_service.is_sealed", return_value=True):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r.status_code == 200
    assert r.json()["score"] == 1


def test_review_self_practice_eligible_reflects_canonical_paper_visibility():
    public_test = dict(_TEST_ROW, status="published", is_public=True)
    private_test = dict(_TEST_ROW, status="published", is_public=False)

    db_public = _db({
        "reading_test_attempts": [_SUBMITTED_ATTEMPT],
        "reading_tests":         [public_test],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db_public), \
         patch("services.mock_paper_policy.authorize", return_value={"allowed": True, "attempt_purpose": "practice"}) as auth_mock:
        r_pub = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r_pub.status_code == 200
    assert r_pub.json()["self_practice_eligible"] is True
    auth_mock.assert_called_once_with(db_public, "reading", "t-uuid", None, purpose="practice")

    db_private = _db({
        "reading_test_attempts": [dict(_SUBMITTED_ATTEMPT, attempt_purpose="assigned_practice")],
        "reading_tests":         [private_test],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db_private):
        r_priv = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r_priv.status_code == 200
    assert r_priv.json()["self_practice_eligible"] is False

    # D-017 Medium #1: assigned class attempts on a PUBLIC paper stay ineligible
    # for standalone retry regardless of URL origin, without calling authorize().
    for overrides in (
        {"attempt_purpose": "assigned_practice"},
        {"class_assignment_item_id": "cai-1"},
    ):
        db_assigned = _db({
            "reading_test_attempts": [dict(_SUBMITTED_ATTEMPT, **overrides)],
            "reading_tests":         [public_test],
            "reading_passages":      _PASSAGES,
            "reading_questions":     _QUESTIONS,
        })
        with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
             patch("routers.reading_student.supabase_admin", db_assigned), \
             patch("services.mock_paper_policy.authorize") as assigned_auth:
            r_assigned = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
        assert r_assigned.status_code == 200
        assert r_assigned.json()["self_practice_eligible"] is False
        assigned_auth.assert_not_called()


def test_review_admin_skips_authorize_rpc_and_student_offloads_to_thread():
    """D-017 Medium #5: admin review skips practice authorize() RPC; non-admin runs _assemble_reading_review via asyncio.to_thread."""
    import asyncio
    import threading
    public_test = dict(_TEST_ROW, status="published", is_public=True)

    db_admin = _db({
        "reading_test_attempts": [_SUBMITTED_ATTEMPT],
        "reading_tests":         [public_test],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
        "users":                 [{"id": _OTHER["id"], "role": "admin"}],
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_OTHER)), \
         patch("routers.admin.get_supabase_user", new=AsyncMock(return_value=_OTHER)), \
         patch("routers.admin.supabase_admin", db_admin), \
         patch("routers.reading_student.supabase_admin", db_admin), \
         patch("services.mock_paper_policy.authorize") as admin_auth:
        r_admin = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r_admin.status_code == 200
    assert r_admin.json()["self_practice_eligible"] is False
    admin_auth.assert_not_called()

    caller_thread_id = None
    seen_threads = []
    from routers import reading_student as rs
    real_assemble = rs._assemble_reading_review

    def recording_assemble(*args, **kwargs):
        seen_threads.append(threading.get_ident())
        return real_assemble(*args, **kwargs)

    db_student = _db({
        "reading_test_attempts": [_SUBMITTED_ATTEMPT],
        "reading_tests":         [public_test],
        "reading_passages":      _PASSAGES,
        "reading_questions":     _QUESTIONS,
    })
    orig_to_thread = asyncio.to_thread

    async def recording_to_thread(fn, *args, **kwargs):
        nonlocal caller_thread_id
        if fn is rs._review_reading_test_attempt_sync:
            caller_thread_id = threading.get_ident()
        return await orig_to_thread(fn, *args, **kwargs)

    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db_student), \
         patch("routers.reading_student._assemble_reading_review", new=recording_assemble), \
         patch("routers.reading_student.asyncio.to_thread", side_effect=recording_to_thread), \
         patch("services.mock_paper_policy.authorize", return_value={"allowed": True, "attempt_purpose": "practice"}) as stu_auth:
        r_student = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)
    assert r_student.status_code == 200
    assert r_student.json()["self_practice_eligible"] is True
    assert stu_auth.call_count == 1
    assert len(seen_threads) == 1
    assert caller_thread_id is not None and seen_threads[0] != caller_thread_id


def test_review_returns_time_spent_and_limit_for_student_full_and_mini_without_extra_query():
    """RD-REVIEW-TIME-1: _assemble_reading_review selects time_limit_minutes in the
    existing reading_tests query and returns both timing fields for student reviews."""
    selected_cols: list[str] = []
    tables_queried: list[str] = []

    class _TrackingChain(_Chain):
        def select(self, *args, **kwargs):
            if args:
                selected_cols.append(args[0])
            return self

    def _tracking_table(name: str):
        tables_queried.append(name)
        data = {
            "reading_test_attempts": [dict(_SUBMITTED_ATTEMPT, time_spent_seconds=3120)],
            "reading_tests": [dict(_TEST_ROW, time_limit_minutes=60)],
            "reading_passages": _PASSAGES,
            "reading_questions": _QUESTIONS,
        }.get(name, [])
        return _TrackingChain(data)

    db = MagicMock()
    db.table.side_effect = _tracking_table
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db):
        r = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert r.status_code == 200
    body = r.json()
    assert body["time_spent_seconds"] == 3120
    assert body["time_limit_minutes"] == 60
    assert body["sitting_id"] is None
    assert tables_queried.count("reading_tests") == 1
    assert any("time_limit_minutes" in cols for cols in selected_cols)

    # Mini test uses its own time_limit_minutes.
    db_mini = _db({
        "reading_test_attempts": [dict(_SUBMITTED_ATTEMPT, time_spent_seconds=900)],
        "reading_tests": [dict(_TEST_ROW, test_type="mini", time_limit_minutes=20)],
        "reading_passages": _PASSAGES,
        "reading_questions": _QUESTIONS,
    })
    with patch("routers.reading_student.get_supabase_user", new=AsyncMock(return_value=_USER)), \
         patch("routers.reading_student.supabase_admin", db_mini):
        r_mini = _client().get(f"/api/reading/test/attempts/{_ATTEMPT_ID}/review", headers=_AUTH)

    assert r_mini.status_code == 200
    assert r_mini.json()["time_spent_seconds"] == 900
    assert r_mini.json()["time_limit_minutes"] == 20


def test_review_admin_preview_never_returns_fake_time_fields():
    """RD-REVIEW-TIME-1: synthetic admin preview omits/nulls timing fields even
    when the reading_tests row has time_limit_minutes populated."""
    synthetic = {
        "test_id": "t-uuid",
        "_admin_preview": True,
        "status": "submitted",
        "score": None,
        "band_estimate": None,
        "skill_breakdown": {},
        "grading_details": [],
    }
    db = _db({
        "reading_tests": [dict(_TEST_ROW, time_limit_minutes=60)],
        "reading_passages": _PASSAGES,
        "reading_questions": _QUESTIONS,
    })
    with patch("routers.reading_student.supabase_admin", db):
        from routers.reading_student import _assemble_reading_review
        out = _assemble_reading_review(synthetic, None)

    assert out["time_spent_seconds"] is None
    assert out["time_limit_minutes"] is None
    assert out["sitting_id"] is None
