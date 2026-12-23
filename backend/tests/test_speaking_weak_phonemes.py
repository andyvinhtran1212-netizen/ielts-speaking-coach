"""Tests for GET /api/speaking/weak-phonemes (SPK-WEAK-PHONEME-1)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

from main import app
from routers import speaking_insights as mod
from services.phoneme_ref import PHONEME_REF

_NOW = datetime.now(timezone.utc)
_RECENT = (_NOW - timedelta(days=2)).isoformat()
_STALE = (_NOW - timedelta(days=31)).isoformat()


class _Resp:
    def __init__(self, data):
        self.data = data


class _FakeTable:
    def __init__(self, rows: list[dict], *, enforce_is_null: bool = True):
        self._rows = list(rows)
        self._enforce_is_null = enforce_is_null
        self.eq_calls: list[tuple[str, object]] = []
        self.is_calls: list[tuple[str, object]] = []

    def select(self, *_cols):
        return self

    def eq(self, field: str, value):
        self.eq_calls.append((field, value))
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field: str, value):
        self.is_calls.append((field, value))
        if self._enforce_is_null and value == "null":
            self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def gte(self, field: str, value):
        self._rows = [r for r in self._rows if (r.get(field) or "") >= value]
        return self

    def in_(self, field: str, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def order(self, field: str, desc: bool = False):
        self._rows.sort(key=lambda r: r.get(field) or "", reverse=desc)
        return self

    def range(self, start: int, end: int):
        self._rows = self._rows[start:end + 1]
        return self

    def execute(self):
        return _Resp(self._rows)


class _FakeDB:
    def __init__(self, marks: list[dict], sessions: list[dict]):
        self.marks = list(marks)
        self.sessions = list(sessions)
        self.tables_seen: list[_FakeTable] = []

    def table(self, name: str):
        if name == "speaking_progress_marks":
            t = _FakeTable(self.marks)
        elif name == "sessions":
            t = _FakeTable(self.sessions)
        else:
            t = _FakeTable([])
        self.tables_seen.append(t)
        return t


def _mark(
    session_id: str,
    weak_phonemes,
    *,
    user_id: str = "u-1",
    class_assignment_item_id: str | None = None,
    recorded_at: str = _RECENT,
) -> dict:
    return {
        "user_id": user_id,
        "session_id": session_id,
        "weak_phonemes": weak_phonemes,
        "class_assignment_item_id": class_assignment_item_id,
        "recorded_at": recorded_at,
    }


def _session(
    session_id: str,
    *,
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
    published: bool = False,
) -> dict:
    return {
        "id": session_id,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
        "published": published,
    }


async def _call(db: _FakeDB, user_id: str = "u-1"):
    from fastapi import Response

    async def _auth(_hdr):
        return {"id": user_id}

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth):
        out = await mod.get_weak_phonemes(resp, authorization="Bearer test-token")
    return out, resp


@pytest.mark.asyncio
async def test_a_threshold_zero_nine_and_ten_sentences():
    # 0 sentences -> empty
    out0, resp0 = await _call(_FakeDB([], []))
    assert out0.sample_count == 0
    assert out0.items == []
    assert resp0.headers["cache-control"] == "private, no-store"

    # 9 sentences -> empty items
    marks9 = [_mark(f"s-{i}", ["th", "ih", "z"]) for i in range(9)]
    sessions9 = [_session(f"s-{i}") for i in range(9)]
    out9, _ = await _call(_FakeDB(marks9, sessions9))
    assert out9.sample_count == 9
    assert out9.items == []

    # 10 sentences -> top 3 phonemes returned with PHONEME_REF details
    marks10 = (
        [_mark(f"s-{i}", ["th", "ih", "z", "er"]) for i in range(4)]
        + [_mark(f"s-{i}", ["th", "ih", "z"]) for i in range(4, 7)]
        + [_mark(f"s-{i}", ["th", "ih"]) for i in range(7, 9)]
        + [_mark("s-9", ["th"])]
    )
    sessions10 = [_session(f"s-{i}") for i in range(10)]
    out10, _ = await _call(_FakeDB(marks10, sessions10))
    assert out10.window_days == 30
    assert out10.sample_count == 10
    assert [(item.symbol, item.count) for item in out10.items] == [
        ("th", 10),
        ("ih", 9),
        ("z", 7),
    ]
    assert out10.items[0].ipa == PHONEME_REF["th"]["ipa"]
    assert out10.items[0].examples == PHONEME_REF["th"]["examples"]
    assert out10.items[0].tip_vn == PHONEME_REF["th"]["tip_vn"]


@pytest.mark.asyncio
async def test_b_phoneme_appearing_in_only_two_sentences_is_excluded():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(8)]
        + [_mark(f"s-{i}", ["th", "zh"]) for i in range(8, 10)]
    )
    sessions = [_session(f"s-{i}") for i in range(10)]
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 10
    assert [item.symbol for item in out.items] == ["th"]


@pytest.mark.asyncio
async def test_c_null_weak_phonemes_and_stale_marks_do_not_count_toward_threshold():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(8)]
        + [_mark(f"n-{i}", None) for i in range(4)]
        + [_mark("old-1", ["th"], recorded_at=_STALE)]
        + [_mark("old-2", ["th"], recorded_at=_STALE)]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(8)]
        + [_session(f"n-{i}") for i in range(4)]
        + [_session("old-1"), _session("old-2")]
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 8
    assert out.items == []


@pytest.mark.asyncio
async def test_c_empty_weak_phonemes_list_does_not_count_toward_threshold():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(9)]
        + [_mark(f"empty-{i}", []) for i in range(5)]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(9)]
        + [_session(f"empty-{i}") for i in range(5)]
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 9
    assert out.items == []


@pytest.mark.asyncio
async def test_d_and_h_mock_sitting_locked_and_published_are_both_excluded():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(8)]
        + [_mark("mock-locked", ["th", "ey"])]
        + [_mark("mock-published", ["th", "ey"])]
        + [_mark("unreadable-session", ["th", "ey"])]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(8)]
        + [_session("mock-locked", sitting_id="sit-1", published=False)]
        + [_session("mock-published", sitting_id="sit-2", published=True)]
        # "unreadable-session" intentionally absent from sessions result
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 8
    assert out.items == []


@pytest.mark.asyncio
async def test_c_empty_weak_phonemes_list_does_not_count_toward_threshold():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(9)]
        + [_mark(f"empty-{i}", []) for i in range(5)]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(9)]
        + [_session(f"empty-{i}") for i in range(5)]
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 9
    assert out.items == []


@pytest.mark.asyncio
async def test_e_published_class_assignment_marks_and_sessions_are_excluded():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(8)]
        + [_mark("asg-mark", ["th"], class_assignment_item_id="item-1")]
        + [_mark("asg-sess", ["th"], class_assignment_item_id=None)]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(8)]
        + [_session("asg-mark", class_assignment_item_id="item-1", published=True)]
        + [_session("asg-sess", class_assignment_item_id="item-2", published=True)]
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 8
    assert out.items == []


@pytest.mark.asyncio
async def test_c_empty_weak_phonemes_list_does_not_count_toward_threshold():
    marks = (
        [_mark(f"s-{i}", ["th"]) for i in range(9)]
        + [_mark(f"empty-{i}", []) for i in range(5)]
    )
    sessions = (
        [_session(f"s-{i}") for i in range(9)]
        + [_session(f"empty-{i}") for i in range(5)]
    )
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 9
    assert out.items == []


@pytest.mark.asyncio
async def test_f_unknown_phoneme_symbols_not_in_phoneme_ref_are_dropped():
    marks = [_mark(f"s-{i}", ["not_a_real_sapi_code", "th"]) for i in range(10)]
    sessions = [_session(f"s-{i}") for i in range(10)]
    out, _ = await _call(_FakeDB(marks, sessions))
    assert out.sample_count == 10
    assert [item.symbol for item in out.items] == ["th"]


@pytest.mark.asyncio
async def test_g_user_id_comes_only_from_jwt_and_never_reads_other_users():
    marks = (
        [_mark(f"other-{i}", ["th", "z"], user_id="u-other") for i in range(10)]
        + [_mark(f"self-{i}", ["th"], user_id="u-1") for i in range(3)]
    )
    sessions = (
        [_session(f"other-{i}") for i in range(10)]
        + [_session(f"self-{i}") for i in range(3)]
    )
    db = _FakeDB(marks, sessions)
    out, _ = await _call(db, user_id="u-1")
    assert out.sample_count == 3
    assert out.items == []
    assert ("user_id", "u-1") in db.tables_seen[0].eq_calls


def test_route_registered_under_active_learner_in_main_app():
    from fastapi.testclient import TestClient
    from services.activation_gate import require_active_learner

    schema_paths = app.openapi()["paths"]
    assert "/api/speaking/weak-phonemes" in schema_paths
    assert "get" in schema_paths["/api/speaking/weak-phonemes"]

    # Real HTTP call through FastAPI app + _ACTIVE_LEARNER dependency
    client = TestClient(app)
    res_unauth = client.get("/api/speaking/weak-phonemes")
    assert res_unauth.status_code in (401, 403)

    db = _FakeDB(
        [_mark(f"s-{i}", ["th", "ih", "z"]) for i in range(10)],
        [_session(f"s-{i}") for i in range(10)],
    )

    async def _auth(_hdr):
        return {"id": "u-1"}

    async def _active():
        return None

    app.dependency_overrides[require_active_learner] = _active
    try:
        with patch.object(mod, "supabase_admin", db), \
             patch.object(mod, "get_supabase_user", side_effect=_auth):
            res_ok = client.get(
                "/api/speaking/weak-phonemes",
                headers={"Authorization": "Bearer test-token"},
            )
    finally:
        app.dependency_overrides.pop(require_active_learner, None)

    assert res_ok.status_code == 200
    assert res_ok.headers["cache-control"] == "private, no-store"
    body = res_ok.json()
    assert body["sample_count"] == 10
    assert [item["symbol"] for item in body["items"]] == ["ih", "th", "z"]


@pytest.mark.asyncio
async def test_h_and_hh_merge_to_single_h_row_and_count_once_per_sentence():
    # Case 1: 10 sentences, 3 weak "h" -> one /h/ row with count 3.
    marks_h = [_mark(f"s-{i}", ["h"]) for i in range(3)] + [
        _mark(f"s-{i}", ["th"]) for i in range(3, 10)
    ]
    sessions = [_session(f"s-{i}") for i in range(10)]
    out_h, _ = await _call(_FakeDB(marks_h, sessions))
    assert out_h.sample_count == 10
    h_items = [item for item in out_h.items if item.ipa == "h"]
    assert len(h_items) == 1
    assert h_items[0].symbol == "hh"
    assert h_items[0].count == 3
    assert h_items[0].examples == PHONEME_REF["h"]["examples"]
    assert h_items[0].tip_vn == PHONEME_REF["hh"]["tip_vn"]

    # Case 2: sentence with both "h" and "hh" counts only once.
    marks_both = [
        _mark("s-0", ["h", "hh"]),
        _mark("s-1", ["h"]),
        _mark("s-2", ["hh"]),
    ] + [_mark(f"s-{i}", ["th"]) for i in range(3, 10)]
    out_both, _ = await _call(_FakeDB(marks_both, sessions))
    h_both = [item for item in out_both.items if item.ipa == "h"]
    assert len(h_both) == 1
    assert h_both[0].count == 3
