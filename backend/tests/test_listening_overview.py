"""GET /api/listening/overview — the counts that drive the landing tiles.

The Listening landing used to hard-code six mode cards. Four of them pointed
at surfaces with zero published rows, so a learner clicking "Nghe ý chính"
landed on an empty page. The landing now renders a card only when this
endpoint reports a non-zero count for it.

That inverts the failure mode: a WRONG count is now worse than no count. If
`overview` counted more loosely than the list endpoint filters, a tile would
promise content its own page refuses to show — the exact confusion the reorg
removes. So the headline test here is CONSISTENCY: for the same dataset,
`overview["tests"][k]` must equal `len(list_published_listening_tests(k))`.

Fake Supabase: an in-memory table store supporting the predicate shapes both
endpoints use — eq / in_ / not_.in_ / or_ / range / count="exact".
"""
from __future__ import annotations

import asyncio
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException


# ── Fake Supabase ────────────────────────────────────────────────────────────


class _Res:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Not:
    def __init__(self, q):
        self._q = q

    def in_(self, col, vals):
        self._q._preds.append(lambda r: r.get(col) not in set(vals))
        return self._q


class _Query:
    def __init__(self, rows):
        self._rows = rows
        self._preds = []
        self._exact = False
        self._range = None
        self._limit = None

    def select(self, *_a, **kw):
        self._exact = kw.get("count") == "exact"
        self._practice_group_alias = bool(_a and "practice_group:metadata->>practice_group" in _a[0])
        return self

    def eq(self, col, val):
        # PostgREST JSON path: `metadata->>key` reads a field inside the JSONB
        # column, which the store keeps as a plain dict.
        if "->>" in col:
            outer, key = col.split("->>", 1)
            self._preds.append(
                lambda r, o=outer, k=key, v=val: (r.get(o) or {}).get(k) == v)
        else:
            self._preds.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def neq(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) != v)
        return self

    def in_(self, col, vals):
        s = set(vals)
        self._preds.append(lambda r, c=col: r.get(c) in s)
        return self

    @property
    def not_(self):
        return _Not(self)

    def or_(self, expr):
        if expr.startswith(("programme_id.eq.blackeye", "id.is.null,")):
            from blackeye_query_double import matches_blackeye_filter
            self._preds.append(lambda r: matches_blackeye_filter(r, expr))
            return self
        # Visibility is applied with eq(); this expression keeps audio-ready
        # public rows before pagination.
        cols = re.findall(r"and\((\w+)\.not\.is\.null,\1\.neq\.\)", expr)
        expected = cols == ["full_audio_storage_path", "assembled_audio_storage_path"]
        assert expected, \
            f"unsupported or_ clause: {expr}"
        self._preds.append(
            lambda r: bool(r.get("full_audio_storage_path")
                           or r.get("assembled_audio_storage_path"))
            and r.get("is_public") is True
        )
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, lo, hi):
        self._range = (lo, hi)
        return self

    def execute(self):
        matched = [r for r in self._rows if all(p(r) for p in self._preds)]
        total = len(matched)
        page = matched
        if self._range is not None:
            lo, hi = self._range
            page = matched[lo:hi + 1]
        elif self._limit is not None:
            page = matched[:self._limit]
        output = [dict(r) for r in page]
        if getattr(self, "_practice_group_alias", False):
            for row in output:
                row["practice_group"] = (row.get("metadata") or {}).get("practice_group")
        return _Res(output, total if self._exact else None)


class _FakeSB:
    def __init__(self, tables):
        self.tables = tables

    def table(self, name):
        if name == "listening_public_practice_catalog":
            rows = []
            for paper in self.tables.get("listening_tests", []):
                if paper.get("status") != "published" or paper.get("is_public") is not True:
                    continue
                references = [{
                    "mock_exam_id": exam["id"], "paper_revision": paper["mock_content_revision"],
                    "dependency_revision": exam["dependency_revision"],
                } for exam in self.tables.get("mock_exams", [])
                    if exam.get("listening_test_id") == paper["id"]
                    and (exam.get("status") == "draft"
                         or (exam.get("status") == "published" and exam.get("active_section") != "done"))]
                references.sort(key=lambda ref: ref["mock_exam_id"])
                approval = paper.get("approved_public_overlap") or {}
                if references and not (
                    approval.get("actor_id") and approval.get("reason")
                    and approval.get("references") == references
                    and approval.get("paper_revision") == paper["mock_content_revision"]
                ):
                    continue
                rows.append(paper)
            return _Query(rows)
        return _Query(self.tables.get(name, []))


def _test_row(i, kind, **over):
    row = {
        "id": f"t{i}", "test_id": f"ILR-{i}", "title": f"Test {i}",
        "test_type": kind, "status": "published", "exam_only": False,
        "is_public": True,
        "policy_revision": 0, "mock_content_revision": 0,
        "full_audio_storage_path": f"a/{i}.mp3",
        "assembled_audio_storage_path": None,
        "created_at": f"2026-01-{i:02d}", "metadata": {},
        "band_target": None, "themes": {}, "accent_profile": [],
        "audio_assembly_mode": None,
        "scoring_policy": "diagnostic",
    }
    row.update(over)
    return row


