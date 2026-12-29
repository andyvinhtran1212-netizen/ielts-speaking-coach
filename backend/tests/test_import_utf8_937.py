"""Tests for Mục 937 (Kho 206): strict UTF-8 upload decoding with BOM stripping.

Each of the 5 admin import routes (6 upload parameters total) is tested with:
- 1 invalid UTF-8 payload -> HTTP 400 with exact Vietnamese message
- 1 UTF-8 BOM + CRLF payload -> leading BOM stripped, CRLF preserved
"""

from __future__ import annotations

import asyncio
import io
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin_quiz, admin_reading, admin_vocab, admin_writing_tips
from services import reading_prose_import
from services.content_import_service import UTF8_UPLOAD_ERROR, decode_utf8_upload

_BAD_UTF8 = b"hello \xff\xfe world"
_BOM_CRLF_TEXT = "title: Bài đọc\r\nbody: nội dung\r\n"
_BOM_CRLF_BYTES = b"\xef\xbb\xbf" + _BOM_CRLF_TEXT.encode("utf-8")


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _upload(data: bytes, filename: str = "sample.md") -> UploadFile:
    return UploadFile(filename=filename, file=io.BytesIO(data))


async def _fake_admin(_authorization):
    return {"id": "admin-test"}


def test_decode_utf8_upload_helper_bom_crlf_and_invalid():
    assert decode_utf8_upload(_BOM_CRLF_BYTES) == _BOM_CRLF_TEXT
    assert not decode_utf8_upload(_BOM_CRLF_BYTES).startswith("\ufeff")
    with pytest.raises(HTTPException) as exc_info:
        decode_utf8_upload(_BAD_UTF8)
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_reading_import_invalid_utf8(monkeypatch):
    monkeypatch.setattr(admin_reading, "require_admin", _fake_admin)
    with pytest.raises(HTTPException) as exc_info:
        _run(admin_reading.import_reading_content(
            file=_upload(_BAD_UTF8), dry_run=True, authorization="Bearer x",
        ))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_reading_import_bom_crlf(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(admin_reading, "require_admin", _fake_admin)

    def _spy(text: str):
        seen.append(text)
        raise admin_reading.FrontmatterError("stop-after-decode")

    monkeypatch.setattr(admin_reading, "_split_frontmatter", _spy)
    resp = _run(admin_reading.import_reading_content(
        file=_upload(_BOM_CRLF_BYTES), dry_run=True, authorization="Bearer x",
    ))
    assert seen == [_BOM_CRLF_TEXT]
    assert resp["validation_errors"] == [{"field": "frontmatter", "message": "stop-after-decode"}]


@pytest.mark.parametrize("bad_field", ["test_file", "solution_file"])
def test_admin_reading_import_bundle_invalid_utf8(monkeypatch, bad_field):
    monkeypatch.setattr(admin_reading, "require_admin", _fake_admin)
    test_bytes = _BAD_UTF8 if bad_field == "test_file" else b"ok"
    sol_bytes = _BAD_UTF8 if bad_field == "solution_file" else b"ok"
    with pytest.raises(HTTPException) as exc_info:
        _run(admin_reading.import_reading_test_bundle(
            test_file=_upload(test_bytes, "test.md"),
            solution_file=_upload(sol_bytes, "sol.md"),
            dry_run=True,
            authorization="Bearer x",
        ))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_reading_import_bundle_bom_crlf(monkeypatch):
    seen: list[tuple[str, str]] = []
    monkeypatch.setattr(admin_reading, "require_admin", _fake_admin)

    def _spy(test_text: str, sol_text: str, *, published: bool = False):
        seen.append((test_text, sol_text))
        raise ValueError("stop-after-decode")

    monkeypatch.setattr(reading_prose_import, "build_parsed_reading_test_from_prose", _spy)
    resp = _run(admin_reading.import_reading_test_bundle(
        test_file=_upload(_BOM_CRLF_BYTES, "test.md"),
        solution_file=_upload(_BOM_CRLF_BYTES, "sol.md"),
        dry_run=True,
        authorization="Bearer x",
    ))
    assert seen == [(_BOM_CRLF_TEXT, _BOM_CRLF_TEXT)]
    assert resp["parsed_data"] is None


def test_admin_vocab_import_invalid_utf8(monkeypatch):
    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)
    with pytest.raises(HTTPException) as exc_info:
        _run(admin_vocab.import_vocab_word(
            background_tasks=None,
            file=_upload(_BAD_UTF8),
            dry_run=True,
            authorization="Bearer x",
        ))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_vocab_import_bom_crlf(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)

    def _spy(text: str, *, dry_run: bool = True):
        seen.append(text)
        return {"dry_run": dry_run, "committed_ids": [], "validation_errors": []}

    monkeypatch.setattr(admin_vocab, "import_vocab_file", _spy)
    resp = _run(admin_vocab.import_vocab_word(
        background_tasks=None,
        file=_upload(_BOM_CRLF_BYTES),
        dry_run=True,
        authorization="Bearer x",
    ))
    assert seen == [_BOM_CRLF_TEXT]
    assert resp["dry_run"] is True


def test_admin_quiz_import_invalid_utf8(monkeypatch):
    monkeypatch.setattr(admin_quiz, "require_admin", _fake_admin)
    with pytest.raises(HTTPException) as exc_info:
        _run(admin_quiz.import_bank(
            file=_upload(_BAD_UTF8),
            topic_id=None,
            dry_run=True,
            publish_state="preserve",
            authorization="Bearer x",
        ))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_quiz_import_bom_crlf(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(admin_quiz, "require_admin", _fake_admin)

    def _spy(text: str, *, topic_id=None, dry_run=True, publish_state="preserve"):
        seen.append(text)
        return {"dry_run": dry_run, "ok": True}

    monkeypatch.setattr(admin_quiz, "import_quiz_file", _spy)
    resp = _run(admin_quiz.import_bank(
        file=_upload(_BOM_CRLF_BYTES),
        topic_id=None,
        dry_run=True,
        publish_state="preserve",
        authorization="Bearer x",
    ))
    assert seen == [_BOM_CRLF_TEXT]
    assert resp == {"dry_run": True, "ok": True}


def test_admin_writing_tips_import_invalid_utf8(monkeypatch):
    monkeypatch.setattr(admin_writing_tips, "require_admin", _fake_admin)
    with pytest.raises(HTTPException) as exc_info:
        _run(admin_writing_tips.import_content(
            file=_upload(_BAD_UTF8),
            dry_run=True,
            authorization="Bearer x",
        ))
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == UTF8_UPLOAD_ERROR


def test_admin_writing_tips_import_bom_crlf(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(admin_writing_tips, "require_admin", _fake_admin)

    def _spy(text: str):
        seen.append(text)
        raise admin_writing_tips.FrontmatterError("stop-after-decode")

    monkeypatch.setattr(admin_writing_tips, "parse_markdown_with_frontmatter", _spy)
    resp = _run(admin_writing_tips.import_content(
        file=_upload(_BOM_CRLF_BYTES),
        dry_run=True,
        authorization="Bearer x",
    ))
    assert seen == [_BOM_CRLF_TEXT]
    assert resp["validation_errors"] == [{"field": "frontmatter", "message": "stop-after-decode"}]
