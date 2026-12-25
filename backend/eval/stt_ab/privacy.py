"""Privacy & path safety guards for STT A/B harness (Mục 1008 · D-1292, Condition 7)."""

from __future__ import annotations

import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

_URL_SCHEME_RE = re.compile(r"^[a-z][a-z0-9+.\-]*://", re.IGNORECASE)


class SttAbError(ValueError):
    """Refusal whose message is safe to print: no path, transcript or provider text."""


def default_repo_root() -> Path:
    """Return the repository root (parent of ``backend/``)."""
    return Path(__file__).resolve().parents[3]


def ensure_outside_repo(path: Path | str, repo_root: Path | None = None) -> Path:
    """Resolve symlinks (``realpath``) and reject any path inside the git repository."""
    root = Path(os.path.realpath(str(repo_root or default_repo_root())))
    resolved = Path(os.path.realpath(str(path)))
    if resolved == root or root in resolved.parents:
        raise SttAbError("Output directory must be outside the code repository (after realpath).")
    return resolved


def ensure_private_dir(path: Path | str, repo_root: Path | None = None) -> Path:
    """Ensure directory is outside the repository and has strict ``0700`` permissions."""
    resolved = ensure_outside_repo(path, repo_root=repo_root)
    resolved.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(resolved, 0o700)
    return resolved


def validate_local_audio_path(raw_path: str) -> Path:
    """Accept only local filesystem paths; reject URLs (http/https/s3/gs/file/data)."""
    text = str(raw_path or "").strip()
    if not text:
        raise SttAbError("Empty audio path in manifest.")
    if _URL_SCHEME_RE.match(text) or text.lower().startswith("data:"):
        raise SttAbError("URL audio paths are forbidden; supply a local file path.")
    return Path(os.path.realpath(text))


def retention_delete_date(now: datetime | None = None, days: int = 30) -> str:
    """Return ISO deletion date (30 days retention per spec 0051)."""
    base = now or datetime.now(timezone.utc)
    return (base.astimezone(timezone.utc) + timedelta(days=days)).date().isoformat()