def _dataset():
    tests = (
        [_test_row(i, "full") for i in range(1, 6)]                       # 5 full
        + [_test_row(i, "mini") for i in range(6, 9)]                     # 3 mini
        + [_test_row(i, "drill") for i in range(9, 11)]                   # 2 drill
        # Excluded by each of the four filters, one row apiece:
        + [_test_row(20, "full", status="draft")]
        + [_test_row(21, "full", exam_only=True, is_public=False)]
        + [_test_row(22, "full", full_audio_storage_path=None)]           # no audio
        + [_test_row(23, "full")]                                         # reserved
        # Assembled-only audio still counts (the list endpoint accepts either).
        + [_test_row(24, "mini", full_audio_storage_path=None,
                     assembled_audio_storage_path="b/24.mp3")]
    )
    content = [
        {"id": "c1", "status": "published", "audio_storage_path": "c1.mp3"},
        {"id": "c2", "status": "published", "audio_storage_path": "c2.mp3"},
        {"id": "c3", "status": "draft", "audio_storage_path": "c3.mp3"},
        {"id": "c4", "status": "published", "audio_storage_path": "c4.mp3", "source_type": "programme_form"},
    ]
    seg = [{"idx": 0, "start_sec": 0, "end_sec": 3, "transcript": "hi"}]
    exercises = [
        {"id": "e1", "content_id": "c1", "exercise_type": "dictation",
         "status": "published", "segments": seg, "payload": {}},
        {"id": "e2", "content_id": "c2", "exercise_type": "dictation",
         "status": "published", "segments": seg, "payload": {}},
        {"id": "e3", "content_id": "c1", "exercise_type": "mcq",
         "status": "draft", "segments": [], "payload": {"questions": [{"q": 1}]}},
        {"id": "e4", "content_id": "c3", "exercise_type": "gist",
         "status": "published", "segments": [], "payload": {"model_answer": "m"}},
        # Published, but never curated: `_ensure_dictation_exercise` inserts
        # exactly this shape on a user's first attempt. The page cannot run it.
        {"id": "e5", "content_id": "c2", "exercise_type": "true_false",
         "status": "published", "segments": [], "payload": {}},
    ]
    return {
        "listening_tests": tests,
        "listening_content": content,
        "listening_exercises": exercises,
        "listening_test_attempts": [],
        "mock_exams": [{"id": "reserved-23", "status": "draft", "listening_test_id": "t23",
                        "dependency_revision": "synthetic-mock-revision-1"}],
    }


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _patched(fn):
    from routers import listening as mod
    with patch.object(mod, "supabase_admin", _FakeSB(_dataset())), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        return fn(mod)


# ── Tests ────────────────────────────────────────────────────────────────────


def test_overview_counts_published_audio_ready_tests():
    out = _patched(lambda m: _run(m.listening_overview(authorization="Bearer x")))
    # full: 5 base; protected mock, draft/private/no-audio drop out.
    # mini: 3 + the assembled-only row.
    assert out["tests"] == {"full": 5, "mini": 4, "drill": 2, "practice": 0}


def test_ielts_programme_description_explains_practice_without_internal_jargon():
    from routers import listening as mod

    description = mod._PROGRAMME_COPY["ielts-listening-practice"]["description"]
    assert "đối chiếu từng câu" in description
    assert "không tính band IELTS" in description
    assert "report-only" not in description


def test_explicit_programme_filter_returns_only_report_only_practice_forms():
    from routers import listening as mod

    tables = _dataset()
    tables["listening_tests"].extend([
        _test_row(
            30,
            "practice",
            programme_id="general-listening-practice",
            scoring_policy="report_only",
            listening_lesson_id="lesson-1",
            source_form_id="form-1",
            form_purpose="practice",
            replay_policy="allowed",
            support_policy="separate_mode",
            claim_policy="report_only_no_band_cefr_mastery_or_full_progression_claim",
            source_item_count=6,
        ),
        _test_row(
            31,
            "practice",
            programme_id="ielts",
            scoring_policy="diagnostic",
        ),
    ])
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        result = _run(mod.list_published_listening_tests(
            programme_id="general-listening-practice",
            test_type=None,
            practice_group=None,
            limit=20,
            offset=0,
            authorization="Bearer x",
        ))

    assert result["total"] == 1
    assert result["items"][0]["scoring_policy"] == "report_only"
    assert result["items"][0]["source_form_id"] == "form-1"


