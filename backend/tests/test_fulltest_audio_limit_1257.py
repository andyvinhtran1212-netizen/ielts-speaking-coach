"""Mục 1257 · Commit 4 (D-1643) — full-test listening audio cap matches BUCKET_LIMITS["listening-audio"] (50 MB).

Verifies:
- Exact 50 MB audio passes the size check (reaches parser).
- 50 MB + 1 byte is rejected with HTTP 413 BEFORE calling parser or storage, and the message prints 50.
"""
from __future__ import annotations

import asyncio
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers.listening import admin_import
from services.storage_limits import BUCKET_LIMITS

LIMIT_BYTES = BUCKET_LIMITS["listening-audio"][0]


class _FakeFile:
    def __init__(self, payload: bytes):
        self._buf = BytesIO(payload)

    def read(self, size: int = -1) -> bytes:
        return self._buf.read(size)


class _FakeUpload:
    def __init__(self, filename: str, payload: bytes, size: int | None = None):
        self.filename = filename
        self.file = _FakeFile(payload)
        self.size = len(payload) if size is None else size


def _run_commit(monkeypatch, audio_bytes: bytes):
    monkeypatch.setattr(admin_import, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    storage_called = False
    parse_called = False

    def _fake_upload(*_a, **_kw):
        nonlocal storage_called
        storage_called = True
        return "listening/fake.mp3"

    def _fake_parse(*_a, **_kw):
        nonlocal parse_called
        parse_called = True
        return SimpleNamespace(ok=False, errors=["sentinel_reached_parse"], warnings=[])

    monkeypatch.setattr(admin_import, "_upload_audio_to_bucket", _fake_upload)
    monkeypatch.setattr(admin_import.listening_fulltest_import, "parse_fulltest", _fake_parse)

    qp = _FakeUpload("Question_Paper.md", b"# Test")
    sol = _FakeUpload("Solution.md", b"# Sol")
    tim = _FakeUpload("timings.json", b"{}")
    audio = _FakeUpload("full.mp3", audio_bytes)

    try:
        asyncio.run(admin_import.admin_import_fulltest_commit(
            question_paper=qp,
            solution=sol,
            timings=tim,
            audio=audio,
            mini=False,
            authorization="Bearer fake",
        ))
        exc = None
    except HTTPException as caught:
        exc = caught
    return exc, parse_called, storage_called


def test_fulltest_audio_limit_matches_bucket_limits_50mb():
    assert LIMIT_BYTES == 50 * 1024 * 1024
    assert admin_import._FULLTEST_MAX_AUDIO_BYTES == LIMIT_BYTES


def test_exact_50mb_audio_passes_size_gate(monkeypatch):
    exc, parse_called, storage_called = _run_commit(monkeypatch, b"\x00" * LIMIT_BYTES)
    assert parse_called is True
    assert storage_called is False
    assert exc is not None and exc.status_code == 422
    assert exc.detail["errors"] == ["sentinel_reached_parse"]


def test_50mb_plus_one_byte_rejected_before_storage_with_50_in_message(monkeypatch):
    exc, parse_called, storage_called = _run_commit(monkeypatch, b"\x00" * (LIMIT_BYTES + 1))
    assert parse_called is False
    assert storage_called is False
    assert exc is not None and exc.status_code == 413
    assert exc.detail["max_bytes"] == LIMIT_BYTES
    assert "50" in exc.detail["message"]
