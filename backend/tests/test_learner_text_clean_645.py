"""Mục 645 (D-776): COURSE-WHY-WRONG-INTERNAL-CODES-1.

Verifies `strip_trap_code` across edge cases, all 30 real M30 `.jsonl` banks
(8,100 distractor reasons), and all three learner-facing call sites.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from services.grammar_lesson_content import PRACTICE_ROOT, public_lesson
from services.learner_text_clean import strip_trap_code
from services.quiz_service import analytics, sessions

_TRAP_CODE_RE = re.compile(r"\(N[1-6]\)")


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("ghép modal với động từ đã chia, sai vì sau modal là nguyên mẫu (N2)",
         "ghép modal với động từ đã chia, sai vì sau modal là nguyên mẫu"),
        ("sai vì thiếu giới từ (N3).", "sai vì thiếu giới từ."),
        ("sai vì thừa mạo từ (N1)  ", "sai vì thừa mạo từ"),
        ("chỉ bỏ đúng một mã cuối (N1) (N2)", "chỉ bỏ đúng một mã cuối (N1)"),
        ("RÀNG BUỘC 1 — phải chia số ít (N4)", "RÀNG BUỘC 1 — phải chia số ít"),
        ("Danh từ [U] không đi với [C] (N5)", "Danh từ [U] không đi với [C]"),
        ("Đeo khẩu trang N95.", "Đeo khẩu trang N95."),
        ("Khí gây cười (N2O)", "Khí gây cười (N2O)"),
        ("Lỗi (N2) thường gặp ở giữa câu.", "Lỗi (N2) thường gặp ở giữa câu."),
        ("Không có mã (N7)", "Không có mã (N7)"),
        ("", ""),
        (None, None),
    ],
)
def test_strip_trap_code_edge_cases(raw, expected):
    assert strip_trap_code(raw) == expected


def test_strip_trap_code_cleans_all_30_m30_jsonl_banks():
    bank_dir = Path(PRACTICE_ROOT) / "v3-banks"
    files = sorted(bank_dir.glob("*.jsonl"))
    assert len(files) == 30
    seen = 0
    for path in files:
        for line in path.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            record = json.loads(line)
            for reason in record.get("bay") or []:
                if not isinstance(reason, str) or not reason:
                    continue
                cleaned = strip_trap_code(reason)
                assert not re.search(r"\(N[1-6]\)\.?\s*$", cleaned), (path.name, reason, cleaned)
                seen += 1
    assert seen == 8100


def test_sessions_why_wrong_strips_trailing_code():
    inserted = [{
        "client_id": "c1",
        "session_id": "sess-1",
        "user_id": "u1",
        "qid": "q1",
        "answer_given": "1",
    }]
    keys = {"q1": {"answer": 0, "why_wrong": {"1": "nhầm thì (N2)"}, "explain": "Giải thích"}}
    out = sessions._course_attempt_feedback(
        bank_id="b1",
        session_id="sess-1",
        user_id="u1",
        client_ids=["c1"],
        inserted=inserted,
        keys=keys,
    )
    assert out == [{
        "qid": "q1",
        "client_id": "c1",
        "is_correct": False,
        "answer": 0,
        "why_wrong": "nhầm thì",
        "explain": "Giải thích",
    }]


def test_analytics_report_strips_trailing_code_and_handles_none(monkeypatch):
    tables = {
        "class_assignment_items": [{"id": "item-1", "mastery": {"threshold": 80, "attempts": []}}],
        "quiz_sessions": [{
            "id": "s1", "user_id": "u1", "kind": "run",
            "class_assignment_item_id": "item-1", "duration_sec": 30,
            "ended_at": "2026-12-01T00:00:05Z",
        }],
        "quiz_attempts": [
            {"session_id": "s1", "qid": "q1", "is_correct": False, "answer_given": "1",
             "response_time_ms": 1000, "created_at": "2026-12-01T00:00:01Z"},
            {"session_id": "s1", "qid": "q2", "is_correct": False, "answer_given": "1",
             "response_time_ms": 1000, "created_at": "2026-12-01T00:00:02Z"},
        ],
        "quiz_questions": [
            {"qid": "q1", "type": "mcq", "subtype": "mcq", "prompt": "Q1",
             "options": ["A", "B"], "answer": 0, "explain": "E1",
             "why_wrong": {"1": "RÀNG BUỘC 2 — sai số ít (N3)."},
             "item_key": "k1", "counts_toward_mastery": True, "order": 1},
            {"qid": "q2", "type": "mcq", "subtype": "mcq", "prompt": "Q2",
             "options": ["A", "B"], "answer": 0, "explain": "E2",
             "why_wrong": {},
             "item_key": "k2", "counts_toward_mastery": True, "order": 2},
        ],
    }
    monkeypatch.setattr(analytics, "_course_review_gate", lambda *_a, **_k: None)
    monkeypatch.setattr(analytics, "_bank_meta_for_review_or_404", lambda *_a, **_k: {"id": "b1", "title": "Bank"})
    monkeypatch.setattr(analytics, "_assignment_item_for_review", lambda *_a, **_k: {"id": "item-1"})
    monkeypatch.setattr(analytics, "_report_pages", lambda table, *_a, **_k: tables.get(table, []))
    monkeypatch.setattr(analytics, "_course_attempt_history", lambda *_a, **_k: [])
    monkeypatch.setattr(analytics, "_recorded_next_action", lambda *_a, **_k: None)
    monkeypatch.setattr(analytics, "course_required_sections", lambda *_a, **_k: [])

    report = analytics.course_answer_report(
        user_id="u1", bank_id="b1", assignment_item_id="item-1",
    )
    by_qid = {r["qid"]: r["why_wrong"] for r in report["questions"]}
    assert by_qid["q1"] == "RÀNG BUỘC 2 — sai số ít."
    assert by_qid["q2"] is None


def test_public_lesson_strips_trap_codes_preserving_length_and_empty_slots():
    lesson = {
        "focus": "Modal",
        "questions": [{
            "id": "m1",
            "type": "mcq",
            "prompt": "Choose",
            "options": ["go", "went"],
            "correct_index": 0,
            "explanation": "RÀNG BUỘC 1 — sau modal là V0.",
            "distractor_explanations": ["", "dùng quá khứ sau modal (N2)"],
        }],
    }
    after = public_lesson(lesson, {"m1": {"selected_index": 1, "is_correct": False}})["questions"][0]
    assert after["distractor_explanations"] == ["", "dùng quá khứ sau modal"]
    assert after["explanation"] == "RÀNG BUỘC 1 — sau modal là V0."
