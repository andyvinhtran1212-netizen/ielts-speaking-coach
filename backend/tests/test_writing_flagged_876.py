"""Mục 876 · D-1113: Flagged Writing essays never show as 'returned' with a band."""

from __future__ import annotations

from datetime import datetime, timezone

from routers import class_student


NOW = datetime(2026, 12, 24, 10, 0, 0, tzinfo=timezone.utc)


def _wa(wid: str, essay_id: str, *, cohort_id: str | None = "c1") -> dict:
    return {
        "id": wid,
        "cohort_id": cohort_id,
        "name": "Task 2 essay",
        "status": "submitted",
        "submitted_at": "2026-12-23T10:00:00+00:00",
        "deadline": "2026-12-26T10:00:00+00:00",
        "essay_id": essay_id,
        "writing_prompts": {"title": "Prompt T2"},
    }


def test_flagged_delivered_writing_class_and_direct_hide_band_and_move_to_submitted():
    for cid in ("c1", None):
        row = class_student._writing_give_row(
            _wa("wa-1", "e-flag", cohort_id=cid),
            NOW,
            essay={"id": "e-flag", "status": "delivered", "is_flagged": True},
            band=6.5,
        )
        assert row["is_flagged"] is True
        assert row["review_state"] == "submitted"
        assert row["band"] is None
        assert row["result_path"] == "/writing/result?essay_id=e-flag"


def test_unflagged_returned_and_normal_returned_unchanged():
    # Unflagged essay (e.g. after flag cleared, graded and delivered) shows normally
    row = class_student._writing_give_row(
        _wa("wa-2", "e-ok"),
        NOW,
        essay={"id": "e-ok", "status": "delivered", "is_flagged": False},
        band=7.0,
    )
    assert row["is_flagged"] is False
    assert row["review_state"] == "returned"
    assert row["band"] == 7.0

    # Missing is_flagged defaults to False
    row_missing = class_student._writing_give_row(
        _wa("wa-3", "e-norm"),
        NOW,
        essay={"id": "e-norm", "status": "delivered"},
        band=6.0,
    )
    assert row_missing["is_flagged"] is False
    assert row_missing["review_state"] == "returned"
    assert row_missing["band"] == 6.0
