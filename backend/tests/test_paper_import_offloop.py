"""Nhập và sửa đề Listening, Reading: DB, tải âm thanh và ký link không chạy trên vòng sự kiện."""

from __future__ import annotations

import asyncio
import copy
import threading
import time
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

import test_admin_reading_data_loss_guards as paper_db
from offloop_harness import FakeDB, recorder, run_route
from routers import admin_reading
from routers.listening import admin_audit, admin_import


@pytest.mark.parametrize("module, call", [
    (admin_import, lambda: admin_import.admin_get_listening_test("t1", authorization="x")),
    (admin_reading, lambda: admin_reading.admin_get_reading_test("t1", authorization="x")),
])
def test_paper_routes(monkeypatch, module, call):
    async def missing_paper():
        try:
            return await call()
        except HTTPException as exc:
            return exc.status_code
    out, _ = run_route(monkeypatch, module, FakeDB(), missing_paper, auth="require_admin")
    assert out == 404


def test_signed_audio_links(monkeypatch):
    seen, signed = [], []
    db = FakeDB()
    bucket = SimpleNamespace(create_signed_url=recorder(signed, {"signedURL": "https://x.test/a"}))
    db.storage = SimpleNamespace(from_=lambda _name: bucket)
    monkeypatch.setattr(admin_audit, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_audit, "supabase_admin", db)
    monkeypatch.setattr(admin_audit, "_fetch_test_or_404", recorder(seen, {"id": "t1", "full_audio_storage_path": "a.mp3"}))
    asyncio.run(admin_audit.admin_get_test_audio_signed_urls("t1", authorization="x"))
    assert signed and threading.get_ident() not in {*seen, *signed, *(c[2] for c in db.calls)}


class _SlowUniqueDB(paper_db._DB):
    """Nhả luồng ở mỗi lệnh, và giữ UNIQUE (passage_id, q_num) như bảng thật."""

    def table(self, name):
        query = super().table(name)
        execute = query.execute

        def run():
            time.sleep(0.005)
            if name != "reading_questions" or query.op != "insert":
                return execute()
            rows = self.rows.setdefault(name, [])
            taken = {(r["passage_id"], r["q_num"]) for r in rows}
            if any((r["passage_id"], r["q_num"]) in taken for r in query.payload):
                raise RuntimeError("23505 duplicate key value")
            rows.extend(dict(r) for r in query.payload)
            return SimpleNamespace(data=list(query.payload), count=None)
        query.execute = run
        return query


def test_two_imports_of_one_paper_do_not_mix(monkeypatch):
    db = _SlowUniqueDB(rows={"reading_tests": [{"id": "t1", "test_id": "P1"}],
                             "reading_passages": [{"id": "p1", "slug": "s1", "test_id": "t1", "library": "l3_test"}],
                             "reading_questions": [{"passage_id": "p1", "q_num": 1, "prompt": "old"}]})
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(admin_reading, "build_reading_test_payloads", lambda p: {
        "test_row": {"test_id": "P1"}, "passage_rows": [{"slug": "s1", "title": p.version}],
        "passage_questions": [("s1", [{"q_num": 1, "prompt": p.version}])]})

    async def both():
        return await asyncio.gather(*(admin_reading._commit_l3_parsed(
            SimpleNamespace(test_id="P1", version=v, as_preview=lambda: {}), False, {"id": "a1"},
            audience="exam_only")
            for v in ("A", "B")))
    assert [r["action"] for r in asyncio.run(both())] == ["updated", "updated"]
    assert [q["prompt"] for q in db.rows["reading_questions"]] == [db.rows["reading_passages"][0]["title"]]


def test_two_imports_of_one_passage_do_not_mix(monkeypatch):
    db = _SlowUniqueDB(rows={"reading_passages": [{"id": "p1", "slug": "s1", "test_id": None}],
                             "reading_questions": [{"passage_id": "p1", "q_num": 1, "prompt": "old"}]})
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_reading, "_split_frontmatter", lambda _t: ({"content_type": "reading_passage_l1"}, ""))
    monkeypatch.setattr(admin_reading, "parse_reading_passage", lambda text: SimpleNamespace(
        slug="s1", title=text, questions=[text], image_url=None, as_preview=lambda: {}))
    monkeypatch.setattr(admin_reading, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(admin_reading, "build_reading_passage_payload", lambda p, slug: {"slug": slug, "title": p.title})
    monkeypatch.setattr(admin_reading, "build_reading_question_payloads",
                        lambda qs, pid: [{"passage_id": pid, "q_num": 1, "prompt": qs[0]}])

    async def both():
        return await asyncio.gather(*(admin_reading.import_reading_content(
            UploadFile(BytesIO(v), filename="a.md"), False, "x") for v in (b"A", b"B")))
    assert [r["action"] for r in asyncio.run(both())] == ["updated", "updated"]
    assert [q["prompt"] for q in db.rows["reading_questions"]] == [db.rows["reading_passages"][0]["title"]]


def test_map_upload_keeps_an_answer_saved_meanwhile(monkeypatch):
    payload = {"template_kind": "plan_label", "answer": "old"}
    exercise = {"id": "e1", "content_id": "c1", "payload": payload}
    db = FakeDB({"listening_content": [{"test_id": "t1"}], "listening_exercises": [exercise]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded
    db.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
        upload=lambda *_a: exercise.update(payload={**payload, "answer": "new"})))
    monkeypatch.setattr(admin_audit, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_audit, "supabase_admin", db)
    monkeypatch.setattr(admin_audit, "_fetch_exercise_or_404", lambda _id: dict(exercise))
    monkeypatch.setattr(admin_audit, "_sign_map_image_url", lambda _p: "https://x.test/a")
    png = UploadFile(BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 5000), filename="a.png")
    asyncio.run(admin_audit.admin_upload_map_image("e1", image_file=png, authorization="x"))
    assert saved[0]["payload"]["answer"] == "new"
    assert saved[0]["payload"]["map_image_source"] == "manual_upload"


