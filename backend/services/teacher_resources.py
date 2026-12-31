"""Teacher resource library (TEACHERKIT-0111): package rules, files and access.

A package is one lesson: details plus four files in the private bucket
``teacher-resources``. Everything here is blocking I/O; the routers call it
through ``asyncio.to_thread``.

View access is a row in ``teacher_resource_access``, never ``users.role``: the
instructor role can also mint learner codes. Any failure to read access raises,
so a caller can only fail closed.
"""

from __future__ import annotations

import hashlib
import io
import logging
import re
import unicodedata
import uuid
import zipfile
from datetime import datetime, timezone
from typing import Any, Callable, Optional

from fastapi import HTTPException
from postgrest.exceptions import APIError

from config import settings
from database import supabase_admin
from services import storage_limits

logger = logging.getLogger(__name__)

BUCKET = "teacher-resources"
# Lifetime of the token, not of the link: a CDN copy may outlive it (FR-006;
# measured on staging before production, see the spec's rollout.md).
SIGNED_URL_SECONDS = 60
CACHE_SECONDS = "0"
MAX_PPTX_ENTRIES = 5000
PDF_MIME = "application/pdf"
PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation"

# kind → (MIME, extension, label shown to people)
KINDS: dict[str, tuple[str, str, str]] = {
    "slides_pptx": (PPTX_MIME, ".pptx", "slide PPTX"),
    "slides_pdf": (PDF_MIME, ".pdf", "slide PDF"),
    "handout_pdf": (PDF_MIME, ".pdf", "phiếu học viên"),
    "teacher_pdf": (PDF_MIME, ".pdf", "tờ giáo viên"),
}
FIELD_LABELS = {
    "title": "tên gói", "skill": "kỹ năng", "target_band": "band mục tiêu", "minutes": "số phút",
    "summary": "mô tả", "source_kind": "nguồn nội dung", "source_note": "ghi chú nguồn",
}
FILE_COLUMNS = "teacher_resource_files(kind, filename, size_bytes, uploaded_at)"
PUBLIC_COLUMNS = (
    "id, title, skill, target_band, minutes, summary, teaching_idea, source_kind, source_note, "
    f"published_at, {FILE_COLUMNS}"
)
ADMIN_COLUMNS = (
    "id, title, skill, target_band, minutes, summary, teaching_idea, source_kind, source_note, "
    f"internal_note, published, published_at, created_at, updated_at, {FILE_COLUMNS}"
)
_PAGE = 500


def require_enabled() -> None:
    """Router dependency: with the flag off the feature does not exist (FR-001)."""
    if not settings.TEACHER_RESOURCES_ENABLED:
        raise HTTPException(404, "Not Found")


def now() -> datetime:
    return datetime.now(timezone.utc)


def paged(build: Callable[[], Any]) -> list[dict]:
    """Every row of a query with a stable order; PostgREST caps one response."""
    rows: list[dict] = []
    while True:
        page = build().range(len(rows), len(rows) + _PAGE - 1).execute().data or []
        rows += page
        if len(page) < _PAGE:
            return rows


# ── Access ───────────────────────────────────────────────────────────────────


def access_state(row: dict, at: datetime) -> str:
    """``active`` | ``expired`` | ``revoked`` for one access row."""
    if row.get("revoked_at"):
        return "revoked"
    expires = row.get("expires_at")
    if expires and datetime.fromisoformat(str(expires).replace("Z", "+00:00")) <= at:
        return "expired"
    return "active"


def is_suspended(user_id: str) -> bool:
    """Raises when the account cannot be read. ``*``: works before migration 332
    adds ``suspended_at`` (absent column = not suspended)."""
    rows = supabase_admin.table("users").select("*").eq("id", user_id).limit(1).execute().data or []
    return bool(rows and rows[0].get("suspended_at"))


def has_access(user_id: str) -> bool:
    """True with at least one open row. Raises when access cannot be read (FR-003)."""
    rows = (supabase_admin.table("teacher_resource_access")
            .select("expires_at, revoked_at").eq("user_id", user_id).execute().data) or []
    at = now()
    return any(access_state(row, at) == "active" for row in rows)


# ── Package template ─────────────────────────────────────────────────────────


def missing_fields(package: dict) -> list[str]:
    missing = [field for field in ("title", "skill", "target_band", "minutes", "summary", "source_kind")
               if package.get(field) is None or not str(package[field]).strip()]
    if package.get("source_kind") in ("permitted", "page_reference") and not (package.get("source_note") or "").strip():
        missing.append("source_note")
    return missing


def missing_items(package: dict) -> list[dict]:
    """What the package still needs before it can be published (FR-010)."""
    present = {f["kind"] for f in package.get("teacher_resource_files") or []}
    return ([{"code": f, "label": FIELD_LABELS[f]} for f in missing_fields(package)]
            + [{"code": k, "label": spec[2]} for k, spec in KINDS.items() if k not in present])


def get_package(resource_id: str, columns: str = ADMIN_COLUMNS, **filters: Any) -> Optional[dict]:
    query = supabase_admin.table("teacher_resources").select(columns).eq("id", resource_id)
    for column, value in filters.items():
        query = query.eq(column, value)
    rows = query.limit(1).execute().data or []
    return rows[0] if rows else None


# ── Files ────────────────────────────────────────────────────────────────────


def clean_filename(name: Optional[str], extension: str) -> str:
    """Display/download name: no folders or control characters, right extension."""
    base = re.split(r"[\\/]", unicodedata.normalize("NFC", name or ""))[-1]
    base = "".join(c for c in base if unicodedata.category(c)[0] != "C").strip()
    if base.lower().endswith(extension):
        base = base[:-len(extension)]
    return (base.strip(" .") or "tep")[:150 - len(extension)] + extension


