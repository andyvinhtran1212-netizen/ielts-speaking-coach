"""Tests for test-linked dictation (chép chính tả launched from a
listening test).

Covers:
  * services.listening_grader.split_sentences  — deterministic splitter
  * GET  /api/listening/tests/{id}             — new test_type field
  * GET  /api/listening/tests/{id}/dictation   — audio + section sentences
  * POST /api/listening/tests/dictation/grade  — stateless per-sentence grade
"""

from __future__ import annotations

import asyncio
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

from routers import listening as listening_router
from routers.listening import dictation as dictation_routes
from services.listening_grader import (
    build_turn_segments, grade_dictation, proper_noun_hints,
    split_sentences, split_turns,
)


# ── Unit: split_sentences ──────────────────────────────────────────────────


def test_split_sentences_multi():
    assert split_sentences("Hello there. How are you? I am fine.") == [
        "Hello there.", "How are you?", "I am fine.",
    ]


def test_split_sentences_keeps_abbreviations_together():
    # "Dr." and "St." must not end a sentence.
    assert split_sentences("Dr. Smith went to St. Mary. He was late.") == [
        "Dr. Smith went to St. Mary.", "He was late.",
    ]


def test_split_sentences_collapses_newlines():
    assert split_sentences("Line one is here.\nLine two follows.") == [
        "Line one is here.", "Line two follows.",
    ]


def test_split_sentences_empty_returns_empty_list():
    assert split_sentences("") == []
    assert split_sentences("   \n  ") == []


def test_split_sentences_no_terminator_is_one_sentence():
    assert split_sentences("just a fragment with no full stop") == [
        "just a fragment with no full stop",
    ]


def test_build_turn_segments_pairs_text_with_timing_and_offset():
    transcript = "**A:** Good morning.\n\n**B:** Hello there."
    turns = [{"start": 10.0, "end": 12.5}, {"start": 12.6, "end": 15.0}]
    segs = build_turn_segments(transcript, turns, offset=100.0)
    assert segs == [
        {"idx": 0, "start": 110.0, "end": 112.5, "text": "Good morning."},
        {"idx": 1, "start": 112.6, "end": 115.0, "text": "Hello there."},
    ]


def test_build_turn_segments_returns_empty_on_misalignment():
    # More turns than transcript paragraphs → no guessed timing, free scrub.
    transcript = "**A:** Only one turn."
    turns = [{"start": 0, "end": 1}, {"start": 1, "end": 2}]
    assert build_turn_segments(transcript, turns) == []
    assert build_turn_segments("", turns) == []
    assert build_turn_segments(transcript, None) == []


def test_build_turn_segments_rejects_invalid_windows():
    # A malformed window (end <= start, or negative start) must fall the whole
    # section back to free scrub, never persist an unplayable clip.
    t2 = "**A:** One.\n\n**B:** Two."
    assert build_turn_segments(t2, [{"start": 5, "end": 8}, {"start": 9, "end": 9}]) == []   # end == start
    assert build_turn_segments(t2, [{"start": 5, "end": 3}, {"start": 9, "end": 12}]) == []  # end < start
    assert build_turn_segments("**A:** One.", [{"start": -1, "end": 4}]) == []               # negative start
    # A negative start produced by the offset is also rejected.
    assert build_turn_segments("**A:** One.", [{"start": 2, "end": 4}], offset=-3) == []


def test_split_turns_ignores_markdown_horizontal_rule():
    # A "---" separator between/after turns is NOT speech — it must not count
    # as a turn (otherwise the transcript turns misalign with timings.turns
    # and no dictation segments generate).
    transcript = "**A:** Good morning.\n\n**B:** Hello there.\n\n---"
    assert split_turns(transcript) == ["Good morning.", "Hello there."]
    assert split_sentences(transcript) == ["Good morning.", "Hello there."]
    # Other rule styles too.
    assert split_turns("**A:** Hi.\n\n***\n\n**B:** Bye.") == ["Hi.", "Bye."]


def test_split_turns_one_unit_per_turn_not_sentence_split():
    # split_turns keeps a whole turn as ONE unit (audio-aligned granularity)
    # — unlike split_sentences which breaks a turn into sentences.
    transcript = (
        "**Helen (Course coordinator):** Good afternoon. How may I help you?\n\n"
        "**Daniel (Customer):** I'd like to enrol."
    )
    assert split_turns(transcript) == [
        "Good afternoon. How may I help you?",   # one turn = one unit
        "I'd like to enrol.",
    ]
    # And it aligns 1:1 with the turn count (for pairing with timings.turns).
    assert len(split_turns(transcript)) == 2


def test_split_sentences_strips_speaker_labels_and_respects_turns():
    # The stored transcript is blank-line-separated speaker turns prefixed
    # with "**Name (role):**". The label must NOT leak into the dictation
    # reference, and each turn must sentence-split independently.
    transcript = (
        "**Helen (Course coordinator):** Good afternoon. How may I help you?\n\n"
        "**Daniel (Customer):** I'd like to enrol please."
    )
    out = split_sentences(transcript)
    assert out == [
        "Good afternoon.",
        "How may I help you?",
        "I'd like to enrol please.",
    ]
    # No "**", no "(role)" label fragments anywhere.
    assert all("**" not in s and "coordinator" not in s.lower() for s in out)


def test_split_sentences_strips_production_cues_and_answer_markers():
    # Defensive: display copy already drops cues, but the fullscript/v1.1
    # fallback may carry "[pause]" cues + "(Q2)" markers — never dictate them.
    out = split_sentences("**M:** The address is [pause] Brighton (Q2). That's it.")
    assert len(out) == 2
    joined = " ".join(out)
    assert "[" not in joined and "(Q" not in joined and "**" not in joined
    assert "Brighton" in joined and "That's it." in out[-1]


def test_split_sentences_strips_spaced_answer_markers():
    # The converter supports the spaced marker form "( Q 33 )"; the splitter
    # must strip it too, not just compact "(Q33)".
    out = split_sentences("**M:** The answer is crime ( Q 33 ). Next point.")
    joined = " ".join(out)
    assert "Q" not in joined and "(" not in joined and ")" not in joined
    assert "crime" in joined


