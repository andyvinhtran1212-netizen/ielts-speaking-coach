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
    """Bijectively encode backslashes, whitespace/line-separators, backticks, '<', delimiters, control chars, and surrogate bytes."""
    parts: list[str] = []
    for ch in value:
        code = ord(ch)
        if 0xDC80 <= code <= 0xDCFF:
            parts.append(f"\\x{code - 0xDC00:02x}")
        elif ch == "\\":
            parts.append("\\\\")
        elif code < 0x20 or code == 0x7F or ch in (",", ";", " ", "`", "<"):
            parts.append(f"\\x{code:02x}")
        elif ch.isspace() or ch in ("\u0085", "\u2028", "\u2029"):
            parts.append(f"\\u{code:04x}" if code <= 0xFFFF else f"\\U{code:08x}")
        else:
            parts.append(ch)
    return "".join(parts)


def decode_display_path(value: str) -> str | None:
    """Invert ``safe_display_path``; return None on malformed escape sequences."""
    parts: list[str] = []
    i = 0
    length = len(value)
    while i < length:
        ch = value[i]
        if ch != "\\":
            parts.append(ch)
            i += 1
            continue
        if i + 1 >= length:
            return None
        nxt = value[i + 1]
        if nxt == "\\":
            parts.append("\\")
            i += 2
            continue
        if nxt == "x" and i + 3 < length:
            hex_digits = value[i + 2 : i + 4]
            if all(digit in "0123456789abcdefABCDEF" for digit in hex_digits):
                byte = int(hex_digits, 16)
                parts.append(chr(0xDC00 + byte) if byte >= 0x80 else chr(byte))
                i += 4
                continue
        if nxt == "u" and i + 5 < length:
            hex_digits = value[i + 2 : i + 6]
            if all(digit in "0123456789abcdefABCDEF" for digit in hex_digits):
                code = int(hex_digits, 16)
                if 0xD800 <= code <= 0xDFFF:
                    return None
                parts.append(chr(code))
                i += 6
                continue
        if nxt == "U" and i + 9 < length:
            hex_digits = value[i + 2 : i + 10]
            if all(digit in "0123456789abcdefABCDEF" for digit in hex_digits):
                code = int(hex_digits, 16)
                if code > 0x10FFFF or (0xD800 <= code <= 0xDFFF):
                    return None
                parts.append(chr(code))
                i += 10
                continue
        return None
    return "".join(parts)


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
