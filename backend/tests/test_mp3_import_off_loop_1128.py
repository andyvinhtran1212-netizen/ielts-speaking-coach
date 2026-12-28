"""Tests for 1128 (MP3-IMPORT-OFF-LOOP-1 / D-1463).

Covers:
  1. All 6 audio validate/assemble router call sites run off the asyncio event loop.
  2. admin_assemble_test_audio holds a single-assembly lock INSIDE the worker
     thread (client cancel does not release early; 2nd caller gets 409).
  3. admin_assemble_test_audio re-reads section updated_at before writing;
     if any part changed during assembly, returns 409 and writes nothing.
  4. probe_mp3_duration_seconds streams 8 kHz mono s16le PCM via ffmpeg,
     matches pydub on synthetic mono/stereo/CBR/VBR/ID3/60s/59.95s MP3s,
     rejects M4A-renamed-.mp3 / corrupt / empty / timed-out inputs with
     RuntimeError, and leaves zero temp files behind.
"""
from __future__ import annotations

import asyncio
import io
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException, UploadFile

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers.listening import admin_audit, admin_import  # noqa: E402
from services import listening_audio  # noqa: E402


# ── Helpers ──────────────────────────────────────────────────────────────────


class _FakeQuery:
    def __init__(self, table_name: str, db: dict, on_execute=None):
        self._table = table_name
        self._db = db
        self._on_execute = on_execute
        self._op = "select"
        self._filters: list[tuple[str, str, object]] = []
        self._payload = None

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

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def order(self, *_a, **_kw):
        return self

    def limit(self, *_a, **_kw):
        return self

    def execute(self):
        if self._on_execute is not None:
            res = self._on_execute(self._table, self._op, self._payload)
            if res is not None:
                return SimpleNamespace(data=res)
        rows = self._db.get(self._table, [])
        if callable(rows):
            return SimpleNamespace(data=rows(self._op, self._payload))
        if self._op == "update":
            self._db.setdefault("_updates", []).append((self._table, self._payload))
            return SimpleNamespace(data=rows)
        return SimpleNamespace(data=rows)


class _FakeStorageBucket:
    def __init__(self, downloads: dict[str, bytes] | None = None):
        self._downloads = downloads or {}
        self.uploads: list[tuple[str, bytes]] = []

    def download(self, path: str) -> bytes:
        return self._downloads.get(path, b"fake-mp3")

    def upload(self, path: str, data: bytes, *_a, **_kw):
        self.uploads.append((path, data))
        return {"path": path}

    def create_signed_url(self, path: str, _expires: int):
        return {"signedURL": f"https://example.test/{path}"}


class _FakeSupabase:
    def __init__(self, tables: dict, bucket: _FakeStorageBucket | None = None, on_execute=None):
        self._tables = tables
        self._on_execute = on_execute
        self.storage = SimpleNamespace(from_=lambda _name: bucket or _FakeStorageBucket())

    def table(self, name: str):
        return _FakeQuery(name, self._tables, on_execute=self._on_execute)


def _upload_file(filename: str, content: bytes) -> UploadFile:
    return UploadFile(filename=filename, file=io.BytesIO(content))


async def _run_and_verify_off_loop(coro, started: threading.Event, release: threading.Event):
    """Run ``coro`` concurrently with a fast event-loop tick check."""
    task = asyncio.create_task(coro)
    tick_ok = False
    while not started.is_set() and not task.done():
        await asyncio.sleep(0.005)
    assert started.is_set(), "patched sync function was never invoked"
    # Event loop MUST stay responsive while the worker thread blocks on `release`.
    t0 = time.monotonic()
    await asyncio.sleep(0.01)
    elapsed = time.monotonic() - t0
    tick_ok = elapsed < 0.2
    release.set()
    result = await task
    assert tick_ok, f"event loop stalled for {elapsed:.3f}s"
    return result


# ── Commit 1: Off event loop for all 6 call sites ────────────────────────────


