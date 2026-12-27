"""VOCAB-TYPED-NOTATION-1 (Mục 769 · D-954): notation-tolerant grading & cloze tests."""

from __future__ import annotations

import unicodedata
from copy import deepcopy
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from services import vocab_answer_forms as vaf
from services import vocabulary_sets as svc


def _card(headword: str, *, gloss_vi: str = "nghĩa mẫu", example: str = "") -> dict:
    return {
        "id": str(uuid4()),
        "slug": "test-card",
        "category": "study",
        "headword": headword,
        "gloss_vi": gloss_vi,
        "definition_en": "",
        "example": example,
        "pronunciation": "",
        "part_of_speech": "",
        "level": "B2",
        "audio_headword": "",
        "audio_example": "",
    }


def _session(card: dict, mode: str = "learn") -> dict:
    return {
        "id": str(uuid4()),
        "set_id": str(uuid4()),
        "title": "Class set",
        "revision": 1,
        "mode": mode,
        "items": svc.study_items([card], mode),
        "answers": [],
        "completed": False,
    }


@pytest.mark.parametrize(
    ("answer", "headword"),
    [
        # Intentionally accepted per Mục 769 / Bản 1.1: stripping `sth` leaves `pull the plug on`.
        ("pull the plug", "Pull the plug (on sth)"),
        ("pull the plug on", "Pull the plug (on sth)"),
        ("pave the way", "Pave the way (for)"),
        ("pave the way for", "Pave the way (for)"),
        ("cutting edge", "Cutting-edge"),
        ("take  part", "take part"),
        ("teacher\u2019s pet", "Teacher's pet"),
        ("right up street", "Right up (one's) street"),
        ("colour", "colour(s)"),
        ("colours", "colour(s)"),
        ("increase", "increase (n)"),
        ("look forward to", "Look forward to sth"),
        ("take into account", "take sth into account"),
        ("cutting\u2013edge", "Cutting-edge"),
        ("cutting\u2014edge", "Cutting-edge"),
        ("cutting\u2212edge", "Cutting-edge"),
        ("teacher\u02bcs pet", "Teacher's pet"),
        ("teacher`s pet", "Teacher's pet"),
        (unicodedata.normalize("NFD", "tiếng việt"), "tiếng Việt"),
        ("acquire", "acquire"),
    ],
)
def test_769_accepted_answers(answer: str, headword: str):
    assert vaf.is_accepted(answer, headword) is True, (answer, headword)


@pytest.mark.parametrize(
    ("answer", "headword"),
    [
        ("pul the plug", "Pull the plug (on sth)"),
        ("cuttingedge", "Cutting-edge"),
        ("takepart", "take part"),
        ("teachers pet", "Teacher's pet"),
        ("right up my street", "Right up (one's) street"),
        ("", "acquire"),
        ("   ", "acquire"),
        ("()", "acquire"),
        ("inform", "inform sb"),
    ],
)
def test_769_rejected_answers(answer: str, headword: str):
    assert vaf.is_accepted(answer, headword) is False, (answer, headword)


def test_769_punctuation_only_headwords_compare_verbatim_and_do_not_blank_empty():
    for raw in ("()", "-"):
        assert vaf.accepted_forms(raw) == []
        assert vaf.is_accepted(raw, raw) is True
        assert vaf.is_accepted("other", raw) is False
        # Normal sentence must not receive zero-width "____" blanks.
        assert svc.study_items([_card(raw, example="We learn English every day.")], "cloze") == []


def test_769_study_items_cloze_longest_first_and_recall_filters_any_form():
    pave = _card(
        "Pave the way (for)",
        gloss_vi="mở đường cho",
        example="These reforms pave the way for economic growth.",
    )
    cloze = svc.study_items([pave], "cloze")
    assert len(cloze) == 1
    assert cloze[0]["prompt"] == "These reforms ____ economic growth."

    # Both learn and test drop items whose prompt leaks any accepted form (including short form).
    leaked = _card("Pave the way (for)", gloss_vi="nghĩa: pave the way mở đường")
    assert svc.study_items([leaked], "learn") == []
    assert svc.study_items([leaked], "test") == []


def test_769_answer_session_grades_short_form_good_typo_again_and_replays_receipt(monkeypatch):
    pave = _card("Pave the way (for)")
    row = _session(pave, "learn")
    old = {
        "card_id": pave["id"],
        "version": 1,
        "familiar": False,
        "recall_attempts": 0,
        "recall_correct": 0,
        "interval_days": 0,
        "ease_factor": 2.5,
        "lapse_count": 0,
        "review_count": 0,
    }
    captured = []
    monkeypatch.setattr(svc, "progress_rows", lambda *_: [old])

    def fake_rpc(_db, _name, args):
        captured.append(deepcopy(args))
        return {**row, "answers": args["p_answers"], "completed": True}

    monkeypatch.setattr(svc, "rpc", fake_rpc)

    # 1. Short form accepted -> "good" (interval >= 1, lapse_count == 0), recall_correct + 1.
    cid_ok = uuid4()
    res_ok = svc.answer_session(None, row, "u1", cid_ok, {"answer": "pave the way"}, [(0, "pave the way", None)])
    assert res_ok.correct == 1
    prog_ok = captured[0]["p_progress"][0]
    assert prog_ok["interval_days"] == 1
    assert prog_ok["lapse_count"] == 0
    assert prog_ok["recall_correct"] == 1

    # 2. Misspelling -> "again" (interval == 0, lapse_count == 1).
    plug = _card("Pull the plug (on sth)")
    row2 = _session(plug, "learn")
    old2 = {**old, "card_id": plug["id"], "interval_days": 5, "review_count": 2}
    monkeypatch.setattr(svc, "progress_rows", lambda *_: [old2])
    res_bad = svc.answer_session(None, row2, "u1", uuid4(), {"answer": "pul the plug"}, [(0, "pul the plug", None)])
    assert res_bad.correct == 0
    prog_bad = captured[1]["p_progress"][0]
    assert prog_bad["interval_days"] == 0
    assert prog_bad["lapse_count"] == 1

    # 3. Replaying the same request_key returns the exact stored receipt without new writes.
    saved = {
        **row,
        "answers": captured[0]["p_answers"],
        "completed": True,
    }
    receipt = {"session_id": row["id"], "payload": {"answer": "pave the way"}, "response": saved}

    class _ReceiptTable:
        def select(self, *_a): return self
        def eq(self, *_a): return self
        def limit(self, *_a): return self
        def execute(self): return SimpleNamespace(data=[receipt])

    monkeypatch.setattr(svc, "progress_rows", lambda *_: [old])
    monkeypatch.setattr(svc, "rpc", lambda *_a: (_ for _ in ()).throw(HTTPException(403, "denied")))
    replay = svc.answer_session(
        SimpleNamespace(table=lambda _n: _ReceiptTable()),
        row,
        "u1",
        cid_ok,
        {"answer": "pave the way"},
        [(0, "pave the way", None)],
    )
    assert replay.model_dump() == res_ok.model_dump()
