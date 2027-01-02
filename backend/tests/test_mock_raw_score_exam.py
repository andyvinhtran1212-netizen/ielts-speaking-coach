"""An exam with one non-40-question Listening/Reading paper reports raw scores for both."""
from __future__ import annotations

from copy import deepcopy
from uuid import uuid4

import pytest

from tests.test_mock_custom_combo_1235 import _exam
from tests.test_mock_exam_workflow import fake_db, svc, wf  # noqa: F401
from tests.test_mock_review_short_exam_1241 import _seed_sitting_and_review

RAW = dict(listening=("full", 40), reading=("mini", 39), writing=("task1_academic", "task1_academic"))
FULL = dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2"))
SHORT_LISTENING = {**FULL, "listening": ("mini", 10)}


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


@pytest.mark.parametrize("shape,expected", [
    (RAW, ["writing"]), (FULL, ["listening", "writing"]),
], ids=["raw-score", "full"])
def test_band_mismatch_ignores_old_bands_of_a_raw_score_exam(fake_db, wf, shape, expected):
    """All three staff reads agree: only bands that will be published can differ."""
    exam, sitting, row = _reviewed_with_old_band(fake_db, shape, str(uuid4()))
    row["final_bands"] = {"listening": 6.5, "writing": 7.0, "overall": 6.5}
    row["ai_draft"]["writing"] = {"band": 5.5}
    for shown in (wf.get_review(row["id"]), wf.get_review_for_sitting(sitting["id"]),
                  wf.roster(exam["id"])[0]):
        assert [m["skill"] for m in shown["band_mismatches"]] == expected


def test_released_review_reopens_without_the_old_draft_band(fake_db, wf, monkeypatch):
    """The review page falls back to the draft band, so release must clean it on
    the row, without losing a Writing draft that is only hidden from staff."""
    admin_id = str(uuid4())
    _exam_row, _sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    row["final_bands"] = {"listening": 6.0, "overall": None}
    row["ai_draft"]["writing"] = {"band": 5.5}
    monkeypatch.setattr(wf, "_blind_trial_active", lambda: True)
    assert "writing" not in wf.get_review(row["id"])["ai_draft"]

    wf.release_results(row["id"], admin_id)
    assert row["ai_draft"]["writing"] == {"band": 5.5}
    reopened = wf.get_review(row["id"])
    assert reopened["status"] == "released"
    assert reopened["ai_draft"]["listening"] == {"raw": 25, "band": None}
    assert reopened["final_bands"].get("listening") is None


def test_release_cleans_bands_the_first_read_failed_to_hide(fake_db, svc, wf, monkeypatch):
    admin_id = str(uuid4())
    _exam_row, _sitting, row = _reviewed_with_old_band(fake_db, RAW, admin_id)
    real = svc.exam_reports_raw_scores
    monkeypatch.setattr(svc, "exam_reports_raw_scores",
                        lambda exam, *, strict=False: strict and real(exam, strict=True))
    assert wf.get_review(row["id"])["final_bands"]["listening"] == 6.0
    wf.release_results(row["id"], admin_id)
    assert row["final_bands"] == {"writing": 7.0, "overall": None}
    assert row["ai_draft"]["listening"] == {"raw": 25, "band": None}


@pytest.mark.parametrize("shape", [FULL, SHORT_LISTENING], ids=["full", "short-listening"])
@pytest.mark.parametrize("table, change", [
    ("reading_tests", {"total_questions": None}),
    ("listening_exercises", {"payload": {}}),
    ("listening_content", {"test_id": "another-paper"}),
])
def test_release_waits_when_a_paper_has_no_countable_question(fake_db, wf, table, change, shape):
    """An empty count is not "40 questions": the bands must not go out on a guess."""
    admin_id = str(uuid4())
    _exam_row, sitting, row = _reviewed_with_old_band(fake_db, shape, admin_id)
    attempt = next(a for a in fake_db.rows("listening_test_attempts") if a["id"] == sitting["listening_attempt_id"])
    for stored in fake_db.rows(table):
        stored.update(change)
    with pytest.raises(wf.ConflictError, match="số câu"):
        wf.release_results(row["id"], admin_id)
    assert row["status"] == "reviewed" and row["final_bands"]["listening"] == 6.0
    kept = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == sitting["id"])
    assert kept["status"] != "released" and kept.get("sealed") is not False
    assert attempt["band_estimate"] == 6.0 and attempt["score"] == 25


def test_self_check_listening_does_not_block_release(fake_db, wf):
    admin_id = str(uuid4())
    _exam_row, _sitting, row = _reviewed_with_old_band(fake_db, FULL, admin_id)
    for stored in fake_db.rows("listening_exercises"):
        for answer in stored["payload"]["answers"]:
            answer["scoring"] = "self_check"
    wf.release_results(row["id"], admin_id)
    assert row["status"] == "released"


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


@pytest.mark.parametrize("release", ["single", "class"])
@pytest.mark.parametrize("shape", [RAW, FULL], ids=["raw", "full"])
def test_release_refuses_a_review_signed_off_after_it_was_read(fake_db, wf, monkeypatch, shape, release):
    """The same admin signs off in another tab between the read and the write:
    the checks ran on the unsigned review, so nothing may be published yet."""
    admin_id = str(uuid4())
    _exam_row, sitting, row = _reviewed_with_old_band(fake_db, shape, admin_id, status="claimed")
    row["final_bands"] = {}
    bands = {"writing": 7.0} if shape is RAW else {"listening": 6.0, "reading": 6.0, "writing": 7.0}
    real_read = wf.get_review
    after_sign_off = {}

    def read_then_sign_off(review_id):
        seen = deepcopy(real_read(review_id))
        if not after_sign_off:
            after_sign_off["row"] = None
            wf.save_final_bands(row["id"], admin_id, bands)
            after_sign_off["row"] = deepcopy(row)
        return seen

    def publish():
        if release == "class":
            return wf.bulk_release_sittings([sitting["id"]], admin_id)["released"]
        return wf.release_results(row["id"], admin_id)

    attempt = next(a for a in fake_db.rows("listening_test_attempts") if a["id"] == sitting["listening_attempt_id"])
    stored = next(s for s in fake_db.rows("mock_exam_sittings") if s["id"] == sitting["id"])
    before = deepcopy((attempt, stored))
    monkeypatch.setattr(wf, "get_review", read_then_sign_off)
    if release == "class":
        assert publish() == []
    else:
        with pytest.raises(wf.ConflictError, match="Chưa chốt band nên chưa công bố được. Bấm Lưu & chốt band trước."):
            publish()
    assert after_sign_off["row"]["status"] == "reviewed"
    assert row == after_sign_off["row"]
    assert (attempt, stored) == before

    publish()  # pressing release again publishes what was signed off
    assert row["status"] == "released" and row["final_bands"]["writing"] == 7.0
    assert stored["status"] == "released" and stored["sealed"] is False
    assert row["final_bands"].get("listening") == bands.get("listening")
    assert attempt["band_estimate"] == bands.get("listening")
