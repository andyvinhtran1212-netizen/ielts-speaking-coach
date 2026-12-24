"""LEARNERCORE-0063 FR-126 (T25s): the starter paper of each skill —
services/learner_starters.py and GET/PATCH /admin/settings/learner-starters.

Reuses the in-memory fn_admin_settings_merge fake of test_admin_settings.py.
The public-practice catalog views are plain tables here: the view's own
exclusions (exam hold, exam_only) are covered by a paper missing from it.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_settings
from services import learner_starters
from tests.test_admin_settings import ADMIN, TEACHER, _DB, _Query

LT = "11111111-2222-3333-4444-555555555555"
RT = "22222222-3333-4444-5555-666666666666"
ST = "33333333-4444-5555-6666-777777777777"
MISSING = "44444444-5555-6666-7777-888888888888"


def _listening(**over):
    return {"id": LT, "title": "Listening A", "status": "published", "exam_only": False,
            "is_public": True, "public_practice_enabled": True,
            "full_audio_storage_path": "a.mp3", "assembled_audio_storage_path": None, **over}


def _reading(**over):
    return {"id": RT, "test_id": "R-01", "title": "Reading A", "status": "published",
            "exam_only": False, "is_public": True, "public_practice_enabled": True, **over}


class _ColumnQuery(_Query):
    """Honours selected columns, multi-key order, and range, as PostgREST does."""

    def select(self, columns="*", *_a, **_k):
        self.columns = None if columns.strip() == "*" else [c.strip() for c in columns.split(",")]
        return self

    def order(self, col, desc=False):
        if not hasattr(self, "_orders"):
            self._orders = []
        self._orders.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        if self.table in self.db.fail:
            raise RuntimeError("db down")
        rows = [r for r in self.db.tables[self.table] if all(f(r) for f in self.filters)]
        if hasattr(self, "_orders"):
            for col, desc in reversed(self._orders):
                rows = sorted(rows, key=lambda r: str(r.get(col) or ""), reverse=desc)
        elif self.desc:
            rows = sorted(rows, key=lambda r: r["id"], reverse=True)
        if hasattr(self, "_range"):
            start, end = self._range
            rows = rows[start:end + 1]
        elif self.limit_n:
            rows = rows[: self.limit_n]
        cols = getattr(self, "columns", None)
        if cols:
            rows = [{c: r.get(c) for c in cols if c in r} for r in rows]
        from tests.test_admin_settings import _Res
        import copy
        return _Res(copy.deepcopy(rows))


class _ColumnDB(_DB):
    def table(self, name):
        return _ColumnQuery(self, name)


@pytest.fixture
def db(monkeypatch):
    fake = _ColumnDB()
    fake.tables.update({
        "listening_public_practice_catalog": [_listening()],
        "reading_public_practice_catalog": [_reading()],
        "listening_content": [],
        "reading_passages": [],
        "topics": [{"id": ST, "title": "Hometown", "part": 1, "is_active": True}],
    })
    monkeypatch.setattr(learner_starters, "supabase_admin", fake)
    monkeypatch.setattr(admin_settings, "supabase_admin", fake)
    learner_starters.clear_cache()
    yield fake
    learner_starters.clear_cache()


@pytest.fixture
def client(monkeypatch, db):
    who = {"role": "admin"}

    async def require_admin(_auth):
        if who["role"] != "admin":
            raise HTTPException(403, "admin only")
        return ADMIN

    async def require_instructor(_auth):
        if who["role"] == "student":
            raise HTTPException(403, "staff only")
        return ADMIN if who["role"] == "admin" else TEACHER

    monkeypatch.setattr(admin_settings, "require_admin", require_admin)
    monkeypatch.setattr(admin_settings, "require_instructor", require_instructor)
    app = FastAPI()
    app.include_router(admin_settings.router)
    c = TestClient(app)
    c.who = who
    return c


URL = "/admin/settings/learner-starters"


def _patch(client, changes, reason="Đề mở đầu cho học viên mới"):
    return client.patch(URL, json={"changes": changes, "reason": reason})


def _stored(db):
    rows = [r for r in db.tables["admin_settings"] if r["key"] == "learner_starters"]
    return rows[0]["value"] if rows else None


# ── read ─────────────────────────────────────────────────────────────────────


def test_unset_reads_as_four_nulls_and_a_teacher_may_read(client):
    client.who["role"] = "teacher"
    res = client.get(URL)
    assert res.status_code == 200
    assert res.json()["items"] == [
        {"skill": s, "value": None, "title": None, "kind": None, "available": None}
        for s in ("speaking", "writing", "listening", "reading")]


def test_a_student_cannot_read(client):
    client.who["role"] = "student"
    assert client.get(URL).status_code == 403


def test_a_wrong_shape_in_storage_reads_as_null(db, client):
    db.tables["admin_settings"].append({"key": "learner_starters", "value": {
        "reading": {"test_uuid": "not-a-uuid"}, "listening": {"test_uuid": LT, "x": 1},
        "speaking": "oops"}})
    items = {i["skill"]: i for i in client.get(URL).json()["items"]}
    assert all(i["value"] is None for i in items.values())


def test_read_failure_without_a_copy_is_503(db, client):
    db.fail.add("admin_settings")
    res = client.get(URL)
    assert res.status_code == 503 and res.json()["detail"]["code"] == "learner_starters_unavailable"


# ── write ────────────────────────────────────────────────────────────────────


def test_a_teacher_cannot_write(db, client):
    client.who["role"] = "teacher"
    assert _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}]).status_code == 403
    assert db.calls == []


def test_reason_is_required(db, client):
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}], reason="   ")
    assert res.status_code == 422 and res.json()["detail"]["code"] == "reason_required"
    assert db.calls == []


def test_valid_write_stores_only_the_requested_skills_and_one_log_row(db, client):
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}},
                          {"skill": "speaking", "value": {"topic_id": ST}}])
    assert res.status_code == 200, res.text
    # A missing skill reads as null (FR-126); nothing is padded.
    assert _stored(db) == {"speaking": {"topic_id": ST}, "reading": {"test_uuid": RT}}
    assert db.calls[0]["p_changes"] == {"reading": {"test_uuid": RT}, "speaking": {"topic_id": ST}}
    log = db.tables["admin_settings_log"]
    assert len(log) == 1 and log[0]["reason"] == "Đề mở đầu cho học viên mới"
    assert log[0]["actor_id"] == ADMIN["id"]
    items = {i["skill"]: i for i in res.json()["items"]}
    assert items["reading"] == {"skill": "reading", "value": {"test_uuid": RT},
                                "title": "Reading A", "kind": None, "available": True}
    assert items["speaking"]["title"] == "Hometown"
    # A fresh read (no cache) answers the same.
    learner_starters.clear_cache()
    assert client.get(URL).json() == res.json()


@pytest.mark.parametrize("skill,table,row", [
    ("reading", "reading_public_practice_catalog", _reading(status="draft")),
    ("reading", "reading_public_practice_catalog", _reading(is_public=False)),
    ("listening", "listening_public_practice_catalog", _listening(status="draft")),
    ("listening", "listening_public_practice_catalog", _listening(is_public=False)),
    ("listening", "listening_public_practice_catalog",
     _listening(full_audio_storage_path=None)),
    # exam_only / held for an exam: absent from the catalog view (mig 306).
    ("reading", "reading_public_practice_catalog", None),
    ("listening", "listening_public_practice_catalog", None),
])
def test_paper_not_open_is_refused_and_nothing_written(db, client, skill, table, row):
    db.tables[table] = [row] if row else []
    ident = RT if skill == "reading" else LT
    res = _patch(client, [{"skill": skill, "value": {"test_uuid": ident}}])
    assert res.status_code == 422
    assert res.json()["detail"] == {"code": "starter_paper_unavailable",
                                    "message": learner_starters.UNAVAILABLE[1], "skill": skill}
    assert db.calls == [] and db.tables["admin_settings_log"] == []


def test_inactive_or_missing_topic_is_refused(db, client):
    db.tables["topics"][0]["is_active"] = False
    assert _patch(client, [{"skill": "speaking", "value": {"topic_id": ST}}]).json()["detail"]["code"] \
        == "starter_paper_unavailable"
    assert _patch(client, [{"skill": "speaking", "value": {"topic_id": MISSING}}]).json()["detail"]["code"] \
        == "starter_paper_unavailable"
    assert db.calls == []


def test_writing_starter_is_unsupported_but_clearing_it_is_fine(db, client):
    res = _patch(client, [{"skill": "writing", "value": {"prompt_id": "p1"}}])
    assert res.status_code == 422 and res.json()["detail"]["code"] == "starter_unsupported"
    assert db.calls == []
    assert _patch(client, [{"skill": "writing", "value": None}]).status_code == 200
    assert _stored(db) == {"writing": None}


def test_one_bad_change_refuses_the_whole_save(db, client):
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}},
                          {"skill": "listening", "value": {"test_uuid": MISSING}}])
    assert res.status_code == 422 and res.json()["detail"]["skill"] == "listening"
    assert db.calls == []


@pytest.mark.parametrize("change,code", [
    ({"skill": "vocab", "value": None}, "unknown_skill"),
    ({"skill": "reading", "value": {"test_uuid": "abc"}}, "invalid_value"),
    ({"skill": "reading", "value": {"topic_id": ST}}, "invalid_value"),
    ({"skill": "reading", "value": {"test_uuid": RT, "extra": "x"}}, "invalid_value"),
])
def test_bad_values_are_refused(db, client, change, code):
    res = _patch(client, [change])
    assert res.status_code == 422 and res.json()["detail"]["code"] == code
    assert db.calls == []


def test_duplicate_skill_is_refused(db, client):
    res = _patch(client, [{"skill": "reading", "value": None}, {"skill": "reading", "value": None}])
    assert res.json()["detail"]["code"] == "duplicate_skill"


def test_saving_the_same_value_again_is_no_changes(db, client):
    assert _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}]).status_code == 200
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}])
    assert res.status_code == 422 and res.json()["detail"]["code"] == "no_changes"
    assert len(db.tables["admin_settings_log"]) == 1


def test_clearing_keeps_the_other_skills(db, client):
    _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}},
                    {"skill": "listening", "value": {"test_uuid": LT}}])
    assert _patch(client, [{"skill": "reading", "value": None}]).status_code == 200
    assert _stored(db)["listening"] == {"test_uuid": LT} and _stored(db)["reading"] is None


def test_write_failure_is_503_and_nothing_cached(db, client):
    db.fail.add("fn_admin_settings_merge")
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}])
    assert res.status_code == 503 and res.json()["detail"]["code"] == "settings_write_failed"
    db.fail.clear()
    assert all(i["value"] is None for i in client.get(URL).json()["items"])


def test_a_starter_that_closed_shows_unavailable_to_the_admin(db, client):
    _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}])
    db.tables["reading_public_practice_catalog"] = []
    items = {i["skill"]: i for i in client.get(URL).json()["items"]}
    assert items["reading"]["value"] == {"test_uuid": RT} and items["reading"]["available"] is False


def test_log_names_the_starters_section_and_skill_labels(db, client):
    _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}])
    log = client.get("/admin/settings/log", params={"section": "starters"}).json()["items"]
    assert len(log) == 1 and log[0]["section"] == "starters"
    labels = {c["key"]: c["label"] for c in log[0]["changes"]}
    assert labels["reading"] == "Reading"


def test_two_first_saves_of_different_skills_keep_both(db, client):
    """Regression: padding missing skills with null from a read taken outside
    the merge's lock let the second first-save clear the first one."""
    assert _patch(client, [{"skill": "speaking", "value": {"topic_id": ST}}]).status_code == 200
    learner_starters.clear_cache()
    assert _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}}]).status_code == 200
    assert _stored(db) == {"speaking": {"topic_id": ST}, "reading": {"test_uuid": RT}}
    assert [c["p_changes"] for c in db.calls] == [{"speaking": {"topic_id": ST}},
                                                   {"reading": {"test_uuid": RT}}]
    log = db.tables["admin_settings_log"]
    assert log[1]["old_value"] == {"speaking": {"topic_id": ST}}


