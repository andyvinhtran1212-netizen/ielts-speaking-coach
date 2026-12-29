"""RED-before-GREEN tests for item 839 branch 4 (D-1065):
- Empty header-only WAV (78 bytes, including piped ffmpeg 0xFFFFFFFF data size)
  must be rejected by azure_pronunciation._convert_to_wav and
  pronunciation_sampling.extract_audio_segment.
- Trimmed extract_audio_segment returning empty WAV must return b"" (skip segment),
  NOT fall back to sending the full original recording.
- quiz_import counts_toward_mastery accepts only true/false when present;
  missing defaults to True; blank or invalid values fail with a line number.
"""

from __future__ import annotations

import struct
import subprocess
from unittest.mock import patch

import pytest

from services import azure_pronunciation as az
from services import pronunciation_sampling as ps
from services import quiz_import as qi


def _make_wav(*, pcm_bytes: bytes = b"", data_size_override: int | None = None, extra_list_chunk: bool = True) -> bytes:
    """Build a valid RIFF/WAVE file; with extra_list_chunk=True and pcm_bytes=b'', size is 78 bytes."""
    fmt_body = struct.pack("<HHIIHH", 1, 1, 16000, 32000, 2, 16)
    chunks = b"fmt " + struct.pack("<I", len(fmt_body)) + fmt_body
    if extra_list_chunk:
        # 26-byte LIST/INFO chunk so header + data header = 12 + 24 + 34 + 8 = 78 bytes (matches ffmpeg output).
        info_body = b"INFOISFT" + struct.pack("<I", 14) + b"Lavf60.16.100\x00"
        chunks += b"LIST" + struct.pack("<I", len(info_body)) + info_body
    declared_data_size = len(pcm_bytes) if data_size_override is None else data_size_override
    data_chunk = b"data" + struct.pack("<I", declared_data_size) + pcm_bytes
    body = b"WAVE" + chunks + data_chunk
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _fake_proc(stdout: bytes, returncode: int = 0):
    return subprocess.CompletedProcess(args=["ffmpeg"], returncode=returncode, stdout=stdout, stderr=b"")


def test_convert_to_wav_rejects_78_byte_header_only_and_piped_marker():
    empty_zero = _make_wav(pcm_bytes=b"", data_size_override=0)
    empty_piped = _make_wav(pcm_bytes=b"", data_size_override=0xFFFFFFFF)
    assert len(empty_zero) == 78
    assert len(empty_piped) == 78

    with patch.object(az.subprocess, "run", return_value=_fake_proc(empty_zero)):
        assert az._convert_to_wav(b"orig-webm") is None
    with patch.object(az.subprocess, "run", return_value=_fake_proc(empty_piped)):
        assert az._convert_to_wav(b"orig-webm") is None


def test_convert_to_wav_accepts_short_real_audio_even_with_piped_marker():
    short_real = _make_wav(pcm_bytes=b"\x01\x00\x02\x00", data_size_override=0xFFFFFFFF)
    with patch.object(az.subprocess, "run", return_value=_fake_proc(short_real)):
        assert az._convert_to_wav(b"orig-webm") == short_real


def test_extract_audio_segment_trimmed_empty_returns_empty_not_full_audio():
    orig = b"full-original-recording-bytes"
    empty_piped = _make_wav(pcm_bytes=b"", data_size_override=0xFFFFFFFF)
    with patch.object(ps.subprocess, "run", return_value=_fake_proc(empty_piped)):
        assert ps.extract_audio_segment(orig, 5.0, 10.0) == b""


def test_extract_audio_segment_full_conversion_empty_falls_back_to_original():
    orig = b"full-original-recording-bytes"
    empty_piped = _make_wav(pcm_bytes=b"", data_size_override=0xFFFFFFFF)
    with patch.object(ps.subprocess, "run", return_value=_fake_proc(empty_piped)):
        assert ps.extract_audio_segment(orig, None, None) is orig


def test_extract_audio_segment_trimmed_nonzero_exit_falls_back_to_original():
    """M1: ffmpeg non-zero exit falls back to original bytes even when trimmed."""
    orig = b"full-original-recording-bytes"
    with patch.object(ps.subprocess, "run", return_value=_fake_proc(b"", returncode=1)):
        assert ps.extract_audio_segment(orig, 5.0, 10.0) is orig