def test_admin_upload_test_full_audio_runs_off_loop():
    async def _run():
        started = threading.Event()
        release = threading.Event()
        seen_threads: list[int] = []
        main_tid = threading.get_ident()

        def _fake_validate(_data: bytes):
            seen_threads.append(threading.get_ident())
            started.set()
            release.wait(timeout=2)
            return {
                "duration_seconds": 600,
                "size_bytes": len(_data),
                "errors": [],
                "warnings": [],
            }

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        fake_sb = _FakeSupabase({
            "listening_tests": [{"id": "t1", "audio_assembly_mode": "full_premixed"}],
        })
        with patch.object(admin_audit, "require_admin", _noop_admin), \
             patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: {"id": "t1", "audio_assembly_mode": "full_premixed"}), \
             patch.object(admin_audit, "_upload_audio_to_bucket", lambda *_a, **_kw: None), \
             patch.object(admin_audit, "supabase_admin", fake_sb), \
             patch.object(listening_audio, "validate_full_audio", _fake_validate):
            resp = await _run_and_verify_off_loop(
                admin_audit.admin_upload_test_full_audio(
                    "t1", audio=_upload_file("full.mp3", b"\xff\xfb" + b"\0" * 64), authorization="Bearer x"
                ),
                started,
                release,
            )
        assert resp["full_audio_duration_seconds"] == 600
        assert seen_threads and seen_threads[0] != main_tid

    asyncio.run(_run())


def test_admin_upload_test_section_audio_runs_off_loop():
    async def _run():
        started = threading.Event()
        release = threading.Event()
        seen_threads: list[int] = []
        main_tid = threading.get_ident()

        def _fake_validate(_data: bytes):
            seen_threads.append(threading.get_ident())
            started.set()
            release.wait(timeout=2)
            return {
                "duration_seconds": 180,
                "size_bytes": len(_data),
                "errors": [],
                "warnings": [],
            }

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        fake_sb = _FakeSupabase({
            "listening_content": [{"id": "c1"}],
            "listening_tests": [{"id": "t1"}],
        })
        with patch.object(admin_audit, "require_admin", _noop_admin), \
             patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: {"id": "t1", "audio_assembly_mode": "parts_only"}), \
             patch.object(admin_audit, "_upload_audio_to_bucket", lambda *_a, **_kw: None), \
             patch.object(admin_audit, "supabase_admin", fake_sb), \
             patch.object(listening_audio, "validate_section_audio", _fake_validate):
            resp = await _run_and_verify_off_loop(
                admin_audit.admin_upload_test_section_audio(
                    "t1", 1, audio=_upload_file("s1.mp3", b"\xff\xfb" + b"\0" * 64), authorization="Bearer x"
                ),
                started,
                release,
            )
        assert resp["audio_duration_seconds"] == 180
        assert seen_threads and seen_threads[0] != main_tid

    asyncio.run(_run())


def test_admin_import_fulltest_and_mini_run_off_loop():
    async def _run():
        for mini, target_name in ((False, "validate_full_audio"), (True, "validate_section_audio")):
            started = threading.Event()
            release = threading.Event()
            seen_threads: list[int] = []
            main_tid = threading.get_ident()

            def _fake_validate(_data: bytes, **_kw):
                seen_threads.append(threading.get_ident())
                started.set()
                release.wait(timeout=2)
                return {
                    "duration_seconds": 300,
                    "size_bytes": len(_data),
                    "errors": ["stop-after-validate"],
                    "warnings": [],
                }

            async def _noop_admin(_auth):
                return {"id": "admin-1"}

            fake_parse = SimpleNamespace(ok=True, metadata={"test_id": "T-1"}, errors=[], warnings=[])
            with patch.object(admin_import, "require_admin", _noop_admin), \
                 patch.object(admin_import, "_read_text_upload", lambda *_a, **_kw: b"# T-1"), \
                 patch.object(admin_import, "_read_json_upload", lambda *_a, **_kw: {"sections": []}), \
                 patch.object(admin_import.listening_fulltest_import, "parse_fulltest", lambda *_a, **_kw: fake_parse), \
                 patch.object(listening_audio, target_name, _fake_validate):
                with pytest.raises(HTTPException) as exc:
                    await _run_and_verify_off_loop(
                        admin_import.admin_import_fulltest_commit(
                            question_paper=_upload_file("q.md", b"# Q"),
                            solution=_upload_file("s.md", b"# S"),
                            timings=_upload_file("t.json", b"{}"),
                            audio=_upload_file("a.mp3", b"\xff\xfb" + b"\0" * 64),
                            mini=mini,
                            authorization="Bearer x",
                        ),
                        started,
                        release,
                    )
            assert exc.value.status_code == 422
            assert exc.value.detail == "stop-after-validate"
            assert seen_threads and seen_threads[0] != main_tid

    asyncio.run(_run())


