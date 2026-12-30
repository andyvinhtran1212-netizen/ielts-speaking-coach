"""tests/test_listening_fulltest_import.py — listening-fulltest-md-import Phase A.

Lesson 20: assert the parsed VALUES from the committed template pack
(frontend/public/templates/listening, an invented test) — not "parser ran".
Plus the FAIL-LOUD validation (missing answer / missing window / audio↔timings
divergence) and the admin-gated dry-run endpoint.
"""

from __future__ import annotations

import asyncio
import copy
import json
import pathlib

import pytest
from fastapi import HTTPException

from services import listening_fulltest_import as imp
from services.listening_test_grader import answer_matches
from routers import listening as listening_module

_PACK = (pathlib.Path(__file__).parent.parent.parent
         / "frontend/public/templates/listening")


def _load():
    qp = (_PACK / "ILR_LIS_001_Question_Paper.md").read_text(encoding="utf-8")
    sol = (_PACK / "ILR_LIS_001_Solution.md").read_text(encoding="utf-8")
    tim = json.loads((_PACK / "timings.json").read_text(encoding="utf-8"))
    return qp, sol, tim


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


# ── Parse: real values from the sample (Lesson 20) ────────────────────

def test_parse_clean_pack_has_40_questions_4_sections_no_errors():
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    assert r.ok, r.errors
    assert len(r.questions) == 40
    assert len(r.sections) == 4
    assert [s["question_count"] for s in r.sections] == [10, 10, 10, 10]
    assert r.metadata["test_id"] == "ILR-LIS-000"
    assert r.metadata["band_target"] == 5.5


def test_parse_answers_match_quick_answer_key():
    qp, sol, tim = _load()
    by_q = {q["q_num"]: q for q in imp.parse_fulltest(qp, sol, tim).questions}
    assert by_q[1]["answer"] == "Norwick"
    assert by_q[11]["answer"] == "B"
    assert by_q[21]["answer"] == "A"
    assert by_q[31]["answer"] == "flowers"
    assert by_q[40]["answer"] == "disease"


def test_parse_audio_windows_are_full_test_absolute():
    qp, sol, tim = _load()
    by_q = {q["q_num"]: q for q in imp.parse_fulltest(qp, sol, tim).questions}
    # S1 offset 30: Q1 is turn 5 (105.0) → 135.0–145.0
    assert by_q[1]["audio_window"] == {"start": 135.0, "end": 145.0, "section": "S1"}
    # Q7 & Q8 share a window (two answers in one turn)
    assert by_q[7]["audio_window"]["start"] == 256.0
    assert by_q[8]["audio_window"] == by_q[7]["audio_window"]
    # Q11 is S2 turn 1 (offset 330); Q31 is S4 turn 1 (offset 810)
    assert by_q[11]["audio_window"]["start"] == 391.0
    assert by_q[31]["audio_window"]["start"] == 871.0


def test_dictation_segments_generated_full_test_absolute():
    # build_section_persistence emits per-turn dictation segments in
    # content metadata. A full test plays the premixed audio → windows are
    # ABSOLUTE (turn + section_offset). S1 turn0 (50.0) + offset 30.0.
    qp, sol, tim = _load()
    rows = imp.build_section_persistence(imp.parse_fulltest(qp, sol, tim), qp)
    seg_counts = {}
    for row in rows:
        segs = row["content_row"]["metadata"].get("dictation_segments")
        assert segs, f"section {row['section_num']} has no dictation_segments"
        seg_counts[row["section_num"]] = len(segs)
        assert [s["idx"] for s in segs] == list(range(len(segs)))
        assert all(s["end"] > s["start"] and s["text"] for s in segs)
    assert seg_counts == {1: 22, 2: 13, 3: 15, 4: 12}
    s1_seg0 = rows[0]["content_row"]["metadata"]["dictation_segments"][0]
    assert s1_seg0["start"] == 80.0   # 50.0 + 30.0 (absolute in premixed)
    assert "**" not in s1_seg0["text"] and "Nora" in s1_seg0["text"]


def test_parse_map_question_keeps_img_prompt():
    qp, sol, tim = _load()
    by_q = {q["q_num"]: q for q in imp.parse_fulltest(qp, sol, tim).questions}
    assert by_q[16]["question_type"] == "mcq_letter_label"
    assert by_q[16]["img_prompt"] and "floor plan" in by_q[16]["img_prompt"].lower()


def test_parse_rich_solution_fields_captured():
    qp, sol, tim = _load()
    by_q = {q["q_num"]: q for q in imp.parse_fulltest(qp, sol, tim).questions}
    s1 = by_q[1]["solution"]
    # the translation field must NOT be mis-captured as the answer (it contains
    # "đáp án" in its label) — collision-free classification
    assert "Norwick" in (s1.get("translation_vi") or "")
    assert "/mɪl/" in (s1.get("vocab_focus") or "")   # vocab list w/ IPA
    s21 = by_q[21]["solution"]
    assert s21.get("why_correct") and s21.get("script")


def test_keyword_free_why_label_is_an_explanation_not_a_paraphrase_map():
    blocks = imp.parse_solution_blocks(
        "### Q5\n"
        "**Vì sao đúng (Tier-3, keyword-free):** Bằng chứng trong audio.\n"
        "**🔁 Paraphrase:** Cách diễn đạt khác.\n")
    assert blocks[5]["why_correct"] == "Bằng chứng trong audio."
    assert blocks[5]["paraphrase"] == "Cách diễn đạt khác."
    assert "paraphrase_map" not in blocks[5]


