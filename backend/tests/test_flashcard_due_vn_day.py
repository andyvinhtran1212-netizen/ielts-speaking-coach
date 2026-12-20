"""Behavioral tests for D-312 / FLASHCARD-DUE-VN-DAY-1 (04:00 VN study day)."""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4
from zoneinfo import ZoneInfo

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from models.vocabulary_sets import SessionStart
from routers import flashcards as fc
from routers import vocabulary_sets as vs_routes
from services import dashboard_aggregator as da
from services import srs
from services import student_home_aggregator as sha
from services import vocab_units as vu
from services import vocabulary_sets as vs_svc

VN = ZoneInfo("Asia/Ho_Chi_Minh")


class _Query:
    def __init__(self, rows: list[dict], *, table_name: str, capture_lte: list[tuple[str, str]] | None = None):
        self._rows = list(rows)
        self._table_name = table_name
        self._capture_lte = capture_lte
        self._count = None
        self._limit = None
        self._range = None
        self._order_cols: list[tuple[str, bool]] = []

    def select(self, *_args, count=None, **_kwargs):
        self._count = count
        return self

    def eq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def neq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) != val]
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in allowed]
        return self

    def lte(self, col, val):
        if self._capture_lte is not None:
            self._capture_lte.append((self._table_name, val))
        cutoff = _parse_iso(val)
        self._rows = [r for r in self._rows if r.get(col) and _parse_iso(r[col]) <= cutoff]
        return self

    def gte(self, col, val):
        bound = _parse_iso(val)
        self._rows = [r for r in self._rows if r.get(col) and _parse_iso(r[col]) >= bound]
        return self

    def order(self, col, desc=False):
        self._order_cols.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        rows = list(self._rows)
        for col, desc in reversed(self._order_cols):
            rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        total = len(rows)
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows, count=total if self._count == "exact" else None)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], capture_lte: list[tuple[str, str]] | None = None):
        self._tables = tables
        self._capture_lte = capture_lte

    def table(self, name: str):
        return _Query(self._tables.get(name, []), table_name=name, capture_lte=self._capture_lte)


def _parse_iso(raw: str) -> datetime:
    dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt


def test_due_cutoff_uses_0400_vn_study_day_rollover():
    assert srs.STUDY_DAY_ROLLOVER_HOUR_VN == 4
    assert str(srs.VN_TZ) == "Asia/Ho_Chi_Minh"

    # 14:23 VN on 2026-12-18 -> 2026-12-19 03:59:59.999999 VN (2026-12-18 20:59:59.999999Z)
    expected_dec18 = datetime(2026, 12, 18, 20, 59, 59, 999999, tzinfo=timezone.utc)
    assert srs.due_cutoff(datetime(2026, 12, 18, 14, 23, tzinfo=VN)) == expected_dec18
    assert srs.due_cutoff(datetime(2026, 12, 18, 23, 50, tzinfo=VN)) == expected_dec18

    # 16:59Z (23:59 VN) and 17:00Z (00:00 VN) are the SAME study day — 17:00Z is NOT a boundary.
    assert srs.due_cutoff(datetime(2026, 12, 18, 16, 59, tzinfo=timezone.utc)) == expected_dec18
    assert srs.due_cutoff(datetime(2026, 12, 18, 17, 0, tzinfo=timezone.utc)) == expected_dec18

    # 03:59:59 VN on 2026-12-19 is still study day 2026-12-18.
    assert srs.due_cutoff(datetime(2026, 12, 19, 3, 59, 59, tzinfo=VN)) == expected_dec18

    # 04:00:00 VN on 2026-12-19 rolls over to study day 2026-12-19.
    expected_dec19 = datetime(2026, 12, 19, 20, 59, 59, 999999, tzinfo=timezone.utc)
    assert srs.due_cutoff(datetime(2026, 12, 19, 4, 0, 0, tzinfo=VN)) == expected_dec19

    # Naive datetimes are interpreted as UTC.
    assert srs.due_cutoff(datetime(2026, 12, 18, 17, 0, 0)) == expected_dec18