def test_admin_import_drill_sync_and_commit_run_off_loop():
    async def _run():
        # 1) sync drill
        started = threading.Event()
        release = threading.Event()
        seen_threads: list[int] = []
        main_tid = threading.get_ident()

        def _fake_validate(_data: bytes, **_kw):
            seen_threads.append(threading.get_ident())
            started.set()
            release.wait(timeout=2)
            return {
                "duration_seconds": 60,
                "size_bytes": len(_data),
                "errors": ["stop-sync"],
                "warnings": [],
            }

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        with patch.object(admin_import, "require_admin", _noop_admin), \
             patch.object(admin_import, "_read_json_upload", lambda *_a, **_kw: {"sections": []}), \
             patch.object(admin_import, "_read_text_upload", lambda *_a, **_kw: b"# sol"), \
             patch.object(listening_audio, "validate_section_audio", _fake_validate):
            with pytest.raises(HTTPException) as exc:
                await _run_and_verify_off_loop(
                    admin_import.admin_sync_drill(
                        drill_id="00000000-0000-0000-0000-000000000001",
                        source_json=_upload_file("src.json", b"{}"),
                        timings=_upload_file("t.json", b"{}"),
                        solution=_upload_file("sol.md", b"# sol"),
                        audio=_upload_file("d.mp3", b"\xff\xfb" + b"\0" * 64),
                        authorization="Bearer x",
                    ),
                    started,
                    release,
                )
        assert exc.value.status_code == 422
        assert exc.value.detail == "stop-sync"
        assert seen_threads and seen_threads[0] != main_tid

        # 2) commit drill
        started2 = threading.Event()
        release2 = threading.Event()
        seen_threads2: list[int] = []

        def _fake_validate2(_data: bytes, **_kw):
            seen_threads2.append(threading.get_ident())
            started2.set()
            release2.wait(timeout=2)
            return {
                "duration_seconds": 60,
                "size_bytes": len(_data),
                "errors": ["stop-drill-commit"],
                "warnings": [],
            }

        with patch.object(admin_import, "require_admin", _noop_admin), \
             patch.object(admin_import, "_read_json_upload", lambda *_a, **_kw: {"sections": []}), \
             patch.object(admin_import, "_read_text_upload", lambda *_a, **_kw: b"# sol"), \
             patch.object(listening_audio, "validate_section_audio", _fake_validate2):
            with pytest.raises(HTTPException) as exc2:
                await _run_and_verify_off_loop(
                    admin_import.admin_import_drill_commit(
                        source_json=_upload_file("src.json", b"{}"),
                        timings=_upload_file("t.json", b"{}"),
                        solution=_upload_file("sol.md", b"# sol"),
                        audio=_upload_file("d.mp3", b"\xff\xfb" + b"\0" * 64),
                        authorization="Bearer x",
                    ),
                    started2,
                    release2,
                )
        assert exc2.value.status_code == 422
        assert exc2.value.detail == "stop-drill-commit"
        assert seen_threads2 and seen_threads2[0] != main_tid

    asyncio.run(_run())


def _sample_sections(ts: str = "2026-12-01T00:00:00Z") -> list[dict]:
    return [
        {
            "id": f"c{n}",
            "section_num": n,
            "audio_storage_path": f"tests/t1/section-{n}.mp3",
            "metadata": {},
            "updated_at": ts,
        }
        for n in (1, 2, 3, 4)
    ]