def test_parse_audio_link_unit():
    link = imp.parse_audio_link("audio://full_test.mp3?start=126.32&end=135.64&q=1&section=S1")
    assert link == {"file": "full_test.mp3", "start": 126.32, "end": 135.64, "q": 1, "section": "S1"}
    assert imp.parse_audio_link("audio://x?start=foo") is None


def test_band_conversion_and_topic_distribution_parsed():
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    assert len(r.metadata["band_conversion"]) == 10
    assert r.metadata["topic_distribution"]["s1"].startswith("Joining")


def test_full_band_pack_with_self_check_is_rejected():
    qp, sol, tim = _load()
    qp = qp.replace("### Questions 1-6", "### Questions 1-6\n<!-- scoring: self_check -->", 1)
    result = imp.parse_fulltest(qp, sol, tim)
    assert result.metadata["band_target"] == 5.5
    assert result.metadata["band_conversion"]
    assert not result.ok
    assert any("self-check items are not allowed on 40-question band-bearing tests" in error
               for error in result.errors)


def test_commit_rejects_self_check_band_pack_before_external_access(monkeypatch):
    import io
    from fastapi import UploadFile

    async def _ok(_a):
        return {"id": "admin", "role": "admin"}

    class NoExternalAccess:
        def __getattr__(self, name):
            pytest.fail(f"Invalid pack reached external access: {name}")

    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", NoExternalAccess())
    qp, sol, tim = _load()
    qp = qp.replace("### Questions 1-6", "### Questions 1-6\n<!-- scoring: self_check -->", 1)
    with pytest.raises(HTTPException) as exc:
        _run(listening_module.admin_import_fulltest_commit(
            question_paper=UploadFile(filename="q.md", file=io.BytesIO(qp.encode())),
            solution=UploadFile(filename="s.md", file=io.BytesIO(sol.encode())),
            timings=UploadFile(filename="t.json", file=io.BytesIO(json.dumps(tim).encode())),
            audio=UploadFile(filename="full.mp3", file=io.BytesIO(b"synthetic audio")),
            mini=False, authorization="x"))
    assert exc.value.status_code == 422
    assert any("self-check items are not allowed on 40-question band-bearing tests" in error
               for error in exc.value.detail["errors"])


# ── Fail-loud validation ──────────────────────────────────────────────

def test_validation_flags_audio_timings_divergence():
    qp, sol, tim = _load()
    bad = copy.deepcopy(tim)
    # shift Q1's section-relative start by 5s → abs window diverges from audio://
    bad["sections"][0]["questions"]["1"]["start"] += 5.0
    r = imp.parse_fulltest(qp, sol, bad)
    assert not r.ok
    assert any("Q1" in e and "lệch" in e for e in r.errors), r.errors


def test_validation_flags_missing_answer():
    qp, sol, tim = _load()
    broken = sol.replace("**1.** Norwick", "**1.** ")   # blank the QAK cell for Q1
    r = imp.parse_fulltest(qp, broken, tim)
    assert not r.ok
    assert any("Q1" in e and "đáp án" in e for e in r.errors), r.errors


def test_validation_flags_missing_audio_window():
    qp, sol, tim = _load()
    broken = sol.replace(
        "audio://full_test.mp3?start=135.00&end=145.00&q=1&section=S1", "")
    r = imp.parse_fulltest(qp, broken, tim)
    assert not r.ok
    assert any("Q1" in e and "audio" in e.lower() for e in r.errors), r.errors


# ── Dry-run endpoint (admin-gated, no DB writes) ──────────────────────

class _DupNone:
    def table(self, *a, **k): return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def neq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def execute(self): return type("R", (), {"data": []})()


def test_dry_run_endpoint_requires_admin(monkeypatch):
    async def _deny(_a): raise HTTPException(403, "forbidden")
    monkeypatch.setattr(listening_module, "require_admin", _deny)
    from fastapi import UploadFile
    import io
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_fulltest_dry_run(
            question_paper=UploadFile(filename="q.md", file=io.BytesIO(b"x")),
            solution=UploadFile(filename="s.md", file=io.BytesIO(b"x")),
            timings=UploadFile(filename="t.json", file=io.BytesIO(b"{}")),
            authorization=None))
    assert e.value.status_code == 403


def test_dry_run_endpoint_returns_preview_for_admin(monkeypatch):
    import io
    from fastapi import UploadFile
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", _DupNone())
    qp, sol, tim = _load()
    out = _run(listening_module.admin_import_fulltest_dry_run(
        question_paper=UploadFile(filename="ILR_LIS_001_Question_Paper.md", file=io.BytesIO(qp.encode())),
        solution=UploadFile(filename="ILR_LIS_001_Solution.md", file=io.BytesIO(sol.encode())),
        timings=UploadFile(filename="timings.json", file=io.BytesIO(json.dumps(tim).encode())),
        authorization="x"))
    assert out["ok"] is True
    assert out["question_count"] == 40
    assert out["metadata"]["test_id"] == "ILR-LIS-000"


# ── A2: persistence builders + grader compatibility ───────────────────

def test_answer_variants_split():
    assert imp.split_answer_variants("12 / twelve") == ("12", ["twelve"])
    assert imp.split_answer_variants("(the) keepers") == ("keepers", ["the keepers"])
    assert imp.split_answer_variants("Norwick") == ("Norwick", [])


