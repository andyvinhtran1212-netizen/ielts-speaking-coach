"""Dictation units never include a sentence with no word to transcribe (D-398).

Stripping "(Q12)" answer markers, ellipses, dashes and code fences used to
leave units such as "." that the lexical grader refuses. Synthetic data only.
"""
from __future__ import annotations

from pathlib import Path
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

import test_listening_test_dictation as fixtures
from routers import listening as router
from routers.listening import dictation as dictation_module
from services.dictation_lexical_policy import tokenize_lexical

_ILR_SOLUTION = (Path(__file__).resolve().parents[2]
                 / "docs/content-samples/listening-full-test/ILR-LIS-001/ILR_LIS_001_Solution.md")


def _texts(section):
    return [unit["text"] for unit in router._dictation_units(section)]


@pytest.mark.parametrize("transcript,expected", [
    ("(Q12).", []),
    ("It's 15. (Q5).", ["It's 15."]),
    ("Right. ... Okay.", ["Right.", "Okay."]),
    ("(Q3) …", []),
    ("—", []),
])
def test_split_branch_drops_units_without_words(transcript, expected):
    assert _texts({"transcript": transcript}) == expected


def test_real_solution_file_yields_only_units_with_words():
    units = _texts({"transcript": _ILR_SOLUTION.read_text(encoding="utf-8")})
    assert len(units) > 1000
    assert [text for text in units if not tokenize_lexical(text).lexical] == []


def test_segments_branch_drops_units_without_words():
    segments = [{"text": "Right.", "start": 1.0, "end": 2.0},
                {"text": "...", "start": 2.0, "end": 3.0},
                {"text": "—", "start": 3.0, "end": 4.0},
                {"text": "Okay.", "start": 4.0, "end": 5.0}]
    section = {"transcript": "Unused.", "metadata": {"dictation_segments": segments}}
    assert router._dictation_units(section) == [
        {"text": "Right.", "start": 1.0, "end": 2.0},
        {"text": "Okay.", "start": 4.0, "end": 5.0}]


def test_segments_with_no_words_fall_back_to_the_transcript():
    section = {"transcript": "Hello there. (Q12). Next one.",
               "metadata": {"dictation_segments": [{"text": ".", "start": 0, "end": 1},
                                                   {"text": "…", "start": 1, "end": 2}]}}
    assert router._dictation_units(section) == [
        {"text": "Hello there.", "start": None, "end": None},
        {"text": "Next one.", "start": None, "end": None}]


def test_section_with_no_words_is_a_404_not_a_500(monkeypatch):
    db, auth = fixtures._patch(monkeypatch)
    test = fixtures._seed_test(db)
    fixtures._seed_section(db, test["id"], 1, "(Q12). …")
    with pytest.raises(HTTPException) as error:
        router._dictation_section_units_snapshot(test["id"], 1)
    assert error.value.status_code == 404
    assert "Section không có nội dung" in error.value.detail


def test_boot_and_grade_agree_on_the_filtered_indices(monkeypatch):
    db, auth = fixtures._patch(monkeypatch)
    test = fixtures._seed_test(db)
    fixtures._seed_section(db, test["id"], 1, "Hello there. (Q12). Next one.")
    boot = fixtures._run(router.get_listening_test_dictation(test["id"], authorization=auth))
    assert boot["sections"][0]["sentences"] == ["Hello there.", "Next one."]
    graded = fixtures._run(router.grade_listening_test_dictation(
        router.ListeningTestDictationGradeRequest(
            test_id=test["id"], section_num=1, sentence_idx=1, user_transcript="next one"),
        authorization=auth))
    assert graded["score"] == 1


def test_in_progress_attempt_with_an_old_dot_unit_still_completes(monkeypatch):
    db, auth = fixtures._patch(monkeypatch)
    test = fixtures._seed_test(db)
    fixtures._seed_section(db, test["id"], 1, "Hello there. (Q12). Next one.")
    # The attempt started before this change, so its snapshot still holds ".".
    with monkeypatch.context() as old_rules:
        old_rules.setattr(dictation_module, "_has_words", bool)
        started = fixtures._run(router.start_dictation_attempt(
            test["id"], section_num=1,
            body=router.DictationAttemptStartRequest(renderer_affinity_protocol="claim-v1"),
            authorization=auth))
    assert [unit["text"] for unit in started["units"]] == ["Hello there.", ".", "Next one."]
    attempt_id = UUID(started["attempt_id"])

    resumed = fixtures._run(router.get_in_progress_dictation_attempt(
        test["id"], section_num=1, authorization=auth))
    assert [unit["text"] for unit in resumed["attempt"]["units"]] == ["Hello there.", ".", "Next one."]

    typed = ["hello there", ".", "next one"]
    for index, text in enumerate(typed):
        fixtures._run(router.grade_and_save_dictation_attempt_sentence(
            attempt_id, index,
            router.DictationAttemptAnswerRequest(user_transcript=text, listen_count=1, time_seconds=3),
            authorization=auth))
    completed = fixtures._submit_session(
        test["id"], 1,
        [{"sentence_idx": index, "user_transcript": text, "listen_count": 1, "time_seconds": 3}
         for index, text in enumerate(typed)],
        auth, attempt_id=attempt_id, client_request_id=uuid4())
    assert completed["total_sentences"] == 3
    assert [item["reference"] for item in completed["results"]] == ["Hello there.", ".", "Next one."]
