"""Mục 832 · D-1055 (COURSE-WRITING-GRAMMAR-OFFLOOP-1).

Kiểm chứng toàn bộ bất biến off-loop cho:
  1. services.quiz_service.sentence_lab.submit_course_writing (4 dòng allowlist)
  2. services.grammar_check.GrammarCheckService.check (3 dòng allowlist)

Dùng tests/offloop_harness.py và AI giả lập (0 gọi AI trả phí).
"""

from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from services import course_writing_grader, grammar_check, sentence_lab_grader
from services.quiz_service import _common as quiz_common
from services.quiz_service import sentence_lab
from tests.offloop_harness import FakeDB, USER


class _CourseWritingDB(FakeDB):
    """FakeDB biết ghi nhớ insert/update và theo dõi luồng từng lệnh."""

    def __init__(self, *, questions=None, submissions=None, on_insert=None, on_update=None, fail_insert=None):
        super().__init__(tables={})
        self.questions = list(questions or [{"qid": "q1", "prompt": "Viết câu 1", "explain": "Mẫu 1", "order": 1}])
        self.submissions = list(submissions or [])
        self.on_insert = on_insert
        self.on_update = on_update
        self.fail_insert = fail_insert
        self.inserts: list[dict] = []
        self.updates: list[dict] = []

    def table(self, name):
        return _CourseWritingQuery(self, name)


class _CourseWritingQuery:
    def __init__(self, db: _CourseWritingDB, name: str):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload = None
        self.filters: dict[str, object] = {}

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload, **_k):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload, **_k):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters[col] = val
        return self

    def is_(self, col, val):
        self.filters[f"is:{col}"] = val
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        tid = threading.get_ident()
        self.db.calls.append((self.op, self.name, tid))
        if self.name == "quiz_questions" and self.op == "select":
            return SimpleNamespace(data=[dict(r) for r in self.db.questions])
        if self.name == "course_writing_submissions":
            if self.op == "select":
                return SimpleNamespace(data=[dict(r) for r in self.db.submissions])
            if self.op == "insert":
                if self.db.on_insert:
                    self.db.on_insert(self.payload, tid)
                if self.db.fail_insert is not None:
                    raise self.db.fail_insert
                row = {**self.payload, "id": f"sub-{len(self.db.inserts)+1}", "graded_at": "2026-12-24T12:00:00+00:00"}
                self.db.inserts.append(dict(row))
                self.db.submissions.append(dict(row))
                return SimpleNamespace(data=[row])
            if self.op == "update":
                if self.db.on_update:
                    res = self.db.on_update(self.payload, self.filters, tid)
                    if res is not None:
                        return res
                matched = []
                for sub in self.db.submissions:
                    if str(sub.get("id")) != str(self.filters.get("id")):
                        continue
                    if "graded_at" in self.filters and sub.get("graded_at") != self.filters["graded_at"]:
                        continue
                    if self.filters.get("is:graded_at") == "null" and sub.get("graded_at") is not None:
                        continue
                    sub.update(self.payload)
                    matched.append(dict(sub))
                    self.db.updates.append(dict(sub))
                return SimpleNamespace(data=matched)
        return SimpleNamespace(data=[])


def _wire_common(monkeypatch, db, *, lab=False, item=None, refresh_fn=None, bank_meta_fn=None, item_fn=None):
    quiz_common.WRITING_IN_FLIGHT.clear()
    sentence_lab_grader._IN_FLIGHT.clear()
    monkeypatch.setattr(sentence_lab, "supabase_admin", db)
    cur_item = item or {"id": "item-1", "assignment_id": "asgn-1", "mastery": {"attempt_no": 1}}
    monkeypatch.setattr(
        sentence_lab,
        "_bank_meta_or_404",
        bank_meta_fn or (lambda *_a, **_k: {"id": "bank-1", "kind": "sentence_lab" if lab else "course_writing"}),
    )
    monkeypatch.setattr(sentence_lab.sentence_lab_grader, "is_sentence_lab_bank", lambda _bank: lab)
    monkeypatch.setattr(sentence_lab, "_assignment_item_for", item_fn or (lambda *_a, **_k: dict(cur_item)))
    monkeypatch.setattr(sentence_lab, "course_section_attempt_no", lambda it: int((it.get("mastery") or {}).get("attempt_no", 1)))
    monkeypatch.setattr(
        sentence_lab,
        "refresh_course_completion",
        refresh_fn or (lambda **_k: {"completed": True}),
    )