@pytest.mark.parametrize("key, shown, right, wrong", [
    ("(the) 24(th) (of) March", "24 March",
     ["24 March", "24th March", "24th of March", "the 24th March", "the 24th of March"], ["13th of", "24", "of March"]),
    ("(a) (big) dog", "dog", ["dog", "a dog", "big dog", "a big dog"], ["a", "big"]),
    ("(car) park(s)", "park", ["park", "car park", "parks", "car parks"], ["car"]),
])
def test_each_optional_word_stands_or_falls_alone(key, shown, right, wrong):
    """Two optional words used to import as all-or-nothing, so "24th of March" was graded wrong."""
    for canonical, alternatives in (
        imp.split_answer_variants(key), imp.parse_keep_change_answer(f"CHANGE: {key}", 1)[1:],
    ):
        assert canonical == shown
        assert not [form for form in alternatives if "(" in form or form != " ".join(form.split())]
        assert len(alternatives) == len(set(alternatives))
        assert [u for u in right if not answer_matches(u, canonical, alternatives)] == []
        assert [u for u in wrong if answer_matches(u, canonical, alternatives)] == []


def test_all_parenthesized_answer_keeps_full_phrase_only():
    canonical, alternatives = imp.split_answer_variants("(police) (station)")
    assert (canonical, alternatives) == ("police station", [])
    assert answer_matches("police station", canonical, alternatives)
    assert not answer_matches("police", canonical, alternatives)
    assert not answer_matches("station", canonical, alternatives)


def test_slash_combined_with_multiple_optional_groups():
    canonical, alternatives = imp.split_answer_variants("(the) (big) house / (a) home")
    assert canonical == "house"
    expected_right = ["house", "the house", "big house", "the big house", "home", "a home"]
    expected_wrong = ["the", "big", "a", "the big", "a house"]
    assert set([canonical, *alternatives]) == set(expected_right)
    assert len(alternatives) == len(set(alternatives))
    assert [u for u in expected_right if not answer_matches(u, canonical, alternatives)] == []
    assert [u for u in expected_wrong if answer_matches(u, canonical, alternatives)] == []


def test_build_section_persistence_shapes():
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    secs = imp.build_section_persistence(r, qp)
    assert len(secs) == 4
    s1 = secs[0]
    assert s1["content_row"]["source_type"] == "test_section"
    assert s1["content_row"]["ielts_section"] == 1
    # block-shaped: S1 has 3 blocks (form 1-6, table 7-8, short 9-10)
    assert len(s1["exercise_rows"]) == 3
    ex0 = s1["exercise_rows"][0]
    assert ex0["q_range"] == (1, 6)
    # grader-compatible answers + review enrichment in the SAME payload
    assert [a["answer"] for a in ex0["payload"]["answers"]][0] == "Norwick"
    assert set(ex0["payload"]["audio_windows"].keys()) == {"1", "2", "3", "4", "5", "6"}
    assert "1" in ex0["payload"]["solutions"]


def _synthetic_import_policy(kind, accepted_answers, settings, q_num):
    """Synthetic metadata exercises transport; it certifies no real source."""
    return {
        "version": 1, "policy_id": f"synthetic-import/Q{q_num}/v1", "kind": kind,
        "accepted_answers": accepted_answers, "settings": settings,
        "provenance": {
            "source_item_id": f"synthetic-import/Q{q_num}", "source_sha256": "a" * 64,
            "item_revision": "synthetic-v1", "reviewer": "synthetic-test-reviewer",
            "review_status": "ACCEPTED",
        },
    }


def test_persistence_keeps_authored_q5_q30_q34_policies_and_number_sign_semantics():
    from services import listening_test_grader as grader
    from services.mock_response_policy import authored_response_policies

    qp, sol, tim = _load()
    parsed = imp.parse_fulltest(qp, sol, tim)
    policies = {
        5: _synthetic_import_policy("literal", ["travel", "transport"], {}, 5),
        30: _synthetic_import_policy("number", ["11,000", "11000", "eleven thousand"], {"locale": "en"}, 30),
        34: _synthetic_import_policy("literal", ["two-dimensional material", "2D material"], {}, 34),
    }
    for question in parsed.questions:
        if question["q_num"] in policies:
            policy = policies[question["q_num"]]
            question.update({"answer": policy["accepted_answers"][0], "response_policy": policy})
    exercises = [row for section in imp.build_section_persistence(parsed, qp)
                 for row in section["exercise_rows"]]
    persisted = authored_response_policies("listening", exercises)
    assert persisted == policies
    for row in exercises:
        for answer in row["payload"]["answers"]:
            if answer["q_num"] in policies:
                assert answer["response_policy"] == policies[answer["q_num"]]
                assert answer["response_policy"] is not policies[answer["q_num"]]
        assert all("response_policy" not in question for question in row["payload"]["questions"])
    key = grader.collect_answer_key(exercises, pinned_policies=persisted)
    for response, correct in [("11000", True), ("11,000", True), ("eleven thousand", True), ("-11000", False)]:
        graded = grader.grade_attempt([{"q_num": 30, "user_answer": response}], key)
        assert next(question for question in graded["per_question"] if question["q_num"] == 30)["correct"] is correct


@pytest.mark.parametrize("failure", ["malformed", "key_mismatch", "dropped_identity"])
def test_persistence_rejects_invalid_or_incoherent_authored_policy(failure):
    from services.mock_response_policy import ResponsePolicyError

    qp, sol, tim = _load()
    parsed = imp.parse_fulltest(qp, sol, tim)
    question = next(question for question in parsed.questions if question["q_num"] == 30)
    question.update({"answer": "11,000", "response_policy":
                     _synthetic_import_policy("number", ["11,000"], {"locale": "en"}, 30)})
    if failure == "malformed":
        question["response_policy"]["version"] = 999
    elif failure == "key_mismatch":
        question["answer"] = "-11000"
    else:
        question["q_num"] = 99
    with pytest.raises(ResponsePolicyError):
        imp.build_section_persistence(parsed, qp)


