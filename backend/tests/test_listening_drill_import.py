"""tests/test_listening_drill_import.py — skill-drill importer.

Assert REAL parsed values from real Source_JSON fixtures (one per render type),
that the emitted exercise payloads match the player/grader contract
(variant / template_kind / template / answers / alternatives), that map drills
keep their inline SVG, and that timings.json becomes per-question audio_windows.
The importer is pure — no DB — so these run fast and offline.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import pathlib
import re
import threading
import uuid

import pytest
from fastapi import HTTPException, UploadFile

from services import listening_drill_import as imp
from services import listening_test_grader as grader
from services.listening_grader import split_turns
from routers import listening as listening_module

_FIX = pathlib.Path(__file__).parent / "fixtures" / "drills"


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _upload(name: str, data: bytes) -> UploadFile:
    return UploadFile(filename=name, file=io.BytesIO(data))


def _load(type_code: str) -> dict:
    return json.loads((_FIX / f"ILR-LIS-DRL-{type_code}-L2-T1.json").read_text(encoding="utf-8"))


def _timings(type_code: str) -> dict | None:
    p = _FIX / f"ILR-LIS-DRL-{type_code}-L2-T1.timings.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None


_ALL = ["FLOW", "FORM", "MAP", "MATCH", "MCQ", "MCQM", "NOTE", "SAQ", "SENT", "SUMM", "TABLE"]

_EXPECT_TK = {
    "FLOW": "flow_chart_completion", "FORM": "form_completion", "MAP": "plan_label",
    "MATCH": "matching", "MCQ": "mcq_3option", "MCQM": "mcq_multi",
    "NOTE": "notes_completion", "SAQ": "short_answer", "SENT": "sentence_completion",
    "SUMM": "summary_completion", "TABLE": "table_completion",
}
_EXPECT_SKILL = {
    "FLOW": "flowchart", "FORM": "form", "MAP": "map", "MATCH": "matching",
    "MCQ": "mcq", "MCQM": "mcq_multi", "NOTE": "note", "SAQ": "short_answer",
    "SENT": "sentence", "SUMM": "summary", "TABLE": "table",
}


@pytest.mark.parametrize("code", _ALL)
def test_parse_each_type_clean(code):
    res = imp.parse_drill(_load(code), _timings(code))
    assert not res.errors, f"{code} errors: {res.errors}"
    assert res.exercise_rows, f"{code} produced no exercises"
    # test_type là cột thật (mig 157); metadata giữ các discriminator còn lại
    assert res.test_metadata["test_type"] == "drill"
    md = res.test_metadata["metadata"]
    assert md["drill_type"] == _EXPECT_SKILL[code]
    assert md["level"] == "L2"
    assert md["task"] == "T1"
    # every exercise uses the expected template_kind
    for ex in res.exercise_rows:
        assert ex["payload"]["template_kind"] == _EXPECT_TK[code], code


def _rich_form_timings() -> dict:
    section = _load("FORM")["sections"][0]
    sid = f"S{section['section_number']}"
    return {"sections": [{
        "id": sid,
        "duration": 200,
        "questions": {str(q): {"start": q * 10, "end": q * 10 + 5}
                      for q in range(1, 11)},
        "turns": [{"start": i * 2, "end": i * 2 + 1.5}
                  for i in range(len(section["audio_script"]))],
    }]}


def _rich_form_solution(*, first_window_shift: float = 0.0) -> str:
    source = _load("FORM")
    windows = imp._question_windows(_rich_form_timings())
    sid = f"S{source['sections'][0]['section_number']}"
    answers = {int(a["qnum"]): a["answer"]
               for block in source["sections"][0]["question_blocks"]
               for a in block["answers"]}
    parts = []
    for q in sorted(answers):
        window = windows[q]
        start = window["start"] + (first_window_shift if q == 1 else 0)
        parts.append(
            f"### Q{q}\n"
            f"**🔊 Nghe lại:** [{sid}](audio://full_test.mp3?start={start}&end={window['end']}&q={q}&section={sid})\n"
            f"**Answer / Đáp án:** {answers[q]}\n"
            f"**📝 Dịch sát đoạn chứa đáp án (VN):** Bản dịch cho câu {q}.\n"
            f"**Vì sao đúng:** Bằng chứng cho câu {q}.\n"
            f"**Script extract / Đoạn audio:** Spoken evidence for question {q}.\n"
            f"**⚠️ Bẫy:** Lựa chọn khác không đúng.\n"
        )
    return "\n".join(parts)


def test_rich_solution_reaches_review_payload_without_changing_answer_key():
    source = _load("FORM")
    result = imp.parse_drill(source, _rich_form_timings(), _rich_form_solution())
    assert not result.errors
    solutions = {int(q): details for ex in result.exercise_rows
                 for q, details in ex["payload"]["solutions"].items()}
    assert len(solutions) == 10
    assert solutions[1]["translation_vi"] == "Bản dịch cho câu 1."
    assert solutions[1]["why_correct"] == "Bằng chứng cho câu 1."
    assert "Spoken evidence" in solutions[1]["script"]
    assert solutions[1]["answer"] == next(
        a["answer"] for block in source["sections"][0]["question_blocks"]
        for a in block["answers"] if a["qnum"] == "1")
    assert result.content_row["metadata"]["dictation_segments"]


def test_rich_solution_rejects_audio_window_drift():
    result = imp.parse_drill(_load("FORM"), _rich_form_timings(),
                             _rich_form_solution(first_window_shift=1.0))
    assert any("Q1" in error and "audio window" in error for error in result.errors)


def test_rich_solution_rejects_missing_question():
    solution = _rich_form_solution().split("### Q10")[0]
    result = imp.parse_drill(_load("FORM"), _rich_form_timings(), solution)
    assert any("missing=[10]" in error for error in result.errors)


def test_rich_solution_rejects_answer_that_disagrees_with_source():
    solution = _rich_form_solution().replace("**Answer / Đáp án:** Halewood-Birch", "**Answer / Đáp án:** Other name", 1)
    result = imp.parse_drill(_load("FORM"), _rich_form_timings(), solution)
    assert any("Q1" in error and "answer differs" in error for error in result.errors)


@pytest.mark.parametrize("code", _ALL)
def test_answer_key_grades_perfectly(code):
    """Feeding the canonical answers back through the real grader must score
    100% — proves answer/alternatives/group_key land where the grader reads."""
    res = imp.parse_drill(_load(code), _timings(code))
    key = grader.collect_answer_key(res.exercise_rows)
    assert key, code
    user = [{"q_num": k["q_num"], "user_answer": k["answer"]} for k in key]
    graded = grader.grade_attempt(user, key)
    assert graded["score"] == graded["max_score"] == res.question_count, (
        code, graded["score"], graded["max_score"], res.question_count)


def test_alternatives_from_accept():
    """SAQ answers carry `accept` → must surface as payload alternatives."""
    res = imp.parse_drill(_load("SAQ"), None)
    answers = [a for ex in res.exercise_rows for a in ex["payload"]["answers"]]
    assert any(a["alternatives"] for a in answers), "no alternatives carried from accept[]"


def _grade_one(res, q_num: int, typed: str) -> bool:
    """Run ONE typed answer through the real attempt grader (the wire the
    student's submission actually travels), not answer_matches directly."""
    key = grader.collect_answer_key(res.exercise_rows)
    graded = grader.grade_attempt([{"q_num": q_num, "user_answer": typed}], key)
    hit = next(d for d in graded["per_question"] if d["q_num"] == q_num)
    return bool(hit["correct"])


def test_paren_accept_expanded_for_grader():
    """`accept: ["(a) swimming cap"]` is authoring shorthand for "with or
    without the article". The grader only strips punctuation at the ENDS, so
    the raw form normalises to "a) swimming cap" and matches nothing a learner
    types — the importer must enumerate both forms."""
    res = imp.parse_drill(_load("FORM"), None)
    answers = {a["q_num"]: a for ex in res.exercise_rows for a in ex["payload"]["answers"]}
    q10 = answers[10]
    assert q10["answer"] == "swimming cap"
    assert "a swimming cap" in q10["alternatives"], q10["alternatives"]
    assert not any("(" in alt for alt in q10["alternatives"]), q10["alternatives"]
    assert _grade_one(res, 10, "a swimming cap")
    assert _grade_one(res, 10, "swimming cap")
    assert not _grade_one(res, 10, "swimming hat")


def test_paren_canonical_answer_expanded_for_grader():
    """Some drills key the answer ITSELF as "(a) dog" — the key keeps that
    display form, but the bare + expanded forms must reach the grader."""
    sj = _load("SAQ")
    src = [a for blk in sj["sections"][0]["question_blocks"] for a in blk["answers"]
           if "(" in str(a.get("answer", ""))]
    assert src, "fixture no longer has a parenthesised canonical answer"
    # Strip the hand-written accept[] so the ONLY thing that can rescue this
    # question is the importer expanding the key itself.
    for a in src:
        a.pop("accept", None)
    res = imp.parse_drill(sj, None)
    key = str(src[0]["answer"])
    q_num = int(src[0]["qnum"])
    bare = re.sub(r"\s*\([^)]*\)\s*", " ", key).strip()
    with_opt = re.sub(r"\s+", " ", key.replace("(", "").replace(")", "")).strip()
    assert _grade_one(res, q_num, bare), key
    assert _grade_one(res, q_num, with_opt), key


def test_slash_accept_split_into_forms():
    assert imp._expand_accept("vegetarians", ["vegetarians/vegans"]) == ["vegans"]
    assert imp._expand_accept("30", ["thirty / 30"]) == ["thirty"]


def test_digits_cue_unwrapped_into_transcript():
    """`[digits:07700 924168]` is a read-as-digits TTS cue whose payload IS
    spoken. Dropping it (as with [emotion:…]) leaves "my mobile is ." in the
    transcript pane AND in the dictation reference, so a learner who types the
    number correctly is scored as having typed extra words."""
    res = imp.parse_drill(_load("FORM"), None)
    transcript = res.content_row["transcript"]
    assert "[digits" not in transcript, transcript[:400]
    assert "07700 924168" in transcript
    # the dictation reference (same cleaner the player scores against) keeps it
    turn = next(t for t in split_turns(transcript) if "my mobile is" in t)
    assert "07700 924168" in turn, turn
    assert " ." not in turn, turn


def test_pace_cue_removed_from_transcript_and_dictation():
    """`[pace:slow]` controls TTS delivery and must never reach learner text."""
    source = _load("MCQ")
    first_turn = source["sections"][0]["audio_script"][0]
    first_turn["text"] = "[pace:slow] " + first_turn["text"]

    res = imp.parse_drill(source, _timings("MCQ"))

    assert "[pace:" not in res.content_row["transcript"]
    segments = res.content_row["metadata"]["dictation_segments"]
    assert segments
    assert all("[pace:" not in segment["text"] for segment in segments)


def test_map_keeps_inline_svg():
    res = imp.parse_drill(_load("MAP"), None)
    svgs = [ex["payload"].get("map_svg") for ex in res.exercise_rows]
    assert any(s and s.strip().startswith("<svg") for s in svgs), "map_svg not carried inline"
    assert len(svgs) == len(set(svgs)) == 2, "both map visuals must remain separate"
    # plan_label letter_options derived for the dropdown
    ex = res.exercise_rows[0]
    assert ex["payload"]["metadata"]["letter_options"], "no letter_options for plan_label"


@pytest.mark.parametrize("code", ["MAP", "MCQ"])
def test_repeated_mcq_drill_blocks_publish_without_standalone_index_conflict(code):
    res = imp.parse_drill(_load(code), _timings(code))
    assert not res.errors
    assert len(res.exercise_rows) == 2
    assert [ex["exercise_type"] for ex in res.exercise_rows] == ["mini_test", "mini_test"]
    assert [ex["order_num"] for ex in res.exercise_rows] == [1, 2]
    assert [len(ex["payload"]["questions"]) for ex in res.exercise_rows] == [5, 5]
    assert len(grader.collect_answer_key(res.exercise_rows)) == 10
    assert {ex["payload"]["template_kind"] for ex in res.exercise_rows} == {_EXPECT_TK[code]}


def test_audio_windows_from_timings():
    res = imp.parse_drill(_load("MCQ"), _timings("MCQ"))
    windows = {}
    for ex in res.exercise_rows:
        windows.update(ex["payload"]["audio_windows"])
    assert windows, "no audio_windows built from timings"
    w = next(iter(windows.values()))
    assert w["end"] > w["start"] and "section" in w
    assert res.has_audio is True


def test_missing_audio_warns_not_errors():
    # FLOW L2-T1 has no timings fixture → still parses, warns, no error.
    res = imp.parse_drill(_load("FLOW"), None)
    assert not res.errors
    assert res.has_audio is False
    assert any("audio" in w.lower() for w in res.warnings)


def test_dictation_segments_generated_at_import():
    # A drill with timings turns → per-turn dictation segments are written
    # into content metadata at import (no separate backfill needed). Offset 0
    # (the drill audio is the section file). Segments are contiguous + sane.
    res = imp.parse_drill(_load("MCQ"), _timings("MCQ"))
    segs = res.content_row["metadata"].get("dictation_segments")
    assert segs and len(segs) == 21
    assert [s["idx"] for s in segs] == list(range(21))
    assert all(s["end"] > s["start"] and s["text"] for s in segs)
    # First segment starts after the intro (turns begin post-preread).
    assert segs[0]["start"] > 0


def test_no_dictation_segments_without_timings():
    # No timings → no segments key; the dictation UI falls back to free scrub.
    res = imp.parse_drill(_load("FORM"), None)
    assert "dictation_segments" not in res.content_row["metadata"]


def test_mcq_multi_grouped_grading():
    """A Choose-TWO block is graded any-order as a set."""
    res = imp.parse_drill(_load("MCQM"), None)
    key = grader.collect_answer_key(res.exercise_rows)
    # every mcq_multi row shares a group_key with its pair
    gkeys = {k["group_key"] for k in key if k["template_kind"] == "mcq_multi"}
    assert gkeys and None not in gkeys
    # swap the two answers within the first pair → still fully correct (any-order)
    by_pair: dict[str, list] = {}
    for k in key:
        by_pair.setdefault(k["group_key"], []).append(k)
    pair = next(v for v in by_pair.values() if len(v) == 2)
    user = [{"q_num": k["q_num"], "user_answer": k["answer"]} for k in key]
    umap = {u["q_num"]: u for u in user}
    umap[pair[0]["q_num"]]["user_answer"], umap[pair[1]["q_num"]]["user_answer"] = (
        pair[1]["answer"], pair[0]["answer"])
    graded = grader.grade_attempt(user, key)
    assert graded["score"] == graded["max_score"], "any-order mcq_multi not honoured"


# ── admin endpoints (mocked supabase + audio) ──────────────────────────────

class _DupNone:
    def table(self, *a, **k): return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def neq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def execute(self): return type("R", (), {"data": []})()


class _CommitStub:
    def __init__(self):
        self.inserts: list[tuple] = []
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def neq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def insert(self, payload): self.inserts.append((self._t, payload)); return self
    def delete(self): self._del = True; return self
    def execute(self): return type("R", (), {"data": []})()


def _bytes(code: str) -> bytes:
    return (_FIX / f"ILR-LIS-DRL-{code}-L2-T1.json").read_bytes()


def _timings_bytes(code: str) -> bytes | None:
    p = _FIX / f"ILR-LIS-DRL-{code}-L2-T1.timings.json"
    return p.read_bytes() if p.exists() else None


def test_drill_dry_run_requires_admin(monkeypatch):
    async def _deny(_a): raise HTTPException(403, "forbidden")
    monkeypatch.setattr(listening_module, "require_admin", _deny)
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_drill_dry_run(
            source_json=_upload("d.json", b"{}"), timings=None, authorization=None))
    assert e.value.status_code == 403


