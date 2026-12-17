"""Tests for K-G4-6a / R-20: ffmpeg and ffprobe protocol whitelist hardening."""

from __future__ import annotations

import http.server
import io
import shutil
import threading
import wave
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from services import (
    azure_pronunciation,
    listening_source_package_import,
    pronunciation_sampling,
    whisper,
)


def _sample_wav_bytes(duration_s: float = 0.2, rate: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(b"\x01\x00" * int(rate * duration_s))
    return buf.getvalue()


def _whitelist_arg(cmd: list[str]) -> str:
    idx = cmd.index("-protocol_whitelist")
    return cmd[idx + 1]


def test_ffmpeg_and_ffprobe_commands_enforce_protocol_whitelist(tmp_path):
    seen_cmds: list[list[str]] = []

    def fake_run(cmd, **kw):
        seen_cmds.append(list(cmd))
        if kw.get("text"):
            return MagicMock(returncode=0, stdout="0.5\n", stderr="")
        if cmd[0] == "ffprobe":
            return MagicMock(returncode=0, stdout=b"0.5\n", stderr=b"")
        return MagicMock(returncode=0, stdout=b"0.5\n" + b"\x00" * 64, stderr=b"")

    with patch("services.azure_pronunciation.subprocess.run", side_effect=fake_run):
        azure_pronunciation._convert_to_wav(b"audio")
    with patch("services.pronunciation_sampling.subprocess.run", side_effect=fake_run):
        pronunciation_sampling.extract_audio_segment(b"audio", 0.0, 1.0)
    with patch("services.whisper.subprocess.run", side_effect=fake_run):
        whisper._probe_duration_seconds(audio_bytes=b"audio")
        whisper._probe_duration_seconds(path=str(tmp_path / "local.wav"))
    local_mp3 = tmp_path / "audio.mp3"
    local_mp3.write_bytes(b"fake")
    with patch("services.listening_source_package_import.subprocess.run", side_effect=fake_run):
        val = listening_source_package_import._media_seconds(local_mp3)
        assert val > 0

    assert len(seen_cmds) == 5
    # pipe-based conversions & probes allow ONLY `pipe`
    assert _whitelist_arg(seen_cmds[0]) == "pipe"
    assert _whitelist_arg(seen_cmds[1]) == "pipe"
    assert _whitelist_arg(seen_cmds[2]) == "pipe"
    # local file probes allow ONLY `file`
    assert _whitelist_arg(seen_cmds[3]) == "file"
    assert _whitelist_arg(seen_cmds[4]) == "file"


@pytest.mark.skipif(
    not shutil.which("ffmpeg") or not shutil.which("ffprobe"),
    reason="ffmpeg/ffprobe binary not installed in PATH",
)
def test_real_ffmpeg_allows_valid_audio_and_blocks_hls_ssrf(tmp_path):
    wav = _sample_wav_bytes(duration_s=0.3)

    converted = azure_pronunciation._convert_to_wav(wav)
    assert converted is not None and len(converted) > 44

    trimmed = pronunciation_sampling.extract_audio_segment(wav, 0.0, 0.2)
    assert trimmed is not wav and len(trimmed) > 44

    wav_file = tmp_path / "sample.wav"
    wav_file.write_bytes(wav)
    assert whisper._probe_duration_seconds(path=str(wav_file)) == pytest.approx(0.3, abs=0.05)
    assert listening_source_package_import._media_seconds(wav_file) == pytest.approx(0.3, abs=0.05)

    # Start a local HTTP trap server; an HLS playlist pointing to it must receive 0 hits.
    hits: list[str] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(self.path)
            self.send_response(200)
            self.end_headers()

        def log_message(self, *_a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    try:
        port = srv.server_address[1]
        hls_payload = f"#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:{port}/ssrf\n".encode("utf-8")
        assert azure_pronunciation._convert_to_wav(hls_payload) is None
        assert pronunciation_sampling.extract_audio_segment(hls_payload, None, None) is hls_payload
        assert whisper._probe_duration_seconds(audio_bytes=hls_payload) == 0.0
        assert whisper._probe_duration_seconds(path=f"http://127.0.0.1:{port}/direct") == 0.0
        assert hits == []
    finally:
        srv.shutdown()
        srv.server_close()
