"""Mục 948 (D-1225): LISTENING-MULTI-KEY-FORM-GATE-1.

Validates that mcq_multi answer keys at import time (parse_fulltest,
parse_drill), structural audit (listening_audit.structural_checks), and the
admin single-question edit endpoint match what listening_test_grader's
`_expected_letters` can actually score.
"""

from __future__ import annotations

import asyncio
import copy

import pytest
from fastapi import HTTPException

from routers.listening import QuestionEditRequest
from routers.listening import admin_audit as admin_audit_mod
from services import listening_audit as audit
from services import listening_drill_import as drill
from services import listening_fulltest_import as imp
from services.listening_test_grader import collect_answer_key, grade_attempt
from tests.test_listening_fulltest_import import _mini_multi_and_matching_pack


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _choose_three_pack(q1_ans: str, q2_ans: str, q3_ans: str):
    qp = (
        "# Test ID: ILR-LIS-948-T3\n"
        "# Title: Synthetic Choose THREE\n\n"
        "## SECTION 1\n\n"
        "### Questions 1-3\n"
        "**List of steps:**\n"
        "   - **A** Option A\n"
        "   - **B** Option B\n"
        "   - **C** Option C\n"
        "   - **D** Option D\n"
        "   - **E** Option E\n\n"
        "> **Questions 1, 2 and 3**\n"
        "> Choose **THREE** letters, A-E.\n"
        "> Which **THREE** options are mentioned?\n\n"
        "**1.** ___________\n"
        "**2.** ___________\n"
        "**3.** ___________\n"
    )
    qak_rows = "\n".join(
        f"| **{idx}.** {ans} |" for idx, ans in [(1, q1_ans), (2, q2_ans), (3, q3_ans)]
    )
    sol_blocks = "\n\n".join(
        f"### Q{idx}\n"
        f"**Answer:** {ans}\n"
        f"**🔊 Re-listen:** [Nghe](audio://full_test.mp3?start={idx * 10}.0&end={idx * 10 + 5}.0&q={idx}&section=S1)\n"
        f"**Vì sao đúng:** Giải thích câu {idx}.\n"
        f"**📜 Script:** Speaker says (Q{idx})."
        for idx, ans in [(1, q1_ans), (2, q2_ans), (3, q3_ans)]
    )
    transcript = "\n\n".join(f"**Speaker:** Paragraph for (Q{idx})." for idx in range(1, 4))
    sol = (
        f"## Quick Answer Key\n\n| Section 1 |\n|---|\n{qak_rows}\n\n"
        f"{sol_blocks}\n\n# Transcript (bản đọc)\n\n## SECTION 1\n\n{transcript}\n"
    )
    tim = {
        "full_test": {"section_offsets": {"S1": 0.0}},
        "sections": [{
            "id": "S1",
            "questions": {str(idx): {"start": float(idx * 10), "end": float(idx * 10 + 5)} for idx in range(1, 4)},
            "turns": [{"start": float(idx * 10), "end": float(idx * 10 + 5)} for idx in range(1, 4)],
        }],
    }
    return qp, sol, tim


def _drill_multi_source(answers: list[dict]) -> dict:
    return {
        "test_id": "DRL-948-MULTI",
        "title": "Drill 948 mcq_multi",
        "sections": [{
            "section_number": 1,
            "transcript": [{"speaker": "A", "text": "Sample line."}],
            "question_blocks": [{
                "block_id": "b1",
                "render": "mcq_multi",
                "select": len(answers),
                "qnums": [a["qnum"] for a in answers],
                "instruction": "Choose TWO letters, A-E.",
                "options": [
                    {"letter": ltr, "text": f"Option {ltr}"} for ltr in ("A", "B", "C", "D", "E")
                ],
                "answers": answers,
            }],
        }],
    }