def test_v12_full_transcript_parsed_per_section():
    """v1.2: the `# Transcript (bản đọc)` block ingests as the per-section
    display transcript — real values from the pack, not 'block exists'."""
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    assert r.metadata["format_version"] == "listening-fulltest-v1.2"
    assert r.metadata["transcript_source"] == "fulltext"
    disp = r.display_transcript
    assert sorted(disp) == [1, 2, 3, 4]
    assert all(len(disp[s]) > 0 for s in disp)            # every section non-empty
    # real content from the pack
    assert any("Owen Tarrant" in p for p in disp[1])
    assert any(p.startswith("**Nora (Club secretary):**") for p in disp[1])


def test_v12_transcript_anchors_cover_all_40_and_point_to_the_right_paragraph():
    """Lesson 20: each anchor must land on the CORRECT display paragraph,
    verified by value — not merely present."""
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    anchors = r.transcript_anchors
    assert len(anchors) == 40 and not [q["q_num"] for q in r.questions
                                       if q["q_num"] not in anchors]
    disp = r.display_transcript
    # Q1 → the Owen turn that spells Norwick
    p1 = disp[1][anchors[1]]
    assert "Norwick" in p1 and "N-O-R-W-I-C-K" in p1
    # Q7 & Q8 share ONE turn → same paragraph index (structural dedup)
    assert anchors[7] == anchors[8]
    p78 = disp[1][anchors[7]].lower()
    assert "brakes" in p78 and "lights" in p78


def test_v12_anchor_stored_in_payload_and_transcript_is_full_copy():
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    secs = imp.build_section_persistence(r, qp)
    s1 = secs[0]
    # the section transcript is the full bản đọc (multi-paragraph), not joined extracts
    assert s1["content_row"]["transcript"].count("**") >= 10      # many speaker labels
    assert s1["content_row"]["metadata"]["transcript_source"] == "fulltext"
    assert s1["content_row"]["metadata"]["source_format"] == "listening-fulltest-v1.2"
    # per-question anchor rides the payload (Pattern #15, no migration)
    ex0 = s1["exercise_rows"][0]
    assert "1" in ex0["payload"]["transcript_anchors"]
    assert isinstance(ex0["payload"]["transcript_anchors"]["1"], int)


def test_v11_backward_compat_falls_back_when_no_transcript_block():
    """A pack WITHOUT the v1.2 transcript block must not hard-fail: fallback to
    joined-extracts + a dry-run warning (legacy v1.1 packs keep importing)."""
    qp, sol, tim = _load()
    # strip both transcript blocks (simulate a v1.1 pack)
    cut = sol.split("\n# Transcript (bản đọc")[0]
    r = imp.parse_fulltest(qp, cut, tim)
    assert not r.errors                                   # still parses
    assert r.display_transcript == {}
    assert r.metadata["transcript_source"] == "joined-extracts"
    assert any("fallback joined-extracts" in w for w in r.warnings)
    secs = imp.build_section_persistence(r, qp)
    assert secs[0]["content_row"]["transcript"]          # synthesised, non-empty


def test_built_exercises_are_gradeable_by_existing_grader():
    """The enriched block payloads must still grade via the existing
    listening_test_grader (collect_answer_key reads payload.answers)."""
    from services import listening_test_grader as grader
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    exercise_rows = [ex for sec in imp.build_section_persistence(r, qp)
                     for ex in sec["exercise_rows"]]
    key = grader.collect_answer_key(exercise_rows)
    assert len(key) == 40
    # a perfect attempt scores 40; Q10 accepts the "twelve" alternative
    user = [{"q_num": k["q_num"], "user_answer": k["answer"]} for k in key]
    user_q10 = next(u for u in user if u["q_num"] == 10)
    user_q10["user_answer"] = "twelve"   # alternative of "12"
    result = grader.grade_attempt(user, key)
    assert result["score"] == 40, [pq for pq in result["per_question"] if not pq["correct"]]


def test_cue_points_from_offsets():
    cp = imp.build_cue_points({"S1": 31.22, "S2": 452.6, "S3": 845.66, "S4": 1261.55})
    assert cp == [
        {"type": "section", "section_num": 1, "timestamp_seconds": 31.22},
        {"type": "section", "section_num": 2, "timestamp_seconds": 452.6},
        {"type": "section", "section_num": 3, "timestamp_seconds": 845.66},
        {"type": "section", "section_num": 4, "timestamp_seconds": 1261.55},
    ]


# ── A2: commit endpoint (mocked supabase + audio) ─────────────────────

class _CommitStub:
    def __init__(self):
        self.inserts: list[tuple] = []
        self.deletes: list[str] = []
    def table(self, name): self._t = name; return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): self._eq = a; return self
    def neq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def insert(self, payload): self.inserts.append((self._t, payload)); return self
    def delete(self): self._del = True; return self
    def execute(self):
        if getattr(self, "_del", False):
            self._del = False
            return type("R", (), {"data": []})()
        return type("R", (), {"data": []})()   # dup-check → none