def test_programme_progress_ignores_expired_resume_and_keeps_submitted_history():
    from routers import listening as mod

    now = datetime.now(timezone.utc)
    rows = [
        {
            "id": "expired",
            "user_id": "u",
            "test_id": "t-programme",
            "status": "in_progress",
            "resume_expires_at": (now - timedelta(minutes=1)).isoformat(),
            "created_at": now.isoformat(),
        },
        {
            "id": "submitted",
            "user_id": "u",
            "test_id": "t-programme",
            "status": "submitted",
            "resume_expires_at": (now - timedelta(days=1)).isoformat(),
            "created_at": (now - timedelta(hours=2)).isoformat(),
        },
    ]
    with patch.object(mod, "supabase_admin", _FakeSB({"listening_test_attempts": rows})):
        states, partial = mod._programme_attempt_state(
            "u", [{"id": "t-programme"}],
        )
    assert partial is False
    assert states["t-programme"]["completed"]["id"] == "submitted"
    assert "in_progress" not in states["t-programme"]


def test_programme_progress_excludes_class_and_mock_attempts_from_free_hub():
    from routers import listening as mod

    now = datetime.now(timezone.utc).isoformat()
    rows = [
        {
            "id": "assigned", "user_id": "u", "test_id": "t-programme",
            "status": "in_progress", "resume_expires_at": now,
            "created_at": now, "class_assignment_item_id": "item-1",
            "sitting_id": None,
        },
        {
            "id": "mock", "user_id": "u", "test_id": "t-mock",
            "status": "in_progress", "resume_expires_at": now,
            "created_at": now, "class_assignment_item_id": None,
            "sitting_id": "sitting-1",
        },
        {
            "id": "free", "user_id": "u", "test_id": "t-programme",
            "status": "submitted", "resume_expires_at": None,
            "created_at": now, "class_assignment_item_id": None,
            "sitting_id": None,
        },
    ]
    with patch.object(mod, "supabase_admin", _FakeSB({"listening_test_attempts": rows})):
        states, partial = mod._programme_attempt_state(
            "u", [{"id": "t-programme"}, {"id": "t-mock"}],
        )
    assert partial is False
    assert states == {"t-programme": {
        "completed": {**rows[2], "assisted": False},
        "independent_completed": {**rows[2], "assisted": False},
    }}


def test_programme_progress_keeps_independent_completion_after_assisted_retake():
    from routers import listening as mod

    now = datetime.now(timezone.utc).isoformat()
    rows = [
        {"id": "assisted-retake", "user_id": "u", "test_id": "t-programme",
         "status": "submitted", "created_at": now,
         "class_assignment_item_id": None, "sitting_id": None},
        {"id": "independent-first", "user_id": "u", "test_id": "t-programme",
         "status": "submitted", "created_at": now,
         "class_assignment_item_id": None, "sitting_id": None},
    ]
    tables = {
        "listening_test_attempts": rows,
        "listening_programme_feedback_reveals": [
            {"id": "reveal-1", "attempt_id": "assisted-retake", "q_num": 1},
        ],
    }
    with patch.object(mod, "supabase_admin", _FakeSB(tables)):
        states, partial = mod._programme_attempt_state("u", [{"id": "t-programme"}])
    assert partial is False
    assert states["t-programme"]["completed"]["id"] == "assisted-retake"
    assert states["t-programme"]["completed"]["assisted"] is True
    assert states["t-programme"]["independent_completed"]["id"] == "independent-first"


def test_programme_retake_preserves_completion_history_and_resume():
    from routers import listening as mod

    now = datetime.now(timezone.utc)
    tables = {
        "listening_content_packages": [{
            "id": "pkg", "programme_id": "general-listening-practice",
            "title": "General", "status": "published",
        }],
        "listening_lessons": [{
            "id": "lesson", "programme_id": "general-listening-practice",
            "status": "published",
        }],
        "listening_tests": [{
            "id": "form", "title": "Form 1",
            "programme_id": "general-listening-practice",
            "listening_lesson_id": "lesson", "source_item_count": 4,
            "created_at": now.isoformat(), "status": "published",
            "is_public": True, "scoring_policy": "report_only",
        }],
        "listening_test_attempts": [{
            "id": "retake", "user_id": "u", "test_id": "form",
            "status": "in_progress", "answers": [{"user_answer": "A"}],
            "created_at": now.isoformat(),
            "resume_expires_at": (now + timedelta(hours=1)).isoformat(),
            "class_assignment_item_id": None, "sitting_id": None,
        }, {
            "id": "completed", "user_id": "u", "test_id": "form",
            "status": "submitted", "answers": [],
            "result_summary": {"checked_count": 2, "correct_count": 1},
            "created_at": (now - timedelta(hours=1)).isoformat(),
            "submitted_at": (now - timedelta(hours=1)).isoformat(),
            "resume_expires_at": None,
            "class_assignment_item_id": None, "sitting_id": None,
        }],
    }
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        cards, resume, recent, partial = mod._load_programme_overview("u")
        completed_lessons = _run(mod.list_listening_programme_lessons(
            "general-listening-practice",
            progress="completed",
            limit=24,
            offset=0,
            authorization="Bearer x",
        ))

    assert partial is False
    assert cards[0]["completed_form_count"] == 1
    assert cards[0]["in_progress_form_count"] == 1
    assert resume["attempt_id"] == "retake"
    assert recent[0]["attempt_id"] == "completed"
    assert completed_lessons["total"] == 1
    assert completed_lessons["items"][0]["completed_form_count"] == 1
    assert completed_lessons["items"][0]["in_progress_form_count"] == 1