def test_drill_dry_run_preview(monkeypatch):
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", _DupNone())
    out = _run(listening_module.admin_import_drill_dry_run(
        source_json=_upload("ILR-LIS-DRL-MCQ-L2-T1.json", _bytes("MCQ")),
        timings=_upload("timings.json", _timings_bytes("MCQ")),
        solution=None,
        authorization="x"))
    assert out["ok"] is True
    assert out["drill_type"] == "mcq"
    assert out["level"] == "L2"
    assert out["has_audio"] is True
    assert out["question_count"] == 10


def test_drill_commit_persists_with_audio(monkeypatch):
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    stub = _CommitStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda p, b: None)
    # Signature takes the test_type now (per-KIND duration floor), so the stub
    # must accept it — and asserts the drill path passes the right one.
    def _fake_validate(b, test_type=None):
        assert test_type == "drill", f"drill import must declare its kind, got {test_type!r}"
        return {"duration_seconds": 281, "size_bytes": len(b), "errors": [], "warnings": []}
    monkeypatch.setattr(listening_audio, "validate_section_audio", _fake_validate)
    out = _run(listening_module.admin_import_drill_commit(
        source_json=_upload("ILR-LIS-DRL-MCQ-L2-T1.json", _bytes("MCQ")),
        timings=_upload("timings.json", _timings_bytes("MCQ")),
        solution=None,
        audio=_upload("full.mp3", b"x" * 5000),
        authorization="x"))
    assert out["test_id"] == "ILR-LIS-DRL-MCQ-L2-T1"
    assert out["has_audio"] is True
    assert out["exercises_created"] >= 1
    tests_rows = [p for (t, p) in stub.inserts if t == "listening_tests"]
    assert len(tests_rows) == 1
    tr = tests_rows[0]
    assert tr["test_type"] == "drill"
    assert tr["metadata"]["drill_type"] == "mcq"
    assert tr["full_audio_storage_path"].startswith("drills/")
    content_rows = [p for (t, p) in stub.inserts if t == "listening_content"]
    assert len(content_rows) == 1