@pytest.mark.parametrize("mini", [False, True], ids=["full", "mini"])
def test_commit_endpoint_persists_hidden_draft(monkeypatch, mini):
    import io
    from fastapi import UploadFile
    from services import listening_audio

    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    stub = _CommitStub()
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda path, b: None)
    monkeypatch.setattr(listening_audio, "validate_full_audio",
                        lambda b: {"duration_seconds": 1657, "size_bytes": len(b), "errors": [], "warnings": []})
    monkeypatch.setattr(listening_audio, "validate_section_audio",
                        lambda b, **kw: {"duration_seconds": 1657, "size_bytes": len(b), "errors": [], "warnings": []})

    qp, sol, tim = _load()
    out = _run(listening_module.admin_import_fulltest_commit(
        question_paper=UploadFile(filename="qp.md", file=io.BytesIO(qp.encode())),
        solution=UploadFile(filename="sol.md", file=io.BytesIO(sol.encode())),
        timings=UploadFile(filename="t.json", file=io.BytesIO(json.dumps(tim).encode())),
        audio=UploadFile(filename="full_test.mp3", file=io.BytesIO(b"x" * 5000)),
        mini=mini,   # direct call: Query(default) is a truthy sentinel — pass the real bool
        authorization="x"))

    assert out["test_id"] == "ILR-LIS-000"
    assert out["sections_created"] == 4
    # one row per Question-Paper block: S1=3, S2=2, S3=2, S4=3 = 10 (carrying 40 answers)
    assert out["exercises_created"] == 10

    tests_rows = [p for (t, p) in stub.inserts if t == "listening_tests"]
    assert len(tests_rows) == 1
    tr = tests_rows[0]
    assert tr["audio_assembly_mode"] == "full_premixed"
    assert tr["full_audio_storage_path"].endswith("/full.mp3")
    assert tr["full_audio_duration_seconds"] == 1657
    assert len(tr["cue_points"]) == 4
    assert tr["status"] == "draft"
    # Explicitly override the database's public=true default on every import.
    assert tr["is_public"] is False
    # Mig 157 — test_type stamp là cột thật (không còn trong metadata)
    assert tr["test_type"] == ("mini" if mini else "full")
    assert "test_type" not in (tr["metadata"] or {})
    content_rows = [p for (t, p) in stub.inserts if t == "listening_content"]
    assert len(content_rows) == 4
    assert all(row["status"] == "draft" for row in content_rows)
    exercise_rows = [p for (t, p) in stub.inserts if t == "listening_exercises"]
    assert len(exercise_rows) == 10
    assert all(row["status"] == "draft" for row in exercise_rows)
    assert out["status"] == "draft"


class _RollbackStub:
    """Raises on the configured table's INSERT; records deletes + storage
    removes so the test can assert a FULL rollback (no orphan)."""
    def __init__(self, fail_on):
        self.fail_on = fail_on
        self.inserts: list = []
        self.deletes: list = []
        self.removed: list = []
        self.storage = self
    def table(self, n): self._t = n; return self
    def from_(self, b): return self
    def select(self, *a, **k): return self
    def eq(self, *a, **k): self._eq = a; return self
    def neq(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def insert(self, payload):
        if self._t == self.fail_on:
            raise RuntimeError(f"boom inserting {self._t}")
        self.inserts.append((self._t, payload)); return self
    def delete(self): self._del = True; return self
    def remove(self, paths): self.removed.extend(paths); return self
    def execute(self):
        if getattr(self, "_del", False):
            self._del = False
            self.deletes.append((self._t, getattr(self, "_eq", None)))
            return type("R", (), {"data": []})()
        return type("R", (), {"data": []})()


def test_commit_rolls_back_fully_on_insert_failure(monkeypatch):
    """An insert failure mid-persist must leave NO orphan: test row, content,
    exercises, and the uploaded mp3 are all removed (the prod-500 fix)."""
    import io
    from fastapi import UploadFile
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    stub = _RollbackStub(fail_on="listening_exercises")     # fail on first exercise insert
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda p, b: None)
    monkeypatch.setattr(listening_audio, "validate_full_audio",
                        lambda b: {"duration_seconds": 1657, "size_bytes": len(b), "errors": [], "warnings": []})
    qp, sol, tim = _load()
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_fulltest_commit(
            question_paper=UploadFile(filename="qp.md", file=io.BytesIO(qp.encode())),
            solution=UploadFile(filename="sol.md", file=io.BytesIO(sol.encode())),
            timings=UploadFile(filename="t.json", file=io.BytesIO(json.dumps(tim).encode())),
            audio=UploadFile(filename="a.mp3", file=io.BytesIO(b"x" * 5000)),
            mini=False,   # direct call: Query(default) is a truthy sentinel — pass the real bool
            authorization="x"))
    assert e.value.status_code == 500
    deleted_tables = {d[0] for d in stub.deletes}
    assert "listening_tests" in deleted_tables          # orphan test row removed
    assert "listening_content" in deleted_tables        # content removed
    assert "listening_exercises" in deleted_tables      # exercises removed
    assert stub.removed and stub.removed[0].endswith("/full.mp3")   # mp3 removed