def test_titles_come_from_the_catalog_even_though_open_papers_omits_them(db, client):
    res = _patch(client, [{"skill": "reading", "value": {"test_uuid": RT}},
                          {"skill": "listening", "value": {"test_uuid": LT}}])
    items = {i["skill"]: i for i in res.json()["items"]}
    assert items["reading"]["title"] == "Reading A" and items["listening"]["title"] == "Listening A"
    values = asyncio.run(learner_starters.get())
    assert learner_starters.starter_for(db, "listening", values)["title"] == "Listening A"
    assert learner_starters.starter_for(db, "reading", values)["title"] == "Reading A"


# ── candidates & Cambridge gate (ADMIN-LEARNER-STARTERS-UI-1 / #428) ─────────

CANDIDATES_URL = "/admin/settings/learner-starters/candidates"


def test_candidates_admin_only_and_rejects_writing_or_unknown_skill(client):
    for role in ("teacher", "student"):
        client.who["role"] = role
        assert client.get(CANDIDATES_URL, params={"skill": "reading"}).status_code == 403

    client.who["role"] = "admin"
    writing = client.get(CANDIDATES_URL, params={"skill": "writing"})
    assert writing.status_code == 422
    assert writing.json()["detail"]["code"] == "starter_unsupported"

    unknown = client.get(CANDIDATES_URL, params={"skill": "vocab"})
    assert unknown.status_code == 422
    assert unknown.json()["detail"]["code"] == "unknown_skill"