def _multi_exercise_rows(answers: list[dict]) -> tuple[dict, dict, dict]:
    ex = {
        "id": "ex-multi-1",
        "content_id": "c-1",
        "order_num": 1,
        "updated_at": "2026-12-25T04:00:00+00:00",
        "payload": {
            "template_kind": "mcq_multi",
            "metadata": {
                "match_options": [
                    {"letter": ltr, "text": f"Option {ltr}"} for ltr in ("A", "B", "C", "D", "E")
                ],
                "letter_options": ["A", "B", "C", "D", "E"],
            },
            "questions": [
                {"q_num": a["q_num"], "prompt": f"Choice {a['q_num']}"} for a in answers
            ],
            "answers": copy.deepcopy(answers),
            "audio_windows": {
                str(a["q_num"]): {"start": 1.0, "end": 5.0, "section": "S1"} for a in answers
            },
            "solutions": {
                str(a["q_num"]): {"why_correct": "ok", "answer": a["answer"]} for a in answers
            },
        },
    }
    content = {
        "id": "c-1",
        "test_id": "t-1",
        "section_num": 1,
        "updated_at": "2026-12-25T04:00:00+00:00",
        "transcript": "Speaker line.",
        "audio_duration_seconds": 120,
    }
    test = {
        "id": "t-1",
        "test_id": "T-948",
        "status": "draft",
        "test_type": "mini",
        "metadata": {},
        "full_audio_duration_seconds": 120,
    }
    return ex, content, test


class _MultiEditStub:
    def __init__(self, ex: dict, content: dict, test: dict):
        self.ex = copy.deepcopy(ex)
        self.content = content
        self.test = test
        self.last_update = None

    def table(self, name: str):
        stub = self

        class _Q:
            def __init__(self):
                self._upd = None

            def select(self, *a, **k): return self
            def eq(self, *a, **k): return self
            def in_(self, *a, **k): return self
            def limit(self, *a, **k): return self

            def update(self, data):
                self._upd = data
                return self

            def execute(self):
                if name == "listening_exercises":
                    if self._upd is not None:
                        stub.last_update = copy.deepcopy(self._upd)
                        stub.ex["payload"] = copy.deepcopy(self._upd["payload"])
                        stub.ex["updated_at"] = self._upd["updated_at"]
                    return type("R", (), {"data": [copy.deepcopy(stub.ex)]})()
                if name == "listening_content":
                    return type("R", (), {"data": [stub.content]})()
                if name == "listening_tests":
                    return type("R", (), {"data": [stub.test]})()
                return type("R", (), {"data": []})()

        return _Q()


def _call_edit(monkeypatch, stub: _MultiEditStub, q_num: int, body: dict):
    async def _ok(_a): return {"id": "admin"}
    monkeypatch.setattr(admin_audit_mod, "require_admin", _ok)
    monkeypatch.setattr(admin_audit_mod, "supabase_admin", stub)
    return _run(admin_audit_mod.admin_edit_exercise_question(
        exercise_id=stub.ex["id"],
        q_num=q_num,
        body=QuestionEditRequest(**body),
        authorization="Bearer admin",
    ))


# ── 1. parse_fulltest ──────────────────────────────────────────────────────

@pytest.mark.parametrize(
    "q1_ans,q2_ans,label",
    [
        ("A/D", "A/D", "slash"),
        ("A / D", "A / D", "spaced_slash"),
        ("A D", "A D", "space"),
        ("A; D", "A; D", "semicolon"),
        ("A", "A", "duplicate_single"),
        ("A, D", "B, D", "mismatched_sets"),
        ("A, D", "A", "mixed_set_and_single"),
        ("A/D", "B", "slash_next_to_single"),
    ],
)
def test_fulltest_rejects_unreadable_mcq_multi_keys(q1_ans, q2_ans, label):
    qp, sol, tim = _mini_multi_and_matching_pack(q1_ans=q1_ans, q2_ans=q2_ans)
    res = imp.parse_fulltest(qp, sol, tim)
    assert not res.ok, label
    group_errors = [e for e in res.errors if "Câu 1-2:" in e and "mcq_multi" in e]
    assert len(group_errors) == 1, (label, res.errors)