def test_drill_commit_persists_rich_solution_fields(monkeypatch):
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    stub = _CommitStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda p, b: None)
    monkeypatch.setattr(listening_audio, "validate_section_audio", lambda b, test_type=None: {
        "duration_seconds": 281, "size_bytes": len(b), "errors": [], "warnings": []})
    out = _run(listening_module.admin_import_drill_commit(
        source_json=_upload("ILR-LIS-DRL-FORM-L2-T1.json", _bytes("FORM")),
        timings=_upload("timings.json", json.dumps(_rich_form_timings()).encode()),
        solution=_upload("ILR-LIS-DRL-FORM-L2-T1_Solution.md", _rich_form_solution().encode()),
        audio=_upload("S2.mp3", b"x" * 5000), authorization="x"))
    assert out["exercises_created"] >= 1
    exercises = [p for (t, p) in stub.inserts if t == "listening_exercises"]
    solution = next(p["payload"]["solutions"]["1"] for p in exercises if "1" in p["payload"]["solutions"])
    assert solution["translation_vi"] == "Bản dịch cho câu 1."
    assert solution["why_correct"] == "Bằng chứng cho câu 1."
    assert "Spoken evidence" in solution["script"]


def test_drill_commit_without_audio_imports_draft(monkeypatch):
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    stub = _CommitStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    out = _run(listening_module.admin_import_drill_commit(
        source_json=_upload("ILR-LIS-DRL-FLOW-L2-T1.json", _bytes("FLOW")),
        timings=None, solution=None, audio=None, authorization="x"))
    assert out["has_audio"] is False
    assert out["status"] == "draft"
    tr = [p for (t, p) in stub.inserts if t == "listening_tests"][0]
    assert "full_audio_storage_path" not in tr   # no audio → no path