def test_review_at_2350_vn_good_interval_1_does_not_reappear_before_0400_vn(monkeypatch):
    reviewed_at = datetime(2026, 12, 18, 23, 50, 0, tzinfo=VN)

    class _FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return reviewed_at.astimezone(tz) if tz else reviewed_at.astimezone(timezone.utc).replace(tzinfo=None)

    monkeypatch.setattr(srs, "datetime", _FrozenDatetime)
    result = srs.update_srs(
        SimpleNamespace(ease_factor=2.5, interval_days=0, review_count=0, lapse_count=0),
        "good",
    )
    assert result["interval_days"] == 1
    row = {"vocabulary_id": "v-night", "next_review_at": result["next_review_at"]}

    # Still study day 2026-12-18 at 23:55 VN, 00:10 VN, and 03:59 VN -> NOT due.
    for check_vn in (
        datetime(2026, 12, 18, 23, 55, tzinfo=VN),
        datetime(2026, 12, 19, 0, 10, tzinfo=VN),
        datetime(2026, 12, 19, 3, 59, tzinfo=VN),
    ):
        assert fc._filter_due_rows([row], now=check_vn) == []

    # At 04:00 VN on 2026-12-19, study day rolls over -> card IS due.
    assert [r["vocabulary_id"] for r in fc._filter_due_rows([row], now=datetime(2026, 12, 19, 4, 0, tzinfo=VN))] == ["v-night"]


def test_card_due_2000_next_day_surfaces_at_0400_and_excludes_following_rollover():
    due_dec19_evening = {"vocabulary_id": "dec19", "next_review_at": datetime(2026, 12, 19, 20, 0, tzinfo=VN).isoformat()}
    due_dec20_rollover = {"vocabulary_id": "dec20", "next_review_at": datetime(2026, 12, 20, 4, 0, tzinfo=VN).isoformat()}
    rows = [due_dec19_evening, due_dec20_rollover]

    assert fc._filter_due_rows(rows, now=datetime(2026, 12, 18, 23, 0, tzinfo=VN)) == []
    assert [r["vocabulary_id"] for r in fc._filter_due_rows(rows, now=datetime(2026, 12, 19, 4, 0, tzinfo=VN))] == ["dec19"]
    assert [r["vocabulary_id"] for r in fc._filter_due_rows(rows, now=datetime(2026, 12, 19, 8, 0, tzinfo=VN))] == ["dec19"]
    assert [r["vocabulary_id"] for r in fc._filter_due_rows(rows, now=datetime(2026, 12, 19, 23, 59, tzinfo=VN))] == ["dec19"]
    assert [r["vocabulary_id"] for r in fc._filter_due_rows(rows, now=datetime(2026, 12, 20, 4, 0, tzinfo=VN))] == ["dec19", "dec20"]