def test_diagram_upload_keeps_an_answer_saved_meanwhile(monkeypatch):
    import services.reading_image as reading_image

    payload = {"answer": "old", "template": {"title": "Cycle"}}
    question = {"id": "q1", "passage_id": "p1", "question_type": "diagram_label_completion", "payload": payload}
    db = FakeDB({"reading_questions": [question]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded

    def fake_upload(**_kw):
        question["payload"] = {**payload, "answer": "new"}
        return {
            "image_storage_path": "t1/q1.png",
            "image_size_bytes": 5008,
            "image_format": "png",
            "image_source": "manual_upload",
            "image_uploaded_at": "2026-12-24T00:00:00Z",
        }

    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "_fetch_question_or_404", lambda _id: dict(question))
    monkeypatch.setattr(admin_reading, "_resolve_test_id_for_question", lambda _pid: "t1")
    monkeypatch.setattr(admin_reading, "_sign_diagram_image_url", lambda _p: "https://x.test/d")
    monkeypatch.setattr(reading_image, "upload_diagram_image", fake_upload)
    png = UploadFile(BytesIO(b"\x89PNG\r\n\x1a\n" + b"0" * 5000), filename="d.png")
    asyncio.run(admin_reading.admin_upload_diagram_image("q1", image_file=png, authorization="x"))
    assert saved[0]["payload"]["answer"] == "new"
    assert saved[0]["payload"]["template"]["image_source"] == "manual_upload"
    assert saved[0]["payload"]["template"]["title"] == "Cycle"


def test_diagram_delete_keeps_an_answer_saved_meanwhile(monkeypatch):
    payload = {
        "answer": "old",
        "template": {
            "title": "Cycle",
            "image_storage_path": "t1/q1-old.png",
            "image_source": "manual_upload",
        },
    }
    question = {"id": "q1", "passage_id": "p1", "payload": payload}
    db = FakeDB({"reading_questions": [question]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded
    db.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
        remove=lambda _paths: question.update(payload={**payload, "answer": "new"})))
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "_fetch_question_or_404", lambda _id: dict(question))
    res = asyncio.run(admin_reading.admin_delete_diagram_image("q1", authorization="x"))
    assert res == {"question_id": "q1", "deleted": True}
    assert saved[0]["payload"]["answer"] == "new"
    assert saved[0]["payload"]["template"] == {"title": "Cycle"}


def test_diagram_delete_keeps_a_newer_image_uploaded_meanwhile(monkeypatch):
    payload = {
        "answer": "old",
        "template": {
            "title": "Cycle",
            "image_storage_path": "t1/q1-old.png",
            "image_source": "manual_upload",
        },
    }
    newer = {
        "answer": "old",
        "template": {
            "title": "Cycle",
            "image_storage_path": "t1/q1-new.png",
            "image_source": "manual_upload",
        },
    }
    question = {"id": "q1", "passage_id": "p1", "payload": payload}
    db = FakeDB({"reading_questions": [question]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded
    db.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
        remove=lambda _paths: question.update(payload=newer)))
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "_fetch_question_or_404", lambda _id: dict(question))
    res = asyncio.run(admin_reading.admin_delete_diagram_image("q1", authorization="x"))
    assert res == {"question_id": "q1", "deleted": False}
    assert saved == []
    assert question["payload"]["template"]["image_storage_path"] == "t1/q1-new.png"


def test_map_delete_keeps_an_answer_saved_meanwhile(monkeypatch):
    payload = {
        "template_kind": "plan_label",
        "answer": "old",
        "map_image_storage_path": "t1/e1-old.png",
        "map_image_source": "manual_upload",
    }
    exercise = {"id": "e1", "content_id": "c1", "payload": payload}
    db = FakeDB({"listening_exercises": [exercise]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded
    db.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
        remove=lambda _paths: exercise.update(payload={**payload, "answer": "new"})))
    monkeypatch.setattr(admin_audit, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_audit, "supabase_admin", db)
    monkeypatch.setattr(admin_audit, "_fetch_exercise_or_404", lambda _id: dict(exercise))
    res = asyncio.run(admin_audit.admin_delete_map_image("e1", authorization="x"))
    assert res == {"deleted": True, "had_image": True}
    assert saved[0]["payload"]["answer"] == "new"
    assert "map_image_storage_path" not in saved[0]["payload"]
    assert "map_image_source" not in saved[0]["payload"]