def test_assemble_rejects_when_part_updated_at_changes_mid_assembly():
    async def _run():
        calls = {"select": 0}
        uploaded: list[str] = []

        def _on_execute(table, op, _payload):
            if table == "listening_content" and op == "select":
                calls["select"] += 1
                if calls["select"] == 1:
                    return _sample_sections("2026-12-01T00:00:00Z")
                rows = _sample_sections("2026-12-01T00:00:00Z")
                rows[2]["updated_at"] = "2026-12-01T00:05:00Z"
                return rows
            return None

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        tables: dict = {}
        fake_sb = _FakeSupabase(tables, on_execute=_on_execute)
        fake_result = listening_audio.AssemblyResult(
            mp3_bytes=b"assembled-bytes",
            duration_seconds=1200,
            cue_points=[],
            narrator_credit_estimate=100,
        )

        with patch.object(admin_audit, "require_admin", _noop_admin), \
             patch.object(admin_audit.settings, "ELEVENLABS_API_KEY", "test-key"), \
             patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: {"id": "t1"}), \
             patch.object(admin_audit, "_upload_audio_to_bucket", lambda path, _data: uploaded.append(path)), \
             patch.object(admin_audit, "supabase_admin", fake_sb), \
             patch.object(listening_audio, "assemble_test_audio", lambda *_a, **_kw: fake_result):
            with pytest.raises(HTTPException) as exc:
                await admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")

        assert exc.value.status_code == 409
        assert exc.value.detail == "Có phần vừa được thay, bấm ghép lại."
        assert uploaded == []
        assert tables.get("_updates", []) == []

    asyncio.run(_run())


def test_assemble_lock_held_inside_worker_thread_even_after_client_cancel():
    async def _run():
        started = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        main_tid = threading.get_ident()
        seen_threads: list[int] = []

        def _slow_assemble(*_a, **_kw):
            seen_threads.append(threading.get_ident())
            started.set()
            release.wait(timeout=5)
            finished.set()
            return listening_audio.AssemblyResult(
                mp3_bytes=b"assembled",
                duration_seconds=600,
                cue_points=[],
                narrator_credit_estimate=10,
            )

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        tables = {"listening_content": _sample_sections("2026-12-01T00:00:00Z")}
        fake_sb = _FakeSupabase(tables)

        with patch.object(admin_audit, "require_admin", _noop_admin), \
             patch.object(admin_audit.settings, "ELEVENLABS_API_KEY", "test-key"), \
             patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: {"id": "t1"}), \
             patch.object(admin_audit, "_upload_audio_to_bucket", lambda *_a, **_kw: None), \
             patch.object(admin_audit, "supabase_admin", fake_sb), \
             patch.object(listening_audio, "assemble_test_audio", _slow_assemble):
            first = asyncio.create_task(
                admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")
            )
            while not started.is_set():
                await asyncio.sleep(0.005)

            assert seen_threads and seen_threads[0] != main_tid

            # Simulate admin closing the tab (cancelling the awaiting task).
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first

            # Lock MUST STILL be held while the worker thread runs!
            with pytest.raises(HTTPException) as exc2:
                await admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")
            assert exc2.value.status_code == 409
            assert exc2.value.detail == "Đang ghép một đề, thử lại sau vài phút."

            # Let first worker finish and confirm lock releases cleanly.
            release.set()
            assert finished.wait(timeout=3)
            # Wait briefly for finally block to release _ASSEMBLY_LOCK.
            for _ in range(50):
                if not admin_audit._ASSEMBLY_LOCK.locked():
                    break
                await asyncio.sleep(0.005)

            resp3 = await admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")
            assert resp3["cached"] is False
            assert resp3["duration_seconds"] == 600

    asyncio.run(_run())