def _pptx_problem(data: bytes) -> Optional[str]:
    """Reads only the list of entries; nothing is decompressed (FR-008)."""
    if data.count(b"PK\x01\x02") > MAX_PPTX_ENTRIES:  # one mark per entry
        return "Tệp PowerPoint có quá nhiều thành phần."
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = {n.lower() for n in archive.namelist()}
            if "ppt/presentation.xml" not in names or "[content_types].xml" not in names:
                return "Tệp không phải PowerPoint (.pptx)."
    except Exception:  # noqa: BLE001 - a hostile archive can fail in many ways; all mean "refuse"
        return "Tệp không phải PowerPoint (.pptx) hoặc đã hỏng."
    if any(n.endswith("vbaproject.bin") for n in names):
        return "Tệp PowerPoint có macro. Lưu lại dạng .pptx không macro rồi tải lên."
    return None


def file_problem(kind: str, data: bytes) -> Optional[str]:
    """Why these bytes cannot be this kind of file; the browser's type is not trusted."""
    if not data:
        return "Tệp rỗng."
    if KINDS[kind][0] == PDF_MIME:
        return None if data.startswith(b"%PDF-") else "Tệp không phải PDF."
    return _pptx_problem(data)


def size_cap(kind: str) -> int:
    limit = storage_limits.BUCKET_LIMITS[BUCKET][0]
    return storage_limits.TYPE_LIMITS[BUCKET].get(KINDS[kind][0], limit)


def _current_path(resource_id: str, kind: str) -> Optional[str]:
    rows = (supabase_admin.table("teacher_resource_files").select("object_path")
            .eq("resource_id", resource_id).eq("kind", kind).limit(1).execute().data) or []
    return rows[0]["object_path"] if rows else None


def _remove(resource_id: str, kind: str, path: str) -> None:
    """Best effort: an orphan object is harmless, a failed replace is not (FR-009)."""
    try:
        supabase_admin.storage.from_(BUCKET).remove([path])
    except Exception as exc:  # noqa: BLE001
        logger.warning("[teacher_resources] orphan object kept resource=%s kind=%s error=%s",
                       resource_id, kind, type(exc).__name__)


def _database_refused(exc: Exception) -> bool:
    """True when PostgreSQL itself answered with an error, so the write was rolled
    back. A lost reply or a gateway error leaves the outcome unknown."""
    code = str(getattr(exc, "code", None) or "")
    return isinstance(exc, APIError) and bool(re.fullmatch(r"[0-9A-Z]{5}", code)) and not code.startswith("08")


def store_file(resource_id: str, kind: str, filename: Optional[str], data: bytes, uploaded_by: Optional[str]) -> dict:
    """Upload to a new object, then switch the row. The SQL function returns the
    object it replaced, and only that object is deleted here (FR-009)."""
    mime, extension, _label = KINDS[kind]
    storage_limits.check_upload(BUCKET, len(data), mime)
    path = f"{resource_id}/{kind}/{uuid.uuid4().hex}{extension}"
    try:
        supabase_admin.storage.from_(BUCKET).upload(
            path, data, {"content-type": mime, "x-upsert": "false", "cache-control": CACHE_SECONDS})
    except Exception as exc:  # noqa: BLE001
        storage_limits.raise_storage_error(BUCKET, exc)
        raise
    name, sha256 = clean_filename(filename, extension), hashlib.sha256(data).hexdigest()
    try:
        replaced = supabase_admin.rpc("replace_teacher_resource_file", {
            "p_resource_id": resource_id, "p_kind": kind, "p_object_path": path, "p_filename": name,
            "p_size_bytes": len(data), "p_sha256": sha256, "p_uploaded_by": uploaded_by,
        }).execute().data
    except Exception as exc:
        if _database_refused(exc):
            _remove(resource_id, kind, path)
            raise
        # Reply lost. If the row already points at the new object the replace
        # stands; otherwise it may still commit, so nothing is deleted.
        if _current_path(resource_id, kind) != path:
            logger.warning("[teacher_resources] replace outcome unknown, object kept resource=%s kind=%s", resource_id, kind)
            raise
        logger.warning("[teacher_resources] replace reply lost, old object kept resource=%s kind=%s", resource_id, kind)
        replaced = None
    if replaced:
        _remove(resource_id, kind, replaced)
    return {"filename": name, "sha256": sha256}


def open_file(user_id: str, resource_id: str, kind: str, mode: str) -> Optional[str]:
    """Signed URL for one file of a published package, or None when there is none.

    The log row is written before the URL leaves this function; a failed write
    raises, so no URL is ever handed out unlogged (FR-007)."""
    if get_package(resource_id, "id", published=True) is None:
        return None
    rows = (supabase_admin.table("teacher_resource_files").select("object_path, filename, sha256")
            .eq("resource_id", resource_id).eq("kind", kind).limit(1).execute().data) or []
    if not rows:
        return None
    file = rows[0]
    options = {"download": file["filename"]} if mode == "download" else {}
    signed = supabase_admin.storage.from_(BUCKET).create_signed_url(file["object_path"], SIGNED_URL_SECONDS, options)
    url = (signed or {}).get("signedUrl") or (signed or {}).get("signedURL")
    if not url:
        raise RuntimeError("storage returned no signed URL")
    supabase_admin.table("teacher_resource_opens").insert({
        "user_id": user_id, "resource_id": resource_id, "kind": kind, "mode": mode,
        "filename": file["filename"], "sha256": file["sha256"],
    }).execute()
    return url