class _PublishDB:
    def __init__(self):
        self.rows = {
            "listening_tests": [{"id": "00000000-0000-4000-8000-000000000001", "test_id": "ILR-LIS-DRL-FORM-L2-T1",
                                 "test_type": "drill", "status": "draft", "is_public": False}],
            "listening_content": [{"id": "content-1", "test_id": "00000000-0000-4000-8000-000000000001",
                                   "status": "draft", "transcript": "Spoken words.", "metadata": {}}],
            "listening_exercises": [{"id": "exercise-1", "content_id": "content-1", "status": "draft",
                                     "exercise_type": "mcq", "payload": {"questions": [{"q_num": 1}], "answers": [{"q_num": 1}],
                                     "solutions": {"1": {"why_correct": "Because", "script": "Spoken words.",
                                                         "translation_vi": "Lời thoại."}},
                                     "audio_windows": {"1": {"start": 0, "end": 2}}}}],
        }
        self.writes = []
        self.fail_on_exercise_update = None
        self.exercise_update_count = 0

    def table(self, name):
        owner = self
        class Query:
            def __init__(self): self.filters = {}; self.update_value = None
            def select(self, *a, **k): return self
            def eq(self, key, value): self.filters[key] = value; return self
            def is_(self, key, value): self.filters[key] = value; return self
            def limit(self, *a): return self
            def update(self, value): self.update_value = value; return self
            def execute(self):
                def field(row, key):
                    return (row.get("metadata") or {}).get("sync_owner") if key == "metadata->>sync_owner" else row.get(key)
                result = [r for r in owner.rows[name] if all(field(r, k) == v for k, v in self.filters.items())]
                if self.update_value:
                    if name == "listening_exercises":
                        owner.exercise_update_count += 1
                        if owner.exercise_update_count == owner.fail_on_exercise_update:
                            raise RuntimeError("injected second exercise write failure")
                    for row in result: row.update(self.update_value)
                    owner.writes.append((name, dict(self.update_value)))
                return type("Result", (), {"data": [dict(r) for r in result]})()
        return Query()


