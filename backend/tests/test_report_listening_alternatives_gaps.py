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


@pytest.mark.parametrize("answer", ["light pollution", "a third", "three quarters", "city centre"])
def test_ordinary_phrases_get_no_invented_joined_spelling(answer):
    assert [g for g in _gaps(_key(answer)) if g[1] == "compound"] == []


def test_hyphenated_key_tries_only_the_spaced_form():
    # answer_forms already accepts "part time" for "part-time", so no gap row.
    assert list(report.variants("part-time", None)) == [("compound", "part time")]
    assert _gaps(_key("part-time")) == []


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


def _run_main(monkeypatch, tmp_path, fake):
    monkeypatch.setattr(report, "supabase_admin", fake)
    out = tmp_path / "gaps.csv"
    monkeypatch.setattr(sys, "argv", ["report", "--out", str(out)])
    assert report.main() == 0
    return list(csv.reader(out.open(encoding="utf-8")))


def test_main_reads_the_rows_submit_grades_with_writes_only_paper_keys_and_never_writes_db(monkeypatch, tmp_path, capsys):
    # A published full test keeps its imported exercises 'draft'; submit grades
    # with every exercise of the test, so the report must read them too.
    fake = _ReadOnlyClient({
        "web_explanation_objects": [],
        "listening_tests": [{"id": "t-1", "test_id": "CAM18-T1", "status": "published"},
                            {"id": "t-2", "test_id": "DRAFT-T", "status": "draft"}],
        "listening_content": [{"id": "c-1", "test_id": "t-1", "status": "draft"}],
        "listening_exercises": [{"status": "draft", "payload": {
            "template_kind": "gap_fill",
            "questions": [{"q_num": 2, "word_limit": 1}],
            "answers": [
                {"q_num": 1, "answer": "7:30", "alternatives": []},
                {"q_num": 2, "answer": "car-park", "alternatives": ["carpark"]},
                {"q_num": 3, "answer": "B"},
            ],
        }}],
    })
    rows = _run_main(monkeypatch, tmp_path, fake)
    assert rows[0] == ["test_code", "q_num", "answer", "group", "suggested_variant"]
    assert rows[1:] == [["CAM18-T1", "1", "7:30", "time_words", "half past seven"]]
    assert "đã đọc 1 đề có section, 3 khoá đáp án" in capsys.readouterr().err
    assert set(fake.seen) == {"listening_tests", "listening_content", "listening_exercises",
                              "web_explanation_objects"}


def _override(q_num, canonical, accepted):
    return {"question_number": q_num, "payload": {
        "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
        "item": {"answer": {"canonical": canonical, "accepted_forms": accepted}}}}


def test_main_uses_the_effective_key_with_reviewed_overrides(monkeypatch, tmp_path):
    fake = _ReadOnlyClient({
        "listening_tests": [{"id": "t-1", "test_id": "CAM18-T1"}],
        "listening_content": [{"id": "c-1", "status": "published"}],
        "listening_exercises": [{"status": "published", "payload": {
            "template_kind": "gap_fill",
            "answers": [{"q_num": 1, "answer": "7:30", "alternatives": []},
                        {"q_num": 2, "answer": "12", "alternatives": []}],
        }}],
        "web_explanation_objects": [_override(1, "7:30", ["7:30", "half past seven"])],
    })
    rows = _run_main(monkeypatch, tmp_path, fake)
    assert rows[1:] == [["CAM18-T1", "2", "12", "dozen", "a dozen"]]


def test_main_fails_closed_when_overrides_cannot_be_read(monkeypatch, tmp_path):
    class _Broken(_ReadOnlyClient):
        def table(self, name):
            if name == "web_explanation_objects":
                raise RuntimeError("table missing")
            return super().table(name)

    fake = _Broken({
        "listening_tests": [{"id": "t-1", "test_id": "CAM18-T1"}],
        "listening_content": [{"id": "c-1", "status": "published"}],
        "listening_exercises": [{"status": "published", "payload": {
            "answers": [{"q_num": 1, "answer": "7:30"}]}}],
    })
    with pytest.raises(Exception, match="serving gates"):
        _run_main(monkeypatch, tmp_path, fake)
