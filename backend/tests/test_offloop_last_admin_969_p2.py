"""Behavioral off-loop tests for Mục 969 Nhánh 2 (OFFLOOP-LAST-1, admin routes & services).

Uses tests/offloop_harness.py to prove every offloaded sync DB/helper call runs
on a worker thread (never the event-loop thread) while keeping HTTP codes,
error messages, and response shapes identical.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from tests.offloop_harness import USER, FakeDB, _auth, recorder, run_route


def test_error_logs_admin_writes_run_off_loop(monkeypatch):
    from routers import error_logs as mod

    monkeypatch.setattr(mod, "resolve_tier", lambda *_a, **_k: "staging")
    db = FakeDB(tables={"error_logs": [{"id": "err-1"}]})

    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.dismiss_error_log("err-1", authorization="Bearer t"),
        auth="require_admin",
    )
    assert out == {"dismissed": True}
    assert calls == [("update", "error_logs")]

    db.calls.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.undismiss_error_log("err-1", authorization="Bearer t"),
        auth="require_admin",
    )
    assert out == {"undismissed": True}
    assert calls == [("update", "error_logs")]

    db.calls.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.generate_test_error(authorization="Bearer t", error_type="warning"),
        auth="require_admin",
    )
    assert out == {"generated": "warning"}
    assert calls == [("insert", "error_logs")]


def test_exercises_admin_handlers_run_off_loop(monkeypatch):
    from routers import exercises as mod

    row = {"id": "ex-1", "exercise_type": "D1", "status": "draft", "content_payload": {}}
    db = FakeDB(tables={"vocabulary_exercises": [row]})
    events: list[int] = []
    monkeypatch.setattr(mod, "_safe_event", recorder(events))

    # 1. admin_list_exercises
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_list_exercises(authorization="Bearer t"),
        auth="require_admin",
    )
    assert len(out) == 1
    assert calls == [("select", "vocabulary_exercises")]

    # 2-4. publish / reject / unpublish
    for fn, expected in (
        (mod.admin_publish_exercise, "published"),
        (mod.admin_reject_exercise, "rejected"),
        (mod.admin_unpublish_exercise, "draft"),
    ):
        db.calls.clear()
        events.clear()
        out, calls = run_route(
            monkeypatch, mod, db,
            lambda fn=fn: fn("ex-1", authorization="Bearer t"),
            auth="require_admin",
        )
        assert out["status"] == expected
        assert calls == [("update", "vocabulary_exercises")]
        assert len(events) == 1 and events[0] != threading.get_ident()

    # 5. admin_edit_exercise
    db.calls.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_edit_exercise(
            "ex-1", mod.AdminPatchExerciseRequest(content_payload={"q": "x"}), authorization="Bearer t",
        ),
        auth="require_admin",
    )
    assert out["content_payload"] == {"q": "x"}
    assert calls == [("update", "vocabulary_exercises")]

    # 6. admin_bulk_action
    db.calls.clear()
    events.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_bulk_action(
            mod.AdminBulkActionRequest(ids=["ex-1"], action="publish"), authorization="Bearer t",
        ),
        auth="require_admin",
    )
    assert out == {"action": "publish", "affected": 1, "ids": ["ex-1"]}
    assert calls == [("update", "vocabulary_exercises")]
    assert len(events) == 1

    # 7. admin_generate_d1_batch
    gen_threads: list[int] = []
    monkeypatch.setattr(mod, "require_admin", _auth)
    monkeypatch.setattr(
        mod,
        "_generate_and_insert_batch",
        recorder(
            gen_threads,
            {"inserted_count": 1, "total_chunks": 1, "successful_chunks": 1, "failed_chunks": 0},
        ),
    )

    async def _run_batch():
        return threading.get_ident(), await mod.admin_generate_d1_batch(
            mod.AdminGenerateBatchRequest(words=["apple"], count=1), authorization="Bearer t",
        )

    loop_tid, res = asyncio.run(_run_batch())
    assert res["status"] == "completed" and res["inserted_count"] == 1
    assert gen_threads and gen_threads[0] != loop_tid


def test_feedback_admin_handlers_run_off_loop(monkeypatch):
    from routers import feedback as mod

    item = {
        "id": "fb-1",
        "type": "report",
        "skill": "reading",
        "status": "new",
        "test_id": "R-1",
        "q_num": 1,
        "rating_de": None,
        "rating_audio": None,
        "category": "content_issue",
        "note": "typo",
        "created_by": USER["id"],
        "anon_id": None,
        "created_at": "2026-12-25T00:00:00+00:00",
    }

    class _TwoPageFeedbackDB(FakeDB):
        def __init__(self):
            super().__init__(tables={"user_feedback": [item]})
            self._returned = False

        def table(self, name):
            if name != "user_feedback":
                return super().table(name)
            db = self

            class _Q:
                def __init__(self):
                    self.op = "select"

                def __getattr__(self, _n):
                    return lambda *_a, **_k: self

                def update(self, _p, **_k):
                    self.op = "update"
                    return self

                def execute(self):
                    db.calls.append((self.op, name, threading.get_ident()))
                    if self.op == "update":
                        return SimpleNamespace(data=[item], count=1)
                    if not db._returned:
                        db._returned = True
                        return SimpleNamespace(data=[item], count=1)
                    return SimpleNamespace(data=[], count=0)

            return _Q()

    db = _TwoPageFeedbackDB()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_list_feedback(
            skill=None, type=None, status=None, test_id=None, authorization="Bearer t",
        ),
        auth="require_admin",
    )
    assert out["count"] == 1 and out["data_status"] == "complete"
    assert calls[0] == ("select", "user_feedback")

    db.calls.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_patch_feedback_status("fb-1", mod.StatusIn(status="resolved"), authorization="Bearer t"),
        auth="require_admin",
    )
    assert out == {"id": "fb-1", "status": "resolved"}
    assert calls == [("update", "user_feedback")]


def test_listening_admin_attempts_run_off_loop(monkeypatch):
    from routers.listening import attempts as mod

    attempt_row = {
        "id": "att-1",
        "user_id": USER["id"],
        "test_id": "test-1",
        "status": "submitted",
        "score": 10,
        "grading_details": [],
        "trap_analytics": {},
        "band_estimate": 5.0,
        "started_at": "2026-12-25T00:00:00+00:00",
        "submitted_at": "2026-12-25T00:30:00+00:00",
        "created_at": "2026-12-25T00:00:00+00:00",
        "scoring_policy": "diagnostic",
    }
    db = FakeDB(tables={"listening_test_attempts": [attempt_row]})
    monkeypatch.setattr(mod.blackeye, "exclude_tests", lambda _db, q, **_k: q)
    monkeypatch.setattr(mod.blackeye, "guard_generic_target", lambda *_a, **_k: None)
    rows_threads: list[int] = []
    monkeypatch.setattr(mod, "_rows_by_id", recorder(rows_threads, {}))

    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_list_listening_attempts(
            user_query=None, test_query=None, test_type=None, status=None,
            limit=50, offset=0, authorization="Bearer t",
        ),
        auth="require_admin",
    )
    assert len(out["items"]) == 1
    assert ("select", "listening_test_attempts") in calls
    assert len(rows_threads) == 2

    db.calls.clear()
    rows_threads.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_get_listening_attempt("att-1", authorization="Bearer t"),
        auth="require_admin",
    )
    assert out["id"] == "att-1"
    assert calls == [("select", "listening_test_attempts")]
    assert len(rows_threads) == 2


def test_listening_admin_dictation_reports_run_off_loop(monkeypatch):
    from routers.listening import dictation as mod

    session_row = {
        "id": "ds-1",
        "user_id": USER["id"],
        "test_id_external": "L-1",
        "section_num": 1,
        "section_title": "S1",
        "total_sentences": 2,
        "correct_count": 2,
        "accuracy": 1.0,
        "total_time_seconds": 30,
        "completed_at": "2026-12-25T00:01:00+00:00",
        "created_at": "2026-12-25T00:00:00+00:00",
        "grading_version": "legacy",
        "reference_sha256": None,
        "error_trends": {},
    }
    db = FakeDB(tables={"dictation_sessions": [session_row]})
    rows_threads: list[int] = []
    monkeypatch.setattr(mod, "_rows_by_id", recorder(rows_threads, {}))
    monkeypatch.setattr(mod, "_all_dictation_aggregate_rows", recorder(rows_threads, [session_row]))
    monkeypatch.setattr(mod, "_dictation_policy", lambda _fn, _row: {"grading_version": "legacy"})
    monkeypatch.setattr(mod, "classify_trends", lambda _rows: {"missed_words": [], "wrong_words": [], "trends": []})

    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_list_dictation_reports(
            test_id=None, user_query=None, limit=30, offset=0, authorization="Bearer t",
        ),
        auth="require_admin",
    )
    assert len(out["items"]) == 1
    assert calls == [("select", "dictation_sessions")]

    agg_threads: list[int] = []
    monkeypatch.setattr(mod, "require_admin", _auth)
    monkeypatch.setattr(mod, "_all_dictation_aggregate_rows", recorder(agg_threads, [session_row]))

    async def _run_agg():
        return threading.get_ident(), await mod.admin_dictation_reports_aggregate(
            test_id=None, user_query=None, authorization="Bearer t",
        )

    loop_tid, agg = asyncio.run(_run_agg())
    assert agg["session_count"] == 1
    assert agg_threads and agg_threads[0] != loop_tid

    db.calls.clear()
    rows_threads.clear()
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_get_dictation_report("ds-1", authorization="Bearer t"),
        auth="require_admin",
    )
    assert out["id"] == "ds-1"
    assert calls == [("select", "dictation_sessions")]


def test_listening_student_fulltest_admin_handlers_run_off_loop(monkeypatch):
    from routers.listening import student_fulltest as mod
    from services import listening_package_import as pkg

    pkg_threads: list[int] = []
    monkeypatch.setattr(mod, "require_admin", _auth)
    monkeypatch.setattr(pkg, "set_package_status", recorder(pkg_threads, {"status": "published"}))

    async def _run_pkg():
        body = mod.ListeningPackageStatusRequest(manifest_sha256="a" * 64)
        return threading.get_ident(), await mod._change_listening_package_status("pkg-1", "publish", body, "Bearer t")

    loop_tid, out = asyncio.run(_run_pkg())
    assert out == {"status": "published"}
    assert pkg_threads and pkg_threads[0] != loop_tid

    tid = uuid.uuid4()
    db = FakeDB(tables={"listening_tests": [{"id": str(tid), "title": "T1"}]})
    payload_threads: list[int] = []
    monkeypatch.setattr(mod, "_assemble_listening_player_payload", recorder(payload_threads, {"id": str(tid)}))

    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.admin_listening_player_preview(tid, authorization="Bearer t"),
        auth="require_admin",
    )
    assert out == {"id": str(tid)}
    assert calls == [("select", "listening_tests")]
    assert payload_threads and len(payload_threads) == 1


def test_grammar_quiz_revisions_source_runs_off_loop(monkeypatch):
    from services import grammar_quiz_revisions as mod

    seen: list[int] = []
    fake_source = SimpleNamespace(raw_sha256="a" * 64)
    monkeypatch.setattr(mod, "_source", recorder(seen, fake_source))

    async def _fake_tx(_engine, _code, _action, *, exclusive=False):
        return {"exclusive": exclusive}

    monkeypatch.setattr(mod, "_transaction", _fake_tx)
    req = SimpleNamespace(
        source_markdown="# x",
        expected_revision="0" * 64,
        preview_fingerprint="1" * 64,
        operation_id=uuid.uuid4(),
    )

    async def _run():
        lt = threading.get_ident()
        await mod.preview_revision(None, "code", req)
        await mod.commit_revision(None, "code", uuid.uuid4(), req)
        return lt

    loop_tid = asyncio.run(_run())
    assert len(seen) == 2 and all(t != loop_tid for t in seen)


def test_writing_prompt_analysis_run_and_store_runs_off_loop(monkeypatch):
    import database
    from services import writing_prompt_analysis as mod

    row = {
        "id": "p-1",
        "task_type": "task1_academic",
        "prompt_text": "Chart",
        "prompt_image_url": "https://img/a.png",
        "prompt_image_public_id": "pub-1",
        "prompt_image_analysis_at": "2026-12-25T00:00:00+00:00",
    }
    db = FakeDB(tables={"writing_prompts": [row]})
    monkeypatch.setattr(database, "supabase_admin", db)

    async def _fake_analyze(**_k):
        return SimpleNamespace(model_dump=lambda: {"chart_type": "bar"}), "gemini-test"

    monkeypatch.setattr(mod, "analyze_prompt_image", _fake_analyze)

    async def _run():
        lt = threading.get_ident()
        await mod.run_and_store_analysis("p-1", "2026-12-25T00:00:00+00:00")
        return lt

    loop_tid = asyncio.run(_run())
    assert db.calls
    assert [c[:2] for c in db.calls if c[2] == loop_tid] == []
    assert [c[:2] for c in db.calls] == [
        ("select", "writing_prompts"),
        ("update", "writing_prompts"),
    ]