def test_map_delete_keeps_a_newer_image_uploaded_meanwhile(monkeypatch):
    payload = {
        "template_kind": "plan_label",
        "answer": "old",
        "map_image_storage_path": "t1/e1-old.png",
        "map_image_source": "manual_upload",
    }
    newer = {
        "template_kind": "plan_label",
        "answer": "old",
        "map_image_storage_path": "t1/e1-new.png",
        "map_image_source": "manual_upload",
    }
    exercise = {"id": "e1", "content_id": "c1", "payload": payload}
    db = FakeDB({"listening_exercises": [exercise]})
    saved, table = [], db.table

    def recorded(name):
        query = table(name)
        update = query.update
        query.update = lambda value: (saved.append(value), update(value))[1]
        return query
    db.table = recorded
    db.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
        remove=lambda _paths: exercise.update(payload=newer)))
    monkeypatch.setattr(admin_audit, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_audit, "supabase_admin", db)
    monkeypatch.setattr(admin_audit, "_fetch_exercise_or_404", lambda _id: dict(exercise))
    res = asyncio.run(admin_audit.admin_delete_map_image("e1", authorization="x"))
    assert res == {"deleted": False, "had_image": True}
    assert saved == []
    assert exercise["payload"]["map_image_storage_path"] == "t1/e1-new.png"


class _SlowDB(paper_db._DB):
    """Nhả luồng trước mỗi lệnh, và trả bản sao như PostgREST."""

    def table(self, name):
        query = super().table(name)
        execute = query.execute

        def run():
            time.sleep(0.01)
            return SimpleNamespace(data=copy.deepcopy(execute().data), count=None)
        query.execute = run
        return query


@pytest.mark.parametrize("share_body, share_kept", [({"revoke": True}, False), ({"expires_in_days": 3}, True)])
def test_locking_a_paper_while_its_link_changes_keeps_both(monkeypatch, share_body, share_kept):
    db = _SlowDB(rows={"reading_tests": [
        {"id": "t1", "test_id": "P1", "metadata": {"share": {"token": "old"}, "note": "keep"}}]})
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))

    async def both():
        return await asyncio.gather(
            admin_reading.admin_lock_reading_test("P1", {"locked": True}, "x"),
            admin_reading.admin_share_reading_test("P1", share_body, "x"))
    locked, shared = asyncio.run(both())
    metadata = db.rows["reading_tests"][0]["metadata"]
    assert metadata["access"]["password"] == locked["password"]
    assert metadata.get("share", {}).get("token") == (shared["share"]["token"] if share_kept else None)
    assert metadata["note"] == "keep"


@pytest.mark.parametrize("insert_fails, expected", [(False, "new"), (True, "old")])
def test_cancelled_import_leaves_a_full_question_set(monkeypatch, insert_fails, expected):
    """Huỷ đúng lúc lệnh xoá đã ghi: bộ câu hỏi vẫn đủ, là bộ mới hoặc bộ cũ."""
    db = _SlowUniqueDB(rows={"reading_passages": [{"id": "p1", "slug": "s1", "test_id": None}],
                             "reading_questions": [{"id": "q0", "passage_id": "p1", "q_num": 1, "prompt": "old"}]})
    deleted, resume, inserts, table = threading.Event(), threading.Event(), [], db.table

    def held(name):
        query = table(name)
        execute = query.execute

        def run():
            if name == "reading_questions" and query.op == "insert":
                inserts.append(1)
                if insert_fails and len(inserts) == 1:
                    raise RuntimeError("insert refused")
            out = execute()
            if name == "reading_questions" and query.op == "delete":
                deleted.set()
                resume.wait(5)
            return out
        query.execute = run
        return query
    db.table = held
    monkeypatch.setattr(admin_reading, "supabase_admin", db)
    monkeypatch.setattr(admin_reading, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_reading, "_split_frontmatter", lambda _t: ({"content_type": "reading_passage_l1"}, ""))
    monkeypatch.setattr(admin_reading, "parse_reading_passage", lambda _t: SimpleNamespace(
        slug="s1", title="T", questions=["new"], image_url=None, as_preview=lambda: {}))
    monkeypatch.setattr(admin_reading, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(admin_reading, "build_reading_passage_payload", lambda _p, slug: {"slug": slug})
    monkeypatch.setattr(admin_reading, "build_reading_question_payloads",
                        lambda qs, pid: [{"passage_id": pid, "q_num": 1, "prompt": qs[0]}])

    async def cancel_after_delete():
        task = asyncio.create_task(admin_reading.import_reading_content(
            UploadFile(BytesIO(b"x"), filename="a.md"), False, "x"))
        assert await asyncio.to_thread(deleted.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        resume.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    asyncio.run(cancel_after_delete())  # closes only after the worker thread is done
    assert [q["prompt"] for q in db.rows["reading_questions"]] == [expected]