@pytest.mark.parametrize(
    "q1_ans,q2_ans,expected_picks",
    [
        ("A, D", "A, D", ["A", "D"]),
        ("(A, D)", "(A, D)", ["A", "D"]),
        ("A, D", "D, A", ["A", "D"]),
        ("A", "D", ["A", "D"]),
    ],
)
def test_fulltest_accepts_valid_mcq_multi_keys_and_grades_full_score(q1_ans, q2_ans, expected_picks):
    qp, sol, tim = _mini_multi_and_matching_pack(
        q1_ans=q1_ans, q2_ans=q2_ans, q3_ans="C", q4_ans="A", q5_ans="E"
    )
    res = imp.parse_fulltest(qp, sol, tim)
    assert res.ok, res.errors

    sections = imp.build_section_persistence(res, qp)
    exercise_rows = [ex for sec in sections for ex in sec["exercise_rows"]]
    ak = collect_answer_key(exercise_rows)
    user_answers = [
        {"q_num": 1, "user_answer": expected_picks[0]},
        {"q_num": 2, "user_answer": expected_picks[1]},
        {"q_num": 3, "user_answer": "C"},
        {"q_num": 4, "user_answer": "A"},
        {"q_num": 5, "user_answer": "E"},
    ]
    graded = grade_attempt(user_answers, ak)
    assert graded["score"] == 5, graded


def test_fulltest_accepts_choose_three_and_grades_full_score():
    for keys in (("A, C, E", "A, C, E", "A, C, E"), ("A", "C", "E")):
        qp, sol, tim = _choose_three_pack(*keys)
        res = imp.parse_fulltest(qp, sol, tim)
        assert res.ok, (keys, res.errors)
        exercise_rows = [ex for sec in imp.build_section_persistence(res, qp) for ex in sec["exercise_rows"]]
        ak = collect_answer_key(exercise_rows)
        graded = grade_attempt(
            [
                {"q_num": 1, "user_answer": "E"},
                {"q_num": 2, "user_answer": "A"},
                {"q_num": 3, "user_answer": "C"},
            ],
            ak,
        )
        assert graded["score"] == 3, (keys, graded)


# ── 2. parse_drill ─────────────────────────────────────────────────────────

def test_parse_drill_accepts_parenthesized_whole_set_with_auto_alt():
    src = _drill_multi_source([
        {"qnum": 1, "answer": "(A, D)"},
        {"qnum": 2, "answer": "(A, D)"},
    ])
    res = drill.parse_drill(src)
    assert not res.errors, res.errors
    assert res.exercise_rows[0]["payload"]["answers"][0]["alternatives"] == ["A, D"]


@pytest.mark.parametrize(
    "ans_list,label",
    [
        ([{"qnum": 1, "answer": "A/D"}, {"qnum": 2, "answer": "A/D"}], "slash"),
        ([{"qnum": 1, "answer": "A D"}, {"qnum": 2, "answer": "A D"}], "space"),
        ([{"qnum": 1, "answer": "A; D"}, {"qnum": 2, "answer": "A; D"}], "semicolon"),
        ([{"qnum": 1, "answer": "A"}, {"qnum": 2, "answer": "A"}], "duplicate_single"),
        ([{"qnum": 1, "answer": "A, D"}, {"qnum": 2, "answer": "B, D"}], "mismatched"),
        ([{"qnum": 1, "answer": "A", "accept": ["D"]}, {"qnum": 2, "answer": "B"}], "alt_next_to_single"),
    ],
)
def test_parse_drill_rejects_unreadable_mcq_multi_keys(ans_list, label):
    res = drill.parse_drill(_drill_multi_source(ans_list))
    group_errors = [e for e in res.errors if "Câu 1-2:" in e and "mcq_multi" in e]
    assert len(group_errors) == 1, (label, res.errors)


# ── 3. structural_checks (listening_audit.py) ──────────────────────────────

