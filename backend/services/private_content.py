"""Read answer-bearing lesson content that must not live in the public repo.

``content_private_manifest.json`` lists every file (path below ``content/``,
sha256, size). The bytes come from the first place that holds exactly those
bytes: ``AVER_CONTENT_DIR`` (a checkout of the private content repo, for local
work), the repo itself while a file is still there, then a disk cache that a
background thread fills from the private Storage bucket.

Rules (plan review 2026-12-23):

* a request reads disk only. Readers run synchronously inside async routes, so
  a Storage call there would stall the whole server;
* every source is checked against the manifest sha256, and a listed file with no
  matching bytes is a 503, never a 404 and never another version of the lesson;
* the background thread downloads the whole set even while the repo still has
  the files, so an admin can see ``storage_verified`` reach the total on a
  deployment before any file is removed from the repo.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import tempfile
import threading
import zlib
from pathlib import Path, PurePosixPath
from typing import Any, Callable, NamedTuple

from fastapi import HTTPException

from config import settings

logger = logging.getLogger(__name__)

BUCKET = "private-content"
MANIFEST_VERSION = 1
_BACKEND_ROOT = Path(__file__).resolve().parents[1]
MANIFEST_PATH = _BACKEND_ROOT / "content_private_manifest.json"
REPO_CONTENT_ROOT = _BACKEND_ROOT / "content"

_FIRST_RETRY_SECONDS = 5.0
_MAX_RETRY_SECONDS = 120.0
# Stop a pass early when Storage itself is down (or the bucket does not exist
# yet) instead of sending one failing request per file.
_MAX_CONSECUTIVE_FAILURES = 3


class Entry(NamedTuple):
    sha256: str
    size: int


class PrivateContentUnavailable(HTTPException):
    """A listed file is not on this server yet; the client may retry."""

    def __init__(self) -> None:
        super().__init__(
            503,
            detail={
                "error_code": "content_unavailable",
                "message": "Nội dung bài học đang được tải. Vui lòng thử lại sau ít phút.",
            },
            headers={"Retry-After": "30"},
        )


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def object_path(sha256: str) -> str:
    """Storage key. Content-addressed, so an uploaded object never changes."""
    return f"sha256/{sha256}.gz"


def pack(data: bytes) -> bytes:
    return gzip.compress(data, mtime=0)


def unpack(blob: bytes, entry: Entry) -> bytes:
    """Decompress at most ``entry.size`` bytes and require the exact sha256."""
    decoder = zlib.decompressobj(wbits=31)
    try:
        data = decoder.decompress(blob, entry.size + 1)
    except zlib.error as exc:
        raise ValueError("stored object is not valid gzip") from exc
    if len(data) != entry.size or sha256_hex(data) != entry.sha256:
        raise ValueError("stored object does not match the manifest")
    return data


def _is_sha256(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 64 and set(value) <= set("0123456789abcdef")


def parse_manifest(payload: Any) -> tuple[tuple[str, ...], dict[str, Entry]]:
    """Return (roots, files). ``roots`` are the directories the manifest owns."""
    if not isinstance(payload, dict) or payload.get("version") != MANIFEST_VERSION:
        raise ValueError("unsupported private content manifest")
    roots = tuple(payload["roots"])
    files: dict[str, Entry] = {}
    for path, row in payload["files"].items():
        parts = PurePosixPath(path)
        if parts.is_absolute() or ".." in parts.parts or str(parts) != path or "\\" in path:
            raise ValueError(f"invalid manifest path: {path}")
        if not any(path.startswith(f"{root}/") for root in roots):
            raise ValueError(f"manifest path outside its roots: {path}")
        size = row["size"]
        if not _is_sha256(row["sha256"]) or type(size) is not int or size < 0:
            raise ValueError(f"invalid manifest entry: {path}")
        files[path] = Entry(row["sha256"], size)
    return roots, files


def _default_cache_dir() -> Path:
    return Path(tempfile.gettempdir()) / "aver-private-content"


def _storage_download(path: str) -> bytes:
    from database import supabase_admin

    return bytes(supabase_admin.storage.from_(BUCKET).download(path))


class PrivateContentStore:
    def __init__(
        self,
        *,
        manifest_path: Path = MANIFEST_PATH,
        repo_root: Path = REPO_CONTENT_ROOT,
        override_root: Path | None = None,
        cache_dir: Path | None = None,
        download: Callable[[str], bytes] = _storage_download,
    ) -> None:
        self.roots, self.files = parse_manifest(json.loads(manifest_path.read_bytes()))
        self._sources = [("repo", repo_root)]
        if override_root is not None:
            self._sources.insert(0, ("override", override_root))
        self._cache_dir = cache_dir or _default_cache_dir()
        self._download = download
        # Several paths can share one object (a lesson and its frozen version).
        self._objects = {entry.sha256: entry for entry in self.files.values()}
        self._verified: set[str] = set()
        self._last_error: str | None = None
        self._reported: set[tuple[str, str]] = set()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._start_lock = threading.Lock()
        self._next_object = 0

    # Request side: disk only.

    def is_listed(self, path: str) -> bool:
        return path in self.files

    def list_paths(self, prefix: str) -> list[str]:
        return sorted(path for path in self.files if path.startswith(prefix))

    def read_bytes(self, path: str) -> bytes:
        """Return the listed bytes, or raise ``PrivateContentUnavailable``.

        A path the manifest does not list raises ``FileNotFoundError``; that is
        the only case a caller may turn into a 404.
        """
        entry = self.files.get(path)
        if entry is None:
            raise FileNotFoundError(path)
        for name, root in self._sources:
            data = self._read_matching(root / path, entry, name, path)
            if data is not None:
                return data
        data = self._read_matching(self._cache_path(entry.sha256), entry, "cache", path)
        if data is not None:
            return data
        self._wake.set()
        self._report_once(path, "missing", "is not on this server yet")
        raise PrivateContentUnavailable()

    def read_json(self, path: str) -> Any:
        return json.loads(self.read_bytes(path))

    def _read_matching(self, file: Path, entry: Entry, source: str, path: str) -> bytes | None:
        try:
            data = file.read_bytes()
        except OSError:
            return None
        if len(data) == entry.size and sha256_hex(data) == entry.sha256:
            return data
        self._report_once(path, source, f"in {source} does not match the manifest")
        return None

    def _report_once(self, path: str, source: str, problem: str) -> None:
        if (path, source) not in self._reported:
            self._reported.add((path, source))
            logger.error("[private-content] %s %s", path, problem)

    # Background side: the only code that calls Storage.

    def _cache_path(self, sha256: str) -> Path:
        return self._cache_dir / sha256

    def _cached(self, entry: Entry) -> bool:
        try:
            data = self._cache_path(entry.sha256).read_bytes()
        except OSError:
            return False
        return len(data) == entry.size and sha256_hex(data) == entry.sha256

    def _store(self, entry: Entry, data: bytes) -> None:
        self._cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        handle, name = tempfile.mkstemp(dir=self._cache_dir, prefix=".part-")
        try:
            with os.fdopen(handle, "wb") as output:
                output.write(data)
            os.replace(name, self._cache_path(entry.sha256))
        except BaseException:
            Path(name).unlink(missing_ok=True)
            raise

    def sync_once(self) -> bool:
        """Download what the disk cache lacks. Return True when all are there.

        A pass that stops early is continued by the next one from where it
        stopped, so a few missing objects never keep the later ones waiting.
        """
        failures = 0
        self._verified = {sha for sha, entry in self._objects.items() if self._cached(entry)}
        objects = list(self._objects.items())
        first, self._next_object = self._next_object, 0
        for step in range(len(objects)):
            index = (first + step) % len(objects)
            sha, entry = objects[index]
            if self._stop.is_set():
                return False
            if sha in self._verified:
                continue
            try:
                self._store(entry, unpack(self._download(object_path(sha)), entry))
            except Exception as exc:
                failures += 1
                self._last_error = f"{type(exc).__name__}: {exc}"[:200]
                if failures >= _MAX_CONSECUTIVE_FAILURES:
                    self._next_object = (index + 1) % len(objects)
                    break
                continue
            failures = 0
            self._verified.add(sha)
        complete = len(self._verified) == len(self._objects)
        if complete:
            self._last_error = None
        return complete

    def _run(self) -> None:
        delay = _FIRST_RETRY_SECONDS
        last_logged = None
        while not self._stop.is_set():
            self._wake.clear()
            try:
                complete = self.sync_once()
            except Exception as exc:  # e.g. an unwritable disk: keep retrying
                complete = False
                self._last_error = f"{type(exc).__name__}: {exc}"[:200]
            state = (len(self._verified), self._last_error)
            if state != last_logged:
                last_logged = state
                level = logging.INFO if complete else logging.WARNING
                logger.log(level, "[private-content] storage verified %s/%s%s",
                           len(self._verified), len(self._objects),
                           "" if complete else f" ({self._last_error})")
            if complete:
                delay = _FIRST_RETRY_SECONDS
                # Only a failed read (cache wiped) needs another pass.
                self._wake.wait()
                self._stop.wait(_FIRST_RETRY_SECONDS)
            else:
                self._stop.wait(delay)
                delay = min(delay * 2, _MAX_RETRY_SECONDS)

    def start(self) -> None:
        with self._start_lock:
            if self._thread is None and self._objects:
                self._thread = threading.Thread(
                    target=self._run, name="private-content-sync", daemon=True,
                )
                self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def status(self) -> dict[str, Any]:
        """Counts for admins. ``storage_verified`` is what a removal waits on."""
        return {
            "files": len(self.files),
            "objects": len(self._objects),
            "storage_verified": len(self._verified),
            "storage_complete": len(self._verified) == len(self._objects),
            "last_error": self._last_error,
        }


def content_override_root(checkout: str) -> Path | None:
    """``AVER_CONTENT_DIR`` names the checkout; lesson files sit at the same path as here."""
    return Path(checkout) / "backend" / "content" if checkout else None


store = PrivateContentStore(override_root=content_override_root(settings.AVER_CONTENT_DIR))