def _assemble_with_change(change):
    """Run one assembly while ``change(state)`` runs on the event loop after the
    worker thread is done but before the handler resumes, as another admin's
    request would. Returns ``(outcome, uploaded_paths, state)``."""
    state = {
        "sections": _sample_sections(),
        "test": {"id": "t1", "audio_assembly_mode": "parts_only"},
    }
    uploaded: list[str] = []

    async def _run():
        assembled = threading.Event()

        def _assemble(*_a, **_kw):
            assembled.set()
            return listening_audio.AssemblyResult(
                mp3_bytes=b"assembled", duration_seconds=600, cue_points=[],
                narrator_credit_estimate=10,
            )

        real_to_thread = asyncio.to_thread

        async def _to_thread(fn, *a, **kw):
            result = await real_to_thread(fn, *a, **kw)
            if assembled.is_set():
                change(state)
            return result

        def _on_execute(table, op, payload):
            if table == "listening_content" and op == "select":
                return [dict(r) for r in state["sections"]]
            if table == "listening_tests" and op == "update":
                state["test"].update(payload)
                return [dict(state["test"])]
            return None

        async def _noop_admin(_auth):
            return {"id": "admin-1"}

        with patch.object(admin_audit, "require_admin", _noop_admin), \
             patch.object(admin_audit.settings, "ELEVENLABS_API_KEY", "test-key"), \
             patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: dict(state["test"])), \
             patch.object(admin_audit, "_upload_audio_to_bucket", lambda path, _data: uploaded.append(path)), \
             patch.object(admin_audit, "supabase_admin", _FakeSupabase({}, on_execute=_on_execute)), \
             patch.object(admin_audit.asyncio, "to_thread", _to_thread), \
             patch.object(listening_audio, "assemble_test_audio", _assemble):
            return await admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")

    try:
        outcome = asyncio.run(_run())
    except HTTPException as exc:
        outcome = (exc.status_code, exc.detail)
    return outcome, uploaded, state


def test_assemble_rejects_part_replaced_after_worker_finished():
    def _replace(state):
        state["sections"][2]["updated_at"] = "2026-12-01T00:05:00Z"

    outcome, uploaded, state = _assemble_with_change(_replace)
    assert outcome == (409, "Có phần vừa được thay, bấm ghép lại.")
    assert uploaded == []
    assert "assembled_audio_storage_path" not in state["test"]


def test_assemble_keeps_mode_chosen_while_it_was_running():
    def _switch(state):
        state["test"]["audio_assembly_mode"] = "full_premixed"

    outcome, uploaded, state = _assemble_with_change(_switch)
    assert outcome == (409, "Kiểu âm thanh của đề vừa được đổi, bấm ghép lại nếu vẫn cần.")
    assert uploaded == []
    assert state["test"]["audio_assembly_mode"] == "full_premixed"


def test_section_upload_clears_audio_assembled_while_it_was_checking():
    """An assembly can finish while the new part is still being decoded; the
    upload must see it, or the test keeps playing the old part."""
    state = {"test": {"id": "t1", "audio_assembly_mode": "parts_only"}}
    updates: list[dict] = []

    def _validate(data):
        state["test"]["assembled_audio_storage_path"] = "tests/t1/assembled.mp3"
        return {"duration_seconds": 300, "size_bytes": len(data), "errors": [], "warnings": []}

    def _on_execute(table, op, payload):
        if table == "listening_tests" and op == "update":
            updates.append(payload)
        return [{"id": "c3"}]

    async def _noop_admin(_auth):
        return {"id": "admin-1"}

    with patch.object(admin_audit, "require_admin", _noop_admin), \
         patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: dict(state["test"])), \
         patch.object(admin_audit, "_upload_audio_to_bucket", lambda *_a: None), \
         patch.object(admin_audit, "supabase_admin", _FakeSupabase({}, on_execute=_on_execute)), \
         patch.object(listening_audio, "validate_section_audio", _validate):
        asyncio.run(admin_audit.admin_upload_test_section_audio(
            "t1", 3, audio=_upload_file("s3.mp3", b"\xff\xfb" + b"\0" * 64),
            authorization="Bearer x"))
    assert updates == [{"assembled_audio_storage_path": None, "assembled_audio_generated_at": None}]


