"""Shared IELTS Speaking band rounding and multi-session canonical averaging."""
from __future__ import annotations

import math
from typing import Any, Mapping, Sequence


def round_speaking_band(value: float) -> float:
    """Round to nearest 0.5 — IELTS display convention. Clamps to [1.0, 9.0]."""
    rounded = math.floor(float(value) * 2 + 0.5) / 2
    return max(1.0, min(9.0, rounded))


def canonical_average(rows: Sequence[Mapping[str, Any]], column: str) -> float | None:
    """Compute canonical rounded average for ``column`` across speaking sessions.

    Returns ``None`` if ``rows`` is empty, any session lacks a value for
    ``column``, or any value is non-numeric / non-finite.
    """
    if not rows:
        return None
    values = [row.get(column) for row in rows]
    if any(value is None for value in values):
        return None
    try:
        nums = [float(value) for value in values]
    except (TypeError, ValueError):
        return None
    if any(not math.isfinite(num) for num in nums):
        return None
    return round_speaking_band(sum(nums) / len(nums))


def compute_speaking_machine_bands(rows: Sequence[Mapping[str, Any]]) -> dict[str, Any] | None:
    """Aggregate machine-graded Speaking criterion bands across sitting sessions.

    Follows the same canonical_average rule as learner full-test summaries: if
    any session is missing a criterion band, that criterion (and ``overall``)
    is ``None``. Returns ``None`` when ``rows`` is empty.
    """
    if not rows:
        return None
    fc = canonical_average(rows, "band_fc")
    lr = canonical_average(rows, "band_lr")
    gra = canonical_average(rows, "band_gra")
    p = canonical_average(rows, "band_p")
    overall = (
        round_speaking_band((fc + lr + gra + p) / 4.0)
        if all(band is not None for band in (fc, lr, gra, p))
        else None
    )
    return {
        "fc": fc,
        "lr": lr,
        "gra": gra,
        "p": p,
        "overall": overall,
        "session_count": len(rows),
    }
