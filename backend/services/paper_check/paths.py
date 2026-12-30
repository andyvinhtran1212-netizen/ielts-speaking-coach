"""Shared git-boundary path guards for paper_check and readback CLIs (1416 · D-1880).

Reusable by 1414 (``check_paper.py``) and 1416 (``check_paper_readback.py``) so
neither tool ever reads sensitive downloaded files from inside a git repository
or writes reports into one — including symlinks and non-existent subpaths.
"""

from __future__ import annotations

import os
from pathlib import Path


class GitBoundaryError(ValueError):
    """Raised when an input or output path lies inside any git repository."""


def _walk_for_git_root(candidate: Path) -> Path | None:
    current = candidate
    while True:
        if (current / ".git").exists():
            return current
        parent = current.parent
        if parent == current:
            return None
        current = parent


def find_git_root(path: str | Path) -> Path | None:
    """Return the enclosing git root if ``path`` (lexical or resolved) is inside one.

    Handles:
      - normal directories and files inside a repository
      - git worktrees (where ``.git`` is a file, not a directory)
      - symlinks pointing into a repository (checked via ``resolve(strict=False)``)
      - symlinks stored inside a repository pointing outward (checked via ``abspath``)
      - non-existent child paths under any of the above
    """
    raw = Path(path).expanduser()
    lexical = Path(os.path.abspath(str(raw)))
    resolved = raw.resolve(strict=False)

    for candidate in (resolved, lexical):
        root = _walk_for_git_root(candidate)
        if root is not None:
            return root
    return None


def ensure_outside_git(path: str | Path, *, label: str = "đường dẫn") -> Path:
    """Validate that ``path`` lies outside every git repository; return resolved Path.

    Error message intentionally omits the raw path string so sensitive paper
    titles or filenames never leak to stderr.
    """
    raw = Path(path).expanduser()
    if find_git_root(raw) is not None:
        raise GitBoundaryError(f"{label} nằm trong kho git nên bị từ chối.")
    return raw.resolve(strict=False)