def test_publish_drill_checks_rich_answers_and_publishes_children_first(monkeypatch):
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_audio, "can_publish", lambda _test: (True, None))
    db = _PublishDB()
    monkeypatch.setattr(listening_module, "supabase_admin", db)
    drill_id = uuid.UUID("00000000-0000-4000-8000-000000000001")
    db.rows["listening_exercises"][0]["payload"]["solutions"]["1"]["script"] = ""
    with pytest.raises(HTTPException) as exc:
        _run(listening_module.admin_publish_drill(drill_id, authorization="x"))
    assert exc.value.status_code == 422
    assert db.writes == []
    db.rows["listening_exercises"][0]["payload"]["solutions"]["1"]["script"] = "Spoken words."
    out = _run(listening_module.admin_publish_drill(drill_id, authorization="x"))
    assert out["answer_count"] == 1
    assert [name for name, _ in db.writes] == ["listening_exercises", "listening_content", "listening_tests"]
    assert all(rows[0]["status"] == "published" for rows in db.rows.values())


def test_publish_drill_rejects_question_without_answer(monkeypatch):
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_audio, "can_publish", lambda _test: (True, None))
    db = _PublishDB()
    db.rows["listening_exercises"][0]["payload"]["questions"].append({"q_num": 2})
    monkeypatch.setattr(listening_module, "supabase_admin", db)
    with pytest.raises(HTTPException) as exc:
        _run(listening_module.admin_publish_drill(uuid.UUID("00000000-0000-4000-8000-000000000001"), authorization="x"))
    assert exc.value.status_code == 422
    assert db.writes == []


