"""Tests for 1057: band_mismatches on mock review detail and roster."""

from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

from services import mock_review_workflow as wf


class _FakeQuery:
    def __init__(self, rows: list[dict]):
        self._rows = rows

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col: str, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def neq(self, col: str, val):
        self._rows = [r for r in self._rows if r.get(col) != val]
        return self

    def in_(self, col: str, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in allowed]
        return self

    def limit(self, n: int):
        self._rows = self._rows[:n]
        return self

    def execute(self):
        return SimpleNamespace(data=[dict(r) for r in self._rows])


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables

    def table(self, name: str):
        return _FakeQuery(list(self._tables.get(name, [])))


def test_band_mismatches_speaking_and_writing_and_equal_6_vs_6_0():
    rv = {
        "status": "reviewed",
        "final_bands": {"listening": 6, "reading": 7.0, "writing": 6.0, "speaking": 6.0},
        "ai_draft": {
            "listening": {"band": 6.0},
            "reading": 7,
            "writing": {"band": 7.0},
            "speaking": {"band": 7.0},
        },
    }
    assert wf._band_mismatches(rv) == [
        {"skill": "writing", "final": 6.0, "graded": 7.0},
        {"skill": "speaking", "final": 6.0, "graded": 7.0},
    ]


def test_band_mismatches_raw_float_and_garbage_values_do_not_crash():
    rv = {
        "status": "reviewed",
        "final_bands": {"speaking": 6.0, "writing": "bad", "listening": True, "reading": 6.0},
        "ai_draft": {"speaking": 7.0, "writing": 7.0, "listening": 7.0, "reading": {"band": "oops"}},
    }
    assert wf._band_mismatches(rv) == [{"skill": "speaking", "final": 6.0, "graded": 7.0}]


def test_band_mismatches_empty_when_unfinalized_missing_draft_or_released():
    assert wf._band_mismatches({
        "status": "reviewed",
        "final_bands": {"speaking": 6.0},
        "ai_draft": {},
    }) == []
    assert wf._band_mismatches({
        "status": "claimed",
        "final_bands": {},
        "ai_draft": {"speaking": {"band": 7.0}},
    }) == []
    assert wf._band_mismatches({
        "status": "released",
        "final_bands": {"speaking": 6.0},
        "ai_draft": {"speaking": {"band": 7.0}},
    }) == []


def test_get_review_strips_unreviewed_writing_draft_before_computing_mismatches(monkeypatch):
    rid = uuid4()
    sid = uuid4()
    db = _FakeDB({
        "mock_exam_reviews": [{
            "id": str(rid),
            "sitting_id": str(sid),
            "status": "reviewed",
            "final_bands": {"writing": 6.0, "speaking": 6.0},
            "ai_draft": {"writing": {"band": 7.0}, "speaking": {"band": 7.0}},
        }],
    })
    monkeypatch.setattr(wf, "supabase_admin", db)

    def _strip_writing(reviews, *_args, **_kw):
        out = []
        for r in reviews:
            c = dict(r)
            c["ai_draft"] = {k: v for k, v in (r.get("ai_draft") or {}).items() if k != "writing"}
            out.append(c)
        return out

    monkeypatch.setattr(wf, "_strip_unreviewed_writing_drafts", _strip_writing)
    got = wf.get_review(rid)
    assert got is not None
    assert "writing" not in got["ai_draft"]
    assert got["band_mismatches"] == [{"skill": "speaking", "final": 6.0, "graded": 7.0}]

    got_s = wf.get_review_for_sitting(sid)
    assert got_s is not None
    assert got_s["band_mismatches"] == [{"skill": "speaking", "final": 6.0, "graded": 7.0}]


def test_roster_includes_band_mismatches_and_empty_for_released(monkeypatch):
    exam_id = str(uuid4())
    s1, s2 = str(uuid4()), str(uuid4())
    u1, u2 = str(uuid4()), str(uuid4())
    db = _FakeDB({
        "mock_exam_sittings": [
            {"id": s1, "mock_exam_id": exam_id, "user_id": u1, "status": "submitted"},
            {"id": s2, "mock_exam_id": exam_id, "user_id": u2, "status": "submitted"},
        ],
        "mock_exams": [{"id": exam_id, "speaking_topic_set": None}],
        "mock_exam_reviews": [
            {
                "id": str(uuid4()),
                "sitting_id": s1,
                "status": "reviewed",
                "final_bands": {"speaking": 6.0},
                "ai_draft": {"speaking": 7.0},
                "retest_flags": {},
                "per_skill_notes": {},
            },
            {
                "id": str(uuid4()),
                "sitting_id": s2,
                "status": "released",
                "final_bands": {"speaking": 6.0},
                "ai_draft": {"speaking": 7.0},
                "retest_flags": {},
                "per_skill_notes": {},
            },
        ],
    })
    monkeypatch.setattr(wf, "supabase_admin", db)
    monkeypatch.setattr(wf, "resolve_display_names", lambda _ids: {u1: "Em A", u2: "Em B"})
    monkeypatch.setattr(wf, "_strip_unreviewed_writing_drafts", lambda reviews, *_a, **_kw: reviews)
    rows = {r["sitting_id"]: r for r in wf.roster(exam_id)}
    assert rows[s1]["band_mismatches"] == [{"skill": "speaking", "final": 6.0, "graded": 7.0}]
    assert rows[s2]["band_mismatches"] == []