def _writes_while_storing_a_file(first, second):
    """Start ``second`` while ``first`` is storing its file; return the written
    ``listening_tests`` payloads in order and whether ``second`` got to write
    before ``first`` finished."""
    state = {"test": {"id": "t1", "audio_assembly_mode": "parts_only"}}
    updates: list[dict] = []
    storing, release = threading.Event(), threading.Event()
    blocked_once: list[str] = []

    def _upload(path, _data):
        if not blocked_once:
            blocked_once.append(path)
            storing.set()
            assert release.wait(5)

    def _on_execute(table, op, payload):
        if table == "listening_tests" and op == "update":
            updates.append(payload)
            state["test"].update(payload)
        if table == "listening_content" and op == "select":
            return _sample_sections()
        return [dict(state["test"])]

    async def _noop_admin(_auth):
        return {"id": "admin-1"}

    checked = {"duration_seconds": 300, "size_bytes": 66, "errors": [], "warnings": []}

    async def _run():
        one = asyncio.create_task(first())
        assert await asyncio.to_thread(storing.wait, 5)
        two = asyncio.create_task(second())
        await asyncio.sleep(0.2)
        early = bool(updates)
        release.set()
        await asyncio.gather(one, two)
        return early

    with patch.object(admin_audit, "require_admin", _noop_admin), \
         patch.object(admin_audit.settings, "ELEVENLABS_API_KEY", "test-key"), \
         patch.object(admin_audit, "_fetch_test_or_404", lambda _tid: dict(state["test"])), \
         patch.object(admin_audit, "_upload_audio_to_bucket", _upload), \
         patch.object(admin_audit, "supabase_admin", _FakeSupabase({}, on_execute=_on_execute)), \
         patch.object(listening_audio, "validate_section_audio", lambda _d: dict(checked)), \
         patch.object(listening_audio, "validate_full_audio", lambda _d: dict(checked)), \
         patch.object(listening_audio, "assemble_test_audio",
                      lambda *_a, **_kw: listening_audio.AssemblyResult(
                          mp3_bytes=b"assembled", duration_seconds=600, cue_points=[],
                          narrator_credit_estimate=10)):
        early = asyncio.run(_run())
    return updates, early, state["test"]


def _do_assemble():
    return admin_audit.admin_assemble_test_audio("t1", authorization="Bearer x")


def _do_section():
    return admin_audit.admin_upload_test_section_audio(
        "t1", 3, audio=_upload_file("s3.mp3", b"\xff\xfb" + b"\0" * 64), authorization="Bearer x")


def _do_full():
    return admin_audit.admin_upload_test_full_audio(
        "t1", audio=_upload_file("full.mp3", b"\xff\xfb" + b"\0" * 64), authorization="Bearer x")


def _do_mode():
    return admin_audit.admin_patch_test_audio_mode(
        "t1", admin_audit.TestAudioModePatchRequest(mode="full_premixed"), authorization="Bearer x")


def test_part_replaced_while_assembled_file_is_stored_clears_the_assembled_audio():
    updates, early, test = _writes_while_storing_a_file(_do_assemble, _do_section)
    assert early is False
    assert updates[0]["assembled_audio_storage_path"] == "tests/t1/assembled.mp3"
    assert test["assembled_audio_storage_path"] is None


@pytest.mark.parametrize("first", [_do_assemble, _do_section, _do_full])
def test_mode_chosen_while_a_file_is_stored_is_kept(first):
    _updates, early, test = _writes_while_storing_a_file(first, _do_mode)
    assert early is False
    assert test["audio_assembly_mode"] == "full_premixed"


# ── Commit 2: streaming ffmpeg probe_mp3_duration_seconds ────────────────────


_HAS_FFMPEG = shutil.which("ffmpeg") is not None


def _synth_mp3(
    duration_s: float,
    *,
    channels: int = 1,
    sample_rate: int = 44100,
    vbr: bool = False,
    id3_title: str | None = None,
) -> bytes:
    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        path = tmp.name
    try:
        cmd = [
            "ffmpeg", "-y", "-v", "error", "-nostdin",
            "-f", "lavfi",
            "-i", f"sine=frequency=440:sample_rate={sample_rate}:duration={duration_s}",
            "-ac", str(channels),
            "-ar", str(sample_rate),
        ]
        if vbr:
            cmd += ["-q:a", "4"]
        else:
            cmd += ["-b:a", "64k"]
        if id3_title:
            cmd += ["-metadata", f"title={id3_title}"]
        cmd += ["-f", "mp3", path]
        subprocess.run(cmd, check=True)
        return Path(path).read_bytes()
    finally:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def _synth_m4a(duration_s: float = 2.0) -> bytes:
    with tempfile.NamedTemporaryFile(suffix=".m4a", delete=False) as tmp:
        path = tmp.name
    try:
        subprocess.run(
            [
                "ffmpeg", "-y", "-v", "error", "-nostdin",
                "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration_s}",
                "-c:a", "aac", "-f", "ipod", path,
            ],
            check=True,
        )
        return Path(path).read_bytes()
    finally:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


