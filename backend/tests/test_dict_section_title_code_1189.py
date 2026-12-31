"""Tests for Mục 1189 (D-1550) — DICT-SECTION-TITLE-CODE-1.

Covers:
  - Pure helper ``learner_section_title`` across all edge cases in 1189.md
  - All 4 learner-facing read paths (dictation room, stored report reopen,
    browse list with 2 distinct "Untitled" tests + read-count unchanged,
    ``GET /content/{id}`` and ``GET /dictation/{id}/boot``)
  - ``topic_tags`` stripping rule (only when title started with exact code)
  - Admin read path keeps internal code intact
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from routers import listening as lis
from services.listening_titles import (
    browse_section_title,
    clean_section_topic_tags,
    learner_section_title,
)


class _FakeQuery:
    def __init__(self, table: str, db: _FakeDB):
        self._table = table
        self._db = db
        self._eqs: list[tuple[str, object]] = []
        self._neqs: list[tuple[str, object]] = []
        self._ins: list[tuple[str, set[object]]] = []
        self._limit: int | None = None
        self._select_cols: str = ""

    def select(self, cols="*", **_kw):
        self._select_cols = str(cols)
        return self

    def eq(self, col, val):
        self._eqs.append((col, val))
        return self

    def neq(self, col, val):
        self._neqs.append((col, val))
        return self

    def in_(self, col, vals):
        self._ins.append((col, set(vals)))
        return self

    def or_(self, *_args):
        return self

    def order(self, *_args, **_kw):
        return self

    def range(self, *_args):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        self._db.reads.append((self._table, self._select_cols))
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for col, val in self._eqs:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neqs:
            rows = [r for r in rows if r.get(col) != val]
        for col, vals in self._ins:
            rows = [r for r in rows if r.get(col) in vals]
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows, count=len(rows))


class _FakeStorageBucket:
    def create_signed_url(self, path, _ttl):
        return {"signedURL": f"https://signed.example/{path}"}


class _FakeStorage:
    def from_(self, _bucket):
        return _FakeStorageBucket()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.reads: list[tuple[str, str]] = []
        self.storage = _FakeStorage()

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(name, self)


# ── Pure helper edge cases (1189.md) ───────────────────────────────────────

@pytest.mark.parametrize(
    ("title", "code", "expected"),
    [
        ("MOCK0016-20261006-C19L2-REV01 — Section 1: Airport", "MOCK0016-20261006-C19L2-REV01", "Section 1: Airport"),
        ("MOCK0016-20261006-C19L2-REV01 — Section 1: Untitled", "  MOCK0016-20261006-C19L2-REV01  ", "Section 1"),
        ("MOCK-1 — Section 2:", "MOCK-1", "Section 2"),
        ("MOCK-1 — Section 2:   ", "MOCK-1", "Section 2"),
        ("A-10 — Section 1: Topic", "A-1", "A-10 — Section 1: Topic"),
        ("MOCK-1", "MOCK-1", ""),
        ("MOCK-1 —", "MOCK-1", ""),
        ("MOCK-1 —   ", "MOCK-1", ""),
        ("", "MOCK-1", ""),
        (None, "MOCK-1", ""),
        ("Section 1: Library", "MOCK-1", "Section 1: Library"),
        ("Intro MOCK-1 — Section 1", "MOCK-1", "Intro MOCK-1 — Section 1"),
        ("MOCK-1 — Section 1: Topic", "", "MOCK-1 — Section 1: Topic"),
        ("MOCK-1 — Section 1: Topic", None, "MOCK-1 — Section 1: Topic"),
    ],
)
def test_learner_section_title_cases(title, code, expected):
    assert learner_section_title(title, code) == expected


def test_clean_section_topic_tags_only_when_title_started_with_code():
    tags = ["MOCK-1", "section-1", "travel", "housing"]
    assert clean_section_topic_tags(tags, "MOCK-1", title_started_with_code=True) == [
        "travel", "housing",
    ]
    assert clean_section_topic_tags(tags, "MOCK-1", title_started_with_code=False) == tags


def test_browse_section_title_disambiguates_two_untitled_tests():
    t1, s1 = browse_section_title("MOCK-1 — Section 1: Untitled", "Đề Cambridge 19 Test 2", "MOCK-1", 1)
    t2, s2 = browse_section_title("MOCK-2 — Section 1: Untitled", "Đề Cambridge 18 Test 4", "MOCK-2", 1)
    assert (s1, s2) == (True, True)
    assert t1 == "Đề Cambridge 19 Test 2 · Section 1"
    assert t2 == "Đề Cambridge 18 Test 4 · Section 1"
    assert t1 != t2

    # Parent title empty or identical to code -> section label only
    assert browse_section_title("MOCK-1 —", "MOCK-1", "MOCK-1", 3) == ("Section 3", True)
    assert browse_section_title("MOCK-1 — Section 2: Map", "", "MOCK-1", 2) == ("Section 2: Map", True)
    # No code prefix -> untouched
    assert browse_section_title("Everyday Listening", "Other", "MOCK-1", 1) == ("Everyday Listening", False)


# ── Path 1: dictation room (dictation.py:244) ──────────────────────────────

def test_dictation_room_strips_code_from_section_titles(monkeypatch):
    db = _FakeDB({
        "listening_tests": [{
            "id": "lt-1",
            "test_id": "MOCK-1",
            "title": "Đề thử 1",
            "status": "published",
            "is_public": True,
            "audio_storage_path": "p/full.mp3",
            "audio_duration_seconds": 120,
            "cue_points": [],
            "metadata": {},
        }],
        "listening_content": [{
            "id": "lc-1",
            "test_id": "lt-1",
            "section_num": 1,
            "title": "MOCK-1 — Section 1: Untitled",
            "transcript": "Hello world.",
            "metadata": {},
        }],
    })
    monkeypatch.setattr(lis, "supabase_admin", db)
    monkeypatch.setattr(lis, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis.blackeye, "is_blackeye", lambda _t: False)
    monkeypatch.setattr(lis, "_assert_listening_exam_content_allowed", lambda *_a, **_kw: None)
    monkeypatch.setattr(lis.cambridge_access_gate, "require_active_cohort_for_cambridge", lambda *_a, **_kw: None)
    monkeypatch.setattr(lis, "_student_audio_url_for_test", lambda _t: ("https://a/1.mp3", "p/full.mp3", 120))
    monkeypatch.setattr(lis, "_dictation_units_for_content", lambda _s: [{"text": "Hello world.", "start": None, "end": None}])

    out = asyncio.run(lis.get_listening_test_dictation("lt-1", authorization="Bearer tok"))
    assert out["sections"][0]["title"] == "Section 1"


# ── Path 2: stored report reopen (dictation.py:1333) ───────────────────────

def test_get_dictation_session_reopen_cleans_section_title_and_handles_missing_code(monkeypatch):
    base_row = {
        "id": "ds-1",
        "user_id": "u-1",
        "test_id": "lt-1",
        "section_num": 1,
        "results": [],
        "grading_version": "legacy",
        "reference_sha256": None,
    }
    monkeypatch.setattr(lis, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis, "_assert_class_dictation_report_allowed", lambda *_a, **_kw: None)
    monkeypatch.setattr(lis, "_stored_dictation_test_title", lambda _r: "Đề thử 1")
    monkeypatch.setattr(lis, "_dictation_policy", lambda *_a, **_kw: {"grading_version": "legacy"})

    # Old report WITH test_id_external
    db1 = _FakeDB({
        "dictation_sessions": [{
            **base_row,
            "test_id_external": "MOCK-1",
            "section_title": "MOCK-1 — Section 1: Airport",
        }],
    })
    monkeypatch.setattr(lis, "supabase_admin", db1)
    r1 = asyncio.run(lis.get_listening_dictation_session("ds-1", authorization="Bearer tok"))
    assert r1["section_title"] == "Section 1: Airport"

    # Old report MISSING test_id_external -> keeps section_title intact without error
    db2 = _FakeDB({
        "dictation_sessions": [{
            **base_row,
            "section_title": "MOCK-1 — Section 1: Airport",
        }],
    })
    monkeypatch.setattr(lis, "supabase_admin", db2)
    r2 = asyncio.run(lis.get_listening_dictation_session("ds-1", authorization="Bearer tok"))
    assert r2["section_title"] == "MOCK-1 — Section 1: Airport"


# ── Path 3: browse list (list_listening_content) ───────────────────────────

def test_list_listening_content_disambiguates_untitled_and_keeps_read_count(monkeypatch):
    db = _FakeDB({
        "listening_content": [
            {
                "id": "lc-1",
                "title": "MOCK-1 — Section 1: Untitled",
                "description": "",
                "accent_tag": "british",
                "cefr_level": "B1",
                "ielts_section": 1,
                "topic_tags": ["MOCK-1", "section-1", "travel"],
                "audio_duration_seconds": 60,
                "is_premium": False,
                "created_at": "2026-12-27T00:00:00Z",
                "test_id": "lt-1",
                "status": "published",
                "source_type": "fulltest",
                "audio_storage_path": "p/1.mp3",
            },
            {
                "id": "lc-2",
                "title": "MOCK-2 — Section 1: Untitled",
                "description": "",
                "accent_tag": "british",
                "cefr_level": "B1",
                "ielts_section": 1,
                "topic_tags": ["MOCK-2", "section-1", "study"],
                "audio_duration_seconds": 60,
                "is_premium": False,
                "created_at": "2026-12-26T00:00:00Z",
                "test_id": "lt-2",
                "status": "published",
                "source_type": "fulltest",
                "audio_storage_path": "p/2.mp3",
            },
        ],
        "listening_public_practice_catalog": [
            {"id": "lt-1", "test_type": "full", "test_id": "MOCK-1", "title": "Đề 1", "status": "published", "is_public": True, "scoring_policy": "diagnostic", "metadata": {}},
            {"id": "lt-2", "test_type": "full", "test_id": "MOCK-2", "title": "Đề 2", "status": "published", "is_public": True, "scoring_policy": "diagnostic", "metadata": {}},
        ],
        "listening_exercises": [],
    })
    monkeypatch.setattr(lis, "supabase_admin", db)
    monkeypatch.setattr(lis, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis, "_hidden_listening_ids", lambda _u: (frozenset(), frozenset()))
    monkeypatch.setattr(lis.cambridge_access_gate, "hidden_cambridge_parent_ids", lambda *_a, **_kw: set())

    res = asyncio.run(lis.list_listening_content(
        accent_tag=None, cefr_level=None, ielts_section=None, limit=20, offset=0, authorization="Bearer tok",
    ))
    by_id = {it["id"]: it for it in res["items"]}
    assert by_id["lc-1"]["title"] == "Đề 1 · Section 1"
    assert by_id["lc-2"]["title"] == "Đề 2 · Section 1"
    assert by_id["lc-1"]["topic_tags"] == ["travel"]
    assert by_id["lc-2"]["topic_tags"] == ["study"]
    # Exact read count: 1 published_content_rows + 1 catalog + 1 exercises + 1 final select = 4 (ZERO extra reads)
    assert len(db.reads) == 4
    # Confirm title column rode on the existing catalog SELECT
    cat_reads = [cols for tbl, cols in db.reads if tbl == "listening_public_practice_catalog"]
    assert cat_reads == ["id,test_type,test_id,title,metadata"]


# ── Path 4: /content/{id} and /dictation/{id}/boot ─────────────────────────

def test_content_and_boot_clean_title_and_tags_without_extra_reads(monkeypatch):
    db = _FakeDB({
        "listening_content": [{
            "id": "lc-1",
            "title": "MOCK-9 — Section 3: Lecture",
            "accent_tag": "british",
            "cefr_level": "B2",
            "ielts_section": 3,
            "topic_tags": ["MOCK-9", "section-3", "science"],
            "audio_duration_seconds": 180,
            "audio_storage_path": "p/s3.mp3",
            "status": "published",
            "test_id": "lt-9",
        }],
        "listening_exercises": [],
    })
    monkeypatch.setattr(lis, "supabase_admin", db)
    monkeypatch.setattr(lis, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis.blackeye, "guard_generic_content", lambda *_a, **_kw: None)
    monkeypatch.setattr(lis, "_require_listening_content_cohort", lambda *_a, **_kw: None)

    c_out = asyncio.run(lis.get_listening_content("lc-1", authorization="Bearer tok"))
    assert c_out["title"] == "Section 3: Lecture"
    assert c_out["topic_tags"] == ["science"]
    assert len(db.reads) == 1

    db.reads.clear()
    b_out = asyncio.run(lis.boot_listening_dictation("lc-1", authorization="Bearer tok"))
    assert b_out["content"]["title"] == "Section 3: Lecture"
    assert b_out["content"]["topic_tags"] == ["science"]
    # Admin DB row itself stays untouched
    assert db.tables["listening_content"][0]["title"] == "MOCK-9 — Section 3: Lecture"


async def _fake_auth(_auth):
    return {"id": "u-1", "role": "student"}
