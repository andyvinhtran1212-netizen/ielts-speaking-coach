"""Mục 1002 · D-1286 (Điểm 1a / kho 219): /admin/flashcards/stats uses Vietnam study day."""

from __future__ import annotations

import asyncio
from datetime import datetime, time, timedelta, timezone

import pytest

from routers.admin import vocab as vocab_module
from services import study_day
from tests.test_admin_flashcard_stats import _StubBuilder, _StubClient, _allow_admin


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _freeze_clock(monkeypatch, instant_utc: datetime) -> None:
    class _FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant_utc if tz is None else instant_utc.astimezone(tz)

    monkeypatch.setattr(vocab_module, "datetime", _FrozenDatetime)
    monkeypatch.setattr(study_day, "vn_now", lambda _now=None: instant_utc.astimezone(study_day.VN_TZ))
    monkeypatch.setattr(
        study_day,
        "vn_today",
        lambda _now=None: instant_utc.astimezone(study_day.VN_TZ).date(),
    )


def _install_capturing_stub(monkeypatch, log_rows: list[dict]) -> dict:
    captured: dict[str, str | None] = {"cutoff_iso": None, "snapshot_to": None}

    class _CapturingBuilder(_StubBuilder):
        def gte(self, col, value):
            if self._table == "flashcard_review_log":
                captured["cutoff_iso"] = value
            return super().gte(col, value)

        def lte(self, col, value):
            if self._table == "flashcard_review_log":
                captured["snapshot_to"] = value
            return super().lte(col, value)

    class _CapturingClient(_StubClient):
        def table(self, name):
            return _CapturingBuilder(self, name)

    monkeypatch.setattr(
        vocab_module,
        "supabase_admin",
        _CapturingClient(
            {
                "flashcard_stacks": ([], 0),
                "flashcard_cards": ([], 0),
                "flashcard_reviews": ([], None),
                "flashcard_review_log": (log_rows, None),
                "user_vocabulary": ([], None),
            }
        ),
    )
    return captured


@pytest.mark.parametrize(
    "label,now_utc,early_rows,expected_today,expected_prev,expected_today_count,expected_prev_count",
    [
        (
            "06:30_VN",
            datetime(2026, 12, 25, 23, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-25 23:30 VN -> previous VN day
                {"id": "l-prev", "user_id": "u1", "rating": "good", "reviewed_at": "2026-12-25T16:30:00+00:00"},
                # 2026-12-26 00:30 VN (inside 00:00-07:00 VN) -> today VN day
                {"id": "l-early-1", "user_id": "u1", "rating": "good", "reviewed_at": "2026-12-25T17:30:00+00:00"},
                # 2026-12-26 06:10 VN (inside 00:00-07:00 VN) -> today VN day
                {"id": "l-early-2", "user_id": "u2", "rating": "easy", "reviewed_at": "2026-12-25T23:10:00+00:00"},
            ],
            "2026-12-26",
            "2026-12-25",
            2,
            1,
        ),
        (
            "07:30_VN",
            datetime(2026, 12, 26, 0, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-25 23:59:59 VN -> previous VN day
                {"id": "l-prev", "user_id": "u1", "rating": "good", "reviewed_at": "2026-12-25T16:59:59+00:00"},
                # 2026-12-26 01:00 VN (inside 00:00-07:00 VN) -> today VN day
                {"id": "l-early-1", "user_id": "u1", "rating": "good", "reviewed_at": "2026-12-25T18:00:00+00:00"},
                # 2026-12-26 06:55 VN (inside 00:00-07:00 VN) -> today VN day
                {"id": "l-early-2", "user_id": "u2", "rating": "hard", "reviewed_at": "2026-12-25T23:55:00+00:00"},
                # 2026-12-26 07:10 VN -> today VN day
                {"id": "l-after-7", "user_id": "u3", "rating": "easy", "reviewed_at": "2026-12-26T00:10:00+00:00"},
            ],
            "2026-12-26",
            "2026-12-25",
            3,
            1,
        ),
        (
            "month_boundary_2027_01_01_06_30_VN",
            datetime(2026, 12, 31, 23, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-31 23:59 VN -> previous month/year VN day
                {"id": "l-prev-year", "user_id": "u1", "rating": "good", "reviewed_at": "2026-12-31T16:59:00+00:00"},
                # 2027-01-01 00:05 VN (inside 00:00-07:00 VN) -> 2027-01-01 VN day
                {"id": "l-new-year", "user_id": "u2", "rating": "easy", "reviewed_at": "2026-12-31T17:05:00+00:00"},
            ],
            "2027-01-01",
            "2026-12-31",
            1,
            1,
        ),
    ],
)
def test_flashcard_stats_groups_and_cuts_by_vn_day(
    monkeypatch,
    label,
    now_utc,
    early_rows,
    expected_today,
    expected_prev,
    expected_today_count,
    expected_prev_count,
):
    _allow_admin(monkeypatch)
    monkeypatch.setattr(vocab_module, "require_admin", vocab_module.require_admin)
    _freeze_clock(monkeypatch, now_utc)
    captured = _install_capturing_stub(monkeypatch, early_rows)

    out = _run(vocab_module.admin_flashcard_stats(days=7, authorization="Bearer x"))
    assert out["partial"] == [], label

    expected_cutoff_day = now_utc.astimezone(study_day.VN_TZ).date() - timedelta(days=7)
    expected_cutoff_utc = datetime.combine(
        expected_cutoff_day, time.min, tzinfo=study_day.VN_TZ
    ).astimezone(timezone.utc)
    assert captured["cutoff_iso"] == expected_cutoff_utc.isoformat()
    assert captured["cutoff_iso"].endswith("+00:00")

    series = out["stats"]["timeseries"]
    assert len(series) == 8
    assert series[-1] == {"date": expected_today, "reviews": expected_today_count}
    assert series[-2] == {"date": expected_prev, "reviews": expected_prev_count}
