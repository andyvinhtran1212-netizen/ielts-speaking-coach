"""Cổng hoàn thành hợp nhất cho bài course có nhiều dạng bài."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from services import quiz_service as qs


class _Resp:
    def __init__(self, data):
        self.data = data


class _Table:
    def __init__(self, name, state):
        self.name = name
        self.state = state
        self.filters = []
        self.patch = None

    def select(self, *_args, **_kwargs): return self
    def limit(self, *_args): return self
    def order(self, *_args, **_kwargs): return self
    def eq(self, field, value):
        self.filters.append(("eq", field, value))
        return self
    def in_(self, field, values):
        self.filters.append(("in", field, set(str(x) for x in values)))
        return self
    def is_(self, field, value):
        self.filters.append(("is", field, value))
        return self
    def update(self, value):
        self.patch = value
        return self
    def execute(self):
        rows = self.state.get(self.name, [])
        def _match(row):
            for op, k, v in self.filters:
                if op == "eq" and str(row.get(k)) != str(v):
                    return False
                if op == "in" and str(row.get(k)) not in v:
                    return False
                if op == "is" and v == "null" and row.get(k) is not None:
                    return False
            return True
        selected = [row for row in rows if _match(row)]
        if self.patch is not None:
            for row in selected:
                row.update(self.patch)
        return _Resp([dict(row) for row in selected])


def _db(state):
    return type("DB", (), {"table": lambda _self, name: _Table(name, state)})()


def _attempt():
    return {
        "phase": "run", "sessions": ["session-1"], "completed": False,
        "pct": None, "at": None,
        "sections": {"quiz": {"completed": True, "pct": 80,
                                "correct": 8, "total": 10, "duration_sec": 600}},
    }


def test_text_grading_is_strict_but_ignores_presentation_differences():
    key = [{"id": "r1", "answer": "The most peaceful place."},
           {"id": "r2", "answer": "T", "accepted": ["T", "True"]}]
    assert qs._grade_course_section({
        "r1": "  the MOST peaceful place ", "r2": "true",
    }, key) == (2, 2)
    assert qs._grade_course_section({"r1": "a peaceful place", "r2": "T"}, key) == (1, 2)


def test_weights_are_complete_and_normalize_to_exactly_one_hundred():
    required = ["quiz", "writing", "reading"]
    equal = qs._course_section_weights({"content_config": {}}, required)
    assert sum(equal.values()) == 100
    # Override thiếu phần là cấu hình chưa hoàn chỉnh: fallback chia đều, không
    # biến riêng quiz thành 96% trọng số vì các phần thiếu bị mặc định là 1.
    partial = qs._course_section_weights(
        {"content_config": {"section_weights": {"quiz": 50}}}, required)
    assert partial == equal
    custom = qs._course_section_weights({"content_config": {
        "section_weights": {"quiz": 60, "writing": 25, "reading": 15},
    }}, required)
    assert custom == {"quiz": 60.0, "writing": 25.0, "reading": 15.0}
    assert sum(custom.values()) == 100


def _questions(quiz_n: int, writing_n: int) -> list[dict]:
    return ([{"id": f"q-{i}", "type": "mcq"} for i in range(quiz_n)]
            + [{"id": f"w-{i}", "type": "writing"}
               for i in range(writing_n)])


def _extra_meta(*, reading_n: int = 0, listening_n: int = 0) -> dict:
    meta = {}
    if reading_n:
        meta["short_reading"] = {
            "answers": [{"id": f"r-{i}"} for i in range(reading_n)],
        }
    if listening_n:
        meta["short_listening"] = {"solution": {
            "answers": [{"id": f"l-{i}"} for i in range(listening_n)],
        }}
    return meta


def test_hybrid_question_count_policy_matches_course_1_shapes():
    cases = [
        ((90, 10, 0, 0, 0), {"quiz": 70.0, "writing": 30.0}),
        ((90, 10, 10, 0, 0),
         {"quiz": 57.58, "writing": 21.21, "reading": 21.21}),
        ((90, 10, 10, 20, 0),
         {"quiz": 47.12, "writing": 16.35, "reading": 16.35,
          "listening": 20.18}),
        ((90, 10, 10, 20, 12),
         {"quiz": 41.69, "writing": 13.52, "reading": 13.52,
          "listening": 17.04, "pronunciation": 14.23}),
    ]
    for (quiz_n, writing_n, reading_n, listening_n, pronunciation_n), expected in cases:
        pronunciation = ([{"sentences": [f"s-{i}" for i in range(pronunciation_n)]}]
                         if pronunciation_n else [])
        snap = qs.course_section_weight_snapshot(
            questions=_questions(quiz_n, writing_n),
            meta=_extra_meta(reading_n=reading_n, listening_n=listening_n),
            pronunciation_sets=pronunciation,
        )
        assert snap["weight_policy"] == "hybrid_question_count_v1"
        assert snap["section_weights"] == expected
        assert round(sum(snap["section_weights"].values()), 2) == 100


def test_flattened_supplement_rows_never_inflate_the_grammar_quiz_count():
    questions = _questions(90, 10) + [
        {"id": f"r-{i}", "type": "course_reading",
         "counts_toward_mastery": False} for i in range(10)
    ] + [
        {"id": f"l-{i}", "type": "course_listening",
         "counts_toward_mastery": False} for i in range(20)
    ] + [
        {"id": f"p-{i}", "type": "course_pronunciation",
         "counts_toward_mastery": False} for i in range(12)
    ]
    snap = qs.course_section_weight_snapshot(questions=questions)
    assert snap["section_counts"] == {"quiz": 90, "writing": 10}


def test_snapshotted_weights_win_over_retake_question_count():
    assignment = {"content_config": {
        "weight_policy": "hybrid_question_count_v1",
        "section_counts": {"quiz": 90, "writing": 10},
        "section_weights": {"quiz": 70, "writing": 30},
    }}
    # Lượt revision chỉ có 20 câu, nhưng required sections vẫn đọc đúng bản
    # chụp của đề 90+10 lúc giao bài.
    assert qs._course_section_weights(
        assignment, ["quiz", "writing"],
    ) == {"quiz": 70.0, "writing": 30.0}


def test_section_attempt_number_counts_full_runs_not_revisions():
    item = {"mastery": {"attempts": [
        {"phase": "run"}, {"phase": "retake"}, {"phase": "retake"},
        {"phase": "run"},
    ]}}
    assert qs.course_section_attempt_no(item) == 2
    item["mastery"]["active_section_attempt_no"] = 3
    assert qs.course_section_attempt_no(item) == 3


def test_completion_evidence_reads_only_the_active_full_attempt():
    assignment = {"content_config": {
        "weight_policy": "hybrid_question_count_v1",
        "section_counts": {"quiz": 90, "writing": 10, "reading": 10},
        "section_weights": {"quiz": 60, "writing": 20, "reading": 20},
    }}
    state = {
        "course_writing_submissions": [
            {"id": "w-old", "class_assignment_item_id": "item-1", "attempt_no": 1,
             "total": 10, "clean": 1, "duration_sec": 10},
            {"id": "w-new", "class_assignment_item_id": "item-1", "attempt_no": 2,
             "total": 10, "clean": 10, "duration_sec": 20},
        ],
        "course_section_submissions": [
            {"class_assignment_item_id": "item-1", "attempt_no": 1,
             "section": "reading", "total": 10, "correct": 2, "score": 20},
            {"class_assignment_item_id": "item-1", "attempt_no": 2,
             "section": "reading", "total": 10, "correct": 10, "score": 100},
        ],
        "course_pronunciation_submissions": [],
    }
    attempt = {"sections": {"quiz": {"completed": True, "pct": 100}},
               "sessions": ["session-new"]}
    with patch.object(qs, "supabase_admin", _db(state)):
        required, evidence, artifacts = qs._course_completion_evidence(
            bank_id="bank-1", item_id="item-1", user_id="user-1",
            attempt=attempt, assignment=assignment, attempt_no=2,
        )
    assert required == ["quiz", "writing", "reading"]
    assert evidence["writing"]["pct"] == 100
    assert evidence["reading"]["pct"] == 100
    assert artifacts["writing"] == "w-new"


def test_attempt_migration_is_additive_and_versions_every_section_table():
    sql = (Path(__file__).parents[1] / "migrations" /
           "230_course_section_attempts.sql").read_text(encoding="utf-8")
    for table in ("course_writing_submissions", "course_writing_drafts",
                  "course_section_submissions", "course_pronunciation_submissions"):
        assert f"ALTER TABLE {table}" in sql
    assert sql.count("ADD COLUMN IF NOT EXISTS attempt_no") == 4
    assert sql.count("IF NOT EXISTS (") == 4, "backfill phải bỏ qua khi migration chạy lại"
    assert "UNIQUE (class_assignment_item_id, attempt_no, section)" in sql
    assert "DROP TABLE" not in sql and "DROP COLUMN" not in sql


def test_legacy_weight_reconcile_is_scoped_to_the_three_audited_items():
    sql = (Path(__file__).parents[1] / "migrations" /
           "232_reconcile_legacy_course_weight_results.sql").read_text(encoding="utf-8")
    for item_id in (
        "5173a6ec-392a-44aa-b565-da08ca198c1b",
        "be3680b1-8e04-4d95-b3b9-73f38f61ca02",
        "fd2bad7d-8090-4731-b10e-910fe994e893",
    ):
        assert item_id in sql
    assert "72b25b9d-6b66-47cd-91e4-df14aa422459" in sql
    assert "item.updated_at = reconciled.updated_at" in sql
    assert "item.passed_at IS NULL" in sql
    assert "item.submitted_at IS NULL" in sql
    assert "'next_action', 'passed'" in sql
    assert "DROP TABLE" not in sql and "TRUNCATE" not in sql


def test_live_sections_added_after_assignment_do_not_change_in_progress_shape():
    attempt = _attempt()
    assignment = {"id": "asg-1", "content_config": {
        "pass_pct": 80,
        "weight_policy": "hybrid_question_count_v1",
        "section_counts": {"quiz": 90, "writing": 10},
        "section_weights": {"quiz": 70, "writing": 30},
    }}
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": None,
            "submitted_at": None, "score": None,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [assignment],
        # Reading, listening và pronunciation được thêm vào bank sau lúc giao.
        "quiz_banks": [{"id": "bank-1", "meta": _extra_meta(
            reading_n=10, listening_n=20)}],
        "quiz_questions": [
            {"id": "q-1", "bank_id": "bank-1", "type": "mcq"},
            {"id": "w-1", "bank_id": "bank-1", "type": "writing"},
        ],
        "course_pronunciation_sets": [{
            "id": "pron-1", "bank_id": "bank-1", "is_active": True,
        }],
    }
    with patch.object(qs, "supabase_admin", _db(state)):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    assert out["completed"] is False and out["remaining"] == ["writing"]
    assert [row["key"] for row in out["sections"]] == ["quiz", "writing"]


def test_live_sections_removed_after_assignment_do_not_change_completed_result():
    attempt = {
        "phase": "run", "sessions": ["session-1"], "completed": True,
        "pct": 85.0, "at": "finished", "next_action": "passed",
        "duration_sec": 1200,
        "sections": {
            "quiz": {"completed": True, "pct": 85, "weight": 57.58},
            "writing": {"completed": True, "pct": 80, "weight": 21.21},
            "reading": {"completed": True, "pct": 90, "weight": 21.21},
        },
    }
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": "finished",
            "submitted_at": "finished", "score": 85.0,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [{"id": "asg-1", "content_config": {
            "pass_pct": 80,
            "weight_policy": "hybrid_question_count_v1",
            "section_counts": {"quiz": 90, "writing": 10, "reading": 10},
            "section_weights": {"quiz": 57.58, "writing": 21.21,
                                "reading": 21.21},
        }}],
        # Live bank chỉ còn quiz; writing và reading đã bị gỡ sau lúc giao.
        "quiz_banks": [{"id": "bank-1", "meta": {}}],
        "quiz_questions": [{
            "id": "q-1", "bank_id": "bank-1", "type": "mcq",
        }],
    }
    with patch.object(qs, "supabase_admin", _db(state)):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    assert out["completed"] is True and out["passed"] is True
    assert out["pct"] == 85.0
    assert [row["key"] for row in out["sections"]] == [
        "quiz", "writing", "reading",
    ]


def test_incomplete_sections_never_write_a_verdict_or_hand_in():
    attempt = _attempt()
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": None,
            "submitted_at": None, "score": None,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [{"id": "asg-1", "content_config": {"pass_pct": 80}}],
    }
    evidence = {
        "quiz": attempt["sections"]["quiz"],
        "writing": {"completed": True, "pct": 90, "correct": 9, "total": 10,
                    "duration_sec": 500},
    }
    marked = []
    with patch.object(qs, "supabase_admin", _db(state)), \
         patch.object(qs, "_course_completion_evidence", return_value=(
             ["quiz", "writing", "reading", "listening", "pronunciation"],
             evidence, {"quiz": "session-1", "writing": "writing-1"},
         )), \
         patch.object(qs, "mark_item_submitted", side_effect=lambda *a, **k: marked.append(k)):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    assert out["completed"] is False and out["passed"] is None and out["pct"] is None
    assert out["remaining"] == ["reading", "listening", "pronunciation"]
    assert state["class_assignment_items"][0]["score"] is None
    assert state["class_assignment_items"][0]["passed_at"] is None
    assert marked == []


def test_all_sections_are_weighted_then_passed_and_hand_in_once():
    attempt = _attempt()
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": None,
            "submitted_at": None, "score": None,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [{"id": "asg-1", "content_config": {
            "pass_pct": 80,
            "section_weights": {"quiz": 40, "writing": 20, "reading": 15,
                                "listening": 15, "pronunciation": 10},
        }}],
    }
    evidence = {
        "quiz": attempt["sections"]["quiz"],
        "writing": {"completed": True, "pct": 90, "correct": 9, "total": 10,
                    "duration_sec": 500},
        "reading": {"completed": True, "pct": 100, "correct": 10, "total": 10,
                    "duration_sec": 300},
        "listening": {"completed": True, "pct": 60, "correct": 12, "total": 20,
                      "duration_sec": 400},
        "pronunciation": {"completed": True, "pct": 70, "correct": None, "total": None,
                          "duration_sec": 700},
    }
    marked = []
    with patch.object(qs, "supabase_admin", _db(state)), \
         patch.object(qs, "_course_completion_evidence", return_value=(
             list(evidence), evidence, {"quiz": "session-1", "writing": "writing-1"},
         )), \
         patch.object(qs, "mark_item_submitted", side_effect=lambda *a, **k: marked.append(k) or True):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    # 80*40% + 90*20% + 100*15% + 60*15% + 70*10% = 81
    assert out["completed"] is True and out["passed"] is True and out["pct"] == 81.0
    assert out["duration_sec"] == 2500
    assert state["class_assignment_items"][0]["score"] == 81.0
    assert state["class_assignment_items"][0]["passed_at"]
    assert marked[0]["artifact_kind"] == "quiz_session"


def test_single_attempt_multisection_hands_in_result_without_mastery_retry():
    attempt = _attempt()
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": None,
            "submitted_at": None, "score": None,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [{"id": "asg-1", "content_config": {
            "completion_mode": "single_attempt", "pass_pct": 80,
            "section_weights": {"quiz": 50, "writing": 50},
        }}],
    }
    evidence = {
        "quiz": attempt["sections"]["quiz"],
        "writing": {"completed": True, "pct": 20, "correct": 2, "total": 10,
                    "duration_sec": 500},
    }
    marked = []
    with patch.object(qs, "supabase_admin", _db(state)), \
         patch.object(qs, "_course_completion_evidence", return_value=(
             ["quiz", "writing"], evidence,
             {"quiz": "session-1", "writing": "writing-1"},
         )), \
         patch.object(qs, "mark_item_submitted",
                      side_effect=lambda *a, **k: marked.append(k) or True):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    assert out["completed"] is True and out["pct"] == 50.0
    assert out["passed"] is None and out["next_action"] == "completed"
    assert out["result_only"] is True
    assert state["class_assignment_items"][0]["passed_at"] is None
    assert state["class_assignment_items"][0]["score"] == 50.0
    assert marked and marked[0]["score"] == 50.0


def test_single_attempt_completed_refresh_repairs_missing_receipt():
    attempt = _attempt()
    attempt["sections"]["quiz"]["weight"] = 50.0
    attempt["sections"]["writing"] = {
        "completed": True, "pct": 20, "correct": 2, "total": 10,
        "duration_sec": 500, "weight": 50.0,
    }
    attempt.update({"completed": True, "pct": 50.0,
                    "next_action": "completed"})
    state = {
        "class_assignment_items": [{
            "id": "item-1", "assignment_id": "asg-1", "passed_at": None,
            "submitted_at": None, "score": 50.0,
            "mastery": {"attempts": [attempt]}, "updated_at": "t0",
        }],
        "class_assignments": [{"id": "asg-1", "content_config": {
            "completion_mode": "single_attempt", "pass_pct": 80,
            "section_weights": {"quiz": 50, "writing": 50},
        }}],
    }
    evidence = {
        "quiz": attempt["sections"]["quiz"],
        "writing": {"completed": True, "pct": 20, "correct": 2,
                    "total": 10, "duration_sec": 500},
    }
    marked = []
    with patch.object(qs, "supabase_admin", _db(state)), \
         patch.object(qs, "_course_completion_evidence", return_value=(
             ["quiz", "writing"], evidence,
             {"quiz": "session-1", "writing": "writing-1"},
         )), \
         patch.object(qs, "mark_item_submitted",
                      side_effect=lambda *a, **k: marked.append(k) or True):
        out = qs.refresh_course_completion(
            user_id="user-1", bank_id="bank-1", item_id="item-1",
        )

    assert out["next_action"] == "completed" and out["result_only"] is True
    assert marked == [{
        "item_id": "item-1", "artifact_kind": "quiz_session",
        "artifact_id": "session-1", "score": 50.0,
    }]


def test_migration_is_additive_rls_protected_and_keeps_answer_snapshot():
    sql = (Path(__file__).parents[1] / "migrations" /
           "226_course_multisection_results.sql").read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS course_section_submissions" in sql
    assert "UNIQUE (class_assignment_item_id, section)" in sql
    assert "answer_key" in sql and "content_snapshot" in sql and "duration_sec" in sql
    assert "ADD COLUMN IF NOT EXISTS content_snapshot JSONB" in sql
    assert "WHERE content_snapshot IS NULL" in sql
    assert "ALTER COLUMN content_snapshot SET DEFAULT '{}'::jsonb" in sql
    assert "ALTER COLUMN content_snapshot SET NOT NULL" in sql
    assert "DROP CONSTRAINT IF EXISTS course_section_submissions_snapshot_object" in sql
    assert "VALIDATE CONSTRAINT course_section_submissions_snapshot_object" in sql
    assert "ENABLE ROW LEVEL SECURITY" in sql
    assert "REVOKE ALL ON TABLE public.course_section_submissions" in sql
    assert "FROM PUBLIC, anon, authenticated" in sql
    assert "GRANT ALL ON TABLE public.course_section_submissions TO service_role" in sql
    for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE",
                      "REFERENCES", "TRIGGER"):
        assert f"('{privilege}')" in sql
    assert "ON DELETE SET NULL" in sql
    assert "course_section_submissions c" in sql
    assert "course_pronunciation_submissions p" in sql
    assert "DROP TABLE" not in sql and "DROP COLUMN" not in sql


def test_writing_only_mastery_maps_retake_to_retry_full_and_recovers_stale_rows():
    sections = {"writing": {"completed": True, "pct": 75.0, "correct": 9, "total": 12, "weight": 100.0}}
    assert qs.course_mastery_next_action(75.0, 80, sections) == "retry_full"
    assert qs._recorded_next_action({
        "phase": "run", "pct": 75.0, "completed": True, "next_action": "retake",
        "sections": sections,
    }, 80) == "retry_full"

    stuck_item = {
        "id": "item-sl-s06", "assignment_id": "asg-1", "passed_at": None,
        "submitted_at": "2026-12-07T09:50:44Z",
        "mastery": {"threshold": 80, "section_attempt_pending": False, "attempts": [{
            "phase": "run", "pct": 75.0, "completed": True, "attempt_no": 1,
            "next_action": "retake", "sections": sections,
        }]},
    }
    asg = {"status": "published", "content_config": {"completion_mode": "mastery", "pass_pct": 80}}
    assert qs.course_assignment_action(stuck_item, asg) == "retry_full"

    pending_item = {
        **stuck_item,
        "mastery": {**stuck_item["mastery"], "active_section_attempt_no": 2, "section_attempt_pending": True},
    }
    assert qs.course_assignment_action(pending_item, asg) == "continue"


def test_course_verdict_empty_session_ids_handles_writing_only_and_rejects_quiz():
    import pytest
    from fastapi import HTTPException

    state = {"class_assignments": [{"id": "asg-1", "content_config": {
        "weight_policy": "hybrid_question_count_v1",
        "section_counts": {"writing": 12}, "section_weights": {"writing": 100},
    }}]}
    with patch.object(qs, "supabase_admin", _db(state)), \
         patch.object(qs, "_assignment_item_for", return_value={"id": "it-1", "assignment_id": "asg-1"}), \
         patch.object(qs, "refresh_course_completion", return_value={"completed": True, "next_action": "retry_full"}) as ref:
        out = qs.course_verdict(user_id="u-1", bank_id="b-1", session_ids=[])
    assert out == {"completed": True, "next_action": "retry_full"}
    ref.assert_called_once()

    quiz_state = {"class_assignments": [{"id": "asg-2", "content_config": {
        "weight_policy": "hybrid_question_count_v1",
        "section_counts": {"quiz": 10, "writing": 2},
    }}]}
    with patch.object(qs, "supabase_admin", _db(quiz_state)), \
         patch.object(qs, "_assignment_item_for", return_value={"id": "it-2", "assignment_id": "asg-2"}):
        with pytest.raises(HTTPException) as err:
            qs.course_verdict(user_id="u-1", bank_id="b-2", session_ids=[])
    assert err.value.status_code == 422


def test_writing_attempt_no_guard_and_broken_evidence_and_closed_review():
    import pytest
    from fastapi import HTTPException

    item_att2 = {"id": "it-1", "assignment_id": "asg-1", "mastery": {"active_section_attempt_no": 2}}
    with patch.object(qs, "_bank_meta_or_404", return_value={"id": "b-1"}), \
         patch.object(qs, "_assignment_item_for", return_value=item_att2):
        with pytest.raises(HTTPException) as err:
            qs.save_course_writing_draft(
                user_id="u-1", bank_id="b-1", answers={"q1": "old"}, expected_attempt_no=1,
            )
        assert err.value.status_code == 409
        with pytest.raises(HTTPException) as err_omitted:
            qs.save_course_writing_draft(
                user_id="u-1", bank_id="b-1", answers={"q1": "old"},
            )
        assert err_omitted.value.status_code == 409

    # M2: broken writing row (ok=None) must not count as completed evidence
    broken_state = {
        "course_writing_submissions": [{
            "id": "w-broken", "class_assignment_item_id": "it-1", "attempt_no": 1,
            "total": 12, "clean": 0, "duration_sec": 100, "graded_at": "2026-12-07T00:00:00Z",
            "items": [{"qid": "q1", "ok": None}],
        }],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    }
    with patch.object(qs, "supabase_admin", _db(broken_state)):
        _, results, _ = qs._course_completion_evidence(
            bank_id="b-1", item_id="it-1", user_id="u-1", attempt=None,
            assignment={"content_config": {
                "weight_policy": "hybrid_question_count_v1", "section_counts": {"writing": 12},
            }},
            attempt_no=1,
        )
    assert "writing" not in results

    # M3 + Claude M1: failed writing-only item without submitted_at stays reviewable after due_at
    closed_asg = {
        "id": "asg-1", "status": "published", "due_at": "2020-01-01T00:00:00Z",
        "content_config": {
            "completion_mode": "mastery", "pass_pct": 80,
            "weight_policy": "hybrid_question_count_v1", "section_counts": {"writing": 12},
        },
    }
    failed_item = {
        "id": "it-1", "assignment_id": "asg-1", "passed_at": None, "submitted_at": None,
        "mastery": {"attempts": [{
            "phase": "run", "pct": 75.0, "completed": True, "next_action": "retry_full",
            "sections": {"writing": {"completed": True, "pct": 75.0, "weight": 100.0}},
        }]},
    }
    assert qs.course_assignment_action(failed_item, closed_asg) == "review"
    with patch.object(qs, "supabase_admin", _db({"class_assignments": [closed_asg]})), \
         patch.object(qs, "_assignment_item_for", return_value=None), \
         patch.object(qs, "_assignment_item_for_review", return_value=failed_item):
        out = qs.course_verdict(user_id="u-1", bank_id="b-1", session_ids=[])
    assert out["next_action"] == "review" and out["retry_closed"] is True

    # Claude M1: timed writing-only item with expired timer blocks full-retry
    expired_timed = {
        **failed_item,
        "opened_at": "2020-01-01T00:00:00Z",
        "timed_limit_minutes": 10,
        "timed_expires_at": "2020-01-01T00:10:00Z",
        "content_config": {"completion_mode": "mastery", "pass_pct": 80, "time_limit_minutes": 10},
    }
    with patch.object(qs, "_assignment_item_for", return_value=expired_timed):
        with pytest.raises(HTTPException) as timed_err:
            qs.begin_course_full_retry(user_id="u-1", bank_id="b-1")
    assert timed_err.value.status_code == 409

    # Real _assignment_item_for_review on past-due untimed item with submitted_at=None
    review_state = {
        "students": [{"id": "stu-1", "user_id": "u-1"}],
        "class_assignments": [{
            **closed_asg, "skill": "course", "content_id": "b-1",
            "cohort_id": "coh-1", "publish_at": None, "created_at": "2020-01-01T00:00:00Z",
        }],
        "class_assignment_items": [{**failed_item, "student_id": "stu-1"}],
    }
    with patch.object(qs, "supabase_admin", _db(review_state)), \
         patch.object(qs, "active_cohort_ids_for_student", return_value={"coh-1"}), \
         patch.object(qs, "_archived_cohort_rows", return_value={}):
        found = qs._assignment_item_for_review("b-1", "u-1", "it-1")
    assert found is not None and found["id"] == "it-1"

    # Codex R3: opened Attempt 2 unsubmitted at deadline still shows Attempt 1 graded result
    att2_closed_item = {
        **failed_item,
        "mastery": {**failed_item["mastery"], "active_section_attempt_no": 2, "section_attempt_pending": True},
    }
    state_att2 = {
        "quiz_questions": [{"qid": "q1", "prompt": "p", "explain": "e", "points": 1, "item_key": "k", "subtype": "s", "order": 1}],
        "course_writing_submissions": [{
            "id": "w-1", "class_assignment_item_id": "it-1", "attempt_no": 1,
            "total": 12, "clean": 9, "graded_at": "2026-12-07T09:50:44Z",
            "items": [{"qid": "q1", "ok": True, "answer": "a"}],
        }],
        "course_writing_drafts": [],
    }
    with patch.object(qs, "supabase_admin", _db(state_att2)), \
         patch.object(qs, "_assignment_item_for_review", return_value=att2_closed_item), \
         patch.object(qs, "_bank_meta_for_review_or_404", return_value={"id": "b-1", "meta": {}}), \
         patch.object(qs, "_lab_assignment_open", return_value=False):
        w_state = qs.course_writing_state(user_id="u-1", bank_id="b-1", assignment_item_id="it-1")
    assert w_state["submitted"] is True and w_state["attempt_no"] == 1

    # R5 M1 (staging audit): unfinished Attempt 2 ledger entry does not hide Attempt 1 after due_at
    att2_incomplete_item = {
        **failed_item,
        "mastery": {
            "active_section_attempt_no": 2,
            "section_attempt_pending": True,
            "attempts": [
                failed_item["mastery"]["attempts"][0],
                {"attempt_no": 2, "completed": False, "pct": None, "sections": {}},
            ],
        },
    }
    assert qs.course_assignment_action(att2_incomplete_item, closed_asg, writing_expected=True) == "review"
    with patch.object(qs, "supabase_admin", _db({"class_assignments": [closed_asg]})), \
         patch.object(qs, "_assignment_item_for", return_value=None), \
         patch.object(qs, "_assignment_item_for_review", return_value=att2_incomplete_item):
        r5_verdict = qs.course_verdict(user_id="u-1", bank_id="b-1", session_ids=[])
    assert r5_verdict["pct"] == 75.0
    assert r5_verdict["next_action"] == "review" and r5_verdict["retry_closed"] is True

    # R5 M2 (dual audit): Sentence Lab closed Attempt 1 fallback sets read_only_fallback=True,
    # keeps revision_open=False, revision_done=False, and hides explain
    lab_bank = {"id": "b-1", "meta": {"sentence_lab": {"kind": "sentence_lab_v1", "session_id": "S06"}}}
    lab_state_att2 = {
        **state_att2,
        "quiz_questions": [{
            "qid": "q1", "bank_id": "b-1", "type": "writing", "prompt": "p",
            "explain": "e", "points": 1, "item_key": "k", "subtype": "s", "order": 1,
        }],
    }
    with patch.object(qs, "supabase_admin", _db(lab_state_att2)), \
         patch.object(qs, "_assignment_item_for_review", return_value=att2_closed_item), \
         patch.object(qs, "_bank_meta_for_review_or_404", return_value=lab_bank), \
         patch.object(qs, "_lab_assignment_open", return_value=False):
        lab_state = qs.course_writing_state(user_id="u-1", bank_id="b-1", assignment_item_id="it-1")
    assert lab_state["submitted"] is True and lab_state["attempt_no"] == 1
    assert lab_state["sentence_lab"]["read_only_fallback"] is True
    assert lab_state["sentence_lab"]["revision_open"] is False
    assert lab_state["sentence_lab"]["revision_done"] is False
    assert len(lab_state["questions"]) == 1
    assert "explain" not in lab_state["questions"][0]
    assert "explain" not in lab_state["submission"]["items"][0]

    # Partial Attempt 2 row (ok=None) triggers fallback to valid Attempt 1, and finalized
    # Attempt 1 under read_only_fallback=True still hides explain
    partial_att2_lab_state = {
        **lab_state_att2,
        "quiz_questions": [{
            "qid": "q1", "bank_id": "b-1", "type": "writing", "prompt": "p",
            "explain": "secret", "points": 1, "item_key": "k", "subtype": "s", "order": 1,
        }],
        "course_writing_submissions": [
            {
                "id": "w-1", "class_assignment_item_id": "it-1", "attempt_no": 1,
                "total": 12, "clean": 9, "graded_at": "2026-12-07T09:50:44Z",
                "items": [{"qid": "q1", "ok": True, "answer": "a", "revision": None, "explain": "secret"}],
            },
            {
                "id": "w-2-partial", "class_assignment_item_id": "it-1", "attempt_no": 2,
                "total": 12, "clean": 0, "graded_at": None,
                "items": [{"qid": "q1", "ok": None, "answer": "b"}],
            },
        ],
    }
    with patch.object(qs, "supabase_admin", _db(partial_att2_lab_state)), \
         patch.object(qs, "_assignment_item_for_review", return_value=att2_closed_item), \
         patch.object(qs, "_bank_meta_for_review_or_404", return_value=lab_bank), \
         patch.object(qs, "_lab_assignment_open", return_value=False):
        partial_fb = qs.course_writing_state(user_id="u-1", bank_id="b-1", assignment_item_id="it-1")
    assert partial_fb["submitted"] is True and partial_fb["attempt_no"] == 1
    assert partial_fb["sentence_lab"]["read_only_fallback"] is True
    assert "explain" not in partial_fb["questions"][0]
    assert "explain" not in partial_fb["submission"]["items"][0]