def test_programme_activity_time_orders_valid_iso_and_sends_malformed_last():
    from routers import listening as mod

    recent = {"submitted_at": "2026-09-21T08:00:00Z"}
    older = {"submitted_at": "2026-09-20T08:00:00+00:00"}
    malformed = {"submitted_at": "not-a-date"}
    assert mod._programme_attempt_time(recent, "submitted_at") > mod._programme_attempt_time(
        older, "submitted_at",
    )
    assert mod._programme_attempt_time(malformed, "submitted_at") == 0.0


def test_overview_counts_only_published_exercises_on_published_content():
    out = _patched(lambda m: _run(m.listening_overview(authorization="Bearer x")))
    modes = out["exercise_modes"]
    assert modes["dictation"] == 2, "two published dictations on published content"
    assert modes["mcq"] == 0, "a draft exercise must not be counted"
    assert modes["gist"] == 0, "a published exercise on DRAFT content must not be counted"
    assert modes["true_false"] == 0, "published but uncurated (empty payload) is not runnable"
    # Every known mode is reported, so the client can rely on the key existing.
    assert set(modes) == {
        "dictation", "gist", "true_false", "mcq", "mini_test", "programme_form",
    }


@pytest.mark.parametrize("row,ready", [
    ({"exercise_type": "dictation", "segments": [{"idx": 0}], "payload": {}}, True),
    ({"exercise_type": "dictation", "segments": [], "payload": {}}, False),
    ({"exercise_type": "dictation", "segments": None, "payload": {}}, False),
    ({"exercise_type": "true_false", "segments": [], "payload": {"statements": [1]}}, True),
    ({"exercise_type": "true_false", "segments": [], "payload": {"statements": []}}, False),
    ({"exercise_type": "true_false", "segments": [], "payload": {}}, False),
    ({"exercise_type": "mcq", "segments": [], "payload": {"questions": [1]}}, False),
    ({"exercise_type": "mcq", "segments": [], "payload": {
        "questions": [{"q_num": 1, "prompt": "Q1", "options": ["A", "B", "C", "D"], "answer": "A"}],
    }}, False),
    ({"exercise_type": "mcq", "segments": [], "payload": {
        "questions": [{"idx": 0, "stem": "What did the speaker say?", "options": ["One", "Two", "Three", "Four"], "answer_idx": 1}],
    }}, True),
    ({"exercise_type": "programme_form", "segments": [], "payload": {
        "variant": "programme_form_v1", "questions": [{"q_num": 1}],
    }}, True),
    ({"exercise_type": "mcq", "segments": [], "payload": {}}, False),
    # Gist renders without a rubric but 422s at SUBMIT, after the learner has
    # written their summary — readiness follows the grader, not the page.
    ({"exercise_type": "gist", "segments": [], "payload": {"model_answer": "x"}}, True),
    ({"exercise_type": "gist", "segments": [], "payload": {"model_answer": "  "}}, False),
    ({"exercise_type": "gist", "segments": [], "payload": {"prompt_text": "q"}}, False),
    ({"exercise_type": "gist", "segments": [], "payload": {}}, False),
    # A malformed payload must not crash the availability scan.
    ({"exercise_type": "mcq", "segments": [], "payload": None}, False),
    ({"exercise_type": "mcq", "segments": [], "payload": "junk"}, False),
    ({"exercise_type": "mini_test", "segments": [], "payload": {}}, False),
    ({"exercise_type": "wat", "segments": [], "payload": {}}, False),
])
def test_exercise_readiness_mirrors_what_each_mode_page_requires(row, ready):
    """Published != runnable.

    `_ensure_dictation_exercise` publishes a dictation row with no segments on
    a user's first attempt, and listening-dictation.js then refuses it. If
    availability ignored that, the browse card would offer a link straight into
    "Bài này chưa được phân câu" — the dead end this module removed.
    """
    from routers import listening as mod
    assert mod._exercise_is_ready(row) is ready


def test_overview_reports_published_content_count():
    out = _patched(lambda m: _run(m.listening_overview(authorization="Bearer x")))
    assert out["content"] == 2


@pytest.mark.parametrize("kind", ["full", "mini", "drill"])
def test_counts_consistent_with_list(kind):
    """The headline invariant: a tile's number is what its page will show.

    If these ever diverge, the landing advertises material the list page
    filters out — the regression this endpoint exists to prevent.
    """
    def both(m):
        ov = _run(m.listening_overview(authorization="Bearer x"))
        listed = _run(m.list_published_listening_tests(
            test_type=kind, limit=100, offset=0, authorization="Bearer x"))
        return ov["tests"][kind], len(listed["items"])

    count, listed = _patched(both)
    assert count == listed, f"{kind}: overview says {count}, list returns {listed}"