def test_split_sentences_handles_crlf_turn_separators():
    # A Solution.md uploaded with Windows CRLF stores "\r\n\r\n" between
    # turns. The splitter must still see two turns and strip BOTH labels —
    # otherwise a later "**Name:**" label leaks into the reference.
    transcript = (
        "**Helen (Course coordinator):** Good afternoon.\r\n\r\n"
        "**Daniel (Customer):** I'd like to enrol."
    )
    out = split_sentences(transcript)
    assert out == ["Good afternoon.", "I'd like to enrol."]
    assert all("Daniel" not in s and "Helen" not in s and "**" not in s for s in out)


# ── Router fake supabase (compact, self-contained) ─────────────────────────


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Q:
    def __init__(self, fake, name):
        self.fake = fake
        self.name = name
        self._mode = "select"
        self._payload = None
        self._eq: list[tuple[str, object]] = []
        self._gt: list[tuple[str, object]] = []
        self._lte: list[tuple[str, object]] = []
        self._range: tuple[int, int] | None = None
        self._orders: list[tuple[str, bool]] = []

    def select(self, *_a, **_kw): self._mode = "select"; return self
    def insert(self, p): self._mode = "insert"; self._payload = p; return self
    def upsert(self, p, **_kw): self._mode = "upsert"; self._payload = p; return self
    def update(self, p): self._mode = "update"; self._payload = p; return self
    def eq(self, c, v): self._eq.append((c, v)); return self
    def is_(self, c, v): self._eq.append((c, None if v == "null" else v)); return self
    def gt(self, c, v): self._gt.append((c, v)); return self
    def lte(self, c, v): self._lte.append((c, v)); return self
    def in_(self, c, vals):
        values = list(vals)
        self.fake.in_filter_sizes.append((self.name, c, len(values)))
        self._eq.append((c, ("__in__", values)))
        return self
    def or_(self, expr): self._or = expr; return self
    def limit(self, *_a, **_kw): return self
    def order(self, column, desc=False, **_kw):
        self._orders.append((column, desc))
        return self
    def range(self, s, e): self._range = (s, e); return self

    def _match(self, r):
        for c, v in self._eq:
            if isinstance(v, tuple) and len(v) == 2 and v[0] == "__in__":
                if r.get(c) not in v[1]:
                    return False
            elif r.get(c) != v:
                return False
        for c, v in self._gt:
            if r.get(c) is None or not (r.get(c) > v):
                return False
        if any(r.get(c) is None or r[c] > v for c, v in self._lte):
            return False
        # ilike_or_filter sinh 'col.ilike."%pat%"' (value quoted + escaped) —
        # strip cả ngoặc kép lẫn % để so substring, case-insensitive.
        if getattr(self, "_or", None):
            hit = False
            for part in self._or.split(","):
                col, _op, pat = part.split(".", 2)
                if pat.strip('"').strip("%").lower() in str(r.get(col) or "").lower():
                    hit = True
                    break
            if not hit:
                return False
        return True

    def execute(self):
        if self.name in self.fake.fail_tables:
            raise RuntimeError(f"forced lookup failure: {self.name}")
        if self._range is not None:
            self.fake.range_orderings.append(
                (self.name, tuple(self._orders), self._range))
        rows = self.fake.tables.setdefault(self.name, [])
        if self._mode == "insert":
            payloads = self._payload if isinstance(self._payload, list) else [self._payload]
            for p in payloads:
                if self.name == "dictation_attempt_answers" and any(
                        (r["attempt_id"], r["sentence_idx"]) == (p["attempt_id"], p["sentence_idx"]) for r in rows):
                    raise RuntimeError({"code": "23505", "message": "dictation_attempt_answers_pkey"})
                rows.append(dict(p))
            return _Resp(payloads)
        matched = [r for r in rows if self._match(r)]
        if self._mode == "upsert":
            payload = dict(self._payload)
            keys = ("attempt_id", "sentence_idx")
            current = next((r for r in rows if all(r.get(k) == payload.get(k) for k in keys)), None)
            if current is None:
                rows.append(payload)
                current = payload
            else:
                current.update(payload)
            return _Resp([current])
        if self._mode == "update":
            for row in matched:
                row.update(self._payload)
            return _Resp(matched)
        for column, desc in reversed(self._orders):
            matched.sort(key=lambda row: str(row.get(column) or ""), reverse=desc)
        total = len(matched)
        if self._range:
            s, e = self._range
            matched = matched[s:e + 1]
        return _Resp(matched, count=total)


class _StorageBucket:
    def __init__(self, name): self.name = name
    def create_signed_url(self, path, ttl):
        return {"signedURL": f"https://storage.test/{self.name}/{path}?ttl={ttl}"}


class _Storage:
    def from_(self, name): return _StorageBucket(name)


class _Fake:
    def __init__(self):
        self.tables = {"listening_tests": [], "listening_content": [],
                       "dictation_sessions": [], "dictation_attempts": [],
                       "dictation_attempt_answers": [],
                       "user_feedback": [], "users": [],
                       "mock_exams": [], "mock_exam_sittings": []}
        self.fail_tables: set[str] = set()
        self.rpc_calls: list[tuple[str, dict]] = []
        self.in_filter_sizes: list[tuple[str, str, int]] = []
        self.range_orderings: list[tuple[str, tuple[tuple[str, bool], ...], tuple[int, int]]] = []
        self.storage = _Storage()

    def table(self, name): return _Q(self, name)

    def rpc(self, name, params):
        self.rpc_calls.append((name, dict(params)))
        if name == "fn_resolve_mock_paper_access":
            assert params["p_skill"] == "listening"
            assert params["p_purpose"] in {"delivery", "dictation"}
            if self.fail_tables.intersection({"listening_tests", "mock_exams", "mock_exam_sittings"}):
                raise RuntimeError("paper policy lookup unavailable")
            paper = next((item for item in self.tables["listening_tests"]
                          if item["id"] == params["p_test_id"]), None)
            if not paper or paper["status"] != "published":
                return _RpcResult({"allowed": False, "reason": "unavailable"})
            reserved = any(
                exam.get("listening_test_id") == paper["id"]
                and (exam.get("status") == "draft"
                     or (exam.get("status") == "published" and exam.get("active_section") != "done"))
                for exam in self.tables["mock_exams"]
            )
            # These fixtures admit public practice only. In particular, the
            # dictation purpose cannot consume a user's mock sitting grant.
            if not paper.get("is_public") or reserved or params["p_sitting_id"]:
                return _RpcResult({"allowed": False, "reason": "denied"})
            return _RpcResult({
                "allowed": True, "attempt_purpose": "practice",
                "paper_revision": paper["mock_content_revision"],
                "policy_revision": paper["policy_revision"],
            })
        if name == "fn_inspect_mock_paper_policy":
            return _RpcResult({"protected_references": [
                {"mock_exam_id": exam["id"]} for exam in self.tables["mock_exams"]
                if exam.get("listening_test_id") == params["p_test_id"]
                and (exam.get("status") == "draft"
                     or (exam.get("status") == "published" and exam.get("active_section") != "done"))
            ]})
        if name != "fn_claim_dictation_attempt_renderer_affinity":
            raise AssertionError(f"unexpected rpc {name}")
        row = next((item for item in self.tables["dictation_attempts"]
                    if item.get("id") == params["p_attempt_id"]
                    and item.get("user_id") == params["p_user_id"]
                    and item.get("status") == "in_progress"), None)
        if not row:
            return _RpcResult([])
        row["renderer_affinity"] = row.get("renderer_affinity") or params["p_renderer_affinity"]
        return _RpcResult([{"attempt_id": row["id"],
                            "renderer_affinity": row["renderer_affinity"]}])