@pytest.mark.parametrize("table, status", [("listening_tests", 422), ("listening_content", 500)])
def test_commit_says_so_when_another_import_took_the_test_id(monkeypatch, table, status):
    """Two imports of one pack at once: the second insert of the test row loses on
    the unique test_id. A clash further on is still our own failure."""
    import io
    from fastapi import UploadFile
    from postgrest.exceptions import APIError
    from services import listening_audio
    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)

    class Clash(_RollbackStub):
        def insert(self, payload):
            if self._t == table:
                raise APIError({"code": "23505", "message": "duplicate key value"})
            return super().insert(payload)
    stub = Clash(fail_on=None)
    monkeypatch.setattr(listening_module, "supabase_admin", stub)
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda p, b: None)
    monkeypatch.setattr(listening_audio, "validate_full_audio",
                        lambda b: {"duration_seconds": 1657, "size_bytes": len(b), "errors": [], "warnings": []})
    qp, sol, tim = _load()
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_fulltest_commit(
            question_paper=UploadFile(filename="qp.md", file=io.BytesIO(qp.encode())),
            solution=UploadFile(filename="sol.md", file=io.BytesIO(sol.encode())),
            timings=UploadFile(filename="t.json", file=io.BytesIO(json.dumps(tim).encode())),
            audio=UploadFile(filename="a.mp3", file=io.BytesIO(b"x" * 5000)),
            mini=False, authorization="x"))
    assert e.value.status_code == status
    assert ("lượt khác" in e.value.detail) is (status == 422)
    assert "listening_tests" in {d[0] for d in stub.deletes}


def test_commit_endpoint_requires_admin(monkeypatch):
    import io
    from fastapi import UploadFile
    async def _deny(_a): raise HTTPException(403, "forbidden")
    monkeypatch.setattr(listening_module, "require_admin", _deny)
    with pytest.raises(HTTPException) as e:
        _run(listening_module.admin_import_fulltest_commit(
            question_paper=UploadFile(filename="q.md", file=io.BytesIO(b"x")),
            solution=UploadFile(filename="s.md", file=io.BytesIO(b"x")),
            timings=UploadFile(filename="t.json", file=io.BytesIO(b"{}")),
            audio=UploadFile(filename="a.mp3", file=io.BytesIO(b"x")),
            authorization=None))
    assert e.value.status_code == 403


# ── W-0 no-silent-drop (fix L02) ──────────────────────────────────────

def test_orphan_heading_is_a_hard_error_not_a_silent_drop():
    """A `### Question(s) …` heading the parser can't read drops every item
    under it. The importer must FAIL LOUD (red banner / blocked commit), never
    swallow the questions."""
    import re
    qp, sol, tim = _load()
    # Corrupt the first range heading "### Questions 1-6" → "### Questions 1 to 6"
    # (lenient heading match, but the strict block parser rejects "to").
    broken_qp = re.sub(r"^(###\s+Questions?\s+\d+)\s*-\s*(\d+)\s*$",
                       r"\1 to \2", qp, count=1, flags=re.MULTILINE)
    assert broken_qp != qp, "fixture did not corrupt a heading"
    r = imp.parse_fulltest(broken_qp, sol, tim)
    assert not r.ok
    assert any("không tạo được câu hỏi" in e for e in r.errors), r.errors


def test_tail_truncation_surfaces_via_answer_key_cross_check():
    """The contiguity check only catches HOLES (1..max). A TAIL-drop (Q5/Q6 lost)
    leaves 1..max contiguous and passes silently — the Answer-Key cross-check is
    what makes it loud. Orphan answered q_num with no parsed question → error."""
    res = imp.FullTestParseResult()
    qak = {1: "a", 2: "b", 3: "c"}      # answer key declares 3 answers
    seen_q = {1, 2}                       # but only 2 questions parsed (tail-drop of 3)
    imp._validate(res, qak, {}, {"questions": {}}, seen_q)
    assert any("Answer Key" in e and "3" in e for e in res.errors), res.errors


def test_clean_pack_has_no_orphan_drop_errors():
    """Regression — the template pack (all `### Questions N-M` ranges) must stay
    error-free under the new W-0 checks (optional-group widening is backward-compat)."""
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    assert r.ok, r.errors
    assert not any("không tạo được câu hỏi" in e or "Answer Key" in e for e in r.errors)


# ── mini audio floor: commit uses section-floor (60s) for mini, full (300s)
#    for full test. Real validators + real route branch; only the duration
#    probe is mocked (243s = a mini-length clip > 60s but < 300s). ────────────

def _commit_with_mini(monkeypatch, mini, duration_s=243):
    """Drive the REAL commit route at the audio gate. supabase + upload stubbed
    so a passing-audio mini proceeds to a normal return; the mp3 probe is mocked
    to `duration_s` so the REAL validators apply their real floors."""
    import io
    from fastapi import UploadFile
    from services import listening_audio

    async def _ok(_a): return {"id": "admin", "role": "admin"}
    monkeypatch.setattr(listening_module, "require_admin", _ok)
    monkeypatch.setattr(listening_module, "supabase_admin", _CommitStub())
    monkeypatch.setattr(listening_module, "_upload_audio_to_bucket", lambda path, b: None)
    # Mock ONLY the duration probe — both real validators run their real floors.
    monkeypatch.setattr(listening_audio, "probe_mp3_duration_seconds", lambda b: duration_s)

    qp, sol, tim = _load()
    audio = b"\xff\xfb" + b"x" * 60000   # 60KB, MP3 magic → clears both byte floors
    return _run(listening_module.admin_import_fulltest_commit(
        question_paper=UploadFile(filename="qp.md", file=io.BytesIO(qp.encode())),
        solution=UploadFile(filename="sol.md", file=io.BytesIO(sol.encode())),
        timings=UploadFile(filename="t.json", file=io.BytesIO(json.dumps(tim).encode())),
        audio=UploadFile(filename="mini.mp3", file=io.BytesIO(audio)),
        mini=mini,
        authorization="x"))