def test_a_no_audio_row_early_in_the_order_does_not_shorten_the_page():
    """Regression: audio-readiness must be filtered in SQL, before paging.

    It used to be a Python post-filter over the already-paged result. A
    published-but-audioless row sitting inside page 1 was fetched, then
    dropped — so a page of `limit=3` returned 2 items while /overview counted
    over the whole filtered set. The badge and the page disagreed, which is
    exactly the promise the count-driven landing makes.
    """
    from routers import listening as mod

    tables = _dataset()
    # Put the audioless row FIRST so a post-filter would eat a page slot.
    tables["listening_tests"].insert(0, _test_row(30, "full", full_audio_storage_path=None))

    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        page = _run(mod.list_published_listening_tests(
            test_type="full", limit=3, offset=0, authorization="Bearer x"))

    assert len(page["items"]) == 3, "a full page must not be shortened by a dropped row"
    assert all(i["id"] != "t30" for i in page["items"])


@pytest.mark.parametrize("approved_overlap", [False, True])
def test_protected_public_mock_requires_explicit_current_overlap_for_catalog(approved_overlap):
    tables = _dataset()
    paper = next(row for row in tables["listening_tests"] if row["id"] == "t23")
    if approved_overlap:
        paper["approved_public_overlap"] = {
            "actor_id": "synthetic-reviewer", "reason": "Synthetic explicit overlap fixture",
            "paper_revision": 0,
            "references": [{"mock_exam_id": "reserved-23", "paper_revision": 0,
                            "dependency_revision": "synthetic-mock-revision-1"}],
        }
    def both(mod):
        overview = _run(mod.listening_overview(authorization="Bearer x"))
        listed = _run(mod.list_published_listening_tests(
            test_type="full", limit=100, offset=0, authorization="Bearer x"))
        return overview["tests"]["full"], listed["items"]
    count, listed = _with(tables, both)
    assert count == len(listed) == (6 if approved_overlap else 5)
    assert ("t23" in {row["id"] for row in listed}) is approved_overlap


def test_stale_overlap_cannot_keep_changed_paper_in_public_catalog():
    tables = _dataset()
    paper = next(row for row in tables["listening_tests"] if row["id"] == "t23")
    paper["mock_content_revision"] = 1
    paper["approved_public_overlap"] = {
        "actor_id": "synthetic-reviewer", "reason": "Synthetic obsolete overlap fixture",
        "paper_revision": 0,
        "references": [{"mock_exam_id": "reserved-23", "paper_revision": 0,
                        "dependency_revision": "synthetic-mock-revision-1"}],
    }
    listed = _with(tables, lambda mod: _run(mod.list_published_listening_tests(
        test_type="full", limit=100, offset=0, authorization="Bearer x")))
    assert listed["total"] == 5
    assert "t23" not in {row["id"] for row in listed["items"]}


def test_published_content_ids_pages_past_the_1000_row_cap():
    """PostgREST caps a bare select at 1000 rows. The helper must page, or the
    library tile silently under-counts once the corpus grows."""
    from routers import listening as mod
    rows = [{"id": f"c{i}", "status": "published"} for i in range(2500)]
    with patch.object(mod, "supabase_admin", _FakeSB({"listening_content": rows})):
        assert len(mod._published_content_ids()) == 2500


def test_blank_audio_path_is_not_audio_ready(tmp_path=None):
    """`''` is not NULL. A bare `not.is.null` would count the row in SQL while
    the Python guard and the URL signer both treat it as missing — the exact
    count-vs-list gap this endpoint exists to close."""
    from routers import listening as mod

    tables = _dataset()
    tables["listening_tests"].append(
        _test_row(31, "full", full_audio_storage_path="",
                  assembled_audio_storage_path=""))
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        ov = _run(mod.listening_overview(authorization="Bearer x"))
        listed = _run(mod.list_published_listening_tests(
            test_type="full", limit=100, offset=0, authorization="Bearer x"))

    assert ov["tests"]["full"] == 5, "a blank path is not audio"
    assert len(listed["items"]) == 5
    assert all(i["id"] != "t31" for i in listed["items"])


# ── practice library (Luyện nhanh: one library, three tabs) ──────────────────


def _practice_row(i, group, **over):
    r = _test_row(i, "practice")
    r["metadata"] = {"practice_group": group, "trap": "Number Confusion"}
    r.update(over)
    return r


def _practice_dataset():
    t = _dataset()
    t["listening_tests"] += [
        _practice_row(40, "trap"), _practice_row(41, "trap"),
        _practice_row(42, "section"),
        _practice_row(43, "curated"), _practice_row(44, "curated"),
        _practice_row(45, "trap", status="draft"),          # excluded
        _practice_row(46, "trap", full_audio_storage_path=""),  # blank path
    ]
    return t


def _with(tables, fn):
    from routers import listening as mod
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        return fn(mod)


def test_overview_counts_practice_and_its_tabs():
    out = _with(_practice_dataset(),
                lambda m: _run(m.listening_overview(authorization="Bearer x")))
    assert out["tests"]["practice"] == 5, "draft + blank-path rows must not count"
    assert out["practice_groups"] == {"trap": 2, "section": 1, "curated": 2}


