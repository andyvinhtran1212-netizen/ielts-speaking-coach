"""850 P3 (D-1080 / ADMIN-REST-OFFLOOP-1 G3): admin content writes stay off-loop and race-safe.

Covers:
1. G-3: concurrent feature_flags updates for the same user preserve both keys (per-user lock).
2. Visibility swap rotate: order preserved, rollback on mid-flight failure, same-topic serialization.
3. Self-cleaning lock tables leave zero stale entries after completion.
4. Representative write/delete handlers do not block concurrent /health under a slow DB.
"""
from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException


@pytest.mark.asyncio
async def test_g3_vocab_flag_per_user_lock_preserves_other_flag(monkeypatch):
    """Two concurrent flag writes on the same user must serialize so neither key is lost."""
    import routers.admin.vocab as mod

    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "email": "admin@averlearning.com", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)

    state = {"feature_flags": {"other_flag": False}}
    in_flight = 0
    max_in_flight = 0
    state_guard = threading.Lock()

    class _Query:
        def __init__(self):
            self._op = "select"
            self._payload = None

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def update(self, payload):
            self._op = "update"
            self._payload = payload
            return self

        def eq(self, *_a, **_kw):
            return self

        def single(self):
            return self

        def execute(self):
            nonlocal in_flight, max_in_flight
            if self._op == "select":
                with state_guard:
                    in_flight += 1
                    max_in_flight = max(max_in_flight, in_flight)
                time.sleep(0.08)
                with state_guard:
                    snap = dict(state["feature_flags"])
                return SimpleNamespace(data={"id": "u-1", "feature_flags": snap})
            with state_guard:
                state["feature_flags"] = dict(self._payload["feature_flags"])
                in_flight -= 1
            return SimpleNamespace(data=[{"id": "u-1"}])

    monkeypatch.setattr(mod, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))

    def _other_flag_writer():
        lock = mod._acquire_user_flag_lock("u-1")
        try:
            with lock:
                snap = dict(state["feature_flags"])
                time.sleep(0.08)
                snap["other_flag"] = True
                state["feature_flags"] = snap
        finally:
            mod._release_user_flag_lock("u-1")

    t1 = asyncio.create_task(
        mod.admin_set_vocab_flag("u-1", mod.VocabFlagPayload(enabled=True), authorization="Bearer t")
    )
    t2 = asyncio.create_task(asyncio.to_thread(_other_flag_writer))
    await asyncio.gather(t1, t2)

    assert state["feature_flags"] == {"other_flag": True, "vocab_enabled": True}
    assert max_in_flight == 1
    assert "u-1" not in mod._USER_FLAG_LOCKS


@pytest.mark.asyncio
async def test_visibility_swap_preserves_order_and_rolls_back_on_activate_error(monkeypatch):
    import routers.admin._common as mod

    rows_db = {
        "old-1": {"id": "old-1", "topic_id": "t-1", "part": 1, "order_num": 1, "is_active": True},
        "old-2": {"id": "old-2", "topic_id": "t-1", "part": 1, "order_num": 2, "is_active": True},
    }
    fail_activate = False
    seq = 0

    class _Query:
        def __init__(self):
            self._op = None
            self._payload = None
            self._filters = []

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def update(self, payload):
            self._op = "update"
            self._payload = payload
            return self

        def delete(self):
            self._op = "delete"
            return self

        def eq(self, k, v):
            self._filters.append(("eq", k, v))
            return self

        def in_(self, k, vals):
            self._filters.append(("in", k, set(vals)))
            return self

        def _match(self, row):
            for kind, k, v in self._filters:
                if kind == "eq" and row.get(k) != v:
                    return False
                if kind == "in" and row.get(k) not in v:
                    return False
            return True

        def execute(self):
            nonlocal seq
            if self._op == "select":
                matched = [dict(r) for r in rows_db.values() if self._match(r)]
                return SimpleNamespace(data=matched, count=len(matched))
            if self._op == "insert":
                inserted = []
                for item in self._payload:
                    seq += 1
                    rid = f"new-{seq}"
                    row = {**item, "id": rid}
                    rows_db[rid] = row
                    inserted.append(dict(row))
                return SimpleNamespace(data=inserted)
            if self._op == "update":
                if fail_activate and self._payload.get("is_active") is True and any(
                    k == "id" and any(x.startswith("new-") for x in v) for _, k, v in self._filters
                ):
                    raise RuntimeError("activate failed")
                for row in rows_db.values():
                    if self._match(row):
                        row.update(self._payload)
                return SimpleNamespace(data=[])
            if self._op == "delete":
                for rid in [rid for rid, row in rows_db.items() if self._match(row)]:
                    del rows_db[rid]
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[])

    monkeypatch.setattr(mod, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))

    new_rows = [
        {"topic_id": "t-1", "part": 1, "order_num": 1, "question_text": "Q1"},
        {"topic_id": "t-1", "part": 1, "order_num": 2, "question_text": "Q2"},
    ]

    # Failure during activation must restore old active set and remove staged rows.
    fail_activate = True
    with pytest.raises(HTTPException) as exc:
        await mod._replace_topic_questions_with_visibility_swap(
            "t-1", new_rows, [rows_db["old-1"], rows_db["old-2"]]
        )
    assert exc.value.status_code == 500
    assert rows_db["old-1"]["is_active"] is True
    assert rows_db["old-2"]["is_active"] is True
    assert not any(k.startswith("new-") for k in rows_db)
    assert "t-1" not in mod._TOPIC_ROTATE_LOCKS

    # Happy path swaps cleanly and removes old inactive rows.
    fail_activate = False
    result = await mod._replace_topic_questions_with_visibility_swap(
        "t-1", new_rows, [rows_db["old-1"], rows_db["old-2"]]
    )
    assert [r["order_num"] for r in result] == [1, 2]
    assert all(r["is_active"] is True for r in result)
    assert not any(k.startswith("old-") for k in rows_db)
    assert "t-1" not in mod._TOPIC_ROTATE_LOCKS