def test_all_due_readers_agree_on_single_fixture(monkeypatch):
    user_id = "user-286"
    now_vn = datetime(2026, 12, 19, 8, 0, tzinfo=VN)
    expected_cutoff = srs.due_cutoff(now_vn)
    expected_cutoff_iso = expected_cutoff.isoformat()

    # Fixed clock for every module importing `due_cutoff`
    monkeypatch.setattr(fc, "due_cutoff", lambda _now=None: expected_cutoff)
    monkeypatch.setattr(sha, "due_cutoff", lambda _now=None: expected_cutoff)
    monkeypatch.setattr(da, "due_cutoff", lambda _now=None: expected_cutoff)
    monkeypatch.setattr(vu, "due_cutoff", lambda _now=None: expected_cutoff)
    monkeypatch.setattr(vs_svc, "due_cutoff", lambda _now=None: expected_cutoff)
    monkeypatch.setattr(vs_routes, "due_cutoff", lambda _now=None: expected_cutoff)

    # Cards: 1 overdue, 1 later today (20:00 VN), 1 exact next rollover (NOT due), 1 next week (NOT due)
    review_times = {
        "c1": datetime(2026, 12, 18, 9, 0, tzinfo=VN).isoformat(),
        "c2": datetime(2026, 12, 19, 20, 0, tzinfo=VN).isoformat(),
        "c3": datetime(2026, 12, 20, 4, 0, tzinfo=VN).isoformat(),
        "c4": (now_vn + timedelta(days=5)).isoformat(),
    }

    flashcard_reviews = [
        {
            "id": f"r-{cid}",
            "user_id": user_id,
            "vocabulary_id": cid,
            "interval_days": 1,
            "ease_factor": 2.5,
            "review_count": 1,
            "lapse_count": 0,
            "last_reviewed_at": datetime(2026, 12, 17, 9, 0, tzinfo=VN).isoformat(),
            "next_review_at": ts,
        }
        for cid, ts in review_times.items()
    ]
    user_vocabulary = [
        {
            "id": cid,
            "user_id": user_id,
            "headword": cid,
            "is_archived": False,
            "is_pending": False,
            "is_skipped": False,
            "source_type": "manual",
        }
        for cid in review_times
    ]
    mastery_rows = [
        {"user_id": user_id, "kp_id": f"kp-{cid}", "dimension": "meaning", "state": "controlled", "next_review_at": ts}
        for cid, ts in review_times.items()
    ]
    cards = [
        {
            "id": cid,
            "slug": cid,
            "category": "study",
            "headword": cid,
            "gloss_vi": f"nghia {cid}",
            "definition_en": "",
            "example": f"We use {cid}.",
            "pronunciation": "",
            "part_of_speech": "n",
            "level": "B1",
            "audio_headword": "",
            "audio_example": "",
        }
        for cid in review_times
    ]
    progress_rows = [
        {
            "user_id": user_id,
            "card_id": cid,
            "familiar": True,
            "recall_attempts": 1,
            "recall_correct": 1,
            "next_review_at": ts,
            "review_count": 1,
        }
        for cid, ts in review_times.items()
    ]
    set_id = str(uuid4())
    set_row = {
        "id": set_id,
        "title": "VN Study Day Set",
        "description": "Fixture",
        "status": "published",
        "version": 1,
        "published_revision": 1,
        "library": True,
        "course_ids": [],
        "cohort_ids": [],
        "card_ids": list(review_times),
    }
    revision_row = {
        "set_id": set_id,
        "revision": 1,
        "title": "VN Study Day Set",
        "description": "Fixture",
        "library": True,
        "course_ids": [],
        "cohort_ids": [],
        "cards": cards,
    }

    lte_calls: list[tuple[str, str]] = []
    db = _FakeDB(
        {
            "flashcard_reviews": flashcard_reviews,
            "user_vocabulary": user_vocabulary,
            "flashcard_stacks": [],
            "user_kp_dimension_mastery": mastery_rows,
            "vocab_learning_units": [
                {
                    "id": f"unit-{cid}",
                    "kp_id": f"kp-{cid}",
                    "unit_slug": cid,
                    "display_headword": cid,
                    "target_level": "B1",
                    "status": "published",
                }
                for cid in review_times
            ],
            "vocabulary_sets": [set_row],
            "vocabulary_set_revisions": [revision_row],
            "vocabulary_shared_progress": progress_rows,
            "vocabulary_set_sessions": [],
        },
        capture_lte=lte_calls,
    )

    # 1. Due stack helper + count
    due_count = fc._count_due_vocab(db)
    due_cards = fc._fetch_due_vocab_cards(db)
    assert due_count == 2
    assert [c["id"] for c in due_cards] == ["c1", "c2"]

    # 2. GET /api/flashcards/due + GET /api/flashcards/stats
    async def _fake_user(_auth=None):
        return {"id": user_id}

    monkeypatch.setattr(fc, "get_supabase_user", _fake_user)
    monkeypatch.setattr(fc, "is_flashcard_enabled", lambda *_args: True)
    monkeypatch.setattr(fc, "_user_sb", lambda _auth: db)
    due_resp = asyncio.run(fc.get_due_cards(limit=20, authorization="Bearer tok"))
    stats_resp = asyncio.run(fc.get_stats(authorization="Bearer tok"))
    assert len(due_resp["cards"]) == 2
    assert [c["id"] for c in due_resp["cards"]] == ["c1", "c2"]
    assert stats_resp["due_now"] == 2

    # 3. Student home aggregator
    home_vocab = sha._build_vocabulary(db, user_id)
    assert home_vocab["flashcards_due"] == 2

    # 4. Dashboard aggregator
    assert da._build_flashcard_due_count(db, user_id) == 2

    # 5. Vocab units today
    monkeypatch.setattr(vu, "supabase_admin", db)
    monkeypatch.setattr(vu, "_rows", lambda res: list(res.data or []))
    monkeypatch.setattr(
        vu,
        "_load_published_units",
        lambda unit_ids=None: [
            ({"id": f"unit-{cid}", "kp_id": f"kp-{cid}", "unit_slug": cid}, {"id": f"v-{cid}"})
            for cid in review_times
            if unit_ids is None or f"unit-{cid}" in unit_ids
        ],
    )
    monkeypatch.setattr(vu, "_unit_summary", lambda unit, _version: {"id": unit["id"], "slug": unit["unit_slug"]})
    today = vu.get_today(user_id, include_recommendations=False)
    assert len(today["due"]) == 2
    assert {item["kp_id"] for item in today["due"]} == {"kp-c1", "kp-c2"}

    # 5b. Vocab units mastery agrees with today under the same 04:00 VN study-day cutoff.
    mastery = vu.get_user_mastery(user_id)
    meaning_states = {
        item["kp_id"]: item["state"]
        for item in mastery["items"]
        if item["dimension"] == "meaning"
    }
    assert meaning_states == {
        "kp-c1": "needs_refresh",
        "kp-c2": "needs_refresh",
        "kp-c3": "controlled",
        "kp-c4": "controlled",
    }

    # 6. Vocabulary sets SetOut / ProgressOut (due_count & is_due)
    out = vs_svc.set_out(db, set_row, user_id=user_id, detail=True, published=revision_row, all_progress=progress_rows)
    assert out.due_count == 2
    assert {p.card_id for p in out.progress if p.is_due} == {"c1", "c2"}
    assert {p.card_id for p in out.progress if not p.is_due} == {"c3", "c4"}

    # 7. Vocabulary sets review_only session start uses the same cutoff
    captured_items = {}
    monkeypatch.setattr(vs_routes, "db", db)
    monkeypatch.setattr(vs_routes, "get_supabase_user", _fake_user)
    monkeypatch.setattr(vs_routes, "block_new_work", lambda: None)
    monkeypatch.setattr(vs_svc, "get_set", lambda _db, _sid, _uid: set_row)
    monkeypatch.setattr(vs_svc, "revision", lambda _db, _row: revision_row)

    def _fake_rpc(_db, _name, params):
        captured_items["items"] = params["p_items"]
        return {
            "id": params["p_id"],
            "set_id": set_id,
            "title": set_row["title"],
            "revision": 1,
            "mode": params["p_mode"],
            "items": params["p_items"],
            "answers": [],
            "completed": False,
        }

    monkeypatch.setattr(vs_svc, "rpc", _fake_rpc)
    asyncio.run(
        vs_routes.start(
            set_id,
            SessionStart(client_id=uuid4(), mode="flashcards", review_only=True),
            authorization="Bearer tok",
        )
    )
    assert [item["card_id"] for item in captured_items["items"]] == ["c1", "c2"]

    # Every SQL `.lte("next_review_at", ...)` call used the exact same VN study-day cutoff.
    assert lte_calls
    assert {val for _, val in lte_calls} == {expected_cutoff_iso}