def test_sync_drill_keeps_uuids_and_refreshes_audio_and_rich_answers(monkeypatch):
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_audio, "can_publish", lambda _test: (True, None))
    monkeypatch.setattr(listening_audio, "validate_section_audio", lambda _audio, test_type=None: {
        "duration_seconds": 200, "size_bytes": 5000, "errors": [], "warnings": []})
    uploaded = []
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda path, data: uploaded.append((path, data)))
    timings = _rich_form_timings()
    timings["sections"][0]["file"] = "S1.mp3"
    parsed = imp.parse_drill(_load("FORM"), timings, _rich_form_solution())
    assert not parsed.errors
    test_id = uuid.UUID("00000000-0000-4000-8000-000000000001")
    db = _PublishDB()
    db.rows["listening_tests"][0].update({"full_audio_storage_path": "drills/old/full.mp3", "metadata": {}})
    db.rows["listening_content"][0].update({"transcript": "Old transcript", "metadata": {}})
    db.rows["listening_exercises"] = [{"id": f"old-exercise-{i}", "content_id": "content-1",
                                       "order_num": ex["order_num"], "exercise_type": ex["exercise_type"],
                                       "payload": {"answers": [{"q_num": 999}]}, "status": "draft"}
                                      for i, ex in enumerate(parsed.exercise_rows)]
    old_ids = {row["id"] for row in db.rows["listening_exercises"]}
    monkeypatch.setattr(listening_module, "supabase_admin", db)
    out = _run(listening_module.admin_sync_drill(
        test_id, source_json=_upload("ILR-LIS-DRL-FORM-L2-T1.json", _bytes("FORM")),
        solution=_upload("ILR-LIS-DRL-FORM-L2-T1_Solution.md", _rich_form_solution().encode()),
        timings=_upload("timings.json", json.dumps(timings).encode()),
        audio=_upload("S1.mp3", b"x" * 5000), authorization="x"))
    assert out["status"] == "published"
    assert out["answer_count"] == 10
    assert out["source_hashes"]["source_json"] == hashlib.sha256(_bytes("FORM")).hexdigest()
    assert {row["id"] for row in db.rows["listening_exercises"]} == old_ids
    assert db.rows["listening_content"][0]["transcript"] != "Old transcript"
    assert len(uploaded) == 1 and uploaded[0][0].startswith(f"drills/{test_id}/sync-")


def test_sync_hides_published_parent_during_partial_write_then_retries(monkeypatch):
    from services import listening_audio
    async def _admin(_a): return {"id": "admin", "role": "admin"}
    async def _user(_a): return {"id": "student"}
    monkeypatch.setattr(listening_module, "require_admin", _admin)
    monkeypatch.setattr(listening_module, "_require_auth", _user)
    monkeypatch.setattr(listening_audio, "can_publish", lambda _test: (True, None))
    monkeypatch.setattr(listening_audio, "validate_section_audio", lambda _audio, test_type=None: {
        "duration_seconds": 200, "size_bytes": 5000, "errors": [], "warnings": []})
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda _path, _data: None)
    timings = _rich_form_timings()
    timings["sections"][0]["file"] = "S1.mp3"
    parsed = imp.parse_drill(_load("FORM"), timings, _rich_form_solution())
    drill_id = uuid.UUID("00000000-0000-4000-8000-000000000001")
    db = _PublishDB()
    db.rows["listening_tests"][0].update({"status": "published", "is_public": True,
                                           "full_audio_storage_path": "drills/old/full.mp3"})
    db.rows["listening_exercises"] = [
        {"id": f"old-exercise-{i}", "content_id": "content-1", "order_num": ex["order_num"],
         "exercise_type": ex["exercise_type"], "payload": {"answers": [{"q_num": 999}]}, "status": "published"}
        for i, ex in enumerate(parsed.exercise_rows)
    ]
    assert len(db.rows["listening_exercises"]) >= 2
    db.fail_on_exercise_update = 2
    monkeypatch.setattr(listening_module, "supabase_admin", db)

    def sync():
        return _run(listening_module.admin_sync_drill(
            drill_id, source_json=_upload("ILR-LIS-DRL-FORM-L2-T1.json", _bytes("FORM")),
            solution=_upload("ILR-LIS-DRL-FORM-L2-T1_Solution.md", _rich_form_solution().encode()),
            timings=_upload("timings.json", json.dumps(timings).encode()),
            audio=_upload("S1.mp3", b"x" * 5000), authorization="x"))

    with pytest.raises(RuntimeError, match="second exercise"):
        sync()
    assert db.rows["listening_tests"][0]["status"] == "draft"
    assert db.rows["listening_tests"][0]["is_public"] is False
    assert db.rows["listening_exercises"][0]["payload"] != db.rows["listening_exercises"][1]["payload"]
    with pytest.raises(HTTPException) as exc:
        _run(listening_module.get_published_listening_test(drill_id, class_item=None, attempt_id=None, authorization="x"))
    assert exc.value.status_code == 404

    db.fail_on_exercise_update = None
    result = sync()
    assert result["status"] == "published"
    assert db.rows["listening_tests"][0]["is_public"] is True
    assert db.rows["listening_tests"][0]["full_audio_storage_path"] != "drills/old/full.mp3"
    assert {row["id"] for row in db.rows["listening_exercises"]} == {
        f"old-exercise-{i}" for i in range(len(parsed.exercise_rows))}
    assert all(row["payload"] == parsed.exercise_rows[i]["payload"]
               for i, row in enumerate(db.rows["listening_exercises"]))