@pytest.mark.asyncio
async def test_visibility_swap_serializes_concurrent_rotates(monkeypatch):
    import routers.admin._common as mod

    active_calls = 0
    max_active_calls = 0
    guard = threading.Lock()

    class _Query:
        def __init__(self):
            self._op = None
            self._payload = None

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def update(self, _payload):
            self._op = "update"
            return self

        def delete(self):
            self._op = "delete"
            return self

        def eq(self, *_a, **_kw):
            return self

        def in_(self, *_a, **_kw):
            return self

        def execute(self):
            nonlocal active_calls, max_active_calls
            if self._op == "insert":
                with guard:
                    active_calls += 1
                    max_active_calls = max(max_active_calls, active_calls)
                time.sleep(0.08)
                with guard:
                    active_calls -= 1
                return SimpleNamespace(
                    data=[{**r, "id": f"n-{i}"} for i, r in enumerate(self._payload)]
                )
            return SimpleNamespace(data=[])

    monkeypatch.setattr(mod, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))

    rows = [{"topic_id": "t-9", "part": 1, "order_num": 1, "question_text": "Q"}]
    await asyncio.gather(
        mod._replace_topic_questions_with_visibility_swap("t-9", rows, []),
        mod._replace_topic_questions_with_visibility_swap("t-9", rows, []),
    )
    assert max_active_calls == 1
    assert "t-9" not in mod._TOPIC_ROTATE_LOCKS


@pytest.mark.asyncio
async def test_visibility_swap_rereads_active_rows_inside_lock(monkeypatch):
    """Two concurrent rotates that both captured stale set A before AI must leave only ONE active set."""
    import routers.admin._common as mod

    rows_db = {
        "a-1": {"id": "a-1", "topic_id": "t-r", "part": 1, "order_num": 1, "is_active": True},
    }
    seq = 0
    guard = threading.Lock()

    class _Query:
        def __init__(self):
            self._op = None
            self._payload = None
            self._filters = []

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def update(self, payload):
            self._op = "update"
            self._payload = payload
            return self

        def delete(self):
            self._op = "delete"
            return self

        def eq(self, k, v):
            self._filters.append(("eq", k, v))
            return self

        def in_(self, k, vals):
            self._filters.append(("in", k, set(vals)))
            return self

        def _match(self, row):
            for kind, k, v in self._filters:
                if kind == "eq" and row.get(k) != v:
                    return False
                if kind == "in" and row.get(k) not in v:
                    return False
            return True

        def execute(self):
            nonlocal seq
            with guard:
                if self._op == "select":
                    matched = [dict(r) for r in rows_db.values() if self._match(r)]
                    return SimpleNamespace(data=matched, count=len(matched))
                if self._op == "insert":
                    inserted = []
                    for item in self._payload:
                        seq += 1
                        rid = f"n-{seq}"
                        row = {**item, "id": rid}
                        rows_db[rid] = row
                        inserted.append(dict(row))
                    return SimpleNamespace(data=inserted)
                if self._op == "update":
                    for row in rows_db.values():
                        if self._match(row):
                            row.update(self._payload)
                    return SimpleNamespace(data=[])
                if self._op == "delete":
                    for rid in [rid for rid, row in rows_db.items() if self._match(row)]:
                        del rows_db[rid]
                    return SimpleNamespace(data=[])
            return SimpleNamespace(data=[])

    monkeypatch.setattr(mod, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))
    stale_snapshot = [dict(rows_db["a-1"])]
    rows_b = [{"topic_id": "t-r", "part": 1, "order_num": 1, "question_text": "B1"}]
    rows_c = [{"topic_id": "t-r", "part": 1, "order_num": 1, "question_text": "C1"}]

    await asyncio.gather(
        mod._replace_topic_questions_with_visibility_swap("t-r", rows_b, stale_snapshot),
        mod._replace_topic_questions_with_visibility_swap("t-r", rows_c, stale_snapshot),
    )

    active = [r for r in rows_db.values() if r.get("is_active")]
    assert len(active) == 1, f"Expected exactly 1 active question set, got {active}"
    assert "t-r" not in mod._TOPIC_ROTATE_LOCKS


