"""Clean internal authoring markers from learner-facing text at read time."""

from __future__ import annotations

import re

# Matches exactly one trailing trap code (N1)..(N6) with optional preceding
# whitespace and optional trailing period. Leaves mid-sentence codes, "N95",
# "(N2O)", "[U]", "[C]", and "RÀNG BUỘC" untouched.
_TRAILING_TRAP_CODE_RE = re.compile(r"\s*\(N[1-6]\)(\.?)\s*$")


def strip_trap_code(text):
    """Strip a single trailing ``(N1)``..``(N6)`` code, preserving a final period."""
    if not isinstance(text, str) or not text:
        return text
    return _TRAILING_TRAP_CODE_RE.sub(r"\1", text)