class _RpcResult:
    def __init__(self, data): self.data = data
    def execute(self): return self


def _patch(monkeypatch, user_id="user-1"):
    fake = _Fake()
    monkeypatch.setattr(listening_router, "supabase_admin", fake)
    monkeypatch.setattr(
        listening_router.settings, "LISTENING_AUDIO_BUCKET", "listening-audio")

    async def _user_auth(_authz):
        return {"id": user_id}
    monkeypatch.setattr(listening_router, "_require_auth", _user_auth)

    async def _admin(_authz):
        return {"id": "admin-1"}
    monkeypatch.setattr(listening_router, "require_admin", _admin)
    return fake, "Bearer fake"


def _run(c): return asyncio.run(c)


def _seed_test(fake, **overrides):
    row = {
        "id":      str(uuid4()),
        "test_id": "ILR-LIS-001",
        "title":   "Pilot 01",
        "status":  "published",
        "is_public": True,
        "policy_revision": 0,
        "mock_content_revision": 0,
        "metadata": {},
        "audio_assembly_mode":         "full_premixed",
        "full_audio_storage_path":     "tests/x/full.mp3",
        "full_audio_duration_seconds": 1800,
        "assembled_audio_storage_path": None,
        "cue_points": [],
    }
    row.update(overrides)
    fake.tables["listening_tests"].append(row)
    return row


def _seed_section(fake, test_id, section_num, transcript, metadata=None):
    fake.tables["listening_content"].append({
        "id":          f"content-{section_num}",
        "test_id":     test_id,
        "section_num": section_num,
        "title":       f"Section {section_num}",
        "transcript":  transcript,
        "metadata":    metadata,
    })


# ── GET /tests/{id} — new test_type field ──────────────────────────────────


def test_get_test_detail_surfaces_test_type_for_mini(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, test_type="mini")   # mig 157 — cột thật
    out = _run(listening_router.get_published_listening_test(
        test_id=test["id"], authorization=authz))
    assert out["test_type"] == "mini"


def test_get_test_detail_surfaces_test_type_full(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, test_type="full")   # mig 157: NULL đã backfill
    out = _run(listening_router.get_published_listening_test(
        test_id=test["id"], authorization=authz))
    assert out["test_type"] == "full"


# ── GET /tests/{id}/dictation ──────────────────────────────────────────────


def test_get_dictation_returns_audio_and_sentences(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, cue_points=[
        {"type": "section_start", "section_num": 1, "timestamp_seconds": 29.3},
    ])
    _seed_section(fake, test["id"], 1, "Hello there. How are you today?")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    assert out["audio_url"].startswith("https://storage.test/")
    assert len(out["sections"]) == 1
    sec = out["sections"][0]
    assert sec["section_num"] == 1
    assert sec["sentences"] == ["Hello there.", "How are you today?"]
    assert sec["cue_start"] == 29.3
    assert fake.rpc_calls[0] == ("fn_resolve_mock_paper_access", {
        "p_skill": "listening", "p_test_id": test["id"], "p_user_id": "user-1",
        "p_purpose": "dictation", "p_class_item_id": None, "p_sitting_id": None,
        "p_allow_admission": False,
    })


def test_get_dictation_reads_imported_section_cues(monkeypatch):
    """The full-test importer writes "section" cues, not "section_start"."""
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, cue_points=[
        {"type": "section", "section_num": 1, "timestamp_seconds": 31.22},
        {"type": "section", "section_num": 2, "timestamp_seconds": 452.6},
    ])
    _seed_section(fake, test["id"], 1, "Hello there.")
    _seed_section(fake, test["id"], 2, "Welcome back.")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    assert [s["cue_start"] for s in out["sections"]] == [31.22, 452.6]


def test_import_placeholder_transcript_has_nothing_to_dictate(monkeypatch):
    """A package without a transcript must not make the learner type the note
    the importer stored in its place."""
    from services.listening_fulltest_import import TRANSCRIPT_PLACEHOLDER

    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, f"{TRANSCRIPT_PLACEHOLDER}\n")
    _seed_section(fake, test["id"], 2, "Welcome back.")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    assert [s["sentences"] for s in out["sections"]] == [[], ["Welcome back."]]
    with pytest.raises(HTTPException) as error:
        dictation_routes._dictation_section_units_snapshot(test["id"], 1)
    assert error.value.status_code == 404