def test_candidates_filters_open_non_cambridge_non_test_papers_per_skill(db, client):
    db.tables["listening_public_practice_catalog"] = [
        _listening(id="l-ok", title="Practice Listening 1", created_at="2026-12-10T00:00:00Z"),
        _listening(id="l-draft", title="Draft Listening", status="draft", created_at="2026-12-11T00:00:00Z"),
        _listening(id="l-priv", title="Private Listening", is_public=False, created_at="2026-12-11T00:00:00Z"),
        _listening(id="l-noaudio", title="No Audio Listening", full_audio_storage_path=None, assembled_audio_storage_path=None, created_at="2026-12-11T00:00:00Z"),
        _listening(id="l-cam-code", title="Cam Listening", test_id="cam-15-t1", created_at="2026-12-11T00:00:00Z"),
        _listening(id="l-cam-meta", title="Meta Cam Listening", metadata={"is_cambridge": True}, created_at="2026-12-11T00:00:00Z"),
        _listening(id="l-test", title="QA Listening synthetic", created_at="2026-12-11T00:00:00Z"),
    ]
    res_l = client.get(CANDIDATES_URL, params={"skill": "listening"})
    assert res_l.status_code == 200
    assert res_l.json() == {"items": [{"id": "l-ok", "title": "Practice Listening 1", "kind": None}], "truncated": False}

    db.tables["reading_public_practice_catalog"] = [
        _reading(id="r-ok", title="Practice Reading 1", created_at="2026-12-10T00:00:00Z"),
        _reading(id="r-nocode", title="No Code Reading", test_id="", created_at="2026-12-11T00:00:00Z"),
        _reading(id="r-cam", title="Cambridge 18 Test 2", test_id="cambridge-18-t2", created_at="2026-12-11T00:00:00Z"),
        _reading(id="r-meta", title="Source Cam Reading", metadata={"source": "cambridge"}, created_at="2026-12-11T00:00:00Z"),
        _reading(id="r-test", title="[STAGING] Reading", created_at="2026-12-11T00:00:00Z"),
    ]
    res_r = client.get(CANDIDATES_URL, params={"skill": "reading"})
    assert res_r.status_code == 200
    assert res_r.json() == {"items": [{"id": "r-ok", "title": "Practice Reading 1", "kind": None}], "truncated": False}

    db.tables["topics"] = [
        {"id": "t-ok", "title": "Hometown", "part": 1, "is_active": True, "created_at": "2026-12-10T00:00:00Z"},
        {"id": "t-off", "title": "Retired Topic", "part": 2, "is_active": False, "created_at": "2026-12-11T00:00:00Z"},
        {"id": "t-test", "title": "E2E Speaking Topic", "part": 1, "is_active": True, "created_at": "2026-12-11T00:00:00Z"},
    ]
    res_s = client.get(CANDIDATES_URL, params={"skill": "speaking"})
    assert res_s.status_code == 200
    assert res_s.json() == {"items": [{"id": "t-ok", "title": "Hometown", "kind": "Part 1"}], "truncated": False}