def test_practice_tab_counts_sum_to_the_library_count():
    """The tile shows the library total and each tab shows its own count; if
    they disagreed, one of the two would be lying about the same rows."""
    out = _with(_practice_dataset(),
                lambda m: _run(m.listening_overview(authorization="Bearer x")))
    assert sum(out["practice_groups"].values()) == out["tests"]["practice"]


def test_practice_groups_absent_when_library_is_empty():
    out = _patched(lambda m: _run(m.listening_overview(authorization="Bearer x")))
    assert out["tests"]["practice"] == 0
    assert out["practice_groups"] == {}


def test_list_filters_practice_by_group():
    def go(m):
        return _run(m.list_published_listening_tests(
            test_type="practice", practice_group="trap",
            limit=100, offset=0, authorization="Bearer x"))
    got = _with(_practice_dataset(), go)
    assert [i["id"] for i in got["items"]] == ["t40", "t41"]
    assert all(i["practice_group"] == "trap" for i in got["items"])


def test_practice_without_group_returns_the_whole_library():
    def go(m):
        return _run(m.list_published_listening_tests(
            test_type="practice", practice_group=None,
            limit=100, offset=0, authorization="Bearer x"))
    assert len(_with(_practice_dataset(), go)["items"]) == 5


def test_other_libraries_ignore_practice_group():
    """A stray `practice_group` must not silently narrow the Cambridge list."""
    def go(m):
        return _run(m.list_published_listening_tests(
            test_type="full", practice_group="trap",
            limit=100, offset=0, authorization="Bearer x"))
    assert len(_with(_practice_dataset(), go)["items"]) == 5


def test_practice_is_a_valid_test_type():
    def go(m):
        return _run(m.list_published_listening_tests(
            test_type="practice", practice_group=None,
            limit=10, offset=0, authorization="Bearer x"))
    _with(_practice_dataset(), go)          # must not raise 422


@pytest.mark.parametrize("approved_overlap", [False, True])
def test_practice_tab_counts_exclude_protected_mock_without_current_reviewed_overlap(approved_overlap):
    """The catalog and tab counts agree for confidential and reviewed overlap."""
    tables = _practice_dataset()
    paper = _practice_row(47, "trap")
    tables["listening_tests"].append(paper)
    tables["mock_exams"].append({"id": "reserved-47", "status": "draft", "listening_test_id": "t47",
                                 "dependency_revision": "synthetic-mock-revision-1"})
    if approved_overlap:
        paper["approved_public_overlap"] = {
            "actor_id": "synthetic-reviewer", "reason": "Synthetic reviewed practice overlap",
            "paper_revision": 0,
            "references": [{"mock_exam_id": "reserved-47", "paper_revision": 0,
                            "dependency_revision": "synthetic-mock-revision-1"}],
        }
    from routers import listening as mod
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "_require_auth", AsyncMock(return_value={"id": "u"})):
        ov = _run(mod.listening_overview(authorization="Bearer x"))
        listed = _run(mod.list_published_listening_tests(
            test_type="practice", practice_group="trap",
            limit=100, offset=0, authorization="Bearer x"))

    assert ov["practice_groups"]["trap"] == len(listed["items"]) == (3 if approved_overlap else 2)


def test_admin_list_hides_the_practice_bank_by_default():
    """The mock-exam picker calls this newest-first with no type filter. A few
    hundred imported practice items would fill page one and bury the Cambridge
    papers an admin needs to assign."""
    from routers import listening as mod
    tables = _practice_dataset()
    with patch.object(mod, "supabase_admin", _FakeSB(tables)), \
         patch.object(mod, "require_admin", AsyncMock(return_value={"id": "a"})):
        default = _run(mod.admin_list_listening_tests(
            status="all", search="", test_type="exam",
            limit=100, offset=0, authorization="Bearer x"))
        bank = _run(mod.admin_list_listening_tests(
            status="all", search="", test_type="practice",
            limit=100, offset=0, authorization="Bearer x"))
        every = _run(mod.admin_list_listening_tests(
            status="all", search="", test_type="all",
            limit=100, offset=0, authorization="Bearer x"))

    kinds = {t["test_type"] for t in default["items"]}
    assert "practice" not in kinds, "practice must not appear in the default admin list"
    assert kinds <= {"full", "mini", "drill"}
    assert all(t["test_type"] == "practice" for t in bank["items"])
    assert len(every["items"]) == len(default["items"]) + len(bank["items"])