def test_structural_checks_attaches_multi_key_unreadable_to_every_question_in_group():
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A D", "alternatives": []},
        {"q_num": 22, "answer": "A D", "alternatives": []},
    ])
    h = audit.hydrate_test(test, [content], [ex])
    issues = [i for i in audit.structural_checks(h) if i["code"] == "multi_key_unreadable"]
    assert sorted(i["q_num"] for i in issues) == [21, 22]


def test_structural_checks_skips_self_check_mcq_multi_group():
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A D", "alternatives": [], "scoring": "self_check"},
        {"q_num": 22, "answer": "A D", "alternatives": [], "scoring": "self_check"},
    ])
    h = audit.hydrate_test(test, [content], [ex])
    issues = [i for i in audit.structural_checks(h) if i["code"] == "multi_key_unreadable"]
    assert issues == []


def test_mcq_multi_key_issue_skips_blank_answer_group():
    assert imp.mcq_multi_key_issue([
        {"q_num": 21, "answer": "A D", "alternatives": []},
        {"q_num": 22, "answer": "", "alternatives": []},
    ]) is None


# ── 4. admin_edit_exercise_question (admin_audit.py) ───────────────────────

def test_admin_edit_rejects_bad_form_and_requires_clearing_alternatives(monkeypatch):
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A", "alternatives": ["D"]},
        {"q_num": 22, "answer": "A", "alternatives": ["D"]},
    ])
    stub = _MultiEditStub(ex, content, test)

    with pytest.raises(HTTPException) as exc_space:
        _call_edit(monkeypatch, stub, 21, {"answer": "A D", "alternatives": []})
    assert exc_space.value.status_code == 422

    with pytest.raises(HTTPException) as exc_alt:
        _call_edit(monkeypatch, stub, 21, {"answer": "A, D", "alternatives": ["D"]})
    assert exc_alt.value.status_code == 422
    assert "Xoá ô cách viết khác (Alternatives)" in str(exc_alt.value.detail)


def test_admin_edit_allows_fixing_two_slots_one_by_one(monkeypatch):
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A", "alternatives": ["D"]},
        {"q_num": 22, "answer": "A", "alternatives": ["D"]},
    ])
    stub = _MultiEditStub(ex, content, test)

    out1 = _call_edit(monkeypatch, stub, 21, {"answer": "A, D", "alternatives": []})
    assert any(i["code"] == "multi_key_unreadable" for i in out1["issues"]), out1["issues"]

    out2 = _call_edit(monkeypatch, stub, 22, {"answer": "A, D", "alternatives": []})
    assert not any(i["code"] == "multi_key_unreadable" for i in out2["issues"]), out2["issues"]


def test_admin_edit_reports_multi_key_unreadable_when_fixing_second_while_first_still_broken(monkeypatch):
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A", "alternatives": ["D"]},
        {"q_num": 22, "answer": "A", "alternatives": ["D"]},
    ])
    stub = _MultiEditStub(ex, content, test)

    out = _call_edit(monkeypatch, stub, 22, {"answer": "A, D", "alternatives": []})
    assert any(i["code"] == "multi_key_unreadable" for i in out["issues"]), out["issues"]


def test_admin_edit_allows_saving_audio_window_when_old_bad_key_unchanged(monkeypatch):
    ex, content, test = _multi_exercise_rows([
        {"q_num": 21, "answer": "A D", "alternatives": []},
        {"q_num": 22, "answer": "A D", "alternatives": []},
    ])
    stub = _MultiEditStub(ex, content, test)

    out = _call_edit(
        monkeypatch,
        stub,
        21,
        {
            "answer": "A D",
            "alternatives": [],
            "audio_window": {"start": 10.0, "end": 18.0, "section": "S1"},
        },
    )
    assert "audio_window" in out["changed"]
    assert stub.ex["payload"]["audio_windows"]["21"]["start"] == 10.0
    assert any(i["code"] == "multi_key_unreadable" for i in out["issues"])
