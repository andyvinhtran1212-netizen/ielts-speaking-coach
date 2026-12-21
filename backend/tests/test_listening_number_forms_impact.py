"""D-412: read-only impact count for the Listening number-forms flag."""
from __future__ import annotations

from copy import deepcopy

import pytest

from scripts import regrade_listening_attempts as script
from services import listening_test_grader as grader

KEY = [
    {"q_num": 1, "answer": "15", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 2, "answer": "car-park", "alternatives": [], "template_kind": "form_completion"},
    {"q_num": 3, "answer": "Brighton", "alternatives": [], "template_kind": "form_completion"},
]


class _Query:
    def __init__(self, db, table):
        self.db, self.table, self.filters = db, table, []

    def select(self, *_a, **_k): return self
    def eq(self, column, value): self.filters.append((column, value)); return self
    def gte(self, column, value): self.db.since = value; return self
    def in_(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self
    def range(self, start, end): self.db.ranges.append((start, end)); return self

    def _write(self, *_a, **_k):
        raise AssertionError(f"write to {self.table} in a read-only mode")
    update = insert = upsert = delete = _write

    def execute(self):
        rows = [r for r in self.db.rows.get(self.table, [])
                if all(r.get(c) == v for c, v in self.filters)]
        return type("R", (), {"data": deepcopy(rows)})()


class _DB:
    def __init__(self, attempts, overrides=()):
        self.rows = {"listening_test_attempts": attempts,
                     "listening_tests": [{"id": "t-uuid", "test_id": "ILR-LIS-T1"}],
                     "web_explanation_objects": list(overrides)}
        self.ranges, self.since = [], None

    def table(self, name):
        return _Query(self, name)


def _attempt(id_, answers, **extra):
    return {"id": id_, "user_id": f"user-{id_}", "test_id": "t-uuid", "status": "submitted",
            "score": 0, "band_estimate": None, "sitting_id": None,
            "answers": [{"q_num": q, "user_answer": a} for q, a in answers], **extra}


def _run(monkeypatch, capsys, attempts, *argv, overrides=()):
    db = _DB(attempts, overrides)
    monkeypatch.setattr(script, "supabase_admin", db)
    monkeypatch.setattr(script, "_answer_key", lambda _tid: deepcopy(KEY))
    monkeypatch.setattr("sys.argv", ["regrade", "--impact-number-forms", *argv])
    code = script.main()
    return code, capsys.readouterr(), db


def test_counts_answers_the_flag_turns_right_and_skips_mocks(monkeypatch, capsys):
    marked = _attempt("marked", [(1, "fifteen")], score=1, grading_details=grader.grade_attempt(
        [{"q_num": 1, "user_answer": "fifteen"}], KEY, number_forms=True)["per_question"])
    attempts = [
        _attempt("practice", [(1, "fifteen"), (2, "car park"), (3, "Brighton")]),
        marked,  # stored score already counts it: the baseline is the old-rule re-grade
        _attempt("mock", [(1, "fifteen")], sitting_id="sit-1"),
        _attempt("unchanged", [(1, "15"), (3, "London")]),
    ]
    code, out, db = _run(monkeypatch, capsys, attempts, "--days", "7")
    text = out.out
    assert code == 0
    assert "lượt đã nộp: 4 · luyện tập: 3 · thi thử bỏ qua: 1" in text
    assert "lượt có ≥1 câu đổi: 2 · người: 2" in text
    assert "câu sai→đúng: 3 · đúng→sai: 0" in text
    assert "ILR-LIS-T1: 3" in text
    assert "ILR-LIS-T1 · 1 · '15': 2" in text and "ILR-LIS-T1 · 2 · 'car-park': 1" in text
    assert "fifteen" not in text and "car park" not in text  # no typed learner text
    assert db.since and db.ranges == [(0, 999)]
    assert "user-" not in text  # no learner identifiers in the report


@pytest.mark.parametrize("extra", [["--commit"], ["--number-forms"]])
def test_refuses_any_write_option(monkeypatch, capsys, extra):
    code, out, db = _run(monkeypatch, capsys, [_attempt("a", [(1, "fifteen")])], *extra)
    assert code == 2
    assert "chỉ đọc" in out.err
    assert db.ranges == []  # refused before reading anything


def test_a_right_to_wrong_change_fails_the_run(monkeypatch, capsys):
    real = grader.grade_attempt

    def flipped(answers, key, **flags):
        result = real(answers, key, **flags)
        if flags.get("number_forms"):
            for row in result["per_question"]:
                if row["q_num"] == 3:
                    row["correct"] = False
        return result

    monkeypatch.setattr(script.grader, "grade_attempt", flipped)
    code, out, _db = _run(monkeypatch, capsys, [_attempt("a", [(3, "Brighton")])])
    assert code == 2
    assert "đúng→sai: 1" in out.out


def test_the_mode_is_exclusive_with_the_regrade_targets(monkeypatch, capsys):
    monkeypatch.setattr("sys.argv", ["regrade", "--impact-number-forms", "--test", "T"])
    with pytest.raises(SystemExit) as exit_:
        script.main()
    assert exit_.value.code == 2


def _policy_flip(monkeypatch, *, to_correct):
    real = grader.grade_attempt

    def flipped(answers, key, **flags):
        result = real(answers, key, **flags)
        for row in result["per_question"]:
            if row["q_num"] == 3:
                row["correct"] = to_correct if flags.get("number_forms") else not to_correct
                if flags.get("number_forms"):
                    row["response_policy_ref"] = "policy-1"
        return result

    monkeypatch.setattr(script.grader, "grade_attempt", flipped)


def test_a_pinned_policy_right_to_wrong_change_fails_the_run(monkeypatch, capsys):
    _policy_flip(monkeypatch, to_correct=False)
    code, out, _db = _run(monkeypatch, capsys, [_attempt("a", [(3, "Brighton")])])
    assert code == 2
    assert "câu sai→đúng: 0 · đúng→sai: 0" in out.out
    assert "response_policy (đếm riêng): sai→đúng 0 · đúng→sai 1" in out.out


def test_a_pinned_policy_wrong_to_right_change_is_counted_apart(monkeypatch, capsys):
    _policy_flip(monkeypatch, to_correct=True)
    code, out, _db = _run(monkeypatch, capsys, [_attempt("a", [(3, "Brighton")])])
    assert code == 0
    assert "response_policy (đếm riêng): sai→đúng 1 · đúng→sai 0" in out.out


def test_an_already_accepted_override_form_is_not_a_change(monkeypatch, capsys):
    override = {"listening_test_id": "t-uuid", "is_current": True, "question_number": 1, "payload": {
        "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
        "item": {"answer": {"canonical": "15", "accepted_forms": ["15", "fifteen"]}}}}
    code, out, _db = _run(monkeypatch, capsys, [_attempt("a", [(1, "fifteen")])],
                          overrides=[override])
    assert code == 0
    assert "câu sai→đúng: 0 · đúng→sai: 0" in out.out


def test_unreadable_overrides_stop_the_measure(monkeypatch, capsys):
    class _Broken(_DB):
        def table(self, name):
            if name == "web_explanation_objects":
                raise RuntimeError("table missing")
            return super().table(name)

    monkeypatch.setattr(script, "supabase_admin", _Broken([_attempt("a", [(1, "fifteen")])]))
    monkeypatch.setattr(script, "_answer_key", lambda _tid: deepcopy(KEY))
    monkeypatch.setattr("sys.argv", ["regrade", "--impact-number-forms"])
    with pytest.raises(Exception, match="serving gates"):
        script.main()
