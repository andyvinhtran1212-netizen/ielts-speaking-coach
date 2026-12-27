"""
services/srs.py — Phase D Wave 2: spaced-repetition algorithm.

Simplified SM-2.  Pure function, no DB I/O — the caller (routers/flashcards.py)
is responsible for fetching the current review row, calling update_srs(), and
upserting the result.  Keeping side effects out of this module is what makes
test_srs_algorithm.py able to lock the algorithm contract with a deterministic
sequential walk.

Algorithm (updated by mục 459 / D-521 real VN study-day gap and mục 767 / D-952):

    rating='again' → interval=0, ease=max(floor, e-0.2), lapse++

    Legacy path (missing/unparseable timestamps, review_count == 0, or interval < 1):
        hard → max(1, int(i * 1.2)),      ease=max(floor, e-0.15)
        good → max(1, int(i * e)),        ease unchanged
        easy → max(1, int(i * e * 1.3)),  ease=min(3.0, e+0.15)

    Real-gap path (VN study-day gap D = now_day - last_day, clamped >= 0):
        D == 0 (same day):
            hard → i, ease=max(floor, e-0.15)
            good / easy → i, ease unchanged
        0 < D < i (early review):
            hard → i,                              ease=max(floor, e-0.15)
            good → max(i, int(D * e)),             ease unchanged
            easy → max(i, int(D * e * 1.3)),       ease=min(3.0, e+0.15)
        D >= i (on time or late; late = max(0, min(D - i, overdue))):
            hard → max(1, int(i * 1.2)),                   ease=max(floor, e-0.15)
            good → max(i + 1, int((i + late // 2) * e)),   ease unchanged
            easy → max(good + 1, int((i + late) * e * 1.3)), ease=min(3.0, e+0.15)

    Then floor (if > 0) and cap (_INTERVAL_CAP = 36500 days) apply last.

ease_factor stays within the CHECK of migration 027 (1.3 to 3.0). The floor sits
just above 1.3 on purpose (see _EASE_FLOOR) and applies to every rating.
review_count always increments by 1; lapse_count only on 'again'.

Interval is capped at _INTERVAL_CAP days (~100 years, same number Anki uses)
so a long unbroken streak of 'easy' ratings can't grow `now + timedelta(days=…)`
past datetime's range.  Without the cap, ~20 'easy' ratings starting from
interval=1 push the schedule out to 10^11 days and OverflowError.
"""

from datetime import datetime, time, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

# Public so frontend / docs can list the supported ratings without duplicating
# the literal in two places.
VALID_RATINGS = ("again", "hard", "good", "easy")

# Study days roll over at 04:00 Vietnam time (Anki-style) so reviewing at
# 23:50 VN with interval=1 does not resurface 10 minutes later at midnight.
VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
STUDY_DAY_ROLLOVER_HOUR_VN = 4

# Not 1.3 (mục 987): flashcard_reviews.ease_factor is REAL, which stores 1.3 as
# 1.29999995, and the CHECK (ease_factor >= 1.3) of migration 027 then rejects the
# row. The value must also survive being read back and written again: the API can
# return REAL rounded to 6 significant digits, so 1.3000001 comes back as 1.3 and
# the next save fails, while 1.30001 comes back unchanged. The page keeps its own
# floor of 1.3 (flashcard-study-model.mjs), so do not add a case that reaches the
# floor to the shared srs-real-gap-cases.json: it compares both sides to one part
# in a billion.
_EASE_FLOOR = 1.30001
_EASE_CAP = 3.0
_INTERVAL_CAP = 36500  # days — matches Anki's default upper bound.


def due_cutoff(now: datetime | None = None) -> datetime:
    """Return the inclusive UTC cutoff for cards due in `now`'s VN study day.

    A Vietnam study day runs from 04:00 Asia/Ho_Chi_Minh to 03:59:59.999999 the
    next calendar day. Callers keep `next_review_at <= due_cutoff(now)` without
    pulling in reviews scheduled exactly at the next 04:00 VN rollover.
    """
    if now is None:
        current = datetime.now(timezone.utc)
    elif now.tzinfo is None:
        current = now.replace(tzinfo=timezone.utc)
    else:
        current = now
    now_vn = current.astimezone(VN_TZ)
    study_date = (
        now_vn.date()
        if now_vn.hour >= STUDY_DAY_ROLLOVER_HOUR_VN
        else (now_vn.date() - timedelta(days=1))
    )
    next_rollover_vn = datetime.combine(
        study_date + timedelta(days=1),
        time(STUDY_DAY_ROLLOVER_HOUR_VN, 0),
        tzinfo=VN_TZ,
    )
    return (next_rollover_vn - timedelta(microseconds=1)).astimezone(timezone.utc)


def _vn_study_day_ordinal(value: Any) -> int | None:
    """Return integer study-day ordinal (04:00 Asia/Ho_Chi_Minh rollover), or None."""
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except (TypeError, ValueError):
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    dt_vn = dt.astimezone(VN_TZ)
    study_date = (
        dt_vn.date()
        if dt_vn.hour >= STUDY_DAY_ROLLOVER_HOUR_VN
        else (dt_vn.date() - timedelta(days=1))
    )
    return study_date.toordinal()


