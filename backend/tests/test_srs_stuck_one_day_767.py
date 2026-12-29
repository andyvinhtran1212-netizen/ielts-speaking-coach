"""SRS-STUCK-ONE-DAY-1 (mục 767 · D-952): sequence and monotonicity grid tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from services import srs


def test_again_three_times_then_on_time_good_advances_every_step():
    t = datetime(2026, 12, 22, 10, 0, tzinfo=timezone(timedelta(hours=7)))
    review = SimpleNamespace(interval_days=1, ease_factor=2.5, review_count=0, lapse_count=0)
    last_at = None
    next_at = None

    for _ in range(3):
        out = srs.update_srs(review, "again", last_reviewed_at=last_at, next_review_at=next_at, now=t)
        review = SimpleNamespace(
            interval_days=out["interval_days"],
            ease_factor=out["ease_factor"],
            review_count=out["review_count"],
            lapse_count=out["lapse_count"],
        )
        last_at = out["last_reviewed_at"]
        next_at = out["next_review_at"]
        t = t + timedelta(minutes=10)

    assert abs(review.ease_factor - 1.9) < 1e-9
    intervals = []
    for _ in range(7):
        out = srs.update_srs(review, "good", last_reviewed_at=last_at, next_review_at=next_at, now=t)
        intervals.append(out["interval_days"])
        review = SimpleNamespace(
            interval_days=out["interval_days"],
            ease_factor=out["ease_factor"],
            review_count=out["review_count"],
            lapse_count=out["lapse_count"],
        )
        last_at = out["last_reviewed_at"]
        next_at = out["next_review_at"]
        t = t + timedelta(days=out["interval_days"])

    assert intervals == [1, 2, 3, 5, 9, 17, 32]


def test_on_time_grid_monotonic_and_strictly_increasing_good_easy():
    now = datetime(2026, 12, 22, 10, 0, tzinfo=timezone(timedelta(hours=7)))
    for interval in range(1, 201):
        last_at = (now - timedelta(days=interval)).isoformat()
        next_at = now.isoformat()
        for ease_tenths in range(13, 31):
            ease = ease_tenths / 10.0
            review = SimpleNamespace(interval_days=interval, ease_factor=ease, review_count=4, lapse_count=1)
            again = srs.update_srs(review, "again", floor=0, last_reviewed_at=last_at, next_review_at=next_at, now=now)["interval_days"]
            hard = srs.update_srs(review, "hard", floor=0, last_reviewed_at=last_at, next_review_at=next_at, now=now)["interval_days"]
            good = srs.update_srs(review, "good", floor=0, last_reviewed_at=last_at, next_review_at=next_at, now=now)["interval_days"]
            easy = srs.update_srs(review, "easy", floor=0, last_reviewed_at=last_at, next_review_at=next_at, now=now)["interval_days"]
            assert good > interval, (interval, ease, good)
            assert easy > good, (interval, ease, good, easy)
            assert again <= hard <= good <= easy, (interval, ease, again, hard, good, easy)