def _ok_grade(items, **_k):
    return ([{"qid": it["qid"], "answer": it.get("answer", it.get("response", "")), "ok": True, "score": 1} for it in items], "fake-model")


# ── 1. submit_course_writing: off-loop + heartbeat ───────────────────────────

def test_submit_course_writing_runs_all_sync_calls_off_loop_and_keeps_loop_responsive(monkeypatch):
    threads: dict[str, list[int]] = {"bank": [], "item": [], "refresh": []}
    db = _CourseWritingDB(
        on_insert=lambda *_a: time.sleep(0.06),
    )

    def bank_fn(*_a, **_k):
        threads["bank"].append(threading.get_ident())
        time.sleep(0.06)
        return {"id": "bank-1"}

    def item_fn(*_a, **_k):
        threads["item"].append(threading.get_ident())
        time.sleep(0.06)
        return {"id": "item-1", "assignment_id": "asgn-1", "mastery": {"attempt_no": 1}}

    def refresh_fn(**_k):
        threads["refresh"].append(threading.get_ident())
        time.sleep(0.06)
        return {"completed": True}

    _wire_common(monkeypatch, db, lab=False, bank_meta_fn=bank_fn, item_fn=item_fn, refresh_fn=refresh_fn)

    async def fake_grade(items, **_k):
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)

    async def run():
        loop_tid = threading.get_ident()
        ticks = 0
        stop = asyncio.Event()

        async def heartbeat():
            nonlocal ticks
            while not stop.is_set():
                await asyncio.sleep(0.01)
                ticks += 1

        hb = asyncio.create_task(heartbeat())
        try:
            res = await sentence_lab.submit_course_writing(
                user_id=USER["id"], bank_id="bank-1", answers={"q1": "Hello world."}
            )
        finally:
            stop.set()
            await hb
        return loop_tid, ticks, res

    loop_tid, ticks, res = asyncio.run(run())
    assert res["total"] == 1 and res["clean"] == 1 and res["course"] == {"completed": True}
    assert ticks >= 5, f"event loop stalled: only {ticks} ticks"
    assert db.calls, "must hit DB"
    assert [c for c in db.calls if c[2] == loop_tid] == []
    for k, seen in threads.items():
        assert seen and all(t != loop_tid for t in seen), f"{k} ran on event loop: {seen}"
    # Insert and refresh must happen in the SAME worker thread
    insert_tid = [tid for op, tbl, tid in db.calls if op == "insert" and tbl == "course_writing_submissions"][0]
    assert threads["refresh"] == [insert_tid]


# ── 2. 4xx before AI + order ─────────────────────────────────────────────────

