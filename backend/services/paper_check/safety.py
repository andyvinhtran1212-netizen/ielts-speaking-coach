"""Filesystem boundary guards for paper_check CLI (1414 · D-1878).

Reports may contain answer keys, so output directories must never lie inside
any Git working tree or bare repository (including via symlinks or
not-yet-created subdirectories).
"""

from __future__ import annotations

from contextlib import suppress
import os
import tempfile
from pathlib import Path


class OutputPathError(ValueError):
    """Raised when ``--out`` violates the outside-git safety boundary."""


def _has_git_marker(directory: Path) -> bool:
    """True when ``directory`` is a git work-tree root, linked worktree, or bare repo."""
    if (directory / ".git").exists():
        return True
    # Bare repository heuristic: HEAD + objects/ + refs/ in same directory.
    if (
        (directory / "HEAD").is_file()
        and (directory / "objects").is_dir()
        and (directory / "refs").is_dir()
    ):
        return True
    return False


def _nearest_existing_realpath(target: Path) -> Path:
    """Resolve symlinks and return the real path of the nearest existing ancestor."""
    expanded = Path(os.path.abspath(os.path.expanduser(str(target))))
    current = expanded
    # Walk up while path does not exist (also handles dangling symlinks cleanly).
    while not current.exists() and not current.is_symlink():
        parent = current.parent
        if parent == current:
            break
        current = parent
    # If we stopped on a symlink whose target doesn't exist, resolve parent + walk.
    if current.is_symlink() and not current.exists():
        resolved_target = Path(os.path.realpath(str(current)))
        return _nearest_existing_realpath(resolved_target)
    return Path(os.path.realpath(str(current)))


def _is_inside_git(real_dir: Path) -> bool:
    """Return True if ``real_dir`` or any ancestor contains a Git marker."""
    candidate = real_dir if real_dir.is_dir() else real_dir.parent
    for directory in (candidate, *candidate.parents):
        if _has_git_marker(directory):
            return True
    return False


def assert_outside_git_repo(out_dir: str | Path) -> Path:
    """Validate that ``out_dir`` is strictly outside every Git repository.

    Checks:
      1. Existing directory inside a Git repo.
      2. Symlink resolving into a Git repo (even if link itself lives outside).
      3. Non-existent path whose nearest existing ancestor resolves inside Git.
      4. Existing regular file at ``out_dir`` (cannot be used as output dir).

    Raises ``OutputPathError`` without echoing any paper content.
    """
    raw = str(out_dir or "").strip()
    if not raw:
        raise OutputPathError("OUTPUT_EMPTY")

    target = Path(os.path.expanduser(raw))

    if target.exists() and not target.is_dir():
        raise OutputPathError("OUTPUT_NOT_DIR")

    # Resolve the full path too (catches symlink pointing into git even if parent is outside).
    try:
        full_real = Path(os.path.realpath(str(target)))
    except OSError as exc:
        raise OutputPathError("OUTPUT_UNRESOLVABLE") from exc

    if _is_inside_git(full_real):
        raise OutputPathError("OUTPUT_INSIDE_GIT")

    # Also double-check nearest existing ancestor after realpath resolution.
    nearest = _nearest_existing_realpath(target)
    if _is_inside_git(nearest):
        raise OutputPathError("OUTPUT_INSIDE_GIT")

    # Check lexical ancestors as well (guards symlinked subdir pointing outside
    # from inside a git repo).
    lexical = Path(os.path.abspath(str(target)))
    for parent in (lexical, *lexical.parents):
        if _has_git_marker(parent):
            raise OutputPathError("OUTPUT_INSIDE_GIT")

    return full_real


def atomic_write_text(
    out_dir: str | Path,
    filename: str,
    content: str,
    *,
    encoding: str = "utf-8",
) -> Path:
    """Atomically write ``filename`` inside validated ``out_dir`` without following symlinks.

    Creates a fresh temp file in ``out_dir`` and uses ``os.replace`` so a
    pre-existing symlink at ``out_dir / filename`` pointing into a Git repo is
    replaced rather than written through.
    """
    safe_dir = assert_outside_git_repo(out_dir)
    if not filename or filename in (".", "..") or Path(filename).name != filename:
        raise OutputPathError("INVALID_OUTPUT_NAME")

    safe_dir.mkdir(parents=True, exist_ok=True)
    assert_outside_git_repo(safe_dir)
    target = safe_dir / filename
    tmp_path: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding=encoding,
            dir=safe_dir,
            prefix=f".{filename}.",
            suffix=".tmp",
            delete=False,
        ) as tmp:
            tmp_path = tmp.name
            tmp.write(content)
            tmp.flush()
        os.replace(tmp_path, target)
        tmp_path = None
        return target
    finally:
        if tmp_path is not None:
            with suppress(OSError):
                os.unlink(tmp_path)
