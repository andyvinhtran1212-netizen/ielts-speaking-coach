"""SRS-REAL-GAP-1 (mục 459, D-521): parity tests against shared JSON cases."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from services import mastery, srs

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "frontend" / "tests" / "fixtures" / "srs-real-gap-cases.json"
CASES = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_shared_srs_real_gap_cases(case):
    review = SimpleNamespace(
        interval_days=case["interval_days"],
        ease_factor=case["ease_factor"],
        review_count=case["review_count"],
        lapse_count=case["lapse_count"],
    )
    now_dt = datetime.fromisoformat(case["now"].replace("Z", "+00:00"))
    out = srs.update_srs(
        review,
        case["rating"],
        floor=case["floor"],
        last_reviewed_at=case["last_reviewed_at"],
        next_review_at=case["next_review_at"],
        now=now_dt,
    )
    assert out["interval_days"] == case["expected_interval"]
    # The server keeps ease one step above the page's floor of 1.3 (mục 987).
    assert abs(out["ease_factor"] - max(case["expected_ease"], srs._EASE_FLOOR)) < 1e-9
    assert out["lapse_count"] == case["expected_lapse"]


def test_four_good_reviews_same_day_stay_at_two_days_and_not_mastered():
    t0 = datetime(2026, 12, 22, 10, 0, tzinfo=timezone(timedelta(hours=7)))
    review = SimpleNamespace(interval_days=1, ease_factor=2.5, review_count=0, lapse_count=0)
    last_at = None
    next_at = None
    intervals = []
    for step in range(4):
        out = srs.update_srs(
            review,
            "good",
            last_reviewed_at=last_at,
            next_review_at=next_at,
            now=t0 + timedelta(minutes=step * 5),
        )
        intervals.append(out["interval_days"])
        review = SimpleNamespace(
            interval_days=out["interval_days"],
            ease_factor=out["ease_factor"],
            review_count=out["review_count"],
            lapse_count=out["lapse_count"],
        )
        last_at = out["last_reviewed_at"]
        next_at = out["next_review_at"]

    assert intervals == [2, 2, 2, 2]
    assert review.review_count == 4
    assert mastery.derive_mastery_status(out) == "learning"