@pytest.mark.parametrize("case,expected_status", [
    ("missing_answer", 422),
    ("too_long", 422),
    ("no_item", 404),
    ("stale_attempt", 409),
    ("already_submitted", 409),
])
def test_submit_course_writing_4xx_before_ai(monkeypatch, case, expected_status):
    submissions = [{"id": "s0", "items": [{"qid": "q1", "ok": True}], "graded_at": "t0", "attempt_no": 1}] if case == "already_submitted" else []
    db = _CourseWritingDB(submissions=submissions)
    item = {"id": "item-1", "assignment_id": "asgn-1", "mastery": {"attempt_no": 2 if case == "stale_attempt" else 1}}
    _wire_common(
        monkeypatch,
        db,
        lab=False,
        item=item,
        item_fn=(lambda *_a, **_k: None) if case == "no_item" else None,
    )
    ai_calls = 0

    async def fake_grade(items, **_k):
        nonlocal ai_calls
        ai_calls += 1
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)
    answers = {"q1": "   "} if case == "missing_answer" else (
        {"q1": "a" * (course_writing_grader.MAX_ANSWER_CHARS + 1)} if case == "too_long" else {"q1": "Valid answer."}
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(sentence_lab.submit_course_writing(
            user_id=USER["id"],
            bank_id="bank-1",
            answers=answers,
            expected_attempt_no=1 if case == "stale_attempt" else None,
        ))
    assert exc.value.status_code == expected_status
    assert ai_calls == 0


# ── 3. Concurrent submits call AI once and save one row ──────────────────────

def test_submit_course_writing_concurrent_race_calls_ai_once(monkeypatch):
    db = _CourseWritingDB()
    _wire_common(monkeypatch, db, lab=False)
    ai_calls = 0
    ai_started = asyncio.Event()
    release_ai = asyncio.Event()

    async def slow_grade(items, **_k):
        nonlocal ai_calls
        ai_calls += 1
        ai_started.set()
        await release_ai.wait()
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", slow_grade)

    async def run():
        t1 = asyncio.create_task(sentence_lab.submit_course_writing(user_id=USER["id"], bank_id="bank-1", answers={"q1": "One"}))
        await ai_started.wait()
        with pytest.raises(HTTPException) as exc:
            await sentence_lab.submit_course_writing(user_id=USER["id"], bank_id="bank-1", answers={"q1": "Two"})
        release_ai.set()
        r1 = await t1
        return r1, exc.value

    r1, err = asyncio.run(run())
    assert r1["total"] == 1
    assert err.status_code == 409
    assert err.detail.get("in_flight") is True
    assert ai_calls == 1
    assert len(db.inserts) == 1


def test_submit_sentence_lab_single_flight_wraps_existing_check(monkeypatch):
    """Course 5: single_flight bao từ trước lượt kiểm đã nộp tới sau khi ghi."""
    db = _CourseWritingDB(questions=[{"qid": "q1", "prompt": "p", "explain": "e", "order": 1, "segments": {}}])
    _wire_common(monkeypatch, db, lab=True)
    monkeypatch.setattr(sentence_lab.sentence_lab_grader, "ensure_enabled", lambda: None)
    monkeypatch.setattr(sentence_lab.sentence_lab_grader, "enforce_daily_call_cap", lambda *_a: 1)
    monkeypatch.setattr(sentence_lab.sentence_lab_grader, "planned_calls", lambda _n: 1)

    entered = asyncio.Event()
    release = asyncio.Event()
    ai_calls = 0

    async def slow_grade(items, **_k):
        nonlocal ai_calls
        ai_calls += 1
        entered.set()
        await release.wait()
        return _ok_grade(items)

    monkeypatch.setattr(sentence_lab.sentence_lab_grader, "grade", slow_grade)

    async def run():
        t1 = asyncio.create_task(sentence_lab.submit_course_writing(
            user_id=USER["id"], bank_id="bank-1", answers={"q1": "Sentence one"},
        ))
        await entered.wait()
        sub_reads_before = sum(1 for op, tbl, _ in db.calls if op == "select" and tbl == "course_writing_submissions")
        # Second call for DIFFERENT item_id (bypasses _writing_flight) must still hit single_flight BEFORE DB check!
        monkeypatch.setattr(
            sentence_lab,
            "_assignment_item_for",
            lambda *_a, **_k: {"id": "item-2", "assignment_id": "asgn-2", "mastery": {"attempt_no": 1}},
        )
        with pytest.raises(HTTPException) as exc:
            await sentence_lab.submit_course_writing(
                user_id=USER["id"], bank_id="bank-1", answers={"q1": "Sentence two"},
            )
        sub_reads_after = sum(1 for op, tbl, _ in db.calls if op == "select" and tbl == "course_writing_submissions")
        release.set()
        res1 = await t1
        return res1, exc.value, sub_reads_before, sub_reads_after

    res1, err, reads_before, reads_after = asyncio.run(run())
    assert res1["total"] == 1
    assert err.status_code == 409
    assert reads_after == reads_before, "single_flight must reject before checking course_writing_submissions"
    assert ai_calls == 1


# ── 4. Admin opens new attempt mid-submit + CAS/23505 -> 409 ─────────────────

def test_submit_course_writing_keeps_pre_ai_attempt_no_without_reread(monkeypatch):
    item_reads = 0
    current_attempt = {"n": 1}

    def item_fn(*_a, **_k):
        nonlocal item_reads
        item_reads += 1
        return {"id": "item-1", "assignment_id": "asgn-1", "mastery": {"attempt_no": current_attempt["n"]}}

    db = _CourseWritingDB()
    _wire_common(monkeypatch, db, lab=False, item_fn=item_fn)

    async def grade_while_admin_retries(items, **_k):
        current_attempt["n"] = 2  # admin opens attempt 2 during AI call
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", grade_while_admin_retries)
    res = asyncio.run(sentence_lab.submit_course_writing(
        user_id=USER["id"], bank_id="bank-1", answers={"q1": "My answer"}
    ))
    assert res["total"] == 1
    assert item_reads == 1, "save helper must not re-read assignment item"
    assert db.inserts[0]["attempt_no"] == 1
    assert db.inserts[0]["class_assignment_item_id"] == "item-1"


def test_submit_course_writing_retry_cas_mismatch_and_23505_return_409(monkeypatch):
    # CAS mismatch on broken row retry
    broken = [{"id": "sub-broken", "items": [{"qid": "q1", "ok": None}], "graded_at": "old-ts", "attempt_no": 1}]
    db_cas = _CourseWritingDB(
        submissions=broken,
        on_update=lambda *_a: SimpleNamespace(data=[]),
    )
    _wire_common(monkeypatch, db_cas, lab=False)

    async def fake_grade(items, **_k):
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)
    with pytest.raises(HTTPException) as exc1:
        asyncio.run(sentence_lab.submit_course_writing(user_id=USER["id"], bank_id="bank-1", answers={"q1": "Retry"}))
    assert exc1.value.status_code == 409

    # 23505 duplicate key on insert
    db_dup = _CourseWritingDB(fail_insert=RuntimeError("duplicate key value violates unique constraint (23505)"))
    _wire_common(monkeypatch, db_dup, lab=False)
    with pytest.raises(HTTPException) as exc2:
        asyncio.run(sentence_lab.submit_course_writing(user_id=USER["id"], bank_id="bank-1", answers={"q1": "Dup"}))
    assert exc2.value.status_code == 409