def update_srs(
    review: Any,
    rating: str,
    floor: int = 0,
    *,
    last_reviewed_at: Any = None,
    next_review_at: Any = None,
    now: datetime | None = None,
) -> dict:
    """
    Compute the next SRS state given the prior `review` row and the user's
    self-rating, accounting for the real VN study-day gap when timestamps are
    supplied (mục 459, D-521).

    Args:
        review: any object exposing the four fields ease_factor, interval_days,
                review_count, lapse_count.
        rating: one of 'again' | 'hard' | 'good' | 'easy'.
        floor:  Sprint 10.3 — minimum interval_days after this update.
        last_reviewed_at: optional timestamp of the prior review. When omitted,
                unparseable, review_count == 0, or interval_days < 1, legacy
                SM-2 applies unchanged.
        next_review_at: optional scheduled due timestamp used to cap lateness
                so un-marking "mastered" (which resets interval=1 and
                next_review_at=now while preserving last_reviewed_at) does not
                explode the new interval. Missing/unparseable due date caps
                lateness at 0.
        now: optional reference UTC datetime (defaults to current UTC time).

    Returns:
        A dict with the six fields the caller needs to upsert into
        flashcard_reviews:
            interval_days, ease_factor, lapse_count, review_count,
            last_reviewed_at (ISO UTC), next_review_at (ISO UTC).

    Raises:
        ValueError: when `rating` is not one of VALID_RATINGS.
    """
    if rating not in VALID_RATINGS:
        raise ValueError(f"Invalid rating: {rating!r} (expected one of {VALID_RATINGS})")

    ease = float(review.ease_factor)
    interval = int(review.interval_days)
    lapse = int(review.lapse_count)
    rcount = int(review.review_count)

    if now is None:
        current = datetime.now(timezone.utc)
    elif now.tzinfo is None:
        current = now.replace(tzinfo=timezone.utc)
    else:
        current = now.astimezone(timezone.utc)

    now_day = _vn_study_day_ordinal(current)
    last_day = _vn_study_day_ordinal(last_reviewed_at)
    use_real_gap = (
        last_day is not None
        and now_day is not None
        and rcount > 0
        and interval >= 1
        and rating != "again"
    )

    if rating == "again":
        new_interval = 0
        new_ease = ease - 0.2
        new_lapse = lapse + 1
    elif not use_real_gap:
        new_lapse = lapse
        if rating == "hard":
            new_interval = max(1, int(interval * 1.2))
            new_ease = ease - 0.15
        elif rating == "good":
            new_interval = max(1, int(interval * ease))
            new_ease = ease
        else:  # 'easy'
            new_interval = max(1, int(interval * ease * 1.3))
            new_ease = min(_EASE_CAP, ease + 0.15)
    else:
        new_lapse = lapse
        elapsed = max(0, now_day - last_day)
        if elapsed == 0:
            # Same VN study day: keep interval; Easy does NOT raise ease; Hard still lowers it.
            new_interval = interval
            new_ease = ease - 0.15 if rating == "hard" else ease
        elif elapsed < interval:
            # Early review: cap growth to elapsed * ease without shortening interval.
            if rating == "hard":
                new_interval = interval
                new_ease = ease - 0.15
            elif rating == "good":
                new_interval = max(interval, int(elapsed * ease))
                new_ease = ease
            else:  # 'easy'
                new_interval = max(interval, int(elapsed * ease * 1.3))
                new_ease = min(_EASE_CAP, ease + 0.15)
        else:
            # On time or late: bound lateness by both (D - I) and overdue days from next_review_at.
            # Mục 767 (D-952): ensure Good advances at least +1 day and Easy at least Good + 1
            # so low-ease cards (< 2.0) cannot stall forever at 1 day.
            due_day = _vn_study_day_ordinal(next_review_at)
            overdue = 0 if due_day is None else max(0, now_day - due_day)
            late = max(0, min(elapsed - interval, overdue))
            good_interval = max(interval + 1, int((interval + late // 2) * ease))
            if rating == "hard":
                new_interval = max(1, int(interval * 1.2))
                new_ease = ease - 0.15
            elif rating == "good":
                new_interval = good_interval
                new_ease = ease
            else:  # 'easy'
                new_interval = max(good_interval + 1, int((interval + late) * ease * 1.3))
                new_ease = min(_EASE_CAP, ease + 0.15)

    # Good, and Easy on the same day, keep the ease they were given, so a row read
    # back as 1.3 has to be lifted here and not only where ease goes down.
    new_ease = max(_EASE_FLOOR, new_ease)

    # Sprint 10.3 — gated demotion floor. Applies AFTER the SM-2 step
    # but BEFORE the absolute cap. Lifts an under-floor interval up to
    # the floor; never lowers an interval that was already higher.
    if floor > 0 and new_interval < floor:
        new_interval = floor

    if new_interval > _INTERVAL_CAP:
        new_interval = _INTERVAL_CAP

    return {
        "interval_days": new_interval,
        "ease_factor": new_ease,
        "lapse_count": new_lapse,
        "review_count": rcount + 1,
        "last_reviewed_at": current.isoformat(),
        "next_review_at": (current + timedelta(days=new_interval)).isoformat(),
    }