def test_mini_commit_passes_section_floor_for_short_audio(monkeypatch):
    """mini=True + 243s audio (> 60s section floor, < 300s full floor) → the
    audio gate PASSES (commit proceeds, no 422). This is the bug fix."""
    out = _commit_with_mini(monkeypatch, mini=True, duration_s=243)
    assert out["test_id"] == "ILR-LIS-000"
    assert out["audio"]["duration_seconds"] == 243
    # metadata.test_type label carried through
    # (sections_created reflects the real pack; the point is: NO 422 on audio)
    assert out["sections_created"] >= 1


def test_full_commit_still_rejects_short_audio(monkeypatch):
    """mini=False + same 243s audio → STILL 422 on the full-test 300s floor
    (the full-test floor is untouched)."""
    with pytest.raises(HTTPException) as e:
        _commit_with_mini(monkeypatch, mini=False, duration_s=243)
    assert e.value.status_code == 422
    assert "300" in str(e.value.detail)   # full-test 300s floor message


def test_full_commit_accepts_long_audio(monkeypatch):
    """mini=False + 1657s audio → passes the full floor (no regression)."""
    out = _commit_with_mini(monkeypatch, mini=False, duration_s=1657)
    assert out["test_id"] == "ILR-LIS-000"
    assert out["audio"]["duration_seconds"] == 1657


# ── LISTENING-ANSWER-IN-OPTIONS-1 (D-243) ─────────────────────────────────

def test_answer_outside_options_priority_and_splitting():
    # Priority is strictly match_options -> letter_options -> options (first non-empty wins, never unioned).
    meta_both = {
        "match_options": [{"letter": "A", "text": "a"}, {"letter": "B", "text": "b"}],
        "letter_options": list("ABCDEFGH"),
    }
    q_opts = [{"letter": "A", "text": "a"}, {"letter": "B", "text": "b"}, {"letter": "C", "text": "c"}]
    assert imp.option_letters_for_question(options=q_opts, metadata=meta_both) == ["A", "B"]
    assert imp.answer_outside_options("C", [], options=q_opts, metadata=meta_both) == ["C"]

    meta_letter_only = {"match_options": [], "letter_options": ["A", "B", "C", "D"]}
    assert imp.option_letters_for_question(options=q_opts, metadata=meta_letter_only) == ["A", "B", "C", "D"]
    assert imp.answer_outside_options("d", ["a / b"], options=q_opts, metadata=meta_letter_only) == []
    assert imp.answer_outside_options("E", ["B, F"], options=q_opts, metadata=meta_letter_only) == ["E", "B, F"]

    # No option set (gap-fill / het-block short-answer) -> skipped.
    assert imp.answer_outside_options("local families", ["12"], options=None, metadata={}) == []


def test_answer_outside_options_reads_cambridge_label_keyed_options():
    # import_cambridge_canonical_qa.py writes {"label": "A", "text": ...}, not `letter`.
    label_opts = [{"label": ch, "text": f"Opt {ch}"} for ch in "ABC"]
    assert imp.option_letters_for_question(options=label_opts, metadata={}) == ["A", "B", "C"]
    assert imp.answer_outside_options("B", ["c"], options=label_opts, metadata={}) == []
    assert imp.answer_outside_options("D", ["A", "E"], options=label_opts, metadata={}) == ["D", "E"]

    # Shared bank in metadata.match_options, label-keyed, still wins over question.options.
    bank = {"match_options": [{"label": ch, "text": f"Opt {ch}"} for ch in "ABCDE"]}
    assert imp.option_letters_for_question(options=label_opts, metadata=bank) == list("ABCDE")
    assert imp.answer_outside_options("E", [], options=label_opts, metadata=bank) == []
    assert imp.answer_outside_options("B, G", [], options=None, metadata=bank) == ["B, G"]

    # `letter` wins when both keys are present; blank / non-string keys never yield a letter.
    mixed = [{"letter": "A", "label": "X"}, {"letter": "", "label": "B"}, {"label": None}, {"label": 3}, {}]
    assert imp.option_letters_for_question(options=mixed, metadata={}) == ["A", "B"]


def test_answer_outside_options_accepts_parenthesized_multi_select_like_the_grader():
    bank = {"match_options": [{"letter": ch, "text": f"Opt {ch}"} for ch in "ABCDE"]}
    assert imp.answer_outside_options("(B, E)", ["( b , e )"], options=None, metadata=bank) == []
    # Still validated after stripping: a letter outside the bank is reported in its stored form.
    assert imp.answer_outside_options("(B, G)", [], options=None, metadata=bank) == ["(B, G)"]
    # Only ONE balanced surrounding pair is stripped; anything else stays invalid.
    for malformed in ("(B, E", "B, E)", "((B, E))", "(B), (E)", "()"):
        assert imp.answer_outside_options(malformed, [], options=None, metadata=bank) == [malformed]


def test_clean_template_pack_emits_zero_option_errors_or_qak_solution_warnings():
    qp, sol, tim = _load()
    r = imp.parse_fulltest(qp, sol, tim)
    assert r.ok, r.errors
    assert r.warnings == []


@pytest.mark.parametrize("bad_answer", ["F", "Z", "CD", "local families"])
def test_mcq_q11_answer_outside_options_is_hard_error(bad_answer):
    qp, sol, tim = _load()
    broken_sol = sol.replace("**11.** B", f"**11.** {bad_answer}", 1)
    r = imp.parse_fulltest(qp, broken_sol, tim)
    assert not r.ok
    assert any("Q11" in err and "A/B/C" in err for err in r.errors), r.errors


