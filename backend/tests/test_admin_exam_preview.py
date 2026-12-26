"""Xem trước đề bằng ĐÚNG giao diện chữa bài của học viên (Đợt 2).

An admin has to be able to check a paper before it becomes an exam — the
questions, the answer key, the explanations, and for Listening the audio. The
existing admin reading preview is a data-verification table, not what the
student sees, and there was nothing at all for Listening.

TWO PROPERTIES DECIDE WHETHER THIS IS ANY GOOD:

  1. It renders the SAME payload the student page renders. A second, admin-only
     renderer drifts from the real one, and then the preview stops answering the
     only question it exists to answer. So the student review builder is SHARED,
     not copied.
  2. It creates NOTHING. A preview that consumes an attempt slot, or appears in
     somebody's history, is a trap for the admin using it.
"""

from __future__ import annotations

import inspect
import re
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]


def _src(rel: str) -> str:
    return (BACKEND / rel).read_text(encoding="utf-8")


# ── The builder is shared, not duplicated ─────────────────────────────


def test_the_student_review_body_was_extracted_not_copied(monkeypatch):
    """If the preview rebuilt the payload itself, the two would drift silently.
    For Reading (711 PR 2), prove by execution that both the student review
    route and the admin preview route return the payload produced by the single
    shared ``_assemble_reading_review`` builder. Listening keeps its delegation
    check until it is similarly refactored."""
    import asyncio
    import uuid
    from types import SimpleNamespace
    import routers.admin_reading as AR
    import routers.listening as L
    import routers.reading_student as R
    from services import review_notes

    # Listening half (unchanged).
    src = inspect.getsource(L.get_listening_test_attempt_review)
    pattern = r"review\s*=\s*(?:await\s+asyncio\.to_thread\(\s*_assemble_listening_review\s*,|_assemble_listening_review\()\s*attempt\s*,\s*attempt_id"
    assert re.search(pattern, src), L.get_listening_test_attempt_review.__name__
    assert src.count("_assemble_listening_review") == 1
    assert src.rstrip().endswith("return review")

    # Reading half (behavioural, 711 PR 2).
    attempt_id = uuid.uuid4()
    test_uuid = "11111111-1111-1111-1111-111111111111"
    user_id = "00000000-0000-0000-0000-0000000000a1"
    sentinel_calls = []

    def fake_assemble(attempt, aid, **kwargs):
        sentinel_calls.append((attempt.get("_admin_preview", False), aid))
        return {"sentinel": "shared-reading-builder", "preview_flag": bool(attempt.get("_admin_preview"))}

    class _Query:
        def __init__(self, rows):
            self._rows = rows

        def select(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def in_(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self): return SimpleNamespace(data=self._rows)

    class _FakeDB:
        def table(self, name):
            if name == "reading_tests":
                return _Query([{"id": test_uuid, "module": "academic"}])
            return _Query([])

    async def fake_auth(_auth): return {"id": user_id, "email": "s@example.com"}
    async def fake_not_admin(_auth): return False
    async def fake_require_admin(_auth): return {"id": "admin-1"}

    monkeypatch.setattr(R, "_optional_auth", fake_auth)
    monkeypatch.setattr(R, "_is_admin", fake_not_admin)
    monkeypatch.setattr(R, "_fetch_attempt_owned", lambda *_a, **_k: {
        "id": str(attempt_id), "test_id": test_uuid, "user_id": user_id, "status": "submitted", "grading_details": [],
    })
    monkeypatch.setattr(R, "_assemble_reading_review", fake_assemble)
    monkeypatch.setattr(review_notes, "my_flagged_q_nums", lambda *_a, **_k: [3])
    monkeypatch.setattr(AR, "require_admin", fake_require_admin)
    monkeypatch.setattr(AR, "supabase_admin", _FakeDB())

    student_out = asyncio.run(R.review_reading_test_attempt(attempt_id, authorization="Bearer u1"))
    admin_out = asyncio.run(AR.admin_preview_reading_test("TST-SHARED", authorization="Bearer admin"))

    assert student_out == {
        "sentinel": "shared-reading-builder",
        "preview_flag": False,
        "my_flagged_q_nums": [3],
        "retry_allowed": True,
    }
    assert admin_out == {"sentinel": "shared-reading-builder", "preview_flag": True, "preview": True}
    assert sentinel_calls == [(False, str(attempt_id)), (True, None)]


def test_the_previews_call_that_same_builder():
    assert "_assemble_listening_review(synthetic, None)" in _src("routers/listening/admin_audit.py")
    assert "_assemble_reading_review(synthetic, None)" in _src("routers/admin_reading.py")


def test_the_builders_authorise_nothing_themselves(monkeypatch):
    """The split moved the ownership/seal gates OUT of the shared code, so the
    student endpoint must still hold them — otherwise extracting the body would
    have quietly opened a sealed mock paper or another learner's attempt.

    Listening's gates now live in ``_listening_review_gate`` and are checked by
    behaviour (``test_listening_review_endpoint.py::
    test_map_signing_runs_only_after_existing_review_guards`` and
    ``test_listening_review_recheck.py``); Reading's sealed/confidence gates are
    checked in ``test_reading_room_offloop_p2.py``. Here we verify a different
    learner gets 403 and ``_assemble_reading_review`` is never called.
    See docs/TEST_INVARIANT_LEDGER.md."""
    import asyncio
    import uuid
    from types import SimpleNamespace
    import pytest
    from fastapi import HTTPException
    import routers.reading_student as R

    attempt_id = uuid.uuid4()
    assembled = []

    class _Query:
        def select(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self):
            return SimpleNamespace(data=[{
                "id": str(attempt_id),
                "user_id": "owner-user",
                "anon_id": None,
                "status": "submitted",
                "grading_details": [],
            }])

    class _FakeDB:
        def table(self, _name): return _Query()

    async def fake_other_user(_auth): return {"id": "other-user", "email": "other@example.com"}
    async def fake_not_admin(_auth): return False

    monkeypatch.setattr(R, "supabase_admin", _FakeDB())
    monkeypatch.setattr(R, "_optional_auth", fake_other_user)
    monkeypatch.setattr(R, "_is_admin", fake_not_admin)
    monkeypatch.setattr(R, "_assemble_reading_review", lambda *a, **k: assembled.append(a))

    with pytest.raises(HTTPException) as exc:
        asyncio.run(R.review_reading_test_attempt(attempt_id, authorization="Bearer other"))
    assert exc.value.status_code == 403
    assert assembled == []


# ── Nothing is created ────────────────────────────────────────────────


def _preview_src(rel: str, fn: str) -> str:
    src = _src(rel)
    body = src[src.index(f"async def {fn}("):]
    nxt = body.find("\n@")
    return body[:nxt] if nxt > 0 else body


def test_neither_preview_writes_anything():
    """A preview that consumes an attempt slot or lands in a student's history
    is a trap for the admin using it."""
    for rel, fn in (("routers/listening/admin_audit.py", "admin_preview_listening_test"),
                    ("routers/admin_reading.py", "admin_preview_reading_test")):
        body = _preview_src(rel, fn)
        assert ".insert(" not in body, f"{fn} inserts"
        assert ".update(" not in body, f"{fn} updates"
        assert ".delete(" not in body, f"{fn} deletes"


def test_both_previews_are_admin_only():
    for rel, fn in (("routers/listening/admin_audit.py", "admin_preview_listening_test"),
                    ("routers/admin_reading.py", "admin_preview_reading_test")):
        assert "require_admin(authorization)" in _preview_src(rel, fn), fn


def test_both_previews_404_a_missing_test():
    for rel, fn in (("routers/listening/admin_audit.py", "admin_preview_listening_test"),
                    ("routers/admin_reading.py", "admin_preview_reading_test")):
        assert "404" in _preview_src(rel, fn), fn


# ── The synthetic attempt is honest ───────────────────────────────────


def test_the_synthetic_carries_no_score():
    """Showing a score for a paper nobody sat would be a fabricated result."""
    for rel, fn in (("routers/listening/admin_audit.py", "admin_preview_listening_test"),
                    ("routers/admin_reading.py", "admin_preview_reading_test")):
        body = _preview_src(rel, fn)
        assert re.search(r'"score":\s*None', body), fn
        assert re.search(r'"band_estimate":\s*None', body), fn


def test_the_response_says_it_is_a_preview():
    """So the page can label itself rather than looking like a real result."""
    for rel, fn in (("routers/listening/admin_audit.py", "admin_preview_listening_test"),
                    ("routers/admin_reading.py", "admin_preview_reading_test")):
        assert 'out["preview"] = True' in _preview_src(rel, fn), fn


def test_reading_grades_an_empty_submission_with_the_real_grader():
    """Hand-building the per-question rows would let the preview's shape drift
    from what a real attempt produces. Running the actual grader over an empty
    submission cannot."""
    body = _preview_src("routers/admin_reading.py", "admin_preview_reading_test")
    assert "grader.collect_answer_key(" in body
    assert re.search(r"grader\.grade_attempt\(\s*\[\]", body), "must grade an EMPTY submission"


def test_listening_builds_its_key_from_the_graders_own_source():
    body = _preview_src("routers/listening/admin_audit.py", "admin_preview_listening_test")
    assert "grader.collect_answer_key(" in body
    assert '"user_answer": ""' in body, "nobody sat this — the answers must be blank"


# ── The two student pages accept the preview, without changing ────────


def _js(name: str) -> str:
    return (BACKEND.parent / "frontend" / "public" / "js" / name).read_text(encoding="utf-8")


# LEGACYJS-0075 W5c+W6: listening-review.js and reading-review.js retired; Next preview
# ownership lives in ListeningReviewWorkspace and ReadingReviewWorkspace
# (verified behaviorally in frontend/tests/react/listening-w5c-behavior.test.tsx
# and frontend/tests/react/reading-w6-behavior.test.tsx).
def test_the_preview_urls_match_the_endpoints_that_exist():
    """A path typo here is invisible until an admin clicks it."""
    assert '@admin_router.get("/tests/{test_id}/preview")' in _src("routers/listening/admin_audit.py")

    rd = _src("routers/admin_reading.py")
    assert 'prefix="/admin/reading/content"' in rd
    assert '@router.get("/tests/{test_uuid}/preview")' in rd


# ── The preview must not fabricate a wrong-answer state ───────────────
#
# The synthetic attempt marks every question `correct: false` because nobody sat
# it. Rendered as a normal review that labelled every answer "Sai", derived the
# weakness summary from misses that never happened, and put "Bạn:" beside a
# blank — an admin checking a paper would read that as a broken paper
# (Codex review, PR #863).


def _css(name: str) -> str:
    return (BACKEND.parent / "frontend" / "public" / "css" / name).read_text(encoding="utf-8")


def _html(name: str) -> str:
    return (
        BACKEND.parent
        / "frontend"
        / "tests"
        / "fixtures"
        / "legacy-html-retired"
        / "pages"
        / name
    ).read_text(encoding="utf-8")


def test_the_suppression_is_a_class_not_a_renderer_branch():
    """Branching the renderer is how the preview drifts from the student page.
    A class on <body> leaves the student path byte-identical."""
    for name in ("listening-review.css", "reading-review.css"):
        css = _css(name)
        assert ".is-exam-preview" in css, name
        assert "card__verdict" in css, name          # ✓ Đúng / ✗ Sai badges
        assert "display: none !important" in css, name


def test_the_score_summary_is_hidden_in_a_preview():
    """A score for a paper nobody sat is a fabricated result."""
    assert "#lr-summary" in _css("listening-review.css")
    assert "#rr-summary" in _css("reading-review.css")


def test_the_wrong_answer_styling_is_neutralised():
    """Not just the badge — the red card and the red nav square say "wrong" on
    their own."""
    for name in ("listening-review.css", "reading-review.css"):
        css = _css(name)
        seg = css[css.index(".is-exam-preview"):]
        assert seg.count("is-incorrect") >= 2, name


def test_each_page_says_out_loud_that_it_is_a_preview():
    assert 'id="lr-preview-banner"' in _html("listening-review.html")
    assert 'id="rr-preview-banner"' in _html("reading-review.html")


def test_the_banner_starts_hidden():
    """It must never show on a real student's review of their own paper."""
    for name, bid in (("listening-review.html", "lr-preview-banner"),
                      ("reading-review.html", "rr-preview-banner")):
        html = _html(name)
        at = html.index(f'id="{bid}"')
        tag = html[html.rindex("<", 0, at):html.index(">", at) + 1]
        assert "hidden" in tag, name


def test_the_reading_preview_accepts_the_id_the_admin_ui_shows():
    """_normalise_l3_test_row makes test_id the canonical identity across this
    admin surface, so keying only on the internal UUID 404'd from every link the
    admin list produces (Codex review, PR #863)."""
    body = _preview_src("routers/admin_reading.py", "admin_preview_reading_test")
    # Pin the LOOKUP line specifically. `.eq("test_id", …)` also appears in the
    # passages query, where test_id is reading_passages' UUID foreign key — a
    # loose substring match passes even when the lookup itself is wrong.
    assert '.eq("test_id", test_uuid).limit(1).execute()' in body, \
        "the lookup must resolve the HUMAN test_id first"
    assert '.eq("id", test_uuid).limit(1).execute()' in body, \
        "a UUID link must keep working too"
    assert 'test_uuid = test_res.data[0]["id"]' in body, \
        "everything downstream (passages) needs the UUID, not the human code"