def test_full_test_pronunciation_skips_azure_when_trimmed_segment_empty(monkeypatch):
    """M2: assess_full_test_pronunciation never sends b'' to Azure when _prepare_assessment_audio returns empty."""
    import asyncio
    from types import SimpleNamespace
    from routers import pronunciation as pron

    session_row = {"id": "s-1", "user_id": "u-1", "mode": "full_test", "class_assignment_item_id": None, "sitting_id": None}
    resp_row = {
        "id": "r-p2", "session_id": "s-1", "question_id": "q-p2", "part": 2,
        "transcript": "I went to Da Lat.", "duration_seconds": 90.0,
        "audio_storage_path": "p2.webm", "audio_url": None,
        "pronunciation_status": None, "pronunciation_score": None,
    }

    class _Q:
        def __init__(self, rows):
            self._rows = list(rows)
        def select(self, *_a, **_kw): return self
        def eq(self, col, val):
            self._rows = [r for r in self._rows if r.get(col) == val]
            return self
        def in_(self, col, vals):
            s = set(vals)
            self._rows = [r for r in self._rows if r.get(col) in s]
            return self
        def order(self, *_a, **_kw): return self
        def limit(self, n):
            self._rows = self._rows[:n]
            return self
        def execute(self):
            return SimpleNamespace(data=list(self._rows))

    class _DB:
        def table(self, name):
            if name == "sessions": return _Q([session_row])
            if name == "responses": return _Q([resp_row])
            if name == "questions": return _Q([{"id": "q-p2", "part": 2}])
            return _Q([])

    async def _auth(_a):
        return {"id": "u-1"}

    async def _dl(_path, _url, _rid):
        return b"orig-webm", "audio/webm"

    azure_calls = []

    async def _fake_azure(**kw):
        azure_calls.append(kw)
        return {"pronunciation_score": 70.0}

    monkeypatch.setattr(pron, "get_supabase_user", _auth)
    monkeypatch.setattr(pron, "supabase_admin", _DB())
    monkeypatch.setattr(pron, "require_speaking_entitlement", lambda *_a, **_kw: None)
    monkeypatch.setattr(pron, "_download_audio_bytes", _dl)
    monkeypatch.setattr(pron, "_prepare_assessment_audio", lambda *_a, **_kw: (b"", "audio/wav", 0.0))
    monkeypatch.setattr(pron.azure_pronunciation, "assess_pronunciation", _fake_azure)
    monkeypatch.setattr("services.rate_limit.enforce_ai_kill_switch", lambda _f: None)

    out = asyncio.run(pron.assess_full_test_pronunciation("s-1", authorization="Bearer t"))
    assert azure_calls == []
    assert out["samples"]["part2"] is None


@pytest.mark.parametrize(
    ("raw_line", "expect_ok"),
    [
        ("", True),
        ("counts_toward_mastery: true", True),
        ("counts_toward_mastery: false", True),
        ("counts_toward_mastery:", False),
        ('counts_toward_mastery: ""', False),
        ("counts_toward_mastery: maybe", False),
        ("counts_toward_mastery: yes", False),
        ("counts_toward_mastery: 1", False),
        ('"counts_toward_mastery" : yes', False),
        ("counts_toward_mastery : on", False),
    ],
)
def test_quiz_import_counts_toward_mastery_strict_validation(raw_line: str, expect_ok: bool):
    extra = f"\n{raw_line}" if raw_line else ""
    md = f"""---
kind: quiz
code: q-839-test
title: Quiz 839
---

---
id: q1
item_key: apple
type: mcq
skill: meaning
input: choice
prompt: What is apple?
options:
  - A fruit
  - A car
answer: 0{extra}
---
"""
    res = qi.import_quiz_file(md, dry_run=True, topic_id=None)
    errs = [e for e in (res.get("validation_errors") or []) if e.get("field") == "counts_toward_mastery"]
    if expect_ok:
        assert errs == [], f"unexpected errors for {raw_line!r}: {errs}"
    else:
        assert errs, f"expected counts_toward_mastery error for {raw_line!r}, got {res.get('validation_errors')}"
        assert any("dòng" in str(e.get("message", "")).lower() for e in errs), errs
