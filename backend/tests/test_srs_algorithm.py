"""
Tests for the SRS (spaced-repetition) algorithm in services/srs.py.

Pure unit tests — no DB, no auth, no network.  Inputs are deterministic so
the assertions in this file are the contract: any change to update_srs()
that breaks them must be a deliberate algorithm decision, not a drive-by.

Filled in step 2 of Phase D Wave 2 once services/srs.py exists.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest


# Filled by step 2 — the import lives inside each test so the skeleton runs
# clean (collected but skipped) before services/srs.py is created.
def _import_update_srs():
    try:
        from services.srs import update_srs  # type: ignore
        return update_srs
    except Exception:
        pytest.skip("services.srs.update_srs not yet implemented (step 2)")


class _Review:
    """Minimal stand-in for a review row passed into update_srs()."""

    def __init__(self, ease_factor=2.5, interval_days=1, review_count=0, lapse_count=0):
        self.ease_factor = ease_factor
        self.interval_days = interval_days
        self.review_count = review_count
        self.lapse_count = lapse_count


# ── Floor / cap on ease_factor ───────────────────────────────────────────────


def test_again_decreases_ease_factor_floor_1_3():
    update_srs = _import_update_srs()
    r = _Review(ease_factor=1.5)
    for _ in range(20):
        out = update_srs(r, "again")
        r = _Review(
            ease_factor=out["ease_factor"],
            interval_days=out["interval_days"],
            review_count=out["review_count"],
            lapse_count=out["lapse_count"],
        )
    assert r.ease_factor >= 1.3 - 1e-6
    assert r.ease_factor <= 1.3 + 2e-5  # the floor is 1.30001, see _EASE_FLOOR


def test_easy_increases_ease_factor_cap_3_0():
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5)
    for _ in range(20):
        out = update_srs(r, "easy")
        r = _Review(
            ease_factor=out["ease_factor"],
            interval_days=out["interval_days"],
            review_count=out["review_count"],
            lapse_count=out["lapse_count"],
        )
    assert r.ease_factor <= 3.0 + 1e-6
    assert r.ease_factor >= 3.0 - 1e-6


@pytest.mark.parametrize("rating, low, high", [("again", 1.3, 1.31), ("hard", 1.3, 1.31), ("easy", 2.99, 3.0)])
def test_ease_limits_survive_the_real_column(rating, low, high):
    """Mục 987: ease_factor is a REAL column with CHECK 1.3..3.0, so the value must
    still be inside the limits after rounding to 32 bits."""
    import struct

    update_srs = _import_update_srs()
    r = _Review()
    for _ in range(20):
        out = update_srs(r, rating)
        stored = struct.unpack("f", struct.pack("f", out["ease_factor"]))[0]
        assert 1.3 <= stored <= 3.0
        r = _Review(stored, out["interval_days"], out["review_count"], out["lapse_count"])
    assert low <= r.ease_factor <= high


# ── next_review_at correctness ───────────────────────────────────────────────


def test_next_review_at_calculation_utc():
    """next_review_at must equal now (UTC) + interval_days, ISO-formatted."""
    from datetime import datetime, timezone

    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=2)
    before = datetime.now(timezone.utc)
    out = update_srs(r, "good")
    after = datetime.now(timezone.utc)

    next_dt = datetime.fromisoformat(out["next_review_at"])
    last_dt = datetime.fromisoformat(out["last_reviewed_at"])

    assert next_dt.tzinfo is not None, "next_review_at must be timezone-aware (UTC)"
    assert last_dt.tzinfo is not None, "last_reviewed_at must be timezone-aware (UTC)"
    delta_days = (next_dt - last_dt).total_seconds() / 86400.0
    assert abs(delta_days - out["interval_days"]) < 1e-6
    assert before <= last_dt <= after


# ── 'again' resets schedule ──────────────────────────────────────────────────


def test_again_resets_interval_to_zero():
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=10)
    out = update_srs(r, "again")
    assert out["interval_days"] == 0
    assert out["lapse_count"] == 1


# ── 'good' multiplies by ease factor ────────────────────────────────────────


def test_good_uses_ease_factor():
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=4)
    out = update_srs(r, "good")
    # 4 * 2.5 = 10
    assert out["interval_days"] == 10


# ── Invalid rating ───────────────────────────────────────────────────────────


def test_invalid_rating_raises():
    update_srs = _import_update_srs()
    r = _Review()
    with pytest.raises(ValueError):
        update_srs(r, "perfect")


# ── Sequential deterministic walk ────────────────────────────────────────────


def test_sequential_review_walk_is_deterministic():
    """
    again → hard → good → good → easy starting from defaults.
    Locks down the deterministic interval progression so a future tweak
    can't silently change every user's schedule.
    """
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=1)

    out = update_srs(r, "again")
    assert out["interval_days"] == 0
    assert abs(out["ease_factor"] - 2.3) < 1e-6
    r = _Review(**{k: out[k] for k in ("ease_factor", "interval_days", "review_count", "lapse_count")})

    out = update_srs(r, "hard")
    # max(1, int(0 * 1.2)) == 1
    assert out["interval_days"] == 1
    assert abs(out["ease_factor"] - 2.15) < 1e-6
    r = _Review(**{k: out[k] for k in ("ease_factor", "interval_days", "review_count", "lapse_count")})

    out = update_srs(r, "good")
    # int(1 * 2.15) == 2
    assert out["interval_days"] == 2
    assert abs(out["ease_factor"] - 2.15) < 1e-6
    r = _Review(**{k: out[k] for k in ("ease_factor", "interval_days", "review_count", "lapse_count")})

    out = update_srs(r, "good")
    # int(2 * 2.15) == 4
    assert out["interval_days"] == 4
    r = _Review(**{k: out[k] for k in ("ease_factor", "interval_days", "review_count", "lapse_count")})

    out = update_srs(r, "easy")
    # int(4 * 2.15 * 1.3) == int(11.18) == 11
    assert out["interval_days"] == 11
    # ease_factor capped or bumped by 0.15 (still under 3.0): 2.15 + 0.15 = 2.30
    assert abs(out["ease_factor"] - 2.30) < 1e-6
    assert out["review_count"] == 5
    assert out["lapse_count"] == 1


# ── Sprint 10.3 — gated demotion floor ───────────────────────────────────────


def test_hard_with_floor_lifts_under_floor_interval():
    """Floor clamp raises an under-floor interval UP to the floor.
    Wired to D1 in routers/exercises.py to prevent a wrong fill-blank
    from leaving the card at interval < 1 week."""
    update_srs = _import_update_srs()
    # prev interval=3 — hard SM-2 gives max(1, int(3*1.2)) = 3.
    # With floor=7, must clamp UP.
    r = _Review(ease_factor=2.5, interval_days=3)
    out = update_srs(r, "hard", floor=7)
    actual = out["interval_days"]
    assert actual == 7, f"floor=7 must lift interval=3 to 7, got {actual}"


def test_hard_with_floor_does_not_lower_already_higher_interval():
    """Floor only raises — never lowers. prev interval=25 hard gives 30;
    floor=7 has no effect."""
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=25)
    out = update_srs(r, "hard", floor=7)
    assert out["interval_days"] == 30


def test_again_with_floor_lifts_zero_to_floor():
    """rating='again' sets new_interval=0 normally; floor=7 lifts to 7."""
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=25)
    out = update_srs(r, "again", floor=7)
    assert out["interval_days"] == 7
    # lapse_count still bumps on 'again' — floor does not change rating semantics.
    assert out["lapse_count"] == 1


def test_good_with_floor_unchanged_when_already_above():
    """Standard SM-2 'good' path: floor is a no-op when interval is already
    well above. Pin so a future refactor doesn't accidentally clamp DOWN."""
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=21)
    out = update_srs(r, "good", floor=7)
    # SM-2 good: int(21 * 2.5) = 52
    assert out["interval_days"] == 52


def test_default_floor_zero_preserves_pre_10_3_behaviour():
    """floor=0 (the default) is byte-equivalent to the pre-10.3 call shape.
    Flashcard-review session callers must see no behavioural change."""
    update_srs = _import_update_srs()
    r = _Review(ease_factor=2.5, interval_days=3)
    out_default = update_srs(r, "hard")  # no floor kwarg
    out_explicit_zero = update_srs(r, "hard", floor=0)
    assert out_default["interval_days"] == out_explicit_zero["interval_days"]
    assert out_default["lapse_count"] == out_explicit_zero["lapse_count"]