def test_candidates_truncates_at_200_and_filters_by_q(db, client):
    db.tables["topics"] = [
        {"id": f"t-{i:03d}", "title": f"Topic {i:03d}" if i != 5 else "Unique Hobby Topic",
         "part": 1, "is_active": True, "created_at": f"2026-12-01T00:{i // 60:02d}:{i % 60:02d}Z"}
        for i in range(215)
    ]
    full = client.get(CANDIDATES_URL, params={"skill": "speaking"})
    assert full.status_code == 200
    body = full.json()
    assert len(body["items"]) == 200
    assert body["truncated"] is True

    filtered = client.get(CANDIDATES_URL, params={"skill": "speaking", "q": "unique hobby"})
    assert filtered.status_code == 200
    assert filtered.json() == {
        "items": [{"id": "t-005", "title": "Unique Hobby Topic", "kind": "Part 1"}],
        "truncated": False,
    }


@pytest.mark.parametrize("skill,table,row", [
    ("reading", "reading_public_practice_catalog", _reading(test_id="cam-15-t1")),
    ("listening", "listening_public_practice_catalog", _listening(metadata={"source": "cambridge"})),
])
def test_patch_refuses_cambridge_gated_paper_with_422(db, client, skill, table, row):
    db.tables[table] = [row]
    ident = RT if skill == "reading" else LT
    res = _patch(client, [{"skill": skill, "value": {"test_uuid": ident}}])
    assert res.status_code == 422
    assert res.json()["detail"] == {
        "code": "starter_paper_unavailable",
        "message": learner_starters.UNAVAILABLE[1],
        "skill": skill,
    }
    assert db.calls == [] and db.tables["admin_settings_log"] == []


