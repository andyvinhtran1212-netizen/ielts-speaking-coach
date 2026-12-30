"""An exam with one non-40-question Listening/Reading paper reports raw scores for both."""
from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_custom_combo_1235 import _exam
from tests.test_mock_exam_workflow import fake_db, svc, wf  # noqa: F401
from tests.test_mock_review_short_exam_1241 import _seed_sitting_and_review

RAW = dict(listening=("full", 40), reading=("mini", 39), writing=("task1_academic", "task1_academic"))
FULL = dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2"))


def _seed(fake, shape, **kw):
    exam = _exam(fake, **shape)
    return exam, *_seed_sitting_and_review(fake, exam, str(uuid4()), **kw)


@pytest.mark.parametrize("shape,kept", [(RAW, None), (FULL, 6.5)])
def test_band_dropped_only_in_a_raw_score_exam(fake_db, svc, shape, kept):
    _exam_row, sitting, _review = _seed(fake_db, shape)
    for skill in ("listening", "reading"):
        result = {"score": 30, "band_estimate": 6.5}
        svc.drop_band_in_raw_exam({"id": "a", "sitting_id": sitting["id"]}, skill, result)
        assert result == {"score": 30, "band_estimate": kept}


def test_practice_attempt_and_failed_lookup_keep_the_band(fake_db, svc, monkeypatch):
    _exam_row, sitting, _review = _seed(fake_db, RAW)
    result = {"band_estimate": 6.5}
    svc.drop_band_in_raw_exam({"id": "a", "sitting_id": None}, "listening", result)
    assert result["band_estimate"] == 6.5

    def broken(_exam_id):
        raise RuntimeError("down")
    monkeypatch.setattr(svc, "get_published_exam_by_id", broken)
    svc.drop_band_in_raw_exam({"id": "a", "sitting_id": sitting["id"]}, "listening", result)
    assert result["band_estimate"] == 6.5


def test_force_collected_listening_is_saved_without_a_band(fake_db, svc):
    exam, sitting, _review = _seed(
        fake_db, RAW, listening_attempt={"score": None, "band_estimate": None, "answers": []})
    attempt_id = sitting["listening_attempt_id"]
    row = next(r for r in fake_db.rows("listening_test_attempts") if r["id"] == attempt_id)
    row.update(status="in_progress", sitting_id=sitting["id"],
               answers=[{"q_num": n, "user_answer": "a"} for n in range(1, 41)])
    svc._grade_and_finalize_listening(attempt_id)
    row = next(r for r in fake_db.rows("listening_test_attempts") if r["id"] == attempt_id)
    assert row["status"] == "submitted" and row["score"] is not None
    assert row["band_estimate"] is None


def test_examiner_may_leave_both_blank_and_learner_sees_raw_scores(fake_db, svc, wf):
    graded = [{"q_num": n, "user_answer": "x", "correct": n <= 25} for n in range(1, 41)]
    exam, sitting, _review = _seed(
        fake_db, RAW,
        listening_attempt={"score": 25, "band_estimate": None, "grading_details": graded},
        reading_attempt={"score": 25, "band_estimate": None, "grading_details": graded[:39]},
    )
    reasons = wf.blankable_reasons_for_sitting(sitting["id"])
    assert reasons["listening"] == reasons["reading"] == "short_paper"
    states = {s["skill"]: (s["state"], s["score"], s["max"]) for s in svc.lr_skill_states(sitting)}
    assert states == {"listening": ("no_band", 25, 40), "reading": ("no_band", 25, 39)}


def test_a_full_exam_still_demands_the_listening_band(fake_db, wf):
    _exam_row, sitting, _review = _seed(fake_db, FULL, listening_attempt={"score": 25, "band_estimate": 6.0})
    assert "listening" not in wf.blankable_reasons_for_sitting(sitting["id"])