@pytest.mark.skipif(not _HAS_FFMPEG, reason="ffmpeg not installed")
@pytest.mark.parametrize(
    "label,kwargs,expected_sec",
    [
        ("mono_22050_cbr", {"duration_s": 5.0, "channels": 1, "sample_rate": 22050, "vbr": False}, 5),
        ("stereo_44100_cbr", {"duration_s": 5.0, "channels": 2, "sample_rate": 44100, "vbr": False}, 5),
        ("stereo_44100_vbr", {"duration_s": 5.0, "channels": 2, "sample_rate": 44100, "vbr": True}, 5),
        ("with_id3", {"duration_s": 4.0, "channels": 2, "sample_rate": 44100, "id3_title": "Test Track"}, 4),
        ("exact_60s", {"duration_s": 60.0, "channels": 1, "sample_rate": 22050}, 60),
        ("just_under_60s", {"duration_s": 59.95, "channels": 1, "sample_rate": 44100}, 59),
    ],
)
def test_probe_matches_pydub_on_synthetic_mp3s(label, kwargs, expected_sec):
    from pydub import AudioSegment

    data = _synth_mp3(**kwargs)
    pydub_sec = int(len(AudioSegment.from_file(io.BytesIO(data), format="mp3")) / 1000)
    new_sec = listening_audio.probe_mp3_duration_seconds(data)
    assert new_sec == pydub_sec, f"{label}: new={new_sec} != pydub={pydub_sec}"
    assert new_sec == expected_sec, f"{label}: new={new_sec} != expected={expected_sec}"


@pytest.mark.skipif(not _HAS_FFMPEG, reason="ffmpeg not installed")
def test_probe_rejects_m4a_renamed_as_mp3():
    m4a_bytes = _synth_m4a(2.0)
    with pytest.raises(RuntimeError, match="Cannot decode MP3"):
        listening_audio.probe_mp3_duration_seconds(m4a_bytes)

    # Pad to clear size floor so validate_section_audio hits the decoder (422 path).
    padded = m4a_bytes + b"\x00" * listening_audio.SECTION_AUDIO_MIN_BYTES
    res = listening_audio.validate_section_audio(padded, test_type="drill")
    assert res["errors"]


@pytest.mark.skipif(not _HAS_FFMPEG, reason="ffmpeg not installed")
def test_probe_rejects_corrupt_and_empty_and_cleans_temp_files():
    tmp_dir = Path(tempfile.gettempdir())
    before = set(tmp_dir.glob("*.mp3"))

    for bad in (b"", b"not an mp3 at all", b"\xff\xfb" + b"\x00" * 512):
        with pytest.raises(RuntimeError, match="Cannot decode MP3"):
            listening_audio.probe_mp3_duration_seconds(bad)

    after = set(tmp_dir.glob("*.mp3"))
    assert after - before == set(), f"leftover temp mp3 files: {after - before}"


def test_probe_timeout_kills_process_and_cleans_temp_file():
    tmp_dir = Path(tempfile.gettempdir())
    before = set(tmp_dir.glob("*.mp3"))

    class _HangingStdout:
        def __init__(self, killed: threading.Event):
            self._killed = killed

        def read(self, _n: int) -> bytes:
            self._killed.wait(timeout=5)
            return b""

        def close(self):
            pass

    class _EmptyStderr:
        def read(self, _n: int) -> bytes:
            return b""

        def close(self):
            pass

    class _HangingProc:
        def __init__(self):
            self._killed = threading.Event()
            self.stdout = _HangingStdout(self._killed)
            self.stderr = _EmptyStderr()
            self.returncode = -9

        def kill(self):
            self._killed.set()

        def poll(self):
            return self.returncode if self._killed.is_set() else None

        def wait(self, timeout=None):
            self._killed.wait(timeout=timeout or 5)
            return self.returncode

    with patch.object(listening_audio, "_PROBE_TIMEOUT_SECONDS", 0.05), \
         patch.object(listening_audio.subprocess, "Popen", lambda *_a, **_kw: _HangingProc()):
        with pytest.raises(RuntimeError, match="timed out"):
            listening_audio.probe_mp3_duration_seconds(b"fake-mp3-bytes")

    after = set(tmp_dir.glob("*.mp3"))
    assert after - before == set(), f"leftover temp mp3 files after timeout: {after - before}"