def test_plan_label_q16_letter_outside_a_to_h_is_hard_error():
    qp, sol, tim = _load()
    broken_sol = sol.replace("**16.** D", "**16.** I", 1)
    r = imp.parse_fulltest(qp, broken_sol, tim)
    assert not r.ok
    assert any("Q16" in err and '"I"' in err and "A/B/C/D/E/F/G/H" in err for err in r.errors), r.errors


def test_qak_vs_solution_mismatch_warns_only_for_letter_questions():
    qp, sol, tim = _load()
    # Replace ### Q11's **Answer / Đáp án:** **B** with **A** (QAK remains B) AND ### Q1's
    # **Answer / Đáp án:** **Norwick** with **Norwick city** (gap-fill must NOT warn on QAK-vs-Solution).
    import re
    mutated, n_q11 = re.subn(
        r"(### Q11\b[\s\S]*?\*\*Answer[^*]*:\*\*[ \t]*)\*\*B\*\*",
        r"\1**A**",
        sol,
        count=1,
    )
    mutated, n_q1 = re.subn(
        r"(### Q1\b[\s\S]*?\*\*Answer[^*]*:\*\*[ \t]*)\*\*Norwick\*\*",
        r"\1**Norwick city**",
        mutated,
        count=1,
    )
    assert n_q11 == 1 and n_q1 == 1
    r = imp.parse_fulltest(qp, mutated, tim)
    assert r.ok, r.errors
    q11_warnings = [w for w in r.warnings if "Q11" in w and "Quick Answer Key" in w and "Solution" in w]
    assert len(q11_warnings) == 1, r.warnings
    assert not any("Q1:" in w and "Quick Answer Key" in w for w in r.warnings), r.warnings


def _mini_multi_and_matching_pack(*, q1_ans="B", q2_ans="D", q3_ans="C", q4_ans="A", q5_ans="E"):
    qp = (
        "# Test ID: ILR-LIS-MINI-OPT\n"
        "# Title: Synthetic Multi + Matching\n\n"
        "## SECTION 1\n\n"
        "### Questions 1-5\n"
        "**List of steps:**\n"
        "   - **A** buy the paper\n"
        "   - **B** measure the frame\n"
        "   - **C** ask for permission\n"
        "   - **D** test the string\n"
        "   - **E** take a photograph\n\n"
        "> **Questions 1 and 2**\n"
        "> Choose **TWO** letters, A-E.\n"
        "> Which **TWO** steps do the students take **before** they go outside?\n\n"
        "**1.** ___________\n"
        "**2.** ___________\n\n"
        "> **Questions 3, 4 and 5**\n"
        "> Choose the correct step (A-E) for each stage. Write the correct letter, A-E.\n\n"
        "**3.** Stage one ___________\n"
        "**4.** Stage two ___________\n"
        "**5.** Stage three ___________\n"
    )
    qak_rows = "\n".join(
        f"| **{idx}.** {ans} |"
        for idx, ans in [(1, q1_ans), (2, q2_ans), (3, q3_ans), (4, q4_ans), (5, q5_ans)]
    )
    sol_blocks = "\n\n".join(
        f"### Q{idx}\n"
        f"**Answer:** {ans}\n"
        f"**🔊 Re-listen:** [Nghe](audio://full_test.mp3?start={idx * 10}.0&end={idx * 10 + 5}.0&q={idx}&section=S1)\n"
        f"**Vì sao đúng:** Giải thích câu {idx}.\n"
        f"**📜 Script:** Speaker says (Q{idx})."
        for idx, ans in [(1, q1_ans), (2, q2_ans), (3, q3_ans), (4, q4_ans), (5, q5_ans)]
    )
    transcript = "\n\n".join(f"**Speaker:** Paragraph for (Q{idx})." for idx in range(1, 6))
    sol = f"## Quick Answer Key\n\n| Section 1 |\n|---|\n{qak_rows}\n\n{sol_blocks}\n\n# Transcript (bản đọc)\n\n## SECTION 1\n\n{transcript}\n"
    tim = {
        "full_test": {"section_offsets": {"S1": 0.0}},
        "sections": [{
            "id": "S1",
            "questions": {str(idx): {"start": float(idx * 10), "end": float(idx * 10 + 5)} for idx in range(1, 6)},
            "turns": [{"start": float(idx * 10), "end": float(idx * 10 + 5)} for idx in range(1, 6)],
        }],
    }
    return qp, sol, tim


def test_matching_and_mcq_multi_fulltest_fixture_validates_shared_bank():
    # Clean pack with mcq_multi (B, D) and matching (C, A, E) against bank A-E passes.
    qp, sol, tim = _mini_multi_and_matching_pack(q1_ans="B, D", q2_ans="B, D", q3_ans="C", q4_ans="A", q5_ans="E")
    clean = imp.parse_fulltest(qp, sol, tim)
    assert clean.ok, clean.errors

    # Matching answer G outside bank A-E fails on Q3.
    qp, sol_bad_match, tim = _mini_multi_and_matching_pack(q3_ans="G")
    bad_match = imp.parse_fulltest(qp, sol_bad_match, tim)
    assert not bad_match.ok
    assert any("Q3" in e and '"G"' in e and "A/B/C/D/E" in e for e in bad_match.errors), bad_match.errors

    # mcq_multi answer "B, F" outside bank A-E fails on Q1.
    qp, sol_bad_multi, tim = _mini_multi_and_matching_pack(q1_ans="B, F")
    bad_multi = imp.parse_fulltest(qp, sol_bad_multi, tim)
    assert not bad_multi.ok
    assert any("Q1" in e and '"B, F"' in e and "A/B/C/D/E" in e for e in bad_multi.errors), bad_multi.errors
