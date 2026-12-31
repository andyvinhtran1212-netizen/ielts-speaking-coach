"""MOCK-CUSTOM-COMBO-1 (Mục 1235): a class exam is any combination of papers.

Every combination runs the real services over the in-memory database: publish,
open the room, each section, collect, reconcile, band rules, result cards.
All papers and essays here are invented.
"""
from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_exam_workflow import (  # noqa: F401 — fixtures
    _advance_and_sweep, _attach_domain_submitted, _expire_section, _seed_answers, fake_db, svc, wf,
)

_NO_CONTENT = {
    "listening_test_id": None, "reading_test_id": None,
    "writing_task1_prompt_id": None, "writing_task2_prompt_id": None,
}


def _exam(fake, *, listening=None, reading=None, writing=(None, None)):
    """A draft exam. `listening`/`reading` = (test_type, question count),
    `writing` = the task type of each slot; None = part not used."""
    exam = {
        "id": str(uuid4()), "code": "MOCK-TEST-A", "title": "Kỳ thi giả",
        "status": "draft", "is_open": False, "cohort_id": None,
        "total_minutes": 60, "reading_minutes": 20, "writing_minutes": 40,
        "active_section": "not_started", "listening_started_at": None,
        "reading_started_at": None, "writing_started_at": None,
        "speaking_topic_set": {}, **_NO_CONTENT,
    }
    if listening:
        exam["listening_test_id"] = str(uuid4())
        fake.seed("listening_tests", {
            "id": exam["listening_test_id"], "status": "published", "test_type": listening[0],
            "full_audio_storage_path": "mock/fake.mp3", "full_audio_duration_seconds": 240,
        })
        _seed_answers(fake, "listening", exam["listening_test_id"], listening[1])
    if reading:
        exam["reading_test_id"] = str(uuid4())
        fake.seed("reading_tests", {
            "id": exam["reading_test_id"], "status": "published", "test_type": reading[0],
            "total_questions": reading[1],
        })
        _seed_answers(fake, "reading", exam["reading_test_id"], reading[1])
    for slot, task_type in enumerate(writing, 1):
        if task_type:
            prompt_id = str(uuid4())
            exam[f"writing_task{slot}_prompt_id"] = prompt_id
            fake.seed("writing_prompts", {
                "id": prompt_id, "task_type": task_type, "prompt_text": "Invented prompt.",
                "title": f"Fake {task_type}", "is_active": True,
            })
    fake.seed("mock_exams", exam)
    return exam


COMBOS = {
    "one short passage": (dict(reading=("mini", 13)), ["reading"]),
    "two passages": (dict(reading=("mini", 26)), ["reading"]),
    "short listening only": (dict(listening=("mini", 10)), ["listening"]),
    "listening and reading, no writing": (
        dict(listening=("mini", 10), reading=("mini", 7)), ["listening", "reading"]),
    "two Task 1s": (dict(writing=("task1_academic", "task1_general")), ["writing"]),
    "one Task 2 in the first slot": (dict(writing=("task2", None)), ["writing"]),
    "short reading and one Task 2": (
        dict(reading=("mini", 13), writing=(None, "task2")), ["reading", "writing"]),
    "full IELTS format": (
        dict(listening=("full", 40), reading=("full", 40), writing=("task1_academic", "task2")),
        ["listening", "reading", "writing"]),
}


@pytest.mark.parametrize("parts,sections", COMBOS.values(), ids=COMBOS.keys())
def test_a_combination_runs_from_publish_to_review(fake_db, svc, wf, parts, sections):
    exam = _exam(fake_db, **parts)
    svc.admin_update_exam(exam["id"], {"status": "published"})
    svc.set_open(exam["id"], True, str(uuid4()))
    student = uuid4()
    sitting = svc.create_sitting(student, "MOCK-TEST-A")
    admin = str(uuid4())

    opened = []
    for _ in range(4):
        _advance_and_sweep(svc, exam["id"], admin)
        section = svc.get_published_exam_by_id(exam["id"])["active_section"]
        if section == "done":
            break
        opened.append(section)
        _expire_section(fake_db, exam["id"], section)
        if section == "writing":
            svc.submit_section(sitting["id"], student, "writing", "fake text one", "fake text two")
        else:
            _attach_domain_submitted(svc, fake_db, exam, sitting["id"], student, section)
            svc.submit_section(sitting["id"], student, section)

    assert opened == sections
    assert svc.get_sitting(sitting["id"])["status"] == "all_submitted"
    assert len(fake_db.rows("mock_exam_reviews")) == 1
    # The reviewer is asked for these skills and nothing else.
    assert list(wf._required_skills(sitting["id"])) == sections

    # Marked → signed off → published. A short paper has a score and no band; the
    # reviewer leaves it blank and nothing invents one, in the overall either.
    bands = {}
    for skill in ("listening", "reading"):
        if skill in sections:
            total = parts[skill][1]
            bands[skill] = 6.5 if total == 40 else None
            fake_db.rows(f"{skill}_test_attempts")[0].update(
                score=total - 3, band_estimate=bands[skill],
                grading_details=[{"q_num": n, "user_answer": "x"} for n in range(1, total + 1)])
    if "writing" in sections:
        bands["writing"] = 6.0 if parts.get("reading", ("full",))[0] == "full" else None
    review = wf.get_review_for_sitting(sitting["id"])
    wf.claim(review["id"], admin)
    saved = wf.save_final_bands(review["id"], admin, bands)["final_bands"]
    given = {skill: band for skill, band in bands.items() if band is not None}
    assert {key: saved[key] for key in saved if key != "overall"} == given
    assert (saved["overall"] is None) == (given.keys() != bands.keys())
    assert wf.release_results(review["id"], admin)["status"] == "released"
    assert svc.is_sealed(sitting["id"]) is False
    for row in svc.lr_skill_states(svc.get_sitting(sitting["id"])):
        if bands.get(row["skill"]) is None:
            assert (row["state"], row["score"], row["max"]) == (
                "no_band", parts[row["skill"]][1] - 3, parts[row["skill"]][1])
    # The class list the teacher works from asks for the same parts.
    [line] = wf.roster(exam["id"])
    assert [skill for skill in ("listening", "reading", "writing") if skill in line["retest_skills"]] == sections