def test_submit_course_writing_regrades_a_broken_row_in_place(monkeypatch):
    """The stamp read before grading reaches the write: the same row is updated, none is added."""
    broken = {"id": "s0", "items": [{"qid": "q1", "ok": None}], "graded_at": "t0", "attempt_no": 1}
    db = _CourseWritingDB(submissions=[broken])
    _wire_common(monkeypatch, db, lab=False)

    async def fake_grade(items, **_k):
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)
    res = asyncio.run(sentence_lab.submit_course_writing(
        user_id=USER["id"], bank_id="bank-1", answers={"q1": "Again"}
    ))
    assert res["clean"] == 1
    assert db.inserts == [] and [row["id"] for row in db.updates] == ["s0"]


@pytest.mark.parametrize("stamp", ["t0", None])
def test_two_tabs_regrading_one_broken_row_keep_the_first_result(monkeypatch, stamp):
    """The other tab saves while this one is being graded: this one gets 409 and
    the saved result stays, whether or not the broken row had a stamp."""
    db = _CourseWritingDB(submissions=[
        {"id": "s0", "items": [{"qid": "q1", "ok": None}], "graded_at": stamp, "attempt_no": 1}])
    refreshed = []
    _wire_common(monkeypatch, db, refresh_fn=lambda **kw: refreshed.append(kw) or {})
    winner = {"items": [{"qid": "q1", "ok": True}], "clean": 1, "graded_at": "t1"}

    async def grade_while_the_other_tab_saves(items, **_k):
        db.submissions[0].update(winner)
        return ([{"qid": it["qid"], "ok": False} for it in items], "fake-model")

    monkeypatch.setattr(course_writing_grader, "grade", grade_while_the_other_tab_saves)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(sentence_lab.submit_course_writing(
            user_id=USER["id"], bank_id="bank-1", answers={"q1": "Second tab"}))
    assert exc.value.status_code == 409
    assert db.submissions == [{"id": "s0", "attempt_no": 1, **winner}]
    assert db.inserts == [] and db.updates == [] and refreshed == []


def test_submit_only_refreshes_the_completion_gate_and_never_marks_the_item(monkeypatch):
    """Saving the writing part updates the checklist; the shared gate alone
    decides whether the whole exercise is finished."""
    db = _CourseWritingDB()
    refreshed, marked = [], []
    _wire_common(monkeypatch, db, refresh_fn=lambda **kw: refreshed.append(kw) or {"completed": False})
    monkeypatch.setattr(sentence_lab, "mark_item_submitted", lambda *a, **k: marked.append((a, k)))

    async def fake_grade(items, **_k):
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)
    res = asyncio.run(sentence_lab.submit_course_writing(
        user_id=USER["id"], bank_id="bank-1", answers={"q1": "One part"}))
    assert res["course"] == {"completed": False}
    assert refreshed == [{"user_id": USER["id"], "bank_id": "bank-1", "item_id": "item-1", "assignment_id": "asgn-1"}]
    assert marked == []