def test_overview_counts_all_pages_and_restricts_exercise_payload_reads():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_tests'] = [_test_row(i, 'practice', metadata={'practice_group': 'trap'}) for i in range(1, 2102)]
    tables['mock_exams'] = []
    reads = []

    class TrackedSB(_FakeSB):
        def table(self, name):
            query = super().table(name)
            execute = query.execute
            def tracked_execute():
                result = execute()
                reads.append((name, result.data))
                return result
            query.execute = tracked_execute
            return query

    tables['listening_exercises'].append({'id': 'large-source', 'content_id': 'c4', 'exercise_type': 'programme_form', 'status': 'published', 'payload': {'variant': 'programme_form_v1', 'questions': [{'q_num': 1}]}})
    with patch.object(mod, 'supabase_admin', TrackedSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _run(mod.listening_overview(authorization='Bearer x'))
    assert result['tests']['practice'] == 2101
    assert result['practice_groups'] == {'trap': 2101}
    assert result['playable_content'] == 2
    assert all(row['content_id'] != 'c4' for name, rows in reads if name == 'listening_exercises' for row in rows)


def test_overview_reads_in_parallel_without_blocking_event_loop():
    import threading
    from routers import listening as mod
    barrier = threading.Barrier(3, timeout=2)
    main_thread = threading.get_ident()
    def read(result):
        assert threading.get_ident() != main_thread
        barrier.wait()
        return result
    with patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})), \
         patch.object(mod, '_published_test_counts', lambda: read(({'full': 1}, {}, {'public-test'}))), \
         patch.object(mod, '_published_library_counts', lambda: read(([{'id': 'section', 'test_id': 'public-test'}], {}, set()))), \
         patch.object(mod, '_load_programme_overview', lambda uid: read(([], None, [], False))):
        result = _run(mod.listening_overview(authorization='Bearer x'))
    assert result['playable_content'] == 1
    assert result['tests'] == {'full': 1}


def _browse(mod):
    return _run(mod.list_listening_content(accent_tag=None, cefr_level=None, ielts_section=None, limit=24, offset=0, authorization='Bearer x'))


def test_browse_links_only_audio_ready_public_parent_tests():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [
        {'id': 'drill-section', 'status': 'published', 'test_id': 't9'},
        {'id': 'protected-section', 'status': 'published', 'test_id': 't23'},
        {'id': 'no-audio-section', 'status': 'published', 'test_id': 't22'},
        {'id': 'standalone', 'status': 'published', 'audio_storage_path': 'standalone.mp3'},
    ]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _browse(mod)
        overview = _run(mod.listening_overview(authorization='Bearer x'))
    rows = {row['id']: row for row in result['items']}
    assert rows['drill-section']['practice_test_id'] == 't9'
    assert rows['drill-section']['practice_test_type'] == 'drill'
    assert set(rows) == {'drill-section'}
    assert result['total'] == 1
    assert all('test_id' not in row for row in rows.values())
    assert overview['playable_content'] == 1


def test_browse_parent_lookup_error_is_not_claimed_as_no_exercises():
    from routers import listening as mod
    class FailedParentSB(_FakeSB):
        def table(self, name):
            if name == 'listening_public_practice_catalog':
                raise RuntimeError('unavailable')
            return super().table(name)
    tables = {'listening_content': [{'id': 'section', 'status': 'published', 'test_id': 'parent'}], 'listening_exercises': []}
    with patch.object(mod, 'supabase_admin', FailedParentSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        with pytest.raises(HTTPException) as error:
            _browse(mod)
    assert error.value.status_code == 503


def test_browse_excludes_unlaunchable_sections_before_count_and_pagination():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [
        {'id': 'protected-newest', 'status': 'published', 'test_id': 't23'},
        {'id': 'missing-audio-newest', 'status': 'published', 'test_id': 't22'},
        {'id': 'public', 'status': 'published', 'test_id': 't9'},
        {'id': 'standalone', 'status': 'published', 'audio_storage_path': 'standalone.mp3'},
    ]
    tables['listening_exercises'] = [{'id': 'gist', 'content_id': 'standalone', 'status': 'published', 'exercise_type': 'gist', 'payload': {'model_answer': 'Ready standalone'}}]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        pages = [_run(mod.list_listening_content(accent_tag=None, cefr_level=None, ielts_section=None, limit=1, offset=offset, authorization='Bearer x')) for offset in (0, 1)]
    assert [page['items'][0]['id'] for page in pages] == ['public', 'standalone']
    assert [page['total'] for page in pages] == [2, 2]


def test_browse_preserves_published_standalone_modes_without_exposing_reserved_parent():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [{'id': 'authored', 'status': 'published', 'audio_storage_path': 'authored.mp3', 'test_id': 't23'}]
    tables['listening_exercises'] = [{'id': 'gist', 'content_id': 'authored', 'status': 'published', 'exercise_type': 'gist', 'payload': {'model_answer': 'Published standalone summary'}}]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _browse(mod)
    assert result['total'] == 1
    assert result['items'][0]['available_modes'] == ['gist']
    assert result['items'][0]['practice_test_id'] is None


def test_browse_metadata_paging_does_not_fill_page_with_reserved_sections():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [{'id': f'reserved-{n}', 'status': 'published', 'test_id': 't23'} for n in range(2101)] + [
        {'id': 'public', 'status': 'published', 'test_id': 't9'},
        {'id': 'standalone', 'status': 'published', 'audio_storage_path': 'standalone.mp3', 'ielts_section': 4},
    ]
    tables['listening_exercises'] = [{'id': 'gist', 'content_id': 'standalone', 'status': 'published', 'exercise_type': 'gist', 'payload': {'model_answer': 'Ready standalone'}}]
    class BoundedSB(_FakeSB):
        def table(self, name):
            query = super().table(name)
            original = query.in_
            def bounded(column, values):
                assert len(values) <= 100
                return original(column, values)
            query.in_ = bounded
            return query
    with patch.object(mod, 'supabase_admin', BoundedSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _run(mod.list_listening_content(accent_tag=None, cefr_level=None, ielts_section=None, limit=1, offset=1, authorization='Bearer x'))
        filtered = _run(mod.list_listening_content(accent_tag=None, cefr_level=None, ielts_section=4, limit=1, offset=0, authorization='Bearer x'))
    assert result['total'] == 2
    assert [row['id'] for row in result['items']] == ['standalone']
    assert filtered['total'] == 1
    assert [row['id'] for row in filtered['items']] == ['standalone']


def test_browse_standalone_mode_lookup_failure_remains_unknown():
    from routers import listening as mod
    tables = {'listening_content': [{'id': 'standalone', 'status': 'published', 'audio_storage_path': 'standalone.mp3'}]}
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})), patch.object(mod, '_published_content_modes', side_effect=RuntimeError('unavailable')):
        with pytest.raises(HTTPException) as error:
            _browse(mod)
    assert error.value.status_code == 503