def test_a_writing_only_exam_keeps_the_draft_before_collection(fake_db, svc):
    """Writing is the first section, so nothing moved the sitting off `registered`."""
    exam = _exam(fake_db, writing=("task1_academic", "task1_general"))
    svc.admin_update_exam(exam["id"], {"status": "published"})
    svc.set_open(exam["id"], True, str(uuid4()))
    student = uuid4()
    fake_db.seed("students", {"id": str(uuid4()), "user_id": str(student)})
    sitting = svc.create_sitting(student, "MOCK-TEST-A")
    with pytest.raises(svc.SittingConflictError):
        svc.submit_writing(sitting["id"], student, "too early", "")
    _advance_and_sweep(svc, exam["id"], str(uuid4()))

    svc.submit_writing(sitting["id"], student, "fake draft one", "fake draft two")

    saved = svc.get_sitting(sitting["id"])
    assert saved["status"] == "lrw_in_progress"
    assert saved["writing_submission"]["task1"]["text"] == "fake draft one"
    # The room is closed and the student is gone: collection takes the draft.
    _expire_section(fake_db, exam["id"], "writing")
    _advance_and_sweep(svc, exam["id"], str(uuid4()))
    assert {row["essay_text"] for row in fake_db.rows("writing_essays")} == {"fake draft one", "fake draft two"}


def test_an_exam_with_no_paper_at_all_is_still_refused(fake_db, svc):
    exam = _exam(fake_db)
    with pytest.raises(ValueError, match="chưa có đề nào"):
        svc.admin_update_exam(exam["id"], {"status": "published"})


def test_a_short_listening_paper_without_audio_is_still_refused(fake_db, svc):
    exam = _exam(fake_db, listening=("mini", 10))
    fake_db.rows("listening_tests")[0]["full_audio_storage_path"] = None
    with pytest.raises(ValueError, match="chưa có audio phát được"):
        svc.admin_update_exam(exam["id"], {"status": "published"})


@pytest.mark.parametrize("skill", ["listening", "reading"])
def test_a_paper_without_questions_or_answers_is_refused(fake_db, svc, skill):
    exam = _exam(fake_db, **{skill: ("mini", 3)})
    if skill == "reading":
        fake_db.rows("reading_questions")[1]["answer"] = {"answer": ""}
    else:
        fake_db.rows("listening_exercises")[0]["payload"]["answers"].pop(1)
    with pytest.raises(ValueError, match="còn câu chưa có đáp án: câu 2"):
        svc.admin_update_exam(exam["id"], {"status": "published"})
    # Same check when the admin opens the section of an exam already published.
    fake_db.rows("mock_exams")[0].update(status="published", is_open=True)
    with pytest.raises(svc.SittingConflictError, match="câu 2"):
        svc.advance_section(exam["id"], str(uuid4()))
    fake_db.rows("reading_questions" if skill == "reading" else "listening_exercises").clear()
    with pytest.raises(ValueError, match="chưa có câu hỏi nào"):
        svc.admin_update_exam(exam["id"], {"status": "published"})


def test_a_failed_answer_read_is_not_called_an_empty_paper(fake_db, svc, monkeypatch):
    exam = _exam(fake_db, reading=("mini", 3))
    real = fake_db.table

    def table(name):
        if name == "reading_questions":
            raise RuntimeError("read timed out")
        return real(name)

    monkeypatch.setattr(fake_db, "table", table)
    with pytest.raises(ValueError, match="Không kiểm tra được đáp án"):
        svc.admin_update_exam(exam["id"], {"status": "published"})


