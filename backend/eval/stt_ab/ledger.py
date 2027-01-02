"""Append-only fsynced JSONL ledger helpers for STT A/B harness (Condition 3)."""

from __future__ import annotations

import fcntl
import json
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from eval.stt_ab.privacy import SttAbError

TurnKey = tuple[str, str, str, int]

_LOCK_FILE = ".run.lock"


@contextmanager
def run_lock(out_dir: Path) -> Iterator[None]:
    """Hold ``out_dir`` for one run; two runs would each see the same budget as unspent.

    The kernel drops the lock when the process ends, so a crash never leaves it behind.
    """
    fd = os.open(str(out_dir / _LOCK_FILE), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise SttAbError("Another run is using this --out-dir; wait for it to finish.") from None
        yield
    finally:
        os.close(fd)


def turn_key(sample_id: str, audio_hash: str, model: str, round_idx: int) -> TurnKey:
    """Canonical idempotency key for one transcription turn."""
    return (str(sample_id), str(audio_hash), str(model), int(round_idx))


def row_turn_key(row: dict[str, Any]) -> TurnKey:
    return turn_key(
        row.get("sample_id", ""),
        row.get("audio_hash", ""),
        row.get("model", ""),
        int(row.get("round_idx", 0)),
    )


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    """Read JSONL ledger rows, tolerating a truncated final line after a crash."""
    if not path.is_file():
        return []
    raw_lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    rows: list[dict[str, Any]] = []
    for idx, line in enumerate(raw_lines):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            if idx == len(raw_lines) - 1:
                # Truncated final line from an interrupted write: safely ignore.
                break
            raise
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _drop_truncated_tail(path: Path) -> None:
    """Remove a half-written last line so the next row starts on its own line.

    Appending straight after it would glue two rows together: the new row (and the
    money it records) becomes unreadable, and the run after that cannot start.
    """
    if not path.is_file():
        return
    data = path.read_bytes()
    if not data or data.endswith(b"\n"):
        return
    keep = data.rfind(b"\n") + 1
    try:
        json.loads(data[keep:].decode("utf-8"))
    except ValueError:
        os.truncate(path, keep)
    else:  # Only the newline was lost; the row itself is whole.
        with path.open("ab") as handle:
            handle.write(b"\n")


def append_jsonl(path: Path, row: dict[str, Any]) -> None:
    """Append one JSON row and flush+fsync immediately so crashes never lose cost."""
    line = json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n"
    _drop_truncated_tail(path)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        data = line.encode("utf-8")
        view = memoryview(data)
        written = 0
        while written < len(data):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    finally:
        os.close(fd)


def cumulative_spent_usd(rows: list[dict[str, Any]]) -> float:
    """Sum ``charged_usd`` across every recorded row from all runs (incl. retries/timeouts)."""
    total = 0.0
    for row in rows:
        try:
            total += float(row.get("charged_usd") or 0.0)
        except (TypeError, ValueError):
            continue
    return total


def unsettled_calls(reservations: list[dict[str, Any]], *ledgers: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Reservations whose outcome was never written: the run stopped during that call.

    The provider may have billed it, so the reserve keeps counting towards the cap. The
    turn itself may run again, like a timed-out one, because the money is already counted.
    """
    settled = {row.get("call_id") for rows in ledgers for row in rows}
    return [row for row in reservations if row.get("call_id") not in settled]


def completed_keys(rows: list[dict[str, Any]]) -> set[TurnKey]:
    """Only ``status == 'success'`` turns are skipped on resume; errors may retry."""
    return {row_turn_key(r) for r in rows if r.get("status") == "success"}