@pytest.mark.asyncio
async def test_create_topic_question_serializes_order_num_per_topic(monkeypatch):
    """Two concurrent creates with order_num=0 must get distinct consecutive numbers [1, 2]."""
    import routers.admin.topics as mod
    import routers.admin._common as common_mod

    async def _fake_admin(_auth=None):
        return {"id": "admin-1", "email": "admin@averlearning.com", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)
    monkeypatch.setattr(mod, "_touch_topic", lambda _tid: None)

    stored: list[dict] = []
    guard = threading.Lock()

    class _Query:
        def __init__(self):
            self._op = None
            self._payload = None

        def select(self, *_a, **_kw):
            self._op = "select"
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = payload
            return self

        def eq(self, *_a, **_kw):
            return self

        def execute(self):
            if self._op == "select":
                with guard:
                    count = len(stored)
                time.sleep(0.06)
                return SimpleNamespace(data=[], count=count)
            with guard:
                row = {**self._payload, "id": f"q-{len(stored) + 1}", "is_active": True}
                stored.append(row)
                return SimpleNamespace(data=[dict(row)])

    monkeypatch.setattr(mod, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))

    r1, r2 = await asyncio.gather(
        mod.create_topic_question(
            "t-q",
            mod.CreateTopicQuestionRequest(part=1, question_text="Q1", order_num=0),
            authorization="Bearer t",
        ),
        mod.create_topic_question(
            "t-q",
            mod.CreateTopicQuestionRequest(part=1, question_text="Q2", order_num=0),
            authorization="Bearer t",
        ),
    )

    assert sorted([r1["order_num"], r2["order_num"]]) == [1, 2]
    assert "t-q" not in common_mod._TOPIC_ROTATE_LOCKS


@pytest.mark.asyncio
async def test_admin_content_write_endpoints_do_not_block_health(monkeypatch):
    from main import app
    import routers.admin.topics as mod_topics
    import routers.admin_quiz as mod_quiz
    import routers.admin_exam_content as mod_exam

    async def _fake_admin(_auth=None):
        return {"id": "00000000-0000-0000-0000-000000000001", "email": "admin@averlearning.com", "role": "admin"}

    for mod in (mod_topics, mod_quiz, mod_exam):
        monkeypatch.setattr(mod, "require_admin", _fake_admin)

    class _SlowQuery:
        def __getattr__(self, _name):
            return lambda *_a, **_kw: self

        def execute(self):
            time.sleep(0.35)
            return SimpleNamespace(data=[{"id": "11111111-1111-1111-1111-111111111111", "title": "T", "part": 1, "is_active": True}], count=1)

    monkeypatch.setattr(mod_topics, "supabase_admin", SimpleNamespace(table=lambda _n: _SlowQuery()))
    monkeypatch.setattr(mod_quiz, "supabase_admin", SimpleNamespace(table=lambda _n: _SlowQuery()))
    monkeypatch.setattr(mod_exam.svc, "set_course_level", lambda *_a, **_kw: (time.sleep(0.35) or {"id": "x", "course_level": "B2"}))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/health")).status_code == 200

        for method, url, body in (
            ("POST", "/admin/topics", {"title": "Travel", "part": 1}),
            ("DELETE", "/admin/quiz/banks/11111111-1111-1111-1111-111111111111", None),
            ("PATCH", "/admin/exam-content/reading/11111111-1111-1111-1111-111111111111/level", {"course_level": "B2"}),
        ):
            slow_task = asyncio.create_task(
                client.request(method, url, json=body, headers={"Authorization": "Bearer test"})
            )
            t0 = time.perf_counter()
            await asyncio.sleep(0.02)
            health = await client.get("/health")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            resp = await slow_task
            assert health.status_code == 200
            assert resp.status_code in (200, 201), (method, url, resp.status_code, resp.text)
            assert elapsed_ms < 150.0, f"{method} {url} blocked /health for {elapsed_ms:.1f} ms"