def test_mock_sitting_grant_does_not_expose_dictation_transcript_or_grade(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Confidential transcript.")
    fake.tables["mock_exams"].append({
        "id": "exam-1", "status": "published", "active_section": "listening",
        "listening_test_id": test["id"],
    })
    fake.tables["mock_exam_sittings"].append({
        "id": "sitting-1", "mock_exam_id": "exam-1", "user_id": "user-1",
        "status": "active", "listening_attempt_id": "attempt-1",
    })
    fake.fail_tables.add("listening_content")  # access must fail before loading the transcript

    def unexpected_signed_audio(*args):
        raise AssertionError("denied dictation must not sign audio")

    monkeypatch.setattr(_StorageBucket, "create_signed_url", unexpected_signed_audio)
    with pytest.raises(HTTPException) as boot_error:
        _run(listening_router.get_listening_test_dictation(
            test_id=test["id"], authorization=authz))
    with pytest.raises(HTTPException) as grade_error:
        _grade(test["id"], 1, 0, "Confidential transcript.", authz)
    assert boot_error.value.status_code == grade_error.value.status_code == 404
    assert len(fake.rpc_calls) == 2
    assert all(params["p_purpose"] == "dictation" and params["p_user_id"] == "user-1"
               for _, params in fake.rpc_calls)
    assert fake.tables["dictation_attempts"] == []
    assert fake.tables["dictation_sessions"] == []


def test_get_dictation_blank_transcript_yields_no_sentences(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    assert out["sections"][0]["sentences"] == []


def test_get_dictation_404_for_draft(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, status="draft")
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.get_listening_test_dictation(
            test_id=test["id"], authorization=authz))
    assert excinfo.value.status_code == 404


def test_get_dictation_422_when_no_audio(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(
        fake, full_audio_storage_path=None, assembled_audio_storage_path=None)
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.get_listening_test_dictation(
            test_id=test["id"], authorization=authz))
    assert excinfo.value.status_code == 422


# ── POST /tests/dictation/grade ────────────────────────────────────────────


def _grade(test_id, section_num, sentence_idx, user_transcript, authz):
    body = listening_router.ListeningTestDictationGradeRequest(
        test_id=test_id, section_num=section_num,
        sentence_idx=sentence_idx, user_transcript=user_transcript)
    return _run(listening_router.grade_listening_test_dictation(
        body=body, authorization=authz))


def test_grade_sentence_perfect(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there. How are you today?")
    out = _grade(test["id"], 1, 0, "hello there", authz)   # sentence 0, case-insensitive
    assert out["is_correct"] is True
    assert out["score"] == 1.0


def test_grade_sentence_partial_produces_diff(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there. How are you today?")
    out = _grade(test["id"], 1, 1, "how are you", authz)   # missing "today"
    assert out["is_correct"] is False
    assert 0 < out["score"] < 1.0
    assert any(op["op"] == "miss" for op in out["diff"])


def test_grade_sentence_idx_out_of_range_422(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "One sentence only.")
    with pytest.raises(HTTPException) as excinfo:
        _grade(test["id"], 1, 5, "whatever", authz)
    assert excinfo.value.status_code == 422


def test_grade_sentence_section_404(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Only section one.")
    with pytest.raises(HTTPException) as excinfo:
        _grade(test["id"], 9, 0, "whatever", authz)        # no section 9
    assert excinfo.value.status_code == 404


# ── Filler leniency + proper-noun hints ────────────────────────────────────


def test_ignore_fillers_forgives_missed_hesitations():
    ref = "Oh, hello. Um, I would like to book."
    lenient = grade_dictation(reference_transcript=ref,
                              user_transcript="hello, I would like to book.",
                              ignore_fillers=True)
    assert lenient["is_correct"] is True and lenient["score"] == 1.0
    # The forgiven fillers are flagged (not counted in the denominator).
    forgiven = [d for d in lenient["diff"] if d.get("filler")]
    assert {d["expected"].lower().strip(",.") for d in forgiven} == {"oh", "um"}


def test_default_still_penalises_fillers():
    # Regression pin: content-based dictation (no ignore_fillers) unchanged.
    ref = "Oh, hello. Um, I would like to book."
    strict = grade_dictation(reference_transcript=ref,
                             user_transcript="hello, I would like to book.")
    assert strict["is_correct"] is False
    assert not any(d.get("filler") for d in strict["diff"])


def test_ignore_fillers_forgives_filler_to_filler_substitution():
    # "Um" typed as "uh" collapses to a `wrong` op, but both sides are pure
    # hesitations → forgiven, not penalised.
    r = grade_dictation(reference_transcript="Um, hello.",
                        user_transcript="uh hello", ignore_fillers=True)
    assert r["is_correct"] is True and r["score"] == 1.0
    assert any(d["op"] == "wrong" and d.get("filler") for d in r["diff"])


def test_ignore_fillers_still_penalises_real_substitution():
    # A real content-word substitution is NOT a filler swap — still counts.
    r = grade_dictation(reference_transcript="the cat sat",
                        user_transcript="the dog sat", ignore_fillers=True)
    assert r["is_correct"] is False
    assert not any(d.get("filler") for d in r["diff"])


def test_ignore_fillers_does_not_forgive_real_words():
    # A missed CONTENT word still counts; only pure hesitations are forgiven.
    r = grade_dictation(reference_transcript="Um, the address is Brighton.",
                        user_transcript="the address is", ignore_fillers=True)
    assert r["is_correct"] is False   # 'Brighton' still missing


def test_proper_noun_hints_catches_names_skips_initial_and_I():
    hints = proper_noun_hints("Good morning, Pawsley Salon, Meghan speaking. How can I help?")
    assert "Pawsley" in hints and "Meghan" in hints
    assert "Good" not in hints   # sentence-initial
    assert "How" not in hints    # sentence-initial (after '.')
    assert "I" not in hints


def test_proper_noun_hints_empty_when_none():
    assert proper_noun_hints("how are you today") == []


def test_dictation_boot_returns_proper_noun_hints(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "**M:** Good morning, Pawsley Salon, Meghan speaking.")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    sec = out["sections"][0]
    assert sec["hints"] is not None
    flat = [h for hs in sec["hints"] if hs for h in hs]
    assert "Pawsley" in flat and "Meghan" in flat


def test_grade_endpoint_forgives_fillers(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "**M:** Um, hello there.")
    # sentence 0 = "Um, hello there." → user drops the 'Um'
    out = _grade(test["id"], 1, 0, "hello there", authz)
    assert out["is_correct"] is True and out["score"] == 1.0


_SEGMENTS = [
    {"idx": 0, "start": 48.24, "end": 56.22, "text": "Good afternoon."},
    {"idx": 1, "start": 56.51, "end": 63.57, "text": "How may I help you?"},
]


def test_dictation_boot_returns_timings_from_segments(monkeypatch):
    # When a section has metadata.dictation_segments (backfilled from
    # timings.json turns), the boot endpoint serves the segment text +
    # per-sentence audio windows so the player can auto-clip.
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "ignored full transcript here.",
                  metadata={"dictation_segments": _SEGMENTS})
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    sec = out["sections"][0]
    assert sec["sentences"] == ["Good afternoon.", "How may I help you?"]
    assert sec["timings"] == [
        {"start": 48.24, "end": 56.22},
        {"start": 56.51, "end": 63.57},
    ]


def test_dictation_boot_timings_null_without_segments(monkeypatch):
    # No segments → free-scrub: sentences from transcript, timings = null.
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there. How are you today?")
    out = _run(listening_router.get_listening_test_dictation(
        test_id=test["id"], authorization=authz))
    sec = out["sections"][0]
    assert sec["sentences"] == ["Hello there.", "How are you today?"]
    assert sec["timings"] is None


def test_grade_uses_segment_text_when_timed(monkeypatch):
    # The grade endpoint must resolve the reference from the SAME timed
    # units the boot served (segment[idx].text), not re-split the raw blob.
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "ignored full transcript here.",
                  metadata={"dictation_segments": _SEGMENTS})
    out = _grade(test["id"], 1, 1, "how may i help you", authz)  # segment 1
    assert out["is_correct"] is True and out["score"] == 1.0


def test_grade_sentence_404_for_draft_test(monkeypatch):
    # Security: a draft test's transcript must not be extractable via the
    # grade diff. The endpoint gates on published status BEFORE reading the
    # section transcript (the boot endpoint already 404s on drafts).
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, status="draft")
    _seed_section(fake, test["id"], 1, "Secret draft transcript here.")
    with pytest.raises(HTTPException) as excinfo:
        _grade(test["id"], 1, 0, "", authz)                # empty submit → would leak diff
    assert excinfo.value.status_code == 404


# ── Completion report (dictation_sessions) + content flags ─────────────────


def test_aggregate_dictation_report_rolls_up_ops_and_top_words():
    from services.listening_grader import grade_dictation, aggregate_dictation_report
    g1 = grade_dictation(reference_transcript="the quick brown fox",
                         user_transcript="the quick fox", ignore_fillers=True)  # miss 'brown'
    g2 = grade_dictation(reference_transcript="she sells seashells",
                         user_transcript="she sells shells", ignore_fillers=True)  # wrong 'seashells'
    rep = aggregate_dictation_report([g1, g2])
    assert rep["total_sentences"] == 2
    assert rep["error_trends"]["op_counts"]["miss"] == 1
    assert rep["error_trends"]["op_counts"]["wrong"] == 1
    # FULL maps (not truncated) so cross-session admin aggregation isn't lossy.
    assert rep["error_trends"]["missed"] == {"brown": 1}
    assert rep["error_trends"]["wrong"] == {"seashells": 1}


def _submit_session(test_id, section_num, sentences, authz, **kw):
    body = listening_router.DictationSessionRequest(
        test_id=test_id, section_num=section_num,
        sentences=[listening_router.DictationSentenceSubmit(**s) for s in sentences], **kw)
    return _run(listening_router.submit_listening_dictation_session(
        body=body, authorization=authz))


def test_dictation_attempt_resumes_saves_and_claims_renderer(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "The address is Brighton. It opens at ten.")
    start_body = listening_router.DictationAttemptStartRequest(
        renderer_affinity_protocol="claim-v1")

    started = _run(listening_router.start_dictation_attempt(
        test["id"], section_num=1, body=start_body, authorization=authz))
    assert started["created"] is True
    assert started["renderer_affinity"] is None
    assert [unit["text"] for unit in started["units"]] == [
        "The address is Brighton.", "It opens at ten."]

    claimed = _run(listening_router.claim_dictation_attempt_renderer_affinity(
        UUID(started["attempt_id"]),
        listening_router.DictationAttemptRendererAffinityRequest(
            renderer_affinity="next"),
        authorization=authz,
    ))
    assert claimed["renderer_affinity"] == "next"

    saved = _run(listening_router.grade_and_save_dictation_attempt_sentence(
        UUID(started["attempt_id"]), 0,
        listening_router.DictationAttemptAnswerRequest(
            user_transcript="the address is brighton", listen_count=2,
            time_seconds=9,
        ),
        authorization=authz,
    ))
    assert saved["score"] == 1
    resumed = _run(listening_router.get_in_progress_dictation_attempt(
        test["id"], section_num=1, authorization=authz))
    assert resumed["attempt"]["attempt_id"] == started["attempt_id"]
    assert resumed["attempt"]["renderer_affinity"] == "next"
    assert resumed["attempt"]["answers"][0]["user_transcript"] == "the address is brighton"

    # Published content may be edited while a learner is mid-run. The attempt
    # keeps grading and rendering the immutable units it started with.
    fake.tables["listening_content"][0]["transcript"] = "Completely changed text."
    second = _run(listening_router.grade_and_save_dictation_attempt_sentence(
        UUID(started["attempt_id"]), 1,
        listening_router.DictationAttemptAnswerRequest(
            user_transcript="it opens at ten", listen_count=1,
            time_seconds=5,
        ),
        authorization=authz,
    ))
    assert second["score"] == 1

    reopened = _run(listening_router.start_dictation_attempt(
        test["id"], section_num=1, body=start_body, authorization=authz))
    assert reopened["created"] is False
    assert reopened["attempt_id"] == started["attempt_id"]


def test_dictation_attempt_completion_requires_saved_canonical_answers(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there.")
    started = _run(listening_router.start_dictation_attempt(
        test["id"], section_num=1,
        body=listening_router.DictationAttemptStartRequest(
            renderer_affinity_protocol="claim-v1"),
        authorization=authz,
    ))
    attempt_id = UUID(started["attempt_id"])
    submission = [{"sentence_idx": 0, "user_transcript": "hello there",
                   "listen_count": 1, "time_seconds": 4}]

    with pytest.raises(HTTPException) as unsaved:
        _submit_session(
            test["id"], 1, submission, authz,
            attempt_id=attempt_id, client_request_id=uuid4(),
        )
    assert unsaved.value.status_code == 409

    _run(listening_router.grade_and_save_dictation_attempt_sentence(
        attempt_id, 0,
        listening_router.DictationAttemptAnswerRequest(
            user_transcript="hello there", listen_count=1, time_seconds=4),
        authorization=authz,
    ))
    fake.tables["listening_content"][0]["transcript"] = "Edited after the learner saved."
    request_id = uuid4()
    completed = _submit_session(
        test["id"], 1, submission, authz,
        attempt_id=attempt_id, client_request_id=request_id,
    )
    assert completed["attempt_id"] == str(attempt_id)
    assert fake.tables["dictation_attempts"][0]["status"] == "completed"
    assert fake.tables["dictation_sessions"][0]["attempt_id"] == str(attempt_id)
    assert completed["results"][0]["reference"] == "Hello there."

    replay = _submit_session(
        test["id"], 1, submission, authz,
        attempt_id=attempt_id, client_request_id=request_id,
    )
    assert replay["session_id"] == completed["session_id"]
    assert len(fake.tables["dictation_sessions"]) == 1


def test_dictation_completion_translates_database_expiry_guard(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there.")
    started = _run(listening_router.start_dictation_attempt(
        test["id"], section_num=1,
        body=listening_router.DictationAttemptStartRequest(
            renderer_affinity_protocol="claim-v1"),
        authorization=authz,
    ))
    attempt_id = UUID(started["attempt_id"])
    _run(listening_router.grade_and_save_dictation_attempt_sentence(
        attempt_id, 0,
        listening_router.DictationAttemptAnswerRequest(
            user_transcript="hello there", listen_count=1, time_seconds=4),
        authorization=authz,
    ))

    original_execute = _Q.execute

    def expire_at_completion_insert(query):
        if query.name == "dictation_sessions" and query._mode == "insert":
            raise RuntimeError("active_player_expired")
        return original_execute(query)

    monkeypatch.setattr(_Q, "execute", expire_at_completion_insert)
    with pytest.raises(HTTPException) as excinfo:
        _submit_session(
            test["id"], 1,
            [{"sentence_idx": 0, "user_transcript": "hello there",
              "listen_count": 1, "time_seconds": 4}],
            authz, attempt_id=attempt_id, client_request_id=uuid4(),
        )

    assert excinfo.value.status_code == 410
    assert fake.tables["dictation_sessions"] == []
    assert fake.tables["dictation_attempts"][0]["status"] == "in_progress"


def test_submit_dictation_session_persists_and_reports(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "The address is Brighton. It opens at ten.")
    out = _submit_session(test["id"], 1, [
        {"sentence_idx": 0, "user_transcript": "the address is brighton", "listen_count": 2},
        {"sentence_idx": 1, "user_transcript": "it opens at", "time_seconds": 9},   # miss 'ten'
    ], authz, total_time_seconds=42)
    assert out["total_sentences"] == 2
    assert out["correct_count"] == 1                       # sentence 0 perfect
    assert 0 < out["accuracy"] < 1.0
    assert out["error_trends"]["op_counts"]["miss"] >= 1
    assert out["total_time_seconds"] == 42
    # Persisted exactly one session row for this user.
    rows = fake.tables["dictation_sessions"]
    assert len(rows) == 1 and rows[0]["user_id"] == "user-1"
    assert rows[0]["test_id_external"] == test["test_id"]


def test_submit_dictation_session_is_idempotent_by_client_request(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "The address is Brighton.")
    request_id = uuid4()
    submission = [{"sentence_idx": 0, "user_transcript": "the address is brighton"}]

    first = _submit_session(
        test["id"], 1, submission, authz, client_request_id=request_id)
    replay = _submit_session(
        test["id"], 1, submission, authz, client_request_id=request_id)

    assert replay["session_id"] == first["session_id"]
    assert replay["client_request_id"] == str(request_id)
    assert len(fake.tables["dictation_sessions"]) == 1


def test_submit_dictation_session_rejects_request_id_reuse_with_changed_payload(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "The address is Brighton.")
    request_id = uuid4()
    _submit_session(test["id"], 1, [
        {"sentence_idx": 0, "user_transcript": "the address is brighton"},
    ], authz, client_request_id=request_id)

    with pytest.raises(HTTPException) as excinfo:
        _submit_session(test["id"], 1, [
            {"sentence_idx": 0, "user_transcript": "changed answer"},
        ], authz, client_request_id=request_id)
    assert excinfo.value.status_code == 409


def test_get_dictation_session_by_request_is_owner_scoped(monkeypatch):
    fake, authz = _patch(monkeypatch)
    request_id = uuid4()
    fake.tables["dictation_sessions"].extend([
        {"id": "mine", "user_id": "user-1", "client_request_id": str(request_id),
         "total_sentences": 1, "correct_count": 1, "accuracy": 1},
        {"id": "theirs", "user_id": "another-user", "client_request_id": str(request_id),
         "total_sentences": 1, "correct_count": 0, "accuracy": 0},
    ])
    out = _run(listening_router.get_listening_dictation_session_by_request(
        client_request_id=request_id, authorization=authz))
    assert out["session_id"] == "mine"

    missing = uuid4()
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.get_listening_dictation_session_by_request(
            client_request_id=missing, authorization=authz))
    assert excinfo.value.status_code == 404


def test_submit_dictation_session_rejects_partial_or_duplicate_coverage(monkeypatch):
    # A completion report must cover the whole section exactly once — a subset
    # (or a duplicate/out-of-range index) would persist a corrupt aggregate.
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "The address is Brighton. It opens at ten.")  # 2 units
    with pytest.raises(HTTPException) as e1:   # only 1 of 2
        _submit_session(test["id"], 1, [{"sentence_idx": 0, "user_transcript": "x"}], authz)
    assert e1.value.status_code == 422
    with pytest.raises(HTTPException) as e2:   # duplicate index
        _submit_session(test["id"], 1, [
            {"sentence_idx": 0, "user_transcript": "x"},
            {"sentence_idx": 0, "user_transcript": "y"}], authz)
    assert e2.value.status_code == 422
    with pytest.raises(HTTPException) as e3:   # out of range
        _submit_session(test["id"], 1, [
            {"sentence_idx": 0, "user_transcript": "x"},
            {"sentence_idx": 5, "user_transcript": "y"}], authz)
    assert e3.value.status_code == 422


def test_submit_dictation_session_empty_422(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there.")
    with pytest.raises(HTTPException) as e:
        _submit_session(test["id"], 1, [], authz)
    assert e.value.status_code == 422


def test_submit_dictation_session_404_for_draft(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake, status="draft")
    _seed_section(fake, test["id"], 1, "Hello there.")
    with pytest.raises(HTTPException) as e:
        _submit_session(test["id"], 1, [{"sentence_idx": 0, "user_transcript": "x"}], authz)
    assert e.value.status_code == 404


def test_get_dictation_session_owner_only(monkeypatch):
    fake, authz = _patch(monkeypatch)
    fake.tables["dictation_sessions"].append({"id": "s1", "user_id": "another-user"})
    with pytest.raises(HTTPException) as e:
        _run(listening_router.get_listening_dictation_session(session_id="s1", authorization=authz))
    assert e.value.status_code == 404


def test_flag_dictation_inserts_user_feedback(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    body = listening_router.DictationFlagRequest(
        test_id=test["id"], section_num=1, sentence_idx=2,
        category="audio_unclear", note="tiếng ồn ở giây 12")
    out = _run(listening_router.flag_listening_dictation(body=body, authorization=authz))
    assert out["status"] == "new"
    fb = fake.tables["user_feedback"]
    assert len(fb) == 1
    row = fb[0]
    assert row["type"] == "report" and row["skill"] == "listening"
    assert row["attempt_id"] is None                       # dictation is attempt-free
    assert row["test_id"] == test["test_id"] and row["q_num"] == 3
    assert "chép chính tả" in row["note"] and row["created_by"] == "user-1"


def test_flag_dictation_requires_category_or_note(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    body = listening_router.DictationFlagRequest(test_id=test["id"], section_num=1)
    with pytest.raises(HTTPException) as e:
        _run(listening_router.flag_listening_dictation(body=body, authorization=authz))
    assert e.value.status_code == 422


def test_admin_list_and_aggregate_dictation_reports(monkeypatch):
    fake, authz = _patch(monkeypatch)
    fake.tables["dictation_sessions"].extend([
        {"id": "a", "user_id": "u1", "test_id_external": "ILR-LIS-LSN-L01", "section_num": 3,
         "accuracy": 0.8, "created_at": "2026-07-07T01:00:00Z",
         "error_trends": {"missed": {"brighton": 2}, "wrong": {}}},
        {"id": "b", "user_id": "u2", "test_id_external": "ILR-LIS-LSN-L01", "section_num": 3,
         "accuracy": 0.6, "created_at": "2026-07-07T02:00:00Z",
         "error_trends": {"missed": {"brighton": 1}, "wrong": {}}},
    ])
    fake.tables["users"] = [
        {"id": "u1", "email": "u1@ex.com", "display_name": "Học Viên 1"},
        {"id": "u2", "email": "u2@ex.com", "display_name": "Học Viên 2"},
    ]
    lst = _run(listening_router.admin_list_dictation_reports(
        test_id=None, user_query=None, limit=30, offset=0, authorization=authz))
    assert lst["total"] == 2 and len(lst["items"]) == 2
    # audit 2026-07-17: item phải mang danh tính học viên, không chỉ user_id trần
    by_uid = {it["user"]["id"]: it["user"] for it in lst["items"]}
    assert by_uid["u1"]["email"] == "u1@ex.com"
    assert by_uid["u2"]["display_name"] == "Học Viên 2"
    # filter theo học viên (ilike email/tên)
    only_u1 = _run(listening_router.admin_list_dictation_reports(
        test_id=None, user_query="u1@ex", limit=30, offset=0, authorization=authz))
    assert only_u1["total"] == 1 and only_u1["items"][0]["user"]["id"] == "u1"
    agg = _run(listening_router.admin_dictation_reports_aggregate(
        test_id="ILR-LIS-LSN-L01", user_query=None, authorization=authz))
    assert agg["session_count"] == 2
    assert agg["mean_accuracy"] == 0.7
    assert agg["top_missed"][0] == {"word": "brighton", "count": 3}
    # aggregate phải CÙNG phạm vi với bảng khi lọc học viên (review P2 #809)
    agg_u1 = _run(listening_router.admin_dictation_reports_aggregate(
        test_id=None, user_query="u1@ex", authorization=authz))
    assert agg_u1["session_count"] == 1
    assert agg_u1["mean_accuracy"] == 0.8
    agg_none = _run(listening_router.admin_dictation_reports_aggregate(
        test_id=None, user_query="khong-ai-ca", authorization=authz))
    assert agg_none["session_count"] == 0 and agg_none["mean_accuracy"] == 0.0
    assert agg_none["top_missed"] == [] and agg_none["top_wrong"] == []
    assert agg_none["trend_classification"] == "lexical-v1"
    assert agg_none["punctuation_missed_total"] == 0
    assert agg_none["punctuation_wrong_total"] == 0


def test_admin_dictation_list_and_detail_expose_user_lookup_failure(monkeypatch):
    fake, authz = _patch(monkeypatch)
    fake.tables["dictation_sessions"].append({
        "id": "s-lookup", "user_id": "u-missing", "test_id_external": "C19-T1",
        "section_num": 1, "total_sentences": 1, "correct_count": 1,
        "accuracy": 1.0, "results": [], "created_at": "2026-08-14T00:00:00Z",
    })
    fake.fail_tables.add("users")
    listed = _run(listening_router.admin_list_dictation_reports(
        test_id=None, user_query=None, limit=30, offset=0, authorization=authz))
    assert listed["association_lookup_failed"] is True
    assert listed["association_lookup_failures"] == ["users"]
    assert listed["items"][0]["user"] == {
        "id": "u-missing", "email": None, "display_name": None}
    detail = _run(listening_router.admin_get_dictation_report(
        session_id="s-lookup", authorization=authz))
    assert detail["association_lookup_failed"] is True
    assert detail["user"]["id"] == "u-missing"


def test_admin_dictation_aggregate_pages_past_postgrest_cap(monkeypatch):
    fake, authz = _patch(monkeypatch)
    fake.tables["dictation_sessions"] = [{
        "id": f"session-{index}", "user_id": "u1", "test_id_external": "C19-T1",
        "section_num": 1, "accuracy": 1.0,
        "error_trends": {"missed": {"brighton": 1}, "wrong": {}},
    } for index in range(1001)]
    aggregate = _run(listening_router.admin_dictation_reports_aggregate(
        test_id="C19-T1", user_query=None, authorization=authz))
    assert aggregate["session_count"] == 1001
    assert aggregate["mean_accuracy"] == 1.0
    assert aggregate["top_missed"][0] == {"word": "brighton", "count": 1001}


def test_admin_dictation_user_filter_pages_past_old_200_user_cap(monkeypatch):
    fake, authz = _patch(monkeypatch)
    fake.tables["users"] = [{
        "id": f"user-{index}", "email": f"learner-{index}@ex.com",
        "display_name": f"Learner {index}",
    } for index in range(1001)]
    fake.tables["dictation_sessions"] = [{
        "id": f"session-{index}", "user_id": f"user-{index}",
        "test_id_external": "C19-T1", "section_num": 1,
        "total_sentences": 1, "correct_count": 1, "accuracy": 1.0,
        "created_at": "2026-08-14T00:00:00Z",
    } for index in range(1001)]
    listed = _run(listening_router.admin_list_dictation_reports(
        test_id=None, user_query="@ex.com", limit=30, offset=0,
        authorization=authz))
    assert listed["total"] == 1001
    assert len(listed["items"]) == 30
    session_batches = [size for table, column, size in fake.in_filter_sizes
                       if table == "dictation_sessions" and column == "user_id"]
    assert len(session_batches) == 11
    assert max(session_batches) <= listening_router._DICTATION_USER_FILTER_BATCH_SIZE
    paged_orders = [orders for table, orders, _range in fake.range_orderings
                    if table in {"users", "dictation_sessions"}]
    assert paged_orders and all(orders for orders in paged_orders)

    fake.in_filter_sizes.clear()
    fake.range_orderings.clear()
    aggregate = _run(listening_router.admin_dictation_reports_aggregate(
        test_id=None, user_query="@ex.com", authorization=authz))
    assert aggregate["session_count"] == 1001
    session_batches = [size for table, column, size in fake.in_filter_sizes
                       if table == "dictation_sessions" and column == "user_id"]
    assert len(session_batches) == 11
    assert max(session_batches) <= listening_router._DICTATION_USER_FILTER_BATCH_SIZE
    aggregate_orders = [orders for table, orders, _range in fake.range_orderings
                        if table in {"users", "dictation_sessions"}]
    assert aggregate_orders and all(orders for orders in aggregate_orders)


def test_admin_dictation_reports_requires_admin(monkeypatch):
    fake, authz = _patch(monkeypatch)

    async def _deny(_authz):
        raise HTTPException(403, "Không có quyền truy cập")
    monkeypatch.setattr(listening_router, "require_admin", _deny)
    with pytest.raises(HTTPException) as e:
        _run(listening_router.admin_list_dictation_reports(
            test_id=None, user_query=None, limit=30, offset=0, authorization=authz))
    assert e.value.status_code == 403


def test_skill_drill_dictation_keeps_public_and_both_class_attempts_separate(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_section(fake, test["id"], 1, "Hello there.")
    monkeypatch.setattr(listening_router, "_class_drill_dictation_config",
                        lambda *_: {"sections": [1], "dictation_required": True})

    attempts = {}
    for item in (None, "course-one-item", "course-two-item"):
        attempt = _run(listening_router.start_dictation_attempt(
            test["id"], 1, authorization=authz, class_item=item))
        attempts[item] = attempt["attempt_id"]
    assert len(set(attempts.values())) == 3

    for item, attempt_id in attempts.items():
        resume = _run(listening_router.get_in_progress_dictation_attempt(
            test["id"], 1, authorization=authz, class_item=item))
        assert resume["attempt"]["attempt_id"] == attempt_id


def test_public_dictation_resume_before_skill_drill_migration(monkeypatch):
    from postgrest.exceptions import APIError

    fake, _ = _patch(monkeypatch)
    fake.tables["dictation_attempts"] = [
        {"id": "legacy", "user_id": "user-1", "test_id": "test", "section_num": 1,
         "status": "in_progress"},
    ]
    original = _Q.execute

    def execute(query):
        if any(column == "class_assignment_item_id" for column, _ in query._eq):
            raise APIError({"code": "42703", "message": "column dictation_attempts.class_assignment_item_id does not exist"})
        return original(query)

    monkeypatch.setattr(_Q, "execute", execute)
    lookup = listening_router._find_latest_in_progress_dictation_attempt
    assert lookup("user-1", "test", 1)["id"] == "legacy"
    with pytest.raises(APIError):
        lookup("user-1", "test", 1, "class-item")



def test_skill_drill_checkpoint_throttle_uses_authenticated_user_bucket(monkeypatch):
    monkeypatch.setattr(listening_router, "_drill_checkpoint_requests", {})
    monkeypatch.setattr(listening_router.time, "monotonic", lambda: 123.0)
    for _ in range(60):
        listening_router._limit_drill_checkpoint_requests("first")
    with pytest.raises(HTTPException) as err:
        listening_router._limit_drill_checkpoint_requests("first")
    assert err.value.status_code == 429
    listening_router._limit_drill_checkpoint_requests("second")


@pytest.mark.parametrize("stage,table", [
    ("listening", "listening_test_attempts"),
    ("dictation", "dictation_attempts"),
])
def test_drill_checkpoint_hides_foreign_attempt_and_rejects_finished_attempt(monkeypatch, stage, table):
    fake, _ = _patch(monkeypatch)
    fake.tables[table] = [
        {"id": "foreign", "user_id": "someone-else", "status": "in_progress",
         "class_assignment_item_id": "item-1"},
        {"id": "finished", "user_id": "user-1", "status": "completed",
         "class_assignment_item_id": "item-1"},
    ]
    body = listening_router.DrillPlaybackCheckpoint(
        stage=stage, page_id=uuid4(), plays=1, played_ms=1000)
    errors = []
    for attempt_id in ("foreign", "missing", "finished"):
        with pytest.raises(HTTPException) as error:
            listening_router._record_skill_drill_playback(attempt_id, body, "user-1")
        errors.append((error.value.status_code, error.value.detail))
    assert errors[0] == errors[1]
    assert errors[0][0] == 404
    assert errors[2][0] == 409
