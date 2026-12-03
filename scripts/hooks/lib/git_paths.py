"""Shared Git `-z` path decoding, escaping, and migration high-risk matching."""
from __future__ import annotations

import re
import subprocess
from pathlib import Path

HIGH_RISK_PATH_RE = re.compile(r"^(?:backend|supabase)/migrations/.*\.sql\Z", re.DOTALL)


def decode_z_paths(raw: bytes) -> list[str]:
    return [
        part.decode("utf-8", errors="surrogateescape")
        for part in raw.split(b"\x00")
        if part
    ]


def safe_display_path(value: str) -> str:
    return "".join(
        f"\\x{ord(ch):02x}" if ord(ch) < 0x20 or ord(ch) == 0x7F else ch
        for ch in value
    )


def git_net_changed_paths(root: Path, diff_base: str, head_sha: str) -> tuple[bool, list[str]]:
    result = subprocess.run(
        [
            "git",
            "-C",
            str(root),
            "-c",
            "diff.renames=false",
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            diff_base,
            head_sha,
        ],
        capture_output=True,
        text=False,
        check=False,
    )
    if result.returncode != 0:
        return False, []
    return True, decode_z_paths(result.stdout)


def is_high_risk_path(path: str) -> bool:
    return bool(HIGH_RISK_PATH_RE.fullmatch(path))