def test_reviewed_explanations_are_counted_against_the_size_of_the_paper(monkeypatch):
    from services import mock_correction_service as corrections

    servable = sorted(corrections.AUTO_SERVABLE)[0]
    monkeypatch.setattr(corrections, "_current_explanation_rows", lambda *_a, **_k: [
        {"object_id": f"q{n}", "serving_status": servable} for n in range(1, 14)])
    assert corrections.scored_paper_blockers("reading", "t1", expected=13) == []
    assert corrections.scored_paper_blockers("reading", "t1") == ["paper_missing_web_objects"]


def test_a_deleted_writing_prompt_does_not_remove_writing_from_a_past_exam(fake_db, svc, wf):
    """Deleting a prompt blanks its id on the exam row."""
    exam = _exam(fake_db, reading=("full", 40), writing=("task1_academic", "task2"))
    row = fake_db.rows("mock_exams")[0]
    row.update(status="published", writing_task1_prompt_id=None, writing_task2_prompt_id=None,
               writing_started_at="2026-07-01T00:00:00Z")
    fake_db.seed("mock_exam_sittings", {"id": "s9", "mock_exam_id": exam["id"], "user_id": "u1",
                                        "status": "all_submitted"})
    assert list(wf._required_skills("s9")) == ["reading", "writing"]


def test_a_room_that_already_opened_writing_keeps_the_step(fake_db, svc):
    """Exams run before this rule had a Writing step even with no prompt."""
    old = {**_NO_CONTENT, "reading_test_id": "r1", "writing_started_at": "2026-07-01T00:00:00Z"}
    assert svc._configured_sections(old) == ["reading", "writing"]
    assert svc._configured_sections({**old, "writing_started_at": None}) == ["reading"]


# ── Writing cards on the result sheet ────────────────────────────────

def _cards(svc, fake_db, writing, words=(160, 160)):
    exam = _exam(fake_db, writing=writing)
    sitting = {"id": "s1", "writing_submission": {
        f"task{slot}": {"text": "word " * count} for slot, count in enumerate(words, 1) if count
    }}
    return [(row["label"], row["min_words"], row["state"]) for row in svc.writing_task_states(
        sitting, set(), tasks_set=svc.writing_tasks_set(exam),
        task_types=svc.exam_writing_task_types(exam))]


def test_two_task_1s_are_both_judged_by_the_task_1_minimum(fake_db, svc):
    assert _cards(svc, fake_db, ("task1_academic", "task1_general")) == [
        ("Task 1A", 150, "not_graded"), ("Task 1B", 150, "not_graded")]


def test_one_task_2_in_the_first_slot_is_named_and_judged_as_task_2(fake_db, svc):
    assert _cards(svc, fake_db, ("task2", None), words=(160, 0)) == [("Task 2", 250, "too_short")]


def test_the_ielts_pair_reads_as_before(fake_db, svc):
    assert _cards(svc, fake_db, ("task1_academic", "task2")) == [
        ("Task 1", 150, "not_graded"), ("Task 2", 250, "too_short")]


# ── Writing band ─────────────────────────────────────────────────────

def _graded_pair(fake_db, first, second):
    fake_db.seed("mock_exam_sittings", {"id": "sit-1", "essay_task1_id": "e1", "essay_task2_id": "e2"})
    for essay_id, (task_type, band) in (("e1", first), ("e2", second)):
        fake_db.seed("writing_essays", {"id": essay_id, "sitting_id": "sit-1", "task_type": task_type})
        fake_db.seed("writing_feedback_current", {"essay_id": essay_id, "overall_band_score": band})
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1", "ai_draft": {}})


def test_two_tasks_of_one_type_leave_the_writing_band_to_the_examiner(fake_db, wf):
    _graded_pair(fake_db, ("task1_academic", 6.0), ("task1_general", 7.0))
    wf.sync_writing_band_for_essay("e2")
    assert "writing" not in fake_db.rows("mock_exam_reviews")[0]["ai_draft"]
    assert wf._writing_band_derivable("sit-1") is False