def test_two_interleaved_syncs_cannot_publish_over_each_other(monkeypatch):
    from services import listening_audio
    async def _admin(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _admin)
    monkeypatch.setattr(listening_audio, "can_publish", lambda _test: (True, None))
    monkeypatch.setattr(listening_audio, "validate_section_audio", lambda _audio, test_type=None: {
        "duration_seconds": 200, "size_bytes": 5000, "errors": [], "warnings": []})
    timings = _rich_form_timings()
    timings["sections"][0]["file"] = "S1.mp3"
    parsed = imp.parse_drill(_load("FORM"), timings, _rich_form_solution())
    drill_id = uuid.UUID("00000000-0000-4000-8000-000000000001")
    db = _PublishDB()
    db.rows["listening_tests"][0].update({"status": "published", "is_public": True,
                                           "full_audio_storage_path": "drills/old/full.mp3"})
    db.rows["listening_exercises"] = [
        {"id": f"old-exercise-{i}", "content_id": "content-1", "order_num": ex["order_num"],
         "exercise_type": ex["exercise_type"], "payload": {"answers": [{"q_num": 999}]}, "status": "published"}
        for i, ex in enumerate(parsed.exercise_rows)
    ]
    monkeypatch.setattr(listening_module, "supabase_admin", db)

    def sync():
        return _run(listening_module.admin_sync_drill(
            drill_id, source_json=_upload("ILR-LIS-DRL-FORM-L2-T1.json", _bytes("FORM")),
            solution=_upload("ILR-LIS-DRL-FORM-L2-T1_Solution.md", _rich_form_solution().encode()),
            timings=_upload("timings.json", json.dumps(timings).encode()),
            audio=_upload("S1.mp3", b"x" * 5000), authorization="x"))

    concurrent_errors = []
    def overlap(_path, _audio):
        assert db.rows["listening_tests"][0]["status"] == "draft"
        assert db.rows["listening_tests"][0]["metadata"].get("sync_owner")
        def second_request():
            for action in (sync, lambda: _run(listening_module.admin_publish_drill(drill_id, authorization="x"))):
                try:
                    action()
                except Exception as exc:
                    concurrent_errors.append(exc)
        thread = threading.Thread(target=second_request)
        thread.start()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert [getattr(exc, "status_code", None) for exc in concurrent_errors] == [409, 409]
        assert db.rows["listening_tests"][0]["status"] == "draft"
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", overlap)

    result = sync()
    assert result["status"] == "published"
    assert db.rows["listening_tests"][0]["is_public"] is True
    assert "sync_owner" not in db.rows["listening_tests"][0]["metadata"]
    assert all(row["payload"] == parsed.exercise_rows[i]["payload"]
               for i, row in enumerate(db.rows["listening_exercises"]))


# ── student list endpoint: drill segregation ───────────────────────────────