# ── 5. Cancel mid-write: thread completes both DB insert & refresh ───────────

def test_submit_course_writing_cancel_mid_write_finishes_save_and_refresh(monkeypatch):
    in_insert = threading.Event()
    allow_insert = threading.Event()
    refresh_done = threading.Event()
    refresh_tids: list[int] = []

    def on_insert(_payload, _tid):
        in_insert.set()
        allow_insert.wait(timeout=5)

    def refresh_fn(**_k):
        refresh_tids.append(threading.get_ident())
        refresh_done.set()
        return {"completed": True}

    db = _CourseWritingDB(on_insert=on_insert)
    _wire_common(monkeypatch, db, lab=False, refresh_fn=refresh_fn)
    ai_calls = 0

    async def fake_grade(items, **_k):
        nonlocal ai_calls
        ai_calls += 1
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)

    def submit():
        return sentence_lab.submit_course_writing(
            user_id=USER["id"], bank_id="bank-1", answers={"q1": "Cancel test"}
        )

    async def run():
        task = asyncio.create_task(submit())
        while not in_insert.is_set():
            await asyncio.sleep(0.005)
        task.cancel()
        await asyncio.sleep(0.02)
        # The write is still running: pressing again must not pay for a second grading.
        with pytest.raises(HTTPException) as again:
            await asyncio.wait_for(submit(), timeout=3)
        assert again.value.status_code == 409 and again.value.detail["in_flight"] is True
        allow_insert.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert refresh_done.is_set(), "refresh_course_completion must finish in same worker thread"
        save_refresh_tids = list(refresh_tids)
        with pytest.raises(HTTPException) as later:
            await submit()
        assert later.value.detail == "Phần tự luận chỉ nộp được một lần."
        return save_refresh_tids

    save_refresh_tids = asyncio.run(run())
    assert ai_calls == 1
    assert len(db.inserts) == 1
    insert_tid = [tid for op, tbl, tid in db.calls if op == "insert" and tbl == "course_writing_submissions"][0]
    assert save_refresh_tids == [insert_tid]
    # 752 repairs the course ledger again on the subsequent already-graded 409 path.
    assert len(refresh_tids) == 2 and refresh_tids[0] == insert_tid


# ── 6. Completion refresh failure returns completion_pending ─────────────────

def test_submit_course_writing_refresh_failure_sets_completion_pending(monkeypatch):
    db = _CourseWritingDB()

    def boom(**_k):
        raise RuntimeError("completion DB down")

    _wire_common(monkeypatch, db, lab=False, refresh_fn=boom)

    async def fake_grade(items, **_k):
        return _ok_grade(items)

    monkeypatch.setattr(course_writing_grader, "grade", fake_grade)
    res = asyncio.run(sentence_lab.submit_course_writing(
        user_id=USER["id"], bank_id="bank-1", answers={"q1": "Still returns"}
    ))
    assert res["total"] == 1
    assert res["completion_pending"] is True
    assert "course" not in res
    assert len(db.inserts) == 1


# ── 7. GrammarCheckService.check: off-loop, cache, health probe, 3 branches ──