def test_candidates_read_failure_returns_503(db, client):
    db.fail.add("reading_public_practice_catalog")
    res = client.get(CANDIDATES_URL, params={"skill": "reading"})
    assert res.status_code == 503
    assert res.json()["detail"]["code"] == "starter_candidates_unavailable"


@pytest.mark.parametrize("skill,table,row,child_table,child_row", [
    (
        "reading",
        "reading_public_practice_catalog",
        _reading(id=RT, test_id="R-SAFE", title="Innocent Reading", metadata={}),
        "reading_passages",
        {"test_id": RT, "slug": "cam-18-t1-p1", "metadata": {}},
    ),
    (
        "listening",
        "listening_public_practice_catalog",
        _listening(id=LT, test_id="L-SAFE", title="Innocent Listening", metadata={}),
        "listening_content",
        {"test_id": LT, "metadata": {"source": "cambridge"}},
    ),
])
def test_child_cambridge_rows_excluded_from_candidates_and_refused_on_patch(
    db, client, skill, table, row, child_table, child_row,
):
    db.tables[table] = [row]
    db.tables[child_table] = [child_row]

    cand = client.get(CANDIDATES_URL, params={"skill": skill})
    assert cand.status_code == 200
    assert cand.json() == {"items": [], "truncated": False}

    ident = RT if skill == "reading" else LT
    res = _patch(client, [{"skill": skill, "value": {"test_uuid": ident}}])
    assert res.status_code == 422
    assert res.json()["detail"] == {
        "code": "starter_paper_unavailable",
        "message": learner_starters.UNAVAILABLE[1],
        "skill": skill,
    }


@pytest.mark.parametrize("skill,child_table,ident", [
    ("reading", "reading_passages", RT),
    ("listening", "listening_content", LT),
])
def test_child_table_read_failure_fails_closed(db, client, skill, child_table, ident):
    db.fail.add(child_table)

    cand = client.get(CANDIDATES_URL, params={"skill": skill})
    assert cand.status_code == 503
    assert cand.json()["detail"]["code"] == "starter_candidates_unavailable"

    patch_res = _patch(client, [{"skill": skill, "value": {"test_uuid": ident}}])
    assert patch_res.status_code == 503
    assert patch_res.json()["detail"]["code"] == "settings_write_failed"

    out = learner_starters.items(db, {skill: {"test_uuid": ident}})
    row = next(item for item in out if item["skill"] == skill)
    assert row["available"] is None