class _ListStub:
    """Records the test_type filter applied and returns a fixed drill row so we
    can assert both the query filter and the surfaced item shape."""
    def __init__(self):
        self.eq_filter = None
        self.or_filter = None
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def order(self, *a, **k): return self
    def range(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def eq(self, col, val=None):
        if col == "test_type":
            self.eq_filter = val
        return self
    def neq(self, col, val=None):
        return self
    def gt(self, *a, **k):
        return self
    def limit(self, *a, **k):
        return self
    def or_(self, expr):
        self.or_filter = expr
        return self
    def execute(self):
        if self._t in ("listening_test_attempts", "content_versions"):
            return type("R", (), {"data": []})()
        row = {
            "id": "t-1", "test_id": "ILR-LIS-DRL-MCQ-L2-T1", "title": "MCQ drill",
            "band_target": 6.0, "themes": {}, "accent_profile": ["uk_rp"],
            "audio_assembly_mode": "full_premixed",
            "full_audio_storage_path": "drills/x/full.mp3",
            "assembled_audio_storage_path": None,
            "metadata": {"test_type": "drill", "drill_type": "mcq", "level": "L2", "task": "T1"},
        }
        return type("R", (), {"data": [row], "count": 1})()


def test_list_drill_filter_and_item_shape(monkeypatch):
    async def _auth(_a): return {"id": "u-1"}
    monkeypatch.setattr(listening_module, "_require_auth", _auth)
    stub = _ListStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    out = _run(listening_module.list_published_listening_tests(
        test_type="drill", limit=50, offset=0, authorization="x"))
    assert stub.eq_filter == "drill"
    item = out["items"][0]
    assert item["drill_type"] == "mcq" and item["level"] == "L2" and item["task"] == "T1"


def test_list_default_excludes_drill(monkeypatch):
    async def _auth(_a): return {"id": "u-1"}
    monkeypatch.setattr(listening_module, "_require_auth", _auth)
    stub = _ListStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    _run(listening_module.list_published_listening_tests(
        test_type="full", limit=50, offset=0, authorization="x"))
    # Mig 157: full library = eq trên cột thật, không còn or_ NULL-fallback.
    #
    # Assert cũ là `or_filter is None` — cấm MỌI or_. Từ khi điều kiện
    # audio-ready được đẩy xuống SQL (để phân trang không hụt dòng và để
    # /overview khớp danh sách), truy vấn có đúng MỘT or_, và nó nói về audio
    # chứ không về test_type. Siết lại đúng ý định gốc.
    assert stub.eq_filter == "full"
    assert stub.or_filter == listening_module._AUDIO_READY_OR, \
        "test_type phải lọc bằng eq trên cột, không quay về or_ trên metadata"


def test_list_rejects_bad_test_type(monkeypatch):
    async def _auth(_a): return {"id": "u-1"}
    monkeypatch.setattr(listening_module, "_require_auth", _auth)
    with pytest.raises(HTTPException) as e:
        _run(listening_module.list_published_listening_tests(
            test_type="bogus", limit=50, offset=0, authorization="x"))
    assert e.value.status_code == 422


def test_drill_commit_audio_without_timings_rejected(monkeypatch):
    """Audio WITHOUT timings would publish an audio-ready drill with no replay
    windows — must 422 (require timings whenever audio is sent)."""
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", _CommitStub())
    # Signature takes the test_type now (per-KIND duration floor), so the stub
    # must accept it — and asserts the drill path passes the right one.
    def _fake_validate(b, test_type=None):
        assert test_type == "drill", f"drill import must declare its kind, got {test_type!r}"
        return {"duration_seconds": 281, "size_bytes": len(b), "errors": [], "warnings": []}
    monkeypatch.setattr(listening_audio, "validate_section_audio", _fake_validate)
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_drill_commit(
            source_json=_upload("ILR-LIS-DRL-MCQ-L2-T1.json", _bytes("MCQ")),
            timings=None,
            solution=None,
            audio=_upload("full.mp3", b"x" * 5000),
            authorization="x"))
    assert e.value.status_code == 422
    assert "timings" in str(e.value.detail).lower()


def test_map_letter_options_include_the_unused_distractor():
    """Báo cáo săn lỗi #86: nút chọn dựng từ đáp án thì chữ gây nhiễu (C ở
    block 1, D ở block 2 — fixture ghi rõ) không bao giờ hiện, câu hỏi tự lộ
    đáp án. Rubric ghi "letter, A-F" ⇒ phải đủ sáu chữ."""
    res = imp.parse_drill(_load("MAP"), None)
    for ex in res.exercise_rows[:2]:
        assert ex["payload"]["metadata"]["letter_options"] == ["A", "B", "C", "D", "E", "F"]


def test_map_letter_options_fall_back_to_svg_labels_then_a_to_h():
    blk = {"rubric": "Label the plan below.", "map_svg": "<svg><text>A</text><text> B </text><text>C</text></svg>"}
    assert imp._map_letter_options(blk, [{"answer": "B"}]) == ["A", "B", "C"]
    assert imp._map_letter_options({"rubric": ""}, [{"answer": "J"}]) == list("ABCDEFGHJ")