def _reviewed_with_old_band(fake, shape, admin_id, status="reviewed"):
    """A paper graded, and a review signed off, before the raw-score rule existed."""
    exam = _exam(fake, **shape)
    sitting, review = _seed_sitting_and_review(
        fake, exam, admin_id, status=status,
        listening_attempt={"score": 25, "band_estimate": 6.0},
        reading_attempt={"score": 25, "band_estimate": 6.0 if shape is FULL else None},
        ai_draft={"listening": {"raw": 25, "band": 6.0}},
    )
    row = next(r for r in fake.rows("mock_exam_reviews") if r["id"] == review["id"])
    row["final_bands"] = {"listening": 6.0, "writing": 7.0, "overall": 6.5}
    return exam, sitting, row


def test_release_drops_a_listening_band_signed_off_earlier(fake_db, wf):
    admin_id = str(uuid4())
    exam, sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    shown = wf.get_review(row["id"])
    assert shown["final_bands"] == {"writing": 7.0, "overall": None}
    assert shown["ai_draft"]["listening"] == {"raw": 25, "band": None}
    assert wf.roster(exam["id"])[0]["listening"]["band"] is None
    assert wf.roster(exam["id"])[0]["listening"]["score"] == 25

    wf.release_results(row["id"], admin_id)
    assert row["status"] == "released"
    assert row["final_bands"] == {"writing": 7.0, "overall": None}
    attempt = next(r for r in fake_db.rows("listening_test_attempts") if r["id"] == sitting["listening_attempt_id"])
    assert attempt["band_estimate"] is None and attempt["score"] == 25


def test_released_and_full_exams_keep_their_bands(fake_db, wf):
    admin_id = str(uuid4())
    for shape, status in ((RAW, "released"), (FULL, "reviewed")):
        exam, _sitting, row = _reviewed_with_old_band(fake_db, shape, admin_id, status)
        assert wf.get_review(row["id"])["final_bands"]["listening"] == 6.0
        assert wf.roster(exam["id"])[0]["listening"]["band"] == 6.0
    wf.release_results(row["id"], admin_id)
    assert row["final_bands"] == {"listening": 6.0, "writing": 7.0, "overall": 6.5}


def test_sign_off_takes_only_the_writing_band(fake_db, wf):
    admin_id = str(uuid4())
    exam, sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id, status="claimed")
    with pytest.raises(wf.ValidationError, match="điểm thô"):
        wf.save_final_bands(row["id"], admin_id, {"listening": 6.0, "writing": 7.0})
    saved = wf.save_final_bands(row["id"], admin_id, {"writing": 7.0})
    assert saved["final_bands"] == {"writing": 7.0, "overall": None}


def test_release_waits_when_the_question_count_cannot_be_read(fake_db, svc, wf, monkeypatch):
    admin_id = str(uuid4())
    _exam_row, sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    real_table = fake_db.table

    def table(name):
        if name == "reading_tests":
            raise RuntimeError("paper unreadable")
        return real_table(name)

    monkeypatch.setattr(fake_db, "table", table)
    with pytest.raises(wf.ConflictError, match="số câu"):
        wf.release_results(row["id"], admin_id)
    assert row["status"] == "reviewed"


@pytest.mark.parametrize("shape", [dict(listening=("full", 40)), dict(reading=("full", 40)), FULL])
def test_exams_made_of_40_question_papers_are_not_raw(fake_db, svc, shape):
    assert svc.exam_reports_raw_scores(_exam(fake_db, **shape)) is False


def test_queue_shows_the_same_blank_bands_as_the_review(fake_db, wf):
    admin_id = str(uuid4())
    exam, _sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    [shown] = wf.get_queue(mock_exam_id=exam["id"])
    assert shown["id"] == row["id"]
    assert shown["final_bands"] == {"writing": 7.0, "overall": None}
    assert shown["ai_draft"]["listening"] == {"raw": 25, "band": None}


def test_class_sign_off_keeps_a_saved_writing_band(fake_db, wf):
    admin_id = str(uuid4())
    _exam_row, sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    assert wf.bulk_save_final_bands([sitting["id"]], admin_id)["saved"] == [sitting["id"]]
    assert row["final_bands"] == {"writing": 7.0, "overall": None}
