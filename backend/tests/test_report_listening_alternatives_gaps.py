"""D-413 — read-only report of Listening answers other spellings still miss."""
from __future__ import annotations

import csv
import sys

import pytest

from scripts import report_listening_alternatives_gaps as report


def _key(answer, *, alternatives=(), word_limit=None, q_num=1, **extra):
    row = {"q_num": q_num, "answer": answer, "alternatives": list(alternatives),
           "template_kind": "gap_fill", **extra}
    if word_limit is not None:
        row["word_limit"] = word_limit
    return row


def _gaps(*keys):
    return [tuple(r[2:]) for r in report.gaps_for_key("T1", list(keys))]


@pytest.mark.parametrize("answer, group, variant", [
    ("7:30", "time_words", "half past seven"),
    ("10:15", "time_words", "quarter past ten"),
    ("0207 946 0018", "phone_oh", "o2o7 946 oo18"),
    ("1/2", "fraction", "half"),
    ("12", "dozen", "a dozen"),
    ("car park", "compound", "carpark"),
])
def test_missed_variant_is_reported(answer, group, variant):
    assert (answer, group, variant) in _gaps(_key(answer))


@pytest.mark.parametrize("answer, alternatives, group", [
    ("7:30", ["half past seven"], "time_words"),
    ("8:45", ["quarter to nine"], "time_words"),
    ("0207 946 0018", ["o2o7 946 oo18"], "phone_oh"),
    ("1/2", ["half"], "fraction"),
    ("12", ["a dozen"], "dozen"),
    ("car park", ["carpark"], "compound"),
])
def test_variant_already_covered_is_not_reported(answer, alternatives, group):
    assert [g for g in _gaps(_key(answer, alternatives=alternatives)) if g[1] == group] == []


def test_one_word_question_never_suggests_the_spaced_form():
    rows = _gaps(_key("car-park", word_limit=1))
    assert ("car-park", "compound", "car park") not in rows
    assert ("car-park", "compound", "carpark") in rows


@pytest.mark.parametrize("extra", [
    {"response_policy": {"mode": "pinned"}},
    {"scoring": "self_check"},
    {"template_kind": "mcq_multi"},
    {"template_kind": "keep_change"},
])
def test_skipped_rows(extra):
    assert _gaps(_key("7:30", **extra)) == []


@pytest.mark.parametrize("answer", ["B", "TRUE", "NOT GIVEN", "iv", ""])
def test_choice_letters_and_blank_answers_are_skipped(answer):
    assert _gaps(_key(answer)) == []


class _Query:
    def __init__(self, rows):
        self._rows = rows

    def __getattr__(self, name):
        if name in {"update", "insert", "upsert", "delete", "rpc"}:
            raise AssertionError(f"report must not call {name}()")
        return lambda *a, **k: self

    def eq(self, column, value):
        return _Query([r for r in self._rows if r.get(column, value) == value])

    def execute(self):
        return type("R", (), {"data": self._rows})()


class _ReadOnlyClient:
    def __init__(self, tables):
        self.tables = tables
        self.seen = []

    def table(self, name):
        self.seen.append(name)
        return _Query(self.tables[name])

    def rpc(self, *a, **k):
        raise AssertionError("report must not call rpc()")


def test_main_reads_only_published_rows_writes_only_paper_keys_and_never_writes_db(monkeypatch, tmp_path):
    fake = _ReadOnlyClient({
        "listening_tests": [{"id": "t-1", "test_id": "CAM18-T1"}],
        "listening_content": [{"id": "c-1", "test_id": "t-1", "status": "published"},
                              {"id": "c-old", "test_id": "t-1", "status": "archived"}],
        "listening_exercises": [{"status": "archived", "payload": {
            "template_kind": "gap_fill",
            "answers": [{"q_num": 1, "answer": "8:15", "alternatives": []}],
        }}, {"status": "published", "payload": {
            "template_kind": "gap_fill",
            "questions": [{"q_num": 2, "word_limit": 1}],
            "answers": [
                {"q_num": 1, "answer": "7:30", "alternatives": []},
                {"q_num": 2, "answer": "car-park", "alternatives": ["carpark"]},
                {"q_num": 3, "answer": "B"},
            ],
        }}],
    })
    monkeypatch.setattr(report, "supabase_admin", fake)
    out = tmp_path / "gaps.csv"
    monkeypatch.setattr(sys, "argv", ["report", "--out", str(out)])

    assert report.main() == 0

    rows = list(csv.reader(out.open(encoding="utf-8")))
    assert rows[0] == ["test_code", "q_num", "answer", "group", "suggested_variant"]
    assert rows[1:] == [["CAM18-T1", "1", "7:30", "time_words", "half past seven"]]
    assert set(fake.seen) == {"listening_tests", "listening_content", "listening_exercises"}