def test_grammar_check_offloop_and_cache_not_counted_in_timeout(monkeypatch):
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    seen: dict[str, list[int]] = {"get": [], "run": [], "persist": [], "set": []}
    svc = grammar_check.GrammarCheckService(timeout_seconds=0.12)

    def fake_get(_sha):
        seen["get"].append(threading.get_ident())
        time.sleep(0.18)  # longer than 0.12s worker timeout!
        return None

    def fake_run(_txt):
        seen["run"].append(threading.get_ident())
        time.sleep(0.02)
        return grammar_check.GrammarCheckResult(errors=[], total_count=1, displayed_count=1, cached=False)

    def fake_persist(events, *_a):
        seen["persist"].append(threading.get_ident())
        assert len(events) == 1 and events[0].outcome == "success"
        time.sleep(0.05)

    def fake_set(_sha, _res):
        seen["set"].append(threading.get_ident())
        time.sleep(0.18)  # longer than 0.12s worker timeout!

    monkeypatch.setattr(grammar_check, "_cache_get", fake_get)
    monkeypatch.setattr(grammar_check, "_cache_set", fake_set)
    monkeypatch.setattr(svc, "_run_sync", fake_run)
    monkeypatch.setattr(svc, "_persist_events", fake_persist)

    async def run():
        loop_tid = threading.get_ident()
        ticks = 0
        stop = asyncio.Event()

        async def heartbeat():
            nonlocal ticks
            while not stop.is_set():
                await asyncio.sleep(0.01)
                ticks += 1

        hb = asyncio.create_task(heartbeat())
        try:
            res = await svc.check("She go to school.")
        finally:
            stop.set()
            await hb
        return loop_tid, ticks, res

    loop_tid, ticks, res = asyncio.run(run())
    assert res is not None and res.total_count == 1
    assert ticks >= 8, f"event loop stalled during grammar check: {ticks} ticks"
    for k, tids in seen.items():
        assert len(tids) == 1 and tids[0] != loop_tid, f"{k} must run once off-loop, got {tids} (loop={loop_tid})"


@pytest.mark.parametrize("mode,expected_outcome,expected_status,expected_none", [
    ("success", "success", None, False),
    ("timeout", "non_retryable", "timeout", True),
    ("exception", "non_retryable", "exception", True),
])
def test_grammar_check_three_branches_persist_once_and_tolerate_persist_failure(
    monkeypatch, mode, expected_outcome, expected_status, expected_none
):
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    svc = grammar_check.GrammarCheckService(timeout_seconds=0.05)
    recorded: list[tuple[int, list]] = []

    monkeypatch.setattr(grammar_check, "_cache_get", lambda _sha: None)
    monkeypatch.setattr(grammar_check, "_cache_set", lambda *_a: None)

    def fake_run(_txt):
        if mode == "timeout":
            time.sleep(0.25)
        elif mode == "exception":
            raise RuntimeError("worker boom")
        return grammar_check.GrammarCheckResult(errors=[], total_count=2, displayed_count=2, cached=False)

    def fake_persist(events, *_a):
        recorded.append((threading.get_ident(), list(events)))
        raise RuntimeError("telemetry DB down")

    monkeypatch.setattr(svc, "_run_sync", fake_run)
    monkeypatch.setattr(svc, "_persist_events", fake_persist)

    async def run():
        return threading.get_ident(), await svc.check("Sample transcript.")

    loop_tid, res = asyncio.run(run())
    assert (res is None) is expected_none
    if not expected_none:
        assert res.total_count == 2
    assert len(recorded) == 1
    persist_tid, events = recorded[0]
    assert persist_tid != loop_tid
    assert len(events) == 1
    assert events[0].outcome == expected_outcome
    assert events[0].error_status == expected_status


def test_grammar_check_health_probe_skips_cache_and_cache_errors_ignored(monkeypatch):
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    svc = grammar_check.GrammarCheckService(timeout_seconds=1.0)
    get_calls, set_calls = [], []
    monkeypatch.setattr(grammar_check, "_cache_get", lambda sha: get_calls.append(sha) or None)
    monkeypatch.setattr(grammar_check, "_cache_set", lambda sha, r: set_calls.append(sha))
    monkeypatch.setattr(svc, "_run_sync", lambda _t: grammar_check.GrammarCheckResult(errors=[], total_count=1, displayed_count=1, cached=False))
    monkeypatch.setattr(svc, "_persist_events", lambda *_a: None)

    probe_res = asyncio.run(svc.check("Health probe sentence.", _health_probe=True))
    assert probe_res is not None and probe_res.total_count == 1
    assert get_calls == [] and set_calls == []

    # Cache read/write errors are ignored (DB fails inside _cache_get/_cache_set)
    class _BrokenCacheDB:
        def table(self, _name):
            raise RuntimeError("cache down")

    monkeypatch.setattr(grammar_check, "supabase_admin", _BrokenCacheDB())
    assert grammar_check._cache_get("abc") is None
    grammar_check._cache_set("abc", probe_res)