def test_candidates_searches_beyond_1000_rows_before_truncating(db, client):
    rows = [
        _reading(
            id=f"r-{i:04d}",
            test_id=f"R-{i:04d}",
            title=f"Reading Paper {i:04d}",
            created_at=f"2026-12-{(i // 50) + 1:02d}T{(i % 24):02d}:{(i % 60):02d}:00Z",
        )
        for i in range(1050)
    ]
    rows.append(
        _reading(
            id="r-old-target",
            test_id="R-OLD",
            title="Bài cũ vượt 1000",
            created_at="2020-01-01T00:00:00Z",
        )
    )
    db.tables["reading_public_practice_catalog"] = rows

    found = client.get(CANDIDATES_URL, params={"skill": "reading", "q": "vượt 1000"})
    assert found.status_code == 200
    assert found.json() == {
        "items": [{"id": "r-old-target", "title": "Bài cũ vượt 1000", "kind": None}],
        "truncated": False,
    }

    unfiltered = client.get(CANDIDATES_URL, params={"skill": "reading"})
    assert unfiltered.status_code == 200
    assert len(unfiltered.json()["items"]) == 200
    assert unfiltered.json()["truncated"] is True


def test_candidates_and_current_items_expose_paper_kind_without_extra_reads_or_search_leak(db, client):
    db.tables["listening_public_practice_catalog"] = [
        _listening(id="l-full", title="Listening Alpha", test_type="full", created_at="2026-12-10T05:00:00Z"),
        _listening(id="l-mini", title="Listening Beta", test_type="mini", created_at="2026-12-10T04:00:00Z"),
        _listening(id="l-drill", title="Listening Gamma", test_type="drill", created_at="2026-12-10T03:00:00Z"),
        _listening(id="l-practice", title="Listening Delta", test_type="practice", created_at="2026-12-10T02:00:00Z"),
        _listening(id="l-empty", title="Listening Epsilon", test_type="", created_at="2026-12-10T01:00:00Z"),
        _listening(id="l-unknown", title="Listening Zeta", test_type="custom", created_at="2026-12-10T00:00:00Z"),
    ]
    db.tables["reading_public_practice_catalog"] = [
        _reading(id="r-full", test_id="R-F", title="Reading Full", test_type="full", created_at="2026-12-10T02:00:00Z"),
        _reading(id="r-mini", test_id="R-M", title="Reading One", test_type="mini", created_at="2026-12-10T01:00:00Z"),
    ]
    db.tables["topics"] = [
        {"id": ST, "title": "Hometown", "part": 2, "is_active": True, "created_at": "2026-12-10T00:00:00Z"},
    ]

    l_cands = client.get(CANDIDATES_URL, params={"skill": "listening"}).json()["items"]
    assert {r["id"]: r["kind"] for r in l_cands} == {
        "l-full": "Full test",
        "l-mini": "Mini test",
        "l-drill": "Bài luyện",
        "l-practice": "Bài luyện",
        "l-empty": None,
        "l-unknown": None,
    }
    # Kind label ("Mini test") must NOT leak into candidate title search.
    assert client.get(CANDIDATES_URL, params={"skill": "reading", "q": "Mini"}).json()["items"] == []

    # Current items carry exact kind and keep DB read count at 2 per L/R paper (open_papers + catalog meta, +1 children).
    queries = []
    orig_table = db.table

    def counting_table(name):
        queries.append(name)
        return orig_table(name)

    db.table = counting_table
    current = learner_starters.items(db, {
        "listening": {"test_uuid": "l-mini"},
        "reading": {"test_uuid": "r-full"},
        "speaking": {"topic_id": ST},
    })
    by_skill = {row["skill"]: row for row in current}
    assert by_skill["listening"]["kind"] == "Mini test"
    assert by_skill["reading"]["kind"] == "Full test"
    assert by_skill["speaking"]["kind"] == "Part 2"
    assert by_skill["writing"]["kind"] is None
    assert queries.count("listening_public_practice_catalog") == 2
    assert queries.count("reading_public_practice_catalog") == 2
    assert queries.count("topics") == 1