def test_browse_excludes_published_standalone_without_a_ready_exercise():
    from routers import listening as mod
    tables = {'listening_content': [{'id': 'unfinished', 'status': 'published', 'audio_storage_path': 'unfinished.mp3'}], 'listening_exercises': [{'id': 'empty-mcq', 'content_id': 'unfinished', 'status': 'published', 'exercise_type': 'mcq', 'payload': {'questions': []}}]}
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _browse(mod)
    assert result['total'] == 0
    assert result['items'] == []


def test_browse_known_public_parent_remains_launchable_when_modes_lookup_fails():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [{'id': 'public', 'status': 'published', 'test_id': 't9'}]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})), patch.object(mod, '_published_content_modes', side_effect=RuntimeError('unavailable')):
        result = _browse(mod)
    assert result['total'] == 1
    assert result['modes_lookup_failed'] is True
    assert result['items'][0]['available_modes'] is None
    assert result['items'][0]['practice_test_id'] == 't9'


@pytest.mark.parametrize("audio_path", [None, "", "   "])
def test_browse_and_overview_exclude_ready_standalone_without_audio(audio_path):
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [
        {'id': 'missing-audio', 'status': 'published', 'audio_storage_path': audio_path},
        {'id': 'ready', 'status': 'published', 'audio_storage_path': 'ready.mp3'},
    ]
    tables['listening_exercises'] = [
        {'id': content_id, 'content_id': content_id, 'status': 'published',
         'exercise_type': 'gist', 'payload': {'model_answer': 'Ready summary'}}
        for content_id in ('missing-audio', 'ready')
    ]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _run(mod.list_listening_content(accent_tag=None, cefr_level=None, ielts_section=None, limit=1, offset=0, authorization='Bearer x'))
        overview = _run(mod.listening_overview(authorization='Bearer x'))
    assert result['total'] == 1
    assert [row['id'] for row in result['items']] == ['ready']
    assert result['items'][0]['available_modes'] == ['gist']
    assert overview['playable_content'] == 1
    assert overview['exercise_modes']['gist'] == 1


def test_browse_keeps_public_parent_but_hides_audio_missing_standalone_modes():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [{'id': 'section', 'test_id': 't9', 'status': 'published', 'audio_storage_path': None}]
    tables['listening_exercises'] = [{'id': 'gist', 'content_id': 'section', 'status': 'published', 'exercise_type': 'gist', 'payload': {'model_answer': 'Ready summary'}}]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _browse(mod)
        overview = _run(mod.listening_overview(authorization='Bearer x'))
    assert result['total'] == 1
    assert result['items'][0]['practice_test_id'] == 't9'
    assert result['items'][0]['available_modes'] == []
    assert overview['playable_content'] == 1
    assert overview['exercise_modes']['gist'] == 0


def test_browse_hides_exam_shaped_mcq_mode_while_keeping_openable_parent():
    from routers import listening as mod
    tables = _dataset()
    tables['listening_content'] = [{'id': 'section', 'test_id': 't9', 'status': 'published', 'audio_storage_path': 's.mp3'}]
    tables['listening_exercises'] = [{
        'id': 'mcq-exam', 'content_id': 'section', 'status': 'published',
        'exercise_type': 'mcq',
        'payload': {'questions': [{'q_num': 1, 'prompt': 'Exam prompt', 'options': ['A', 'B', 'C', 'D'], 'answer': 'A'}]},
    }]
    with patch.object(mod, 'supabase_admin', _FakeSB(tables)), patch.object(mod, '_require_auth', AsyncMock(return_value={'id': 'u'})):
        result = _browse(mod)
        overview = _run(mod.listening_overview(authorization='Bearer x'))
    assert result['total'] == 1
    assert result['items'][0]['practice_test_id'] == 't9'
    assert result['items'][0]['available_modes'] == []
    assert overview['exercise_modes']['mcq'] == 0