def _claimed_writing_exam(fake_db, writing, bands):
    """One learner of a Writing-only exam: essays graded, review claimed."""
    exam = _exam(fake_db, writing=writing)
    sitting = {"id": "sit-1", "mock_exam_id": exam["id"], "user_id": "u1", "status": "all_submitted"}
    for slot, (task_type, band) in enumerate(zip(writing, bands), 1):
        if not task_type or band == "absent":
            continue
        essay_id = f"e{slot}"
        sitting[f"essay_task{slot}_id"] = essay_id
        # A band means marked and approved; no band means the examiner skipped it.
        fake_db.seed("writing_essays", {
            "id": essay_id, "sitting_id": "sit-1", "task_type": task_type,
            "status": "reviewed" if band is not None else "pending",
            "grading_skipped_at": None if band is not None else "2026-12-28T00:00:00+00:00",
        })
        if band is not None:
            fake_db.seed("writing_feedback_current", {"essay_id": essay_id, "overall_band_score": band})
    fake_db.seed("mock_exam_sittings", sitting)
    fake_db.seed("mock_exam_reviews", {"id": "rv-1", "sitting_id": "sit-1", "status": "claimed",
                                       "claimed_by": "admin-1", "ai_draft": {}, "final_bands": {}})


@pytest.mark.parametrize("writing,bands", [
    ((None, "task2"), (None, 6.0)),
    (("task1_academic", None), (6.0, None)),
    (("task2", None), (6.0, None)),
    (("task1_academic", "task1_general"), (6.0, 7.0)),
])
def test_bulk_sign_off_does_not_drop_a_graded_writing_band_in_silence(fake_db, wf, writing, bands):
    _claimed_writing_exam(fake_db, writing, bands)

    out = wf.bulk_save_final_bands(["sit-1"], "admin-1")

    assert out["saved"] == []
    assert out["skipped"][0]["sitting_id"] == "sit-1"
    assert "Writing" in out["skipped"][0]["reason"]
    assert fake_db.rows("mock_exam_reviews")[0]["status"] == "claimed"


def test_bulk_sign_off_sees_a_writing_band_graded_while_it_runs(fake_db, wf, monkeypatch):
    _claimed_writing_exam(fake_db, (None, "task2"), (None, None))
    read_review = wf.get_review_for_sitting

    def graded_after_the_preload(*args, **kwargs):
        fake_db.seed("writing_feedback_current", {"essay_id": "e2", "overall_band_score": 6.0})
        return read_review(*args, **kwargs)

    monkeypatch.setattr(wf, "get_review_for_sitting", graded_after_the_preload)

    out = wf.bulk_save_final_bands(["sit-1"], "admin-1")

    assert out["saved"] == []
    assert "Writing" in out["skipped"][0]["reason"]
    assert fake_db.rows("mock_exam_reviews")[0]["status"] == "claimed"


@pytest.mark.parametrize("entered,stored", [
    ({"writing": 6.5}, {"writing": 6.5, "overall": 6.5}),
    ({}, {"overall": None}),   # left blank on purpose
])
def test_the_examiners_own_choice_for_writing_stands(fake_db, wf, entered, stored):
    _claimed_writing_exam(fake_db, (None, "task2"), (None, 6.0))

    assert wf.save_final_bands("rv-1", "admin-1", entered)["final_bands"] == stored

    assert wf.bulk_save_final_bands(["sit-1"], "admin-1") == {"saved": ["sit-1"], "skipped": []}
    assert fake_db.rows("mock_exam_reviews")[0]["final_bands"] == stored


@pytest.mark.parametrize("writing,bands", [
    ((None, "task2"), (None, None)),                 # skipped: under the word minimum
    (("task1_academic", "task2"), (6.0, "absent")),  # two tasks set, one handed in
    (("task1_academic", "task1_general"), (6.0, None)),
])
def test_writing_that_is_not_fully_graded_may_still_be_left_blank(fake_db, wf, writing, bands):
    _claimed_writing_exam(fake_db, writing, bands)
    assert wf.bulk_save_final_bands(["sit-1"], "admin-1")["saved"] == ["sit-1"]
    assert fake_db.rows("mock_exam_reviews")[0]["final_bands"] == {"overall": None}


def test_task_2_counts_double_whichever_slot_holds_it(fake_db, wf):
    _graded_pair(fake_db, ("task2", 7.0), ("task1_academic", 5.0))
    wf.sync_writing_band_for_essay("e1")
    # (5 + 2·7) / 3 = 6.33 → 6.5; weighting by slot would give 5.67 → 5.5.
    assert fake_db.rows("mock_exam_reviews")[0]["ai_draft"]["writing"]["band"] == 6.5


# ── Listening / Reading: raw score, no invented band ─────────────────

@pytest.mark.parametrize("total,state", [(13, "no_band"), (26, "no_band"), (40, "below_table")])
def test_a_short_reading_paper_is_not_called_below_the_band_table(fake_db, svc, total, state):
    fake_db.seed("reading_test_attempts", {
        "id": "ra1", "test_id": "t1", "score": 3, "band_estimate": None,
        "grading_details": [{"q_num": n, "user_answer": "x"} for n in range(1, total + 1)],
    })
    row = svc.lr_skill_states({"assigned_skills": ["reading"], "reading_attempt_id": "ra1"})[0]
    assert (row["state"], row["score"], row["max"]) == (state, 3, total)
