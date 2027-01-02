"""Backend tests for Mục 1178 (D-1537) — grading_failed on _writing_give_row."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from routers.class_student import _writing_give_row
from services.writing_give_status import writing_review_state

NOW = datetime(2026, 12, 27, 1, 0, tzinfo=timezone.utc)


def _wa(*, cohort_id: str | None = "cohort-1", submitted_at: str | None = "2026-12-26T10:00:00+00:00") -> dict:
    return {
        "id": "wa-1",
        "cohort_id": cohort_id,
        "name": "Task 2 Environment",
        "status": "submitted" if submitted_at else "assigned",
        "submitted_at": submitted_at,
        "essay_id": "essay-1" if submitted_at else None,
        "deadline": "2026-12-29T10:00:00+00:00",
        "instructions": None,
        "writing_prompts": {"title": "Prompt title"},
    }


@pytest.mark.parametrize("cohort_id", ["cohort-1", None])
def test_writing_give_row_failed_sets_grading_failed_without_changing_review_state(cohort_id: str | None) -> None:
    wa = _wa(cohort_id=cohort_id)
    essay = {"status": "failed", "is_flagged": False}
    row = _writing_give_row(wa, NOW, essay=essay, band=None)
    assert row["grading_failed"] is True
    assert row["review_state"] == writing_review_state(wa, essay) == "submitted"
    assert row["band"] is None


@pytest.mark.parametrize(
    "essay,expected_review_state",
    [
        ({"status": "grading", "is_flagged": False}, "submitted"),
        ({"status": "graded", "is_flagged": False}, "graded"),
        ({"status": "delivered", "is_flagged": False}, "returned"),
        (None, "submitted"),
    ],
)
def test_writing_give_row_non_failed_sets_grading_failed_false(
    essay: dict | None,
    expected_review_state: str,
) -> None:
    wa = _wa()
    row = _writing_give_row(wa, NOW, essay=essay, band=6.5 if expected_review_state == "returned" else None)
    assert row["grading_failed"] is False
    assert row["review_state"] == expected_review_state == writing_review_state(wa, essay)


def test_writing_give_row_unsubmitted_failed_essay_is_false() -> None:
    wa = _wa(submitted_at=None)
    row = _writing_give_row(wa, NOW, essay={"status": "failed"}, band=None)
    assert row["grading_failed"] is False
    assert row["review_state"] == "not_submitted"


def test_writing_give_row_flagged_and_failed_keeps_both_signals_and_submitted_state() -> None:
    wa = _wa()
    row = _writing_give_row(wa, NOW, essay={"status": "failed", "is_flagged": True}, band=None)
    assert row["grading_failed"] is True
    assert row["is_flagged"] is True
    assert row["review_state"] == "submitted"
