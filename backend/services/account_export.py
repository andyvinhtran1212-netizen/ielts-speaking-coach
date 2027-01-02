"""ACCOUNTDATA-0100: learner data export (FR-010…FR-012).

The request side (T004): read the latest job, queue a new one, and resolve a
download. Building the package, its lease and the periodic cleanup (T006,
plan section 6) follow below.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import zipfile
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Optional

from sqlalchemy import text
from storage3.exceptions import StorageApiError

from services import account_data_inventory as inventory
from services.account_erasure import AccountDataError, _iso, export_lock_key
from services.recording_audio import current_recording_owners, recording_path

logger = logging.getLogger(__name__)

_COLUMNS = "id, user_id, status, requested_at, ready_at, expires_at, size_bytes, object_path"


@dataclass(frozen=True)
class ExportJob:
    id: str
    user_id: str
    status: str
    requested_at: datetime
    ready_at: Optional[datetime]
    expires_at: Optional[datetime]
    size_bytes: Optional[int]
    object_path: Optional[str]

    def visible_status(self, now: datetime) -> str:
        """A ``ready`` job past ``expires_at`` reads as ``expired`` before the
        sweep moves it."""
        if self.status == "ready" and self.expires_at is not None and self.expires_at <= now:
            return "expired"
        return self.status


def _job(row: Any) -> ExportJob:
    m = row._mapping
    return ExportJob(id=str(m["id"]), user_id=str(m["user_id"]), status=m["status"],
                     requested_at=m["requested_at"], ready_at=m["ready_at"], expires_at=m["expires_at"],
                     size_bytes=m["size_bytes"], object_path=m["object_path"])


def body(job: Optional[ExportJob], now: datetime) -> dict:
    """``GET /api/account/data-export`` shape (plan section 4)."""
    if job is None:
        return {"status": "none"}
    return {
        "status": job.visible_status(now),
        "export_id": job.id,
        "requested_at": _iso(job.requested_at),
        "ready_at": _iso(job.ready_at),
        "expires_at": _iso(job.expires_at),
        "size_bytes": job.size_bytes,
    }


async def latest(engine: Any, user_id: str) -> Optional[ExportJob]:
    async with engine.connect() as conn:
        row = (await conn.execute(text(
            f"SELECT {_COLUMNS} FROM public.account_data_exports WHERE user_id = CAST(:uid AS uuid) "
            "ORDER BY requested_at DESC, id DESC LIMIT 1"
        ), {"uid": user_id})).first()
    return _job(row) if row else None


async def _erasing(conn: Any, user_id: str) -> bool:
    return (await conn.execute(text(
        "SELECT 1 FROM public.account_deletion_requests WHERE user_id = CAST(:uid AS uuid) "
        "AND status IN ('erasing', 'erased') LIMIT 1"
    ), {"uid": user_id})).first() is not None


async def request_export(engine: Any, user_id: str, *, cooldown_hours: int,
                         now: Optional[datetime] = None) -> tuple[ExportJob, bool]:
    """FR-010. Returns ``(job, created)``. A running job is returned as is;
    a ``ready`` job younger than the cooldown is 429; ``erasing`` is 409."""
    now = now or datetime.now(timezone.utc)
    async with engine.begin() as conn:
        # Serialise this learner's export requests with each other and with
        # the erasure claim (which takes the same lock before it cancels the
        # learner's exports): no job can be queued behind a claim that
        # already cancelled the others, and two POSTs never both pass the
        # cooldown check.
        await conn.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 0))"),
                           {"k": export_lock_key(user_id)})
        if await _erasing(conn, user_id):
            raise AccountDataError(409, "account_erasing", "Tài khoản đang được xoá, không tạo gói tải được nữa.")
        running = (await conn.execute(text(
            f"SELECT {_COLUMNS} FROM public.account_data_exports WHERE user_id = CAST(:uid AS uuid) "
            "AND status IN ('queued', 'building') LIMIT 1"
        ), {"uid": user_id})).first()
        if running is not None:
            return _job(running), False
        recent = (await conn.execute(text(
            "SELECT ready_at FROM public.account_data_exports WHERE user_id = CAST(:uid AS uuid) "
            "AND status = 'ready' AND ready_at > :since ORDER BY ready_at DESC LIMIT 1"
        ), {"uid": user_id, "since": now - timedelta(hours=cooldown_hours)})).first()
        if recent is not None:
            retry = recent._mapping["ready_at"] + timedelta(hours=cooldown_hours)
            err = AccountDataError(429, "export_recently_requested",
                                   "Bạn vừa có một gói tải dữ liệu. Bạn yêu cầu gói mới sau ít giờ nữa nhé.")
            err.retry_after = max(1, int((retry - now).total_seconds()))  # type: ignore[attr-defined]
            raise err
        row = (await conn.execute(text(
            "INSERT INTO public.account_data_exports (user_id) VALUES (CAST(:uid AS uuid)) "
            f"RETURNING {_COLUMNS}"
        ), {"uid": user_id})).first()
    return _job(row), True


async def resolve_download(engine: Any, user_id: str, export_id: str,
                           now: Optional[datetime] = None) -> str:
    """FR-012: the object path to sign, or the refusal."""
    now = now or datetime.now(timezone.utc)
    not_found = AccountDataError(404, "export_not_found", "Không tìm thấy gói tải dữ liệu này.")
    async with engine.connect() as conn:
        if await _erasing(conn, user_id):
            raise not_found
        row = (await conn.execute(text(
            f"SELECT {_COLUMNS} FROM public.account_data_exports "
            "WHERE id = CAST(:eid AS uuid) AND user_id = CAST(:uid AS uuid)"
        ), {"eid": export_id, "uid": user_id})).first()
    if row is None:
        raise not_found
    job = _job(row)
    status = job.visible_status(now)
    if status in ("expired", "purged"):
        raise AccountDataError(410, "export_expired", "Gói tải dữ liệu đã hết hạn. Bạn yêu cầu gói mới nhé.")
    if status != "ready" or not job.object_path:
        raise AccountDataError(409, "export_not_ready", "Gói tải dữ liệu chưa sẵn sàng.")
    return job.object_path


# ── Package builder (T006, plan section 6) ───────────────────────────────────


EXPORT_BUCKET = "account-exports"
AUDIO_BUCKET = "audio-responses"
ERROR_CODE_MAX = 80


class StorageAdapter:
    """The Storage calls the jobs need. Production wraps
    ``supabase_admin.storage``; tests pass an in-memory fake."""

    def __init__(self, client: Any = None):
        self._client = client

    def _bucket(self, bucket: str):
        if self._client is None:
            from database import supabase_admin
            self._client = supabase_admin
        return self._client.storage.from_(bucket)

    def list_prefix(self, bucket: str, prefix: str) -> list[str]:
        """Every object path under ``prefix`` (recursive, paged)."""
        out: list[str] = []
        stack = [prefix.rstrip("/")]
        while stack:
            folder = stack.pop()
            offset = 0
            while True:
                items = self._bucket(bucket).list(folder, {"limit": 1000, "offset": offset}) or []
                for item in items:
                    name = item.get("name")
                    if not name:
                        continue
                    path = f"{folder}/{name}" if folder else name
                    if item.get("id") is None:  # a folder
                        stack.append(path)
                    else:
                        out.append(path)
                if len(items) < 1000:
                    break
                offset += 1000
        return out

    def download(self, bucket: str, path: str) -> bytes:
        return self._bucket(bucket).download(path)

    def object_exists(self, bucket: str, path: str) -> bool:
        """Only an object-specific not-found response proves absence."""
        try:
            self._bucket(bucket).info(path)
        except StorageApiError as exc:
            code = exc.code.lower().replace(" ", "_")
            legacy_missing = code == "not_found" and exc.message.strip().rstrip(".").lower() == "object not found"
            if str(exc.status) == "404" and (code in ("nosuchkey", "object_not_found") or legacy_missing):
                return False
            raise
        return True

    def upload(self, bucket: str, path: str, data: bytes, content_type: str) -> None:
        self._bucket(bucket).upload(path, data, {"content-type": content_type, "x-upsert": "false"})

    def remove(self, bucket: str, paths: list[str]) -> None:
        for i in range(0, len(paths), 100):
            self._bucket(bucket).remove(paths[i:i + 100])


def export_path(user_id: str, export_id: str, claim_token: str) -> str:
    return f"{user_id}/{export_id}/{claim_token}.zip"


@dataclass(frozen=True)
class Claim:
    id: str
    user_id: str
    claim_token: str
    owner: str

    @property
    def path(self) -> str:
        return export_path(self.user_id, self.id, self.claim_token)


async def claim_next(engine: Any, owner: str, lease_seconds: int) -> Optional[Claim]:
    """Take one ``queued`` job (or a ``building`` one whose lease ran out)
    with a fresh ``claim_token``. Jobs of accounts that are erasing or erased
    are skipped (the erasure claim cancels them)."""
    async with engine.begin() as conn:
        row = (await conn.execute(text(
            "WITH next AS ("
            "  SELECT e.id FROM public.account_data_exports e "
            "   WHERE (e.status = 'queued' OR (e.status = 'building' AND e.lease_until < now())) "
            "     AND NOT EXISTS (SELECT 1 FROM public.account_deletion_requests d "
            "                      WHERE d.user_id = e.user_id AND d.status IN ('erasing', 'erased')) "
            "   ORDER BY e.requested_at LIMIT 1 FOR UPDATE SKIP LOCKED) "
            "UPDATE public.account_data_exports x SET status = 'building', export_owner = :owner, "
            "       claim_token = gen_random_uuid(), lease_until = now() + make_interval(secs => :lease), "
            "       started_at = coalesce(x.started_at, now()) "
            "  FROM next WHERE x.id = next.id "
            "RETURNING x.id, x.user_id, x.claim_token"
        ), {"owner": owner, "lease": int(lease_seconds)})).first()
    if row is None:
        return None
    m = row._mapping
    return Claim(id=str(m["id"]), user_id=str(m["user_id"]), claim_token=str(m["claim_token"]), owner=owner)


async def renew(engine: Any, claim: Claim, lease_seconds: int) -> bool:
    async with engine.begin() as conn:
        row = (await conn.execute(text(
            "UPDATE public.account_data_exports SET lease_until = now() + make_interval(secs => :lease) "
            "WHERE id = CAST(:id AS uuid) AND status = 'building' AND export_owner = :owner "
            "  AND claim_token = CAST(:token AS uuid) AND lease_until >= now() RETURNING id"
        ), {"id": claim.id, "owner": claim.owner, "token": claim.claim_token,
            "lease": int(lease_seconds)})).first()
    return row is not None


async def complete(engine: Any, claim: Claim, size_bytes: int, link_days: int) -> Optional[datetime]:
    """Conditional ``ready`` (plan section 6): only this claim, lease still
    held, and the account not erasing. Returns ``expires_at`` or None."""
    async with engine.begin() as conn:
        row = (await conn.execute(text(
            "UPDATE public.account_data_exports SET status = 'ready', ready_at = now(), "
            "       expires_at = now() + make_interval(days => :days), object_path = :path, "
            "       size_bytes = :size, manifest_version = :version, lease_until = NULL, last_error_code = NULL "
            "WHERE id = CAST(:id AS uuid) AND status = 'building' AND export_owner = :owner "
            "  AND claim_token = CAST(:token AS uuid) AND lease_until >= now() "
            "  AND NOT EXISTS (SELECT 1 FROM public.account_deletion_requests "
            "                   WHERE user_id = CAST(:uid AS uuid) AND status IN ('erasing', 'erased')) "
            "RETURNING expires_at"
        ), {"id": claim.id, "owner": claim.owner, "token": claim.claim_token, "uid": claim.user_id,
            "path": claim.path, "size": int(size_bytes), "days": int(link_days),
            "version": inventory.INVENTORY_VERSION})).first()
    return row._mapping["expires_at"] if row else None


async def fail(engine: Any, claim: Claim, code: str, *, keep_lease: bool = False) -> None:
    """``failed``; the learner may ask again at once. ``keep_lease`` leaves
    ``lease_until`` as it is when an upload may still be in flight."""
    async with engine.begin() as conn:
        await conn.execute(text(
            "UPDATE public.account_data_exports SET status = 'failed', "
            "       lease_until = CASE WHEN :keep THEN lease_until ELSE NULL END, "
            "       last_error_code = :code "
            "WHERE id = CAST(:id AS uuid) AND status = 'building' AND export_owner = :owner "
            "  AND claim_token = CAST(:token AS uuid)"
        ), {"id": claim.id, "owner": claim.owner, "token": claim.claim_token, "code": code[:ERROR_CODE_MAX],
            "keep": keep_lease})


# ── Package content ─────────────────────────────────────────────────────────


def _subject_column(column: str) -> str:
    """``student_id`` columns hold ``students.id``; every other learner
    column (``user_id``, ``learner_id``, ``used_by``, ``*_user_id``) holds
    the user id."""
    return "student" if column == "student_id" else "user"


async def _student_ids(conn: Any, user_id: str) -> list[str]:
    rows = (await conn.execute(text(
        "SELECT id FROM public.students WHERE user_id = CAST(:uid AS uuid)"), {"uid": user_id})).all()
    return [str(r[0]) for r in rows]


async def _existing_tables(conn: Any, names: set[str]) -> set[str]:
    rows = (await conn.execute(text(
        "SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace "
        "AND c.relkind IN ('r', 'p') AND c.relname = ANY(:names)"), {"names": sorted(names)})).all()
    return {r[0] for r in rows}


def export_entries() -> list[inventory.Entry]:
    return [e for e in inventory.INVENTORY if e.export and e.action in ("delete", "anonymize", "keep")]


_VOID_SITTING_NOTE = "Ca thi đã huỷ; dữ liệu xuất nguyên trạng, không phải kết quả chính thức"
_SITTING_KEPT_TABLES = frozenset({"mock_exam_sittings"})
_WITHHELD_SITTING_SAFE_FIELDS = frozenset({
    "id",
    "mock_exam_id",
    "user_id",
    "status",
    "sealed",
    "assigned_skills",
    "retake_open_from",
    "retake_open_until",
    "lrw_started_at",
    "listening_started_at",
    "listening_submitted_at",
    "reading_started_at",
    "reading_submitted_at",
    "writing_started_at",
    "writing_submitted_at",
    "speaking_completed_at",
    "created_at",
    "updated_at",
})
_SITTINGS_UNREADABLE_WITHHOLD_TABLES = frozenset({
    "mock_exam_reviews",
})
_FK_BUCKET_BY_COL: dict[str, str] = {
    "sitting_id": "sitting_id",
    "session_id": "session_id",
    "response_id": "response_id",
    "source_response_id": "response_id",
    "essay_id": "essay_id",
    "provisional_essay_id": "essay_id",
    "assignment_id": "assignment_id",
    "reading_attempt_id": "reading_attempt_id",
    "listening_attempt_id": "listening_attempt_id",
    "item_attempt_id": "item_attempt_id",
}
_CHILD_ATTEMPT_BUCKET_BY_TABLE: dict[str, str] = {
    "reading_attempt_answers": "reading_attempt_id",
    "exercise_book_attempt_links": "listening_attempt_id",
    "listening_programme_feedback_reveals": "listening_attempt_id",
}
_PRODUCED_BUCKET_BY_TABLE: dict[str, str] = {
    "sessions": "session_id",
    "responses": "response_id",
    "writing_essays": "essay_id",
    "writing_feedback": "writing_feedback_id",
    "writing_assignments": "assignment_id",
    "reading_test_attempts": "reading_attempt_id",
    "listening_test_attempts": "listening_attempt_id",
    "mock_item_attempts": "item_attempt_id",
}


def _norm_id(value: Any) -> Optional[str]:
    if value is None:
        return None
    normalized = str(value).strip()
    return normalized or None


def _table_name(data_key: str) -> str:
    return data_key.split(".", 1)[0]


def _row_context(row: dict) -> Optional[dict]:
    ctx = row.get("context")
    if isinstance(ctx, dict):
        return ctx
    if isinstance(ctx, str):
        try:
            parsed = json.loads(ctx)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None
    return None


def _is_valid_evidence_ids(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _all_recording_paths(row: dict) -> list[str]:
    paths: list[str] = []
    if row.get("audio_storage_path"):
        storage_path = recording_path({"audio_storage_path": row.get("audio_storage_path")})
        if storage_path:
            paths.append(storage_path)
    if row.get("audio_url"):
        url_path = recording_path({"audio_url": row.get("audio_url")})
        if url_path and url_path not in paths:
            paths.append(url_path)
    return paths


def _is_confirmed_regular_attempt_child(
    row: dict,
    confirmed_regular_reading_ids: set[str],
    confirmed_regular_listening_ids: set[str],
) -> bool:
    if _norm_id(row.get("sitting_id")) is not None:
        return False
    ra_id = _norm_id(row.get("reading_attempt_id"))
    la_id = _norm_id(row.get("listening_attempt_id"))
    if not ra_id and not la_id:
        return False
    if ra_id and ra_id not in confirmed_regular_reading_ids:
        return False
    if la_id and la_id not in confirmed_regular_listening_ids:
        return False
    return True


def _add_to_bucket(buckets: dict[str, set[str]], all_ids: set[str], bucket: str, value: Any) -> bool:
    norm = _norm_id(value)
    if not norm:
        return False
    added = False
    if norm not in all_ids:
        all_ids.add(norm)
        added = True
    if norm not in buckets[bucket]:
        buckets[bucket].add(norm)
        added = True
    return added


def _seed_sitting_forward_links(row: dict, buckets: dict[str, set[str]], all_ids: set[str]) -> None:
    _add_to_bucket(buckets, all_ids, "reading_attempt_id", row.get("reading_attempt_id"))
    _add_to_bucket(buckets, all_ids, "listening_attempt_id", row.get("listening_attempt_id"))
    _add_to_bucket(buckets, all_ids, "essay_id", row.get("essay_task1_id"))
    _add_to_bucket(buckets, all_ids, "essay_id", row.get("essay_task2_id"))
    raw_sids = row.get("speaking_session_ids")
    if isinstance(raw_sids, str):
        try:
            raw_sids = json.loads(raw_sids)
        except ValueError:
            raw_sids = None
    if isinstance(raw_sids, list):
        for sid in raw_sids:
            _add_to_bucket(buckets, all_ids, "session_id", sid)


def _row_matches_withheld(
    table: str,
    row: dict,
    buckets: dict[str, set[str]],
    all_ids: set[str],
    sittings_unreadable: bool,
    unsealed_sittings: set[str],
    void_sittings: set[str],
    confirmed_regular_reading_ids: set[str],
    confirmed_regular_listening_ids: set[str],
    confirmed_regular_item_ids: set[str],
) -> tuple[bool, bool]:
    """Return ``(matched, unverified_context_sitting)`` for a row."""
    if sittings_unreadable:
        if table in _SITTINGS_UNREADABLE_WITHHOLD_TABLES:
            return True, False
        if table in ("mock_item_attempts", "mock_post_test_captures"):
            if not _is_confirmed_regular_attempt_child(
                row, confirmed_regular_reading_ids, confirmed_regular_listening_ids
            ):
                return True, False
        elif table == "mock_correction_sessions":
            item_id = _norm_id(row.get("item_attempt_id"))
            if _norm_id(row.get("sitting_id")) is not None or not item_id or item_id not in confirmed_regular_item_ids:
                return True, False
    for col, bucket_name in _FK_BUCKET_BY_COL.items():
        val = _norm_id(row.get(col))
        if val and val in buckets[bucket_name]:
            return True, False
    own_bucket = _PRODUCED_BUCKET_BY_TABLE.get(table)
    if own_bucket:
        own_id = _norm_id(row.get("id"))
        if own_id and own_id in buckets[own_bucket]:
            return True, False
    attempt_bucket = _CHILD_ATTEMPT_BUCKET_BY_TABLE.get(table)
    if attempt_bucket:
        attempt_val = _norm_id(row.get("attempt_id"))
        if attempt_val and attempt_val in buckets[attempt_bucket]:
            return True, False
    if table == "user_feedback":
        attempt_val = _norm_id(row.get("attempt_id"))
        if attempt_val:
            skill = str(row.get("skill") or "").strip().lower()
            if skill == "reading":
                if attempt_val in buckets["reading_attempt_id"]:
                    return True, False
            elif skill == "listening":
                if attempt_val in buckets["listening_attempt_id"]:
                    return True, False
            elif attempt_val in buckets["reading_attempt_id"] or attempt_val in buckets["listening_attempt_id"]:
                return True, False
    if table == "vocab_unit_recommendations":
        source_kind = str(row.get("source_kind") or "").strip().lower()
        source_id = _norm_id(row.get("source_id"))
        if source_id:
            if source_kind == "speaking_feedback" and (
                source_id in buckets["response_id"] or source_id in buckets["session_id"]
            ):
                return True, False
            if source_kind == "writing_feedback" and (
                source_id in buckets["essay_id"] or source_id in buckets["writing_feedback_id"]
            ):
                return True, False
    ctx = _row_context(row)
    if ctx is not None:
        for col, bucket_name in _FK_BUCKET_BY_COL.items():
            val = _norm_id(ctx.get(col))
            if val and val in buckets[bucket_name]:
                return True, False
        if table == "kp_evidence":
            ctx_sid = _norm_id(ctx.get("sitting_id"))
            if ctx_sid and (
                sittings_unreadable or (ctx_sid not in unsealed_sittings and ctx_sid not in void_sittings)
            ):
                return True, True
    if table == "mock_error_hypotheses":
        ev = row.get("evidence_ids")
        if _is_valid_evidence_ids(ev):
            ev_ids = {_norm_id(item) for item in ev}
            ev_ids.discard(None)
            if ev_ids & all_ids:
                return True, False
    return False, False


def _partition_sealed_mock(
    data: dict[str, list[dict]],
    skipped: list[dict],
) -> tuple[list[dict], set[str], set[str]]:
    """Withhold unsealed/missing-sitting mock data in-place (fail-closed) and
    return ``(manifest_left_out, withheld_session_ids, withheld_recording_paths)``.
    """
    sittings_skipped = any(item.get("table") == "mock_exam_sittings" for item in (skipped or []))
    sittings_present = "mock_exam_sittings.user_id" in data
    sittings_unreadable = sittings_skipped or not sittings_present

    # Only trust canonical domain `sitting_id` columns for manifest `left_out`;
    # never copy unvalidated caller-supplied `kp_evidence.context.sitting_id`.
    referenced_sittings: set[str] = set()
    for data_key, rows in data.items():
        table = _table_name(data_key)
        if table in _SITTING_KEPT_TABLES:
            continue
        for row in rows:
            sid = _norm_id(row.get("sitting_id"))
            if sid:
                referenced_sittings.add(sid)

    withheld_sittings: set[str] = set()
    unsealed_sittings: set[str] = set()
    void_sittings: set[str] = set()

    if sittings_unreadable:
        withheld_sittings.update(referenced_sittings)
        for row in data.get("mock_exam_sittings.user_id", []):
            sid = _norm_id(row.get("id"))
            if sid:
                withheld_sittings.add(sid)
    else:
        for row in data.get("mock_exam_sittings.user_id", []):
            sid = _norm_id(row.get("id"))
            if not sid:
                continue
            if row.get("status") == "void":
                void_sittings.add(sid)
            elif row.get("sealed") is False:
                unsealed_sittings.add(sid)
            else:
                withheld_sittings.add(sid)
        for ref_sid in referenced_sittings:
            if ref_sid not in unsealed_sittings and ref_sid not in void_sittings:
                withheld_sittings.add(ref_sid)

    buckets: dict[str, set[str]] = {
        "sitting_id": set(withheld_sittings),
        "session_id": set(),
        "response_id": set(),
        "essay_id": set(),
        "writing_feedback_id": set(),
        "assignment_id": set(),
        "reading_attempt_id": set(),
        "listening_attempt_id": set(),
        "item_attempt_id": set(),
    }
    all_ids: set[str] = set(withheld_sittings)
    withheld_recording_paths: set[str] = set()

    for data_key, rows in list(data.items()):
        if _table_name(data_key) not in _SITTING_KEPT_TABLES:
            continue
        sanitized_sittings: list[dict] = []
        for row in rows:
            sid = _norm_id(row.get("id"))
            is_withheld_sitting = (
                sittings_unreadable
                or (sid in withheld_sittings if sid else True)
                or (row.get("status") != "void" and row.get("sealed") is not False)
            )
            if is_withheld_sitting:
                _seed_sitting_forward_links(row, buckets, all_ids)
                sanitized_sittings.append({
                    k: v for k, v in row.items() if k in _WITHHELD_SITTING_SAFE_FIELDS
                })
            else:
                sanitized_sittings.append(row)
        data[data_key] = sanitized_sittings

    confirmed_regular_reading_ids: set[str] = {
        rid
        for data_key, rows in data.items()
        if _table_name(data_key) == "reading_test_attempts"
        for row in rows
        if _norm_id(row.get("sitting_id")) is None
        and (rid := _norm_id(row.get("id"))) is not None
    }
    confirmed_regular_listening_ids: set[str] = {
        lid
        for data_key, rows in data.items()
        if _table_name(data_key) == "listening_test_attempts"
        for row in rows
        if _norm_id(row.get("sitting_id")) is None
        and (lid := _norm_id(row.get("id"))) is not None
    }
    confirmed_regular_item_ids: set[str] = {
        iid
        for data_key, rows in data.items()
        if _table_name(data_key) == "mock_item_attempts"
        for row in rows
        if _is_confirmed_regular_attempt_child(
            row, confirmed_regular_reading_ids, confirmed_regular_listening_ids
        )
        and (iid := _norm_id(row.get("id"))) is not None
    }

    unverified_kp_withheld = 0
    changed = True
    while changed:
        changed = False
        for data_key, rows in list(data.items()):
            table = _table_name(data_key)
            if table in _SITTING_KEPT_TABLES:
                continue
            kept_rows: list[dict] = []
            for row in rows:
                matched, unverified_ctx = _row_matches_withheld(
                    table,
                    row,
                    buckets,
                    all_ids,
                    sittings_unreadable,
                    unsealed_sittings,
                    void_sittings,
                    confirmed_regular_reading_ids,
                    confirmed_regular_listening_ids,
                    confirmed_regular_item_ids,
                )
                if matched:
                    if unverified_ctx:
                        unverified_kp_withheld += 1
                    row_id = _norm_id(row.get("id"))
                    if row_id and row_id not in all_ids:
                        all_ids.add(row_id)
                        changed = True
                    prod_bucket = _PRODUCED_BUCKET_BY_TABLE.get(table)
                    if prod_bucket and _add_to_bucket(buckets, all_ids, prod_bucket, row_id):
                        changed = True
                    if table == "writing_essays":
                        if _add_to_bucket(buckets, all_ids, "assignment_id", row.get("assignment_id")):
                            changed = True
                    elif table == "writing_assignments":
                        if _add_to_bucket(buckets, all_ids, "essay_id", row.get("essay_id")):
                            changed = True
                    if table == "responses":
                        withheld_recording_paths.update(_all_recording_paths(row))
                else:
                    kept_rows.append(row)
            data[data_key] = kept_rows

    hypotheses_fail_closed = False
    if buckets["sitting_id"] or sittings_unreadable:
        hypothesis_keys = [k for k in data if _table_name(k) == "mock_error_hypotheses"]
        has_unreadable_evidence = any(
            not _is_valid_evidence_ids(row.get("evidence_ids"))
            for key in hypothesis_keys
            for row in data[key]
        )
        if has_unreadable_evidence:
            for key in hypothesis_keys:
                data[key] = []
            hypotheses_fail_closed = True

    left_out: list[dict] = [
        {"part": "mock_exam", "sitting_id": sid, "reason": "results_not_published"}
        for sid in sorted(withheld_sittings)
    ]
    left_out.extend(
        {
            "part": "mock_exam",
            "sitting_id": sid,
            "reason": "mock_exam_void",
            "note": _VOID_SITTING_NOTE,
        }
        for sid in sorted(void_sittings)
    )
    if unverified_kp_withheld:
        left_out.append({
            "part": "kp_evidence",
            "reason": "unverified_context_sitting_id",
            "count": unverified_kp_withheld,
        })
    if hypotheses_fail_closed:
        left_out.append({
            "part": "mock_error_hypotheses",
            "reason": "unreadable_evidence_ids_with_sealed_mock",
        })
    return left_out, buckets["session_id"], withheld_recording_paths


def withhold_sealed_mock(data: dict[str, list[dict]], skipped: list[dict]) -> list[dict]:
    """D-221 / MOCK-SEALED-EXPORT-1: remove rows linked to unsealed/missing-sitting
    mock exams in-place and return manifest ``left_out`` entries.
    """
    left_out, _, _ = _partition_sealed_mock(data, skipped)
    return left_out


_EXPORT_ESSAY_BASE_FIELDS = frozenset({
    "id",
    "student_id",
    "task_type",
    "prompt_text",
    "prompt_image_url",
    "essay_text",
    "word_count",
    "status",
    "created_at",
    "updated_at",
    "sitting_id",
    "review_mode",
    "is_self_practice",
})
_EXPORT_ESSAY_DELIVERED_FIELDS = _EXPORT_ESSAY_BASE_FIELDS | frozenset({
    "delivered_at",
    "instructor_note",
    "grading_tier",
    "hide_subbands",
})
_EXPORT_FEEDBACK_FIELDS = frozenset({
    "feedback_json",
    "overall_band_score",
    "band_main_criterion",
    "band_coherence_cohesion",
    "band_lexical_resource",
    "band_grammatical_range",
    "created_at",
    "essay_id",
})
_EXPORT_WRITING_EXCLUDED_TABLES = frozenset({
    "writing_jobs",
    "writing_grade_ratings",
    "instructor_reviews",
})
_EXPORT_STUDENT_DROPPED_FIELDS = frozenset({
    "persona_notes",
    "is_flagged",
    "flag_count",
    "flag_reasons",
    "flagged_at",
    "is_under_review",
    "last_flagged_at",
    "current_band_estimate",
    "archived_by",
    "archive_reason",
    "created_by",
})
_EXPORT_MOCK_REVIEW_FIELDS = frozenset({
    "id",
    "sitting_id",
    "final_bands",
    "examiner_comment_vi",
    "per_skill_notes",
    "retest_flags",
    "released_at",
    "created_at",
})


def _norm_version(value: Any) -> Optional[str]:
    if value is None or isinstance(value, bool):
        return None
    text_val = str(value).strip()
    return text_val or None


def _strip_writing_timing(value: Any) -> Any:
    if isinstance(value, dict):
        if "writing_timing" not in value:
            return value
        cleaned = dict(value)
        cleaned.pop("writing_timing", None)
        return cleaned
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except Exception:
            return value
        if isinstance(parsed, dict) and "writing_timing" in parsed:
            parsed.pop("writing_timing", None)
            return json.dumps(parsed, ensure_ascii=False)
    return value


_EXPORT_USER_FIELDS = frozenset({
    "id",
    "email",
    "role",
    "display_name",
    "avatar_url",
    "is_active",
    "target_band",
    "exam_date",
    "self_level",
    "preferred_topics",
    "weekly_goal",
    "timezone",
    "notification_email",
    "onboarding_completed",
    "joined_at",
    "created_at",
    "first_activated_at",
})

_EXPORT_MOCK_SITTING_FIELDS = frozenset({
    "id",
    "mock_exam_id",
    "user_id",
    "status",
    "lrw_started_at",
    "listening_started_at",
    "listening_submitted_at",
    "reading_started_at",
    "reading_submitted_at",
    "writing_started_at",
    "writing_submitted_at",
    "speaking_completed_at",
    "listening_attempt_id",
    "reading_attempt_id",
    "essay_task1_id",
    "essay_task2_id",
    "speaking_session_ids",
    "assigned_skills",
    "retake_open_from",
    "retake_open_until",
    "writing_not_applicable_at",
    "writing_submission",
    "created_at",
    "updated_at",
})

_EXPORT_WRITING_SUBMISSION_TASKS = ("task1", "task2")
_EXPORT_WRITING_SUBMISSION_FIELDS = frozenset({"text", "word_count", "submitted_at"})

_EXPORT_WRITING_SELF_PRACTICE_FIELDS = frozenset({
    "id",
    "student_id",
    "user_id",
    "prompt_id",
    "status",
    "draft_text",
    "word_count",
    "elapsed_seconds",
    "started_at",
    "submitted_at",
    "essay_id",
    "created_at",
    "updated_at",
})

# Spec 0100 FR-011 / Spec 0082 FR-097: explicit learner-export column
# allowlists for course and quiz tables (internal metadata like model,
# provider, released_by, request_key, key_sha, client_id, epoch counters,
# and raw provider_payloads never enter the ZIP).
_EXPORT_CLASS_ASSIGNMENT_ITEM_FIELDS = frozenset({
    "id",
    "assignment_id",
    "student_id",
    "state",
    "artifact_kind",
    "artifact_id",
    "opened_at",
    "submitted_at",
    "score",
    "mastery",
    "passed_at",
    "timed_limit_minutes",
    "timed_expires_at",
    "created_at",
    "updated_at",
    "withheld_until_released",
})
_EXPORT_COURSE_SECTION_FIELDS = frozenset({
    "id",
    "bank_id",
    "user_id",
    "class_assignment_item_id",
    "section",
    "attempt_no",
    "answers",
    "answer_key",
    "content_snapshot",
    "total",
    "correct",
    "score",
    "pct",
    "passed",
    "result",
    "duration_sec",
    "submitted_at",
    "created_at",
    "updated_at",
    "withheld_until_released",
})
_EXPORT_COURSE_WRITING_FIELDS = frozenset({
    "id",
    "bank_id",
    "user_id",
    "class_assignment_item_id",
    "attempt_no",
    "items",
    "total",
    "clean",
    "duration_sec",
    "graded_at",
    "created_at",
    "withheld_until_released",
})
_EXPORT_COURSE_WRITING_DRAFT_FIELDS = frozenset({
    "id",
    "class_assignment_item_id",
    "user_id",
    "bank_id",
    "attempt_no",
    "answers",
    "updated_at",
    "created_at",
})
_EXPORT_COURSE_PRONUNCIATION_FIELDS = frozenset({
    "id",
    "set_id",
    "bank_id",
    "user_id",
    "class_assignment_item_id",
    "attempt_no",
    "status",
    "locale",
    "voice",
    "batch_count",
    "pronunciation_score",
    "accuracy_score",
    "fluency_score",
    "completeness_score",
    "results",
    "duration_sec",
    "error_message",
    "graded_at",
    "created_at",
    "updated_at",
    "withheld_until_released",
})
_EXPORT_COURSE_LESSON_PROGRESS_FIELDS = frozenset({
    "user_id",
    "lesson_id",
    "video_position_seconds",
    "max_position_seconds",
    "completed_at",
    "opened_at",
    "updated_at",
})
_EXPORT_COURSE_RESULT_RELEASE_FIELDS = frozenset({
    "id",
    "assignment_id",
    "item_id",
    "student_id",
    "level",
    "level_rank",
    "source",
    "note",
    "created_at",
})
_EXPORT_QUIZ_SESSION_FIELDS = frozenset({
    "id",
    "user_id",
    "bank_id",
    "code",
    "class_assignment_item_id",
    "course_lesson_id",
    "kind",
    "started_at",
    "ended_at",
    "duration_sec",
    "total_questions",
    "total_correct",
    "total_wrong",
    "accuracy",
    "words_mastered",
    "words_carried_over",
    "ended_by",
    "created_at",
    "withheld_until_released",
})
_EXPORT_QUIZ_ATTEMPT_FIELDS = frozenset({
    "id",
    "user_id",
    "session_id",
    "bank_id",
    "item_key",
    "question_id",
    "qid",
    "skill",
    "type",
    "subtype",
    "is_correct",
    "answer_given",
    "response_time_ms",
    "attempt_no",
    "created_at",
    "withheld_until_released",
})
_EXPORT_QUIZ_WORD_STATS_FIELDS = frozenset({
    "id",
    "user_id",
    "bank_id",
    "last_session_id",
    "item_key",
    "correct_count",
    "wrong_count",
    "first_try_correct",
    "attempts_to_master",
    "status",
    "is_difficult",
    "skills_passed",
    "provisional_skill",
    "production_done",
    "credit_count",
    "created_at",
    "updated_at",
    "withheld_until_released",
})
_EXPORT_COURSE_ALLOWLISTS: dict[str, frozenset[str]] = {
    "class_assignment_items": _EXPORT_CLASS_ASSIGNMENT_ITEM_FIELDS,
    "course_section_submissions": _EXPORT_COURSE_SECTION_FIELDS,
    "course_writing_submissions": _EXPORT_COURSE_WRITING_FIELDS,
    "course_writing_drafts": _EXPORT_COURSE_WRITING_DRAFT_FIELDS,
    "course_pronunciation_submissions": _EXPORT_COURSE_PRONUNCIATION_FIELDS,
    "course_lesson_progress": _EXPORT_COURSE_LESSON_PROGRESS_FIELDS,
    "course_result_releases": _EXPORT_COURSE_RESULT_RELEASE_FIELDS,
    "quiz_sessions": _EXPORT_QUIZ_SESSION_FIELDS,
    "quiz_attempts": _EXPORT_QUIZ_ATTEMPT_FIELDS,
    "quiz_word_stats": _EXPORT_QUIZ_WORD_STATS_FIELDS,
}

_COURSE_WRITING_ITEM_INTERNAL_KEYS = frozenset({"key_sha"})
_COURSE_WRITING_REVISION_INTERNAL_KEYS = frozenset({"model", "key_sha"})
_COURSE_WRITING_ITEM_CORR_KEYS = frozenset({"ok", "status", "score"})
_COURSE_WRITING_REVISION_CORR_KEYS = _COURSE_WRITING_ITEM_CORR_KEYS | frozenset({"graded_at"})
_COURSE_WRITING_ITEM_ANSWER_KEYS = frozenset({"corrected", "issues", "explain", "feedback", "error"})
_COURSE_PRONUNCIATION_SENTENCE_PROMPT_KEYS = ("id", "order", "text")
_COURSE_PRONUNCIATION_RESULT_INTERNAL_KEYS = frozenset({"provider_payloads"})


def _filter_course_writing_items(value: Any) -> tuple[Any, bool]:
    if not isinstance(value, list):
        return value, False
    changed = False
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, dict):
            cleaned = {k: v for k, v in entry.items() if k not in _COURSE_WRITING_ITEM_INTERNAL_KEYS}
            if len(cleaned) < len(entry):
                changed = True
            rev = cleaned.get("revision")
            if isinstance(rev, dict):
                cleaned_rev = {k: v for k, v in rev.items() if k not in _COURSE_WRITING_REVISION_INTERNAL_KEYS}
                if len(cleaned_rev) < len(rev):
                    changed = True
                cleaned["revision"] = cleaned_rev
            out.append(cleaned)
        else:
            out.append(entry)
    return out, changed


def _filter_pronunciation_results(value: Any) -> tuple[Any, bool]:
    if not isinstance(value, dict):
        return value, False
    cleaned = {k: v for k, v in value.items() if k not in _COURSE_PRONUNCIATION_RESULT_INTERNAL_KEYS}
    return cleaned, len(cleaned) < len(value)


def _redact_course_writing_items(value: Any, *, hide_correctness: bool, hide_answers: bool) -> Any:
    if not isinstance(value, list):
        return None
    drop: set[str] = set(_COURSE_WRITING_ITEM_INTERNAL_KEYS)
    rev_drop: set[str] = set(_COURSE_WRITING_REVISION_INTERNAL_KEYS)
    if hide_correctness:
        drop |= _COURSE_WRITING_ITEM_CORR_KEYS
        rev_drop |= _COURSE_WRITING_REVISION_CORR_KEYS
    if hide_answers:
        drop |= _COURSE_WRITING_ITEM_ANSWER_KEYS
        rev_drop |= _COURSE_WRITING_ITEM_ANSWER_KEYS
    out: list[Any] = []
    for entry in value:
        if isinstance(entry, dict):
            cleaned = {k: v for k, v in entry.items() if k not in drop}
            if "revision" in cleaned:
                rev = cleaned["revision"]
                if isinstance(rev, dict):
                    cleaned["revision"] = {k: v for k, v in rev.items() if k not in rev_drop}
                elif rev is not None:
                    cleaned["revision"] = None
            out.append(cleaned)
        else:
            out.append(None)
    return out


def _redact_pronunciation_results(value: Any) -> Any:
    if not isinstance(value, dict):
        return None
    out: dict[str, Any] = {}
    if "exercise_title" in value:
        out["exercise_title"] = value.get("exercise_title")
    raw_sentences = value.get("sentences")
    if isinstance(raw_sentences, list):
        out["sentences"] = [
            {k: s[k] for k in _COURSE_PRONUNCIATION_SENTENCE_PROMPT_KEYS if k in s}
            for s in raw_sentences
            if isinstance(s, dict)
        ]
    return out


def _filter_writing_submission(value: Any) -> tuple[Optional[dict], bool]:
    if value is None:
        return None, False
    if not isinstance(value, dict):
        return None, True
    out: dict[str, Any] = {}
    changed = any(k not in _EXPORT_WRITING_SUBMISSION_TASKS for k in value.keys())
    for task in _EXPORT_WRITING_SUBMISSION_TASKS:
        if task not in value:
            continue
        part = value.get(task)
        if part is None:
            out[task] = None
        elif isinstance(part, dict):
            filtered = {k: v for k, v in part.items() if k in _EXPORT_WRITING_SUBMISSION_FIELDS}
            if len(filtered) < len(part):
                changed = True
            out[task] = filtered
        else:
            changed = True
    return out, changed


def filter_allowed_columns_for_export(data: dict[str, list[dict]]) -> list[dict]:
    """gói tải dữ liệu: danh sách cột theo spec 0100 (pure, in-place)."""
    left_out: list[dict] = []
    removed_profile = False
    removed_mock = False
    removed_writing = False
    removed_course = False

    for key in list(data.keys()):
        table = _table_name(key)
        if table == "users":
            out_rows: list[dict] = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k in _EXPORT_USER_FIELDS}
                if len(projected) < len(row):
                    removed_profile = True
                out_rows.append(projected)
            data[key] = out_rows
        elif table == "mock_exam_sittings":
            out_rows = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k in _EXPORT_MOCK_SITTING_FIELDS}
                if len(projected) < len(row):
                    removed_mock = True
                if "writing_submission" in projected:
                    filtered_sub, sub_changed = _filter_writing_submission(projected["writing_submission"])
                    if sub_changed:
                        removed_mock = True
                    projected["writing_submission"] = filtered_sub
                out_rows.append(projected)
            data[key] = out_rows
        elif table == "writing_self_practice_sessions":
            out_rows = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k in _EXPORT_WRITING_SELF_PRACTICE_FIELDS}
                if len(projected) < len(row):
                    removed_writing = True
                out_rows.append(projected)
            data[key] = out_rows
        elif table in _EXPORT_COURSE_ALLOWLISTS:
            allowed = _EXPORT_COURSE_ALLOWLISTS[table]
            out_rows = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k in allowed}
                if len(projected) < len(row):
                    removed_course = True
                if table == "course_writing_submissions" and "items" in projected:
                    filtered_items, items_changed = _filter_course_writing_items(projected["items"])
                    if items_changed:
                        removed_course = True
                    projected["items"] = filtered_items
                elif table == "course_pronunciation_submissions" and "results" in projected:
                    filtered_res, res_changed = _filter_pronunciation_results(projected["results"])
                    if res_changed:
                        removed_course = True
                    projected["results"] = filtered_res
                out_rows.append(projected)
            data[key] = out_rows

    if removed_profile:
        left_out.append({"part": "profile", "reason": "internal_notes"})
    if removed_mock:
        left_out.append({"part": "mock_exam", "reason": "internal_notes"})
    if removed_writing:
        left_out.append({"part": "writing", "reason": "internal_notes"})
    if removed_course:
        left_out.append({"part": "course", "reason": "internal_notes"})
    return left_out


def filter_writing_for_export(data: dict[str, list[dict]]) -> list[dict]:
    """gói tải dữ liệu: phần Writing theo trang kết quả (pure, in-place)."""
    from services.writing_band_consistency import sanitize_feedback_for_student

    left_out: list[dict] = []
    removed_internal = False

    for key in list(data.keys()):
        if _table_name(key) in _EXPORT_WRITING_EXCLUDED_TABLES:
            if data.pop(key, None):
                removed_internal = True

    essay_state: dict[str, tuple[bool, Optional[str], bool]] = {}
    for key in list(data.keys()):
        if _table_name(key) != "writing_essays":
            continue
        sanitized_essays: list[dict] = []
        for row in data[key]:
            eid = _norm_id(row.get("id"))
            is_delivered = row.get("status") == "delivered" and row.get("deleted_at") is None
            allowed = _EXPORT_ESSAY_DELIVERED_FIELDS if is_delivered else _EXPORT_ESSAY_BASE_FIELDS
            projected = {k: v for k, v in row.items() if k in allowed}
            if len(projected) < len(row):
                removed_internal = True
            sanitized_essays.append(projected)
            if eid is not None:
                essay_state[eid] = (
                    is_delivered,
                    _norm_version(row.get("current_version")),
                    bool(row.get("hide_subbands")),
                )
            if not is_delivered and eid is not None:
                left_out.append({
                    "part": "writing",
                    "essay_id": eid,
                    "reason": "results_not_published",
                })
        data[key] = sanitized_essays

    fb_keys = [k for k in data if _table_name(k) == "writing_feedback"]
    if fb_keys:
        matched_fb: dict[str, list[dict]] = {}
        for key in fb_keys:
            for fb in data[key]:
                eid = _norm_id(fb.get("essay_id"))
                state = essay_state.get(eid) if eid is not None else None
                if state is None or not state[0]:
                    continue
                cur_ver = state[1]
                fb_ver = _norm_version(fb.get("version"))
                if cur_ver is None or fb_ver != cur_ver:
                    continue
                matched_fb.setdefault(eid, []).append(fb)

        kept_by_essay: dict[str, dict] = {}
        for eid, (is_delivered, _cur_ver, hide_subbands) in essay_state.items():
            if not is_delivered:
                continue
            candidates = matched_fb.get(eid) or []
            if not candidates:
                left_out.append({
                    "part": "writing",
                    "essay_id": eid,
                    "reason": "results_not_published",
                })
                continue
            candidates.sort(key=lambda r: str(r.get("created_at") or ""), reverse=True)
            cleaned = sanitize_feedback_for_student(candidates[0], hide_scores=hide_subbands)
            if cleaned is None:
                continue
            projected = {k: v for k, v in cleaned.items() if k in _EXPORT_FEEDBACK_FIELDS}
            if len(projected) < len(candidates[0]):
                removed_internal = True
            kept_by_essay[eid] = projected

        for key in fb_keys:
            out_fb: list[dict] = []
            seen_eids: set[str] = set()
            for fb in data[key]:
                eid = _norm_id(fb.get("essay_id"))
                if eid is not None and eid in kept_by_essay and eid not in seen_eids:
                    out_fb.append(kept_by_essay[eid])
                    seen_eids.add(eid)
            data[key] = out_fb

    for key in list(data.keys()):
        table = _table_name(key)
        if table == "students":
            new_rows: list[dict] = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k not in _EXPORT_STUDENT_DROPPED_FIELDS}
                if len(projected) < len(row):
                    removed_internal = True
                new_rows.append(projected)
            data[key] = new_rows
        elif table == "essay_regrade_requests":
            new_rows = []
            for row in data[key]:
                if "admin_id" in row:
                    projected = {k: v for k, v in row.items() if k != "admin_id"}
                    removed_internal = True
                    new_rows.append(projected)
                else:
                    new_rows.append(row)
            data[key] = new_rows
        elif table == "mock_exam_reviews":
            new_rows = []
            for row in data[key]:
                projected = {k: v for k, v in row.items() if k in _EXPORT_MOCK_REVIEW_FIELDS}
                if "per_skill_notes" in projected:
                    stripped_notes = _strip_writing_timing(projected["per_skill_notes"])
                    if stripped_notes != projected["per_skill_notes"]:
                        removed_internal = True
                    projected["per_skill_notes"] = stripped_notes
                if len(projected) < len(row):
                    removed_internal = True
                new_rows.append(projected)
            data[key] = new_rows

    if removed_internal:
        left_out.append({"part": "writing", "reason": "internal_notes"})
    return left_out


async def collect_rows(
    engine: Any, user_id: str, *, now: Optional[datetime] = None,
) -> tuple[dict[str, list[dict]], list[dict]]:
    """Rows for exported entries, their child tables and the alert summary,
    read in one REPEATABLE READ snapshot.
    Returns ``(data, skipped)``; a table not present here is listed in
    ``skipped`` with the reason (FR-011 manifest)."""
    data: dict[str, list[dict]] = {}
    skipped: list[dict] = []
    entries = export_entries()
    async with engine.connect() as conn:
        await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        # class_assignments is never exported; the redaction below reads its release mode.
        present = await _existing_tables(
            conn, {e.table for e in entries} | set(inventory.CHILD_TABLES)
            | {"course_open_alerts", "class_assignments", "student_cohort_memberships", "students"}
        )
        students = await _student_ids(conn, user_id)
        has_sp_committed = False
        if "writing_essays" in present:
            has_sp_committed = (await conn.execute(text(
                "SELECT 1 FROM information_schema.columns "
                "WHERE table_schema = 'public' AND table_name = 'writing_essays' "
                "  AND column_name = 'self_practice_committed' LIMIT 1"
            ))).first() is not None
        parent_ids: dict[str, list[str]] = {}
        for e in entries:
            if e.table not in present:
                skipped.append({"table": e.table, "reason": "table_not_present"})
                continue
            ids = students if _subject_column(e.column) == "student" else [user_id]
            if e.table == "users" and e.column == "id":
                sql = "SELECT * FROM public.users WHERE id = CAST(:uid AS uuid)"
                rows = (await conn.execute(text(sql), {"uid": user_id})).mappings().all()
            else:
                if not ids:
                    continue
                if e.table == "writing_essays" and has_sp_committed:
                    sql = (
                        f'SELECT * FROM public."writing_essays" '
                        f'WHERE "{e.column}"::text = ANY(:ids) '
                        f'  AND self_practice_committed IS TRUE'
                    )
                else:
                    sql = f'SELECT * FROM public."{e.table}" WHERE "{e.column}"::text = ANY(:ids)'
                rows = (await conn.execute(text(sql), {"ids": ids})).mappings().all()
            data[f"{e.table}.{e.column}"] = [dict(r) for r in rows]
            parent_ids.setdefault(e.table, []).extend(str(r["id"]) for r in rows if "id" in r)
        for child, parent in inventory.CHILD_TABLES.items():
            ids = parent_ids.get(parent)
            if child not in present or not ids:
                continue
            fk = (await conn.execute(text(
                "SELECT a.attname FROM pg_constraint c "
                "JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] "
                "WHERE c.contype = 'f' AND c.conrelid = CAST(:child AS regclass) "
                "  AND c.confrelid = CAST(:parent AS regclass) LIMIT 1"
            ), {"child": f"public.{child}", "parent": f"public.{parent}"})).scalar()
            if not fk:
                skipped.append({"table": child, "reason": "no_foreign_key_to_parent"})
                continue
            rows = (await conn.execute(text(
                f'SELECT * FROM public."{child}" WHERE "{fk}"::text = ANY(:ids)'), {"ids": ids})).mappings().all()
            data[f"{child}.{fk}"] = [dict(r) for r in rows]
        if "course_open_alerts" in present:
            alerts = (await conn.execute(text("""
                SELECT p.slug AS course_slug,
                       CASE WHEN a.unsubscribed_at IS NOT NULL THEN 'unsubscribed'
                            ELSE coalesce(a.notify_result, 'subscribed') END AS status
                  FROM public.course_open_alerts a
                  JOIN public.course_products p ON p.id = a.product_id
                 WHERE a.user_id = CAST(:uid AS uuid)
                    OR (a.user_id IS NULL AND lower(a.email) = (
                        SELECT lower(u.email) FROM auth.users u
                         WHERE u.id = CAST(:uid AS uuid)
                           AND u.email_confirmed_at IS NOT NULL AND u.deleted_at IS NULL
                    ))
                 ORDER BY p.slug, a.id
            """), {"uid": user_id})).mappings().all()
            data["course_open_alerts"] = [dict(r) for r in alerts]
        else:
            skipped.append({"table": "course_open_alerts", "reason": "table_not_present"})
        await _redact_unreleased_course_tests(conn, data, present, now=now)
    return data, skipped


async def _all_active_cohort_members_submitted(
    conn: Any, assignment_id: str, cohort_id: str,
) -> bool:
    """0046 FR-011: True when every active learner still in the class with an
    assignment item has submitted (and at least one active learner submitted)."""
    rows = (await conn.execute(text("""
        SELECT count(*) FILTER (WHERE i.submitted_at IS NOT NULL) AS submitted_count,
               count(*) FILTER (WHERE i.submitted_at IS NULL)     AS unsubmitted_count
          FROM public.class_assignment_items i
          JOIN public.student_cohort_memberships m
            ON m.student_id = i.student_id
           AND m.cohort_id = CAST(:cid AS uuid)
           AND m.is_active IS TRUE
          JOIN public.students s
            ON s.id = i.student_id
           AND s.archived_at IS NULL
         WHERE i.assignment_id = CAST(:aid AS uuid)
    """), {"aid": assignment_id, "cid": cohort_id})).mappings().all()
    if not rows:
        return False
    row = rows[0]
    return int(row["submitted_count"] or 0) > 0 and int(row["unsubmitted_count"] or 0) == 0


async def _redact_unreleased_course_tests(
    conn: Any, data: dict[str, list[dict]], present: set[str],
    *, now: Optional[datetime] = None,
) -> None:
    """FR-097: withhold scores/correctness/answers/KP evidence of teacher_release tests
    per release level (unreleased, score, score_correctness, full) and 0046 FR-011."""
    from services.course_result_release import _answers_open_for_assignment, _now_utc
    from services.quiz_service.read_play import single_attempt_answers_sealed

    item_rows = data.get("class_assignment_items.student_id") or []
    if not item_rows or "class_assignments" not in present:
        return
    asg_ids = sorted({str(r["assignment_id"]) for r in item_rows if r.get("assignment_id")})
    if not asg_ids:
        return
    has_release_col = (await conn.execute(text(
        "SELECT 1 FROM information_schema.columns "
        "WHERE table_schema = 'public' AND table_name = 'class_assignments' "
        "  AND column_name = 'result_release_mode' LIMIT 1"
    ))).first() is not None
    if not has_release_col:
        return

    extra_asg_cols = {
        str(r["attname"]) for r in (await conn.execute(text(
            "SELECT attname FROM pg_attribute "
            "WHERE attrelid = CAST(:tbl AS regclass) "
            "  AND attname IN ('due_at', 'cohort_id', 'content_config', 'content_id') AND NOT attisdropped"
        ), {"tbl": "public.class_assignments"})).mappings().all()
    }
    select_cols = ["id", "result_release_mode"]
    if "due_at" in extra_asg_cols:
        select_cols.append("due_at")
    if "cohort_id" in extra_asg_cols:
        select_cols.append("cohort_id")
    if "content_config" in extra_asg_cols:
        select_cols.append("content_config")
    if "content_id" in extra_asg_cols:
        select_cols.append("content_id")
    # Keep the SQL text matching existing unit-test fakes that inspect
    # "result_release_mode = 'teacher_release'" while also reading immediate and legacy NULL rows.
    asg_rows = (await conn.execute(text(
        f"SELECT {', '.join(select_cols)} FROM public.class_assignments "
        "WHERE id::text = ANY(:ids) "
        "  AND (result_release_mode = 'teacher_release'"
        "       OR result_release_mode = 'immediate'"
        "       OR result_release_mode IS NULL)"
    ), {"ids": asg_ids})).mappings().all()
    if not asg_rows:
        return
    teacher_asgs: dict[str, dict] = {}
    other_asgs: dict[str, dict] = {}
    for r in asg_rows:
        row_d = dict(r)
        cfg = row_d.get("content_config")
        if isinstance(cfg, str):
            try:
                row_d["content_config"] = json.loads(cfg)
            except Exception:
                row_d["content_config"] = None
        aid = str(row_d["id"])
        mode = row_d.get("result_release_mode")
        if mode == "teacher_release":
            teacher_asgs[aid] = row_d
        else:
            # NULL defaults to 'immediate' (never 'teacher_release').
            other_asgs[aid] = row_d

    item_asg: dict[str, str] = {}
    item_submitted: dict[str, bool] = {}
    gated_item_ids: set[str] = set()
    immediate_unsubmitted_items: set[str] = set()
    for r in item_rows:
        aid = str(r.get("assignment_id") or "")
        iid = str(r.get("id") or "")
        if not iid:
            continue
        is_submitted = bool(r.get("submitted_at"))
        item_submitted[iid] = is_submitted
        if aid in teacher_asgs:
            gated_item_ids.add(iid)
            item_asg[iid] = aid
        elif aid in other_asgs and single_attempt_answers_sealed(r, other_asgs[aid]):
            immediate_unsubmitted_items.add(iid)

    if not gated_item_ids and not immediate_unsubmitted_items:
        return

    rank_by_item: dict[str, int] = {}
    if gated_item_ids and "course_result_releases" in present:
        rel_rows = (await conn.execute(text(
            "SELECT item_id, max(level_rank) AS max_rank "
            "FROM public.course_result_releases "
            "WHERE item_id::text = ANY(:ids) GROUP BY item_id"
        ), {"ids": sorted(gated_item_ids)})).mappings().all()
        for r in rel_rows:
            rank_by_item[str(r["item_id"])] = int(r["max_rank"] or 0)

    current = _now_utc(now)
    can_check_all_submitted = (
        {"student_cohort_memberships", "students", "class_assignment_items"} <= present
        and bool((await conn.execute(text(
            "SELECT 1 FROM pg_attribute "
            "WHERE attrelid = CAST(:tbl AS regclass) "
            "  AND attname = 'archived_at' AND NOT attisdropped LIMIT 1"
        ), {"tbl": "public.students"})).first())
    )
    answers_open_by_asg: dict[str, bool] = {}
    for aid, asg in teacher_asgs.items():
        if "due_at" not in extra_asg_cols:
            answers_open_by_asg[aid] = True
            continue
        is_open, _ = _answers_open_for_assignment(asg, now=current)
        if not is_open and asg.get("cohort_id") and can_check_all_submitted:
            is_open = await _all_active_cohort_members_submitted(
                conn, aid, str(asg["cohort_id"]),
            )
        answers_open_by_asg[aid] = is_open

    # Unsubmitted teacher_release items are always sealed (effective rank 0,
    # answers_open False) even if a release row were unexpectedly present.
    effective_rank: dict[str, int] = {
        iid: (0 if not item_submitted.get(iid) else rank_by_item.get(iid, 0))
        for iid in gated_item_ids
    }
    score_sealed_items = {iid for iid in gated_item_ids if effective_rank[iid] < 1}
    corr_sealed_items = (
        {iid for iid in gated_item_ids if effective_rank[iid] < 2}
        | immediate_unsubmitted_items
    )
    answers_sealed_items = {
        iid for iid in gated_item_ids
        if (
            not item_submitted.get(iid)
            or effective_rank[iid] < 3
            or not answers_open_by_asg.get(item_asg[iid], False)
        )
    }
    if not score_sealed_items and not corr_sealed_items and not answers_sealed_items:
        return

    # A row tied to no give cannot prove it is not the sealed test, so it follows
    # the most sealed teacher_release give of its bank (the progress page's rule).
    def _sealing(iid: str) -> int:
        return sum(iid in sealed for sealed in (score_sealed_items, corr_sealed_items, answers_sealed_items))

    strictest_item_by_bank: dict[str, str] = {}
    for iid in sorted(gated_item_ids):
        bid = str(teacher_asgs[item_asg[iid]].get("content_id") or "")
        if bid and _sealing(iid) > _sealing(strictest_item_by_bank.get(bid, "")):
            strictest_item_by_bank[bid] = iid

    def _item_of(row: dict) -> str:
        return (str(row.get("class_assignment_item_id") or "")
                or strictest_item_by_bank.get(str(row.get("bank_id") or ""), ""))

    # Redact class_assignment_items rows (M2/M3: hide mastery for level < 2 too).
    for row in item_rows:
        iid = str(row.get("id") or "")
        if iid in score_sealed_items:
            row["score"] = None
            row["mastery"] = None
            row["passed_at"] = None
            row["withheld_until_released"] = True
        elif iid in corr_sealed_items:
            row["mastery"] = None
            row["withheld_until_released"] = True

    # Collect session ids and per-word (bank_id, item_key) keys belonging to gated items.
    session_rows = data.get("quiz_sessions.user_id") or []
    score_sealed_sessions: set[str] = set()
    corr_sealed_sessions: set[str] = set()
    session_bank_by_id: dict[str, str] = {}
    course_sealed_bank_ids: set[str] = set()
    for row in session_rows:
        iid = _item_of(row)
        sid = str(row.get("id") or "")
        if iid in corr_sealed_items:
            corr_sealed_sessions.add(sid)
            bid = str(row.get("bank_id") or "")
            if bid:
                session_bank_by_id[sid] = bid
            row["total_correct"] = None
            row["total_wrong"] = None
            row["accuracy"] = None
            row["words_mastered"] = None
            row["words_carried_over"] = None
            row["withheld_until_released"] = True
        if iid in score_sealed_items:
            score_sealed_sessions.add(sid)

    corr_sealed_word_keys: set[tuple[str, str]] = set()
    attempt_covered_banks: set[str] = set()
    sessions_with_attempt_keys: set[str] = set()
    corr_sealed_bank_fallback: set[str] = set()
    for row in data.get("quiz_attempts.user_id") or []:
        sid = str(row.get("session_id") or "")
        if sid in corr_sealed_sessions:
            row["is_correct"] = None
            row["withheld_until_released"] = True
            bid = str(row.get("bank_id") or session_bank_by_id.get(sid) or "")
            ikey = str(row.get("item_key") or "")
            if bid and ikey:
                corr_sealed_word_keys.add((bid, ikey))
                attempt_covered_banks.add(bid)
                sessions_with_attempt_keys.add(sid)
            elif bid:
                corr_sealed_bank_fallback.add(bid)
    for sid in corr_sealed_sessions:
        if sid not in sessions_with_attempt_keys:
            bid = session_bank_by_id.get(sid)
            if bid:
                corr_sealed_bank_fallback.add(bid)

    # course_section_submissions (mig 226):
    # - rank < 2 (unreleased, score): hide per-section scores/counts/results AND answers/snapshot;
    #   keep learner's own `answers`.
    # - rank == 2 or full before answers_open: show per-section scores/counts/results,
    #   still hide `answer_key` and `content_snapshot` (which embeds answers/translation/solution).
    for row in data.get("course_section_submissions.user_id") or []:
        iid = _item_of(row)
        if iid in corr_sealed_items:
            bid = str(row.get("bank_id") or "")
            if bid:
                course_sealed_bank_ids.add(bid)
            for col in ("score", "pct", "passed", "result", "correct", "total", "answer_key", "content_snapshot"):
                if col in row:
                    row[col] = None
            row["withheld_until_released"] = True
        elif iid in answers_sealed_items:
            for col in ("answer_key", "content_snapshot"):
                if col in row:
                    row[col] = None
            row["withheld_until_released"] = True

    # course_writing_submissions (mig 190):
    # - rank < 2: hide `clean`, `graded_at`, correctness (`ok`/`status`/`score`) and
    #   correction/explanation (`corrected`/`issues`/`explain`/`feedback`/`error`).
    # - rank == 2 or full before answers_open: show `clean` and `ok`/`status`/`score`,
    #   still hide `corrected`/`issues`/`explain`/`feedback`/`error`.
    for row in data.get("course_writing_submissions.user_id") or []:
        iid = _item_of(row)
        if iid in corr_sealed_items:
            bid = str(row.get("bank_id") or "")
            if bid:
                course_sealed_bank_ids.add(bid)
            if "clean" in row:
                row["clean"] = None
            if "graded_at" in row:
                row["graded_at"] = None
            if "items" in row:
                row["items"] = _redact_course_writing_items(
                    row["items"], hide_correctness=True, hide_answers=True,
                )
            row["withheld_until_released"] = True
        elif iid in answers_sealed_items:
            if "items" in row:
                row["items"] = _redact_course_writing_items(
                    row["items"], hide_correctness=False, hide_answers=True,
                )
            row["withheld_until_released"] = True

    # course_pronunciation_submissions (mig 222):
    # - rank < 2: hide continuous pronunciation scores, `graded_at`, and scored `results`
    #   (keep only authored sentence prompts).
    for row in data.get("course_pronunciation_submissions.user_id") or []:
        iid = _item_of(row)
        if iid in corr_sealed_items:
            bid = str(row.get("bank_id") or "")
            if bid:
                course_sealed_bank_ids.add(bid)
            for col in (
                "pronunciation_score", "accuracy_score", "fluency_score",
                "completeness_score", "graded_at",
            ):
                if col in row:
                    row[col] = None
            if "results" in row:
                row["results"] = _redact_pronunciation_results(row["results"])
            row["withheld_until_released"] = True

    # Only fall back to bank-wide redaction for course banks that have no
    # sealed attempt item_key coverage (keeps unrelated words in the same bank intact).
    for bid in course_sealed_bank_ids:
        if bid not in attempt_covered_banks:
            corr_sealed_bank_fallback.add(bid)

    # N-M3: redact sealed words even if a later session overwrote last_session_id;
    # fall back to bank_id only when per-word item_key evidence is missing.
    for row in data.get("quiz_word_stats.user_id") or []:
        bid = str(row.get("bank_id") or "")
        ikey = str(row.get("item_key") or "")
        last_sid = str(row.get("last_session_id") or "")
        word_sealed = (
            (bid and ikey and (bid, ikey) in corr_sealed_word_keys)
            or (bid and bid in corr_sealed_bank_fallback)
            or last_sid in corr_sealed_sessions
        )
        if word_sealed:
            for col in (
                "correct_count", "wrong_count", "first_try_correct",
                "attempts_to_master", "status", "is_difficult",
                "skills_passed", "provisional_skill", "production_done",
                "credit_count",
            ):
                if col in row:
                    row[col] = None
            row["withheld_until_released"] = True

    # FR-097: withhold KP evidence tied to gated sessions/items.
    kp_rows = data.get("kp_evidence.user_id")
    if kp_rows:
        kept_kp = []
        for row in kp_rows:
            ctx = row.get("context") if isinstance(row.get("context"), dict) else {}
            if (str(ctx.get("session_id") or "") in corr_sealed_sessions
                    or str(ctx.get("class_assignment_item_id") or "") in corr_sealed_items):
                kept_kp.append({
                    "id": row.get("id"),
                    "source": row.get("source"),
                    "created_at": row.get("created_at"),
                    "withheld_until_released": True,
                })
            else:
                kept_kp.append(row)
        data["kp_evidence.user_id"] = kept_kp


def _json_default(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return None
    return str(value)


def build_zip(data: dict[str, list[dict]], pdfs: dict[str, bytes], audio: dict[str, bytes],
              skipped: list[dict], *, now: datetime, max_bytes: int) -> bytes:
    """FR-011: JSON per table, PDF sheets, recordings while under the cap.
    Over ``max_bytes`` the recordings are left out and the manifest says so."""

    def write(include_audio: bool) -> bytes:
        buf = io.BytesIO()
        files: list[str] = []
        left_out = list(skipped)
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for key, rows in sorted(data.items()):
                name = f"data/{key}.json"
                zf.writestr(name, json.dumps(rows, ensure_ascii=False, indent=1, default=_json_default))
                files.append(name)
            for session_id, pdf in sorted(pdfs.items()):
                name = f"speaking/{session_id}.pdf"
                zf.writestr(name, pdf)
                files.append(name)
            if include_audio:
                for path, blob in sorted(audio.items()):
                    name = f"recordings/{path}"
                    zf.writestr(name, blob)
                    files.append(name)
            elif audio:
                left_out.append({"part": "recordings", "count": len(audio), "reason": "package_over_size_limit"})
            zf.writestr("manifest.json", json.dumps({
                "generated_at": now.isoformat(), "inventory_version": inventory.INVENTORY_VERSION,
                "files": files, "left_out": left_out}, ensure_ascii=False, indent=1))
        return buf.getvalue()

    blob = write(True)
    if len(blob) > max_bytes and audio:
        blob = write(False)
    return blob


async def speaking_pdfs(data: dict[str, list[dict]], render: Any = None) -> tuple[dict[str, bytes], list[dict]]:
    """A PDF sheet per completed Speaking session (``services.pdf_generator``)."""
    if render is None:
        from services.pdf_generator import generate_session_pdf as render
    out: dict[str, bytes] = {}
    failed: list[dict] = []
    for row in data.get("sessions.user_id", []):
        if row.get("status") != "completed":
            continue
        sid = str(row["id"])
        try:
            out[sid] = await render(sid)
        except Exception as exc:  # one bad sheet never fails the package
            logger.warning("[account_export] pdf failed session=%s: %r", sid, exc)
            failed.append({"part": f"speaking/{sid}.pdf", "reason": "pdf_failed"})
    return out, failed


async def collect_recordings(
    engine: Any,
    storage: StorageAdapter,
    user_id: str,
    responses: list[dict],
    *,
    excluded_session_ids: Iterable[str] = (),
    excluded_paths: Iterable[str] = (),
    listed_paths: Optional[Iterable[str]] = None,
) -> tuple[dict[str, bytes], list[dict]]:
    """Archive retained objects after verifying their account prefix or Storage owner.

    Responses come from the owned-session query. Outside the account prefix,
    that association alone does not prove who owns the referenced object.
    """
    prefix = f"{user_id}/"
    prefix_lower = prefix.lower()

    def _norm_object_key(path: str) -> str:
        stripped = path.strip()
        if len(stripped) >= len(prefix) and stripped[:len(prefix)].lower() == prefix_lower:
            return prefix_lower + stripped[len(prefix):]
        return stripped

    excluded_sids = {str(s).strip().lower() for s in excluded_session_ids if s}
    excluded_obj_paths = {_norm_object_key(str(p)) for p in excluded_paths if p}

    def _is_withheld_object(path: str) -> bool:
        if _norm_object_key(path) in excluded_obj_paths:
            return True
        path_lower = path.strip().lower()
        if path_lower.startswith(prefix_lower):
            session_part = path_lower[len(prefix_lower):].split("/", 1)[0]
            if session_part in excluded_sids:
                return True
        return False

    raw_listed = (
        await asyncio.to_thread(storage.list_prefix, AUDIO_BUCKET, user_id)
        if listed_paths is None
        else listed_paths
    )
    paths = {
        path for path in raw_listed
        if path.startswith(prefix)
        and recording_path({"audio_storage_path": path})
        and not _is_withheld_object(path)
    }
    references = [(row, recording_path(row)) for row in responses
                  if row.get("audio_storage_path") or row.get("audio_url")]
    legacy_paths = {
        path for _, path in references
        if path and not path.startswith(prefix) and not _is_withheld_object(path)
    }
    if legacy_paths:
        async with engine.connect() as conn:
            owners = await current_recording_owners(conn, legacy_paths)
        paths.update(path for path, owner in owners.items() if owner == user_id)

    skipped = []
    for row, path in references:
        # Persisted URLs can carry stale tokens and are not needed in the ZIP.
        if "audio_url" in row:
            row["audio_url"] = None
        if "audio_storage_path" in row:
            row["audio_storage_path"] = path if path in paths else None
        if path in paths:
            continue
        reason = "recording_missing" if path and path.startswith(prefix) else "ownership_unverified"
        skipped.append({"part": "recording", "response_id": str(row["id"]), "reason": reason})
    audio = {path: await asyncio.to_thread(storage.download, AUDIO_BUCKET, path) for path in sorted(paths)}
    return audio, skipped


async def run_one(engine: Any, *, owner: str, storage: StorageAdapter, lease_seconds: int, max_bytes: int,
                  link_days: int, send: Any = None, render_pdf: Any = None,
                  now: Optional[datetime] = None) -> Optional[str]:
    """Claim and build one package. Returns the job's final state for the
    sweep log (``ready``, ``failed:<code>``, ``lost``) or None when idle."""
    claim = await claim_next(engine, owner, lease_seconds)
    if claim is None:
        return None
    now = now or datetime.now(timezone.utc)
    uploading = False
    try:
        # List Storage before opening the DB snapshot so audio uploaded concurrently
        # for a new sealed mock session after collect_rows cannot slip into the ZIP.
        listed_paths = await asyncio.to_thread(storage.list_prefix, AUDIO_BUCKET, claim.user_id)
        data, skipped = await collect_rows(engine, claim.user_id)
        mock_left_out, withheld_session_ids, withheld_recording_paths = _partition_sealed_mock(data, skipped)
        writing_left_out = filter_writing_for_export(data)
        column_left_out = filter_allowed_columns_for_export(data)
        combined_left_out = skipped + mock_left_out + writing_left_out
        seen_internal_parts = {
            e.get("part") for e in writing_left_out if e.get("reason") == "internal_notes"
        }
        for entry in column_left_out:
            if entry.get("reason") == "internal_notes" and entry.get("part") in seen_internal_parts:
                continue
            combined_left_out.append(entry)
        pdfs, pdf_skipped = await speaking_pdfs(data, render_pdf)
        audio, audio_skipped = await collect_recordings(
            engine,
            storage,
            claim.user_id,
            data.get("responses.session_id", []),
            excluded_session_ids=withheld_session_ids,
            excluded_paths=withheld_recording_paths,
            listed_paths=listed_paths,
        )
        blob = build_zip(
            data,
            pdfs,
            audio,
            combined_left_out + pdf_skipped + audio_skipped,
            now=now,
            max_bytes=max_bytes,
        )
        if len(blob) > max_bytes:
            await fail(engine, claim, "package_too_large")
            return "failed:package_too_large"
        # Renew just before the upload; the upload must end inside the lease
        # (CR/SA R3), so its timeout is half the lease.
        if not await renew(engine, claim, lease_seconds):
            return "lost"
        uploading = True
        await asyncio.wait_for(
            asyncio.to_thread(storage.upload, EXPORT_BUCKET, claim.path, blob, "application/zip"),
            timeout=max(1, lease_seconds // 2))
        expires_at = await complete(engine, claim, len(blob), link_days)
        if expires_at is None:
            # Cancelled or taken over while uploading: remove only our path.
            await asyncio.to_thread(storage.remove, EXPORT_BUCKET, [claim.path])
            return "lost"
    except Exception as exc:
        code = getattr(exc, "error_code", None) or type(exc).__name__
        logger.warning("[account_export] build failed export=%s code=%s: %r", claim.id, code, exc)
        # A timed-out upload may still be running in its thread: keep the
        # lease, which the erasure waits out (FR-014 c), instead of clearing it.
        await fail(engine, claim, f"build_failed:{code}", keep_lease=uploading)
        return f"failed:{code}"
    await _send_ready_letter(engine, claim, expires_at, send)
    return "ready"


async def _send_ready_letter(engine: Any, claim: Claim, expires_at: datetime, send: Any) -> None:
    """FR-012: the letter links to the account page only."""
    if send is None:
        from services.learner_email import send_direct as send
    try:
        async with engine.connect() as conn:
            row = (await conn.execute(text(
                "SELECT email, display_name FROM public.users WHERE id = CAST(:uid AS uuid)"
            ), {"uid": claim.user_id})).first()
        email = (row._mapping["email"] if row else "") or ""
        if not email.strip():
            return
        result = await send("account_export_ready", email.strip(),
                            {"expires_at": expires_at, "display_name": row._mapping["display_name"]},
                            idempotency_key=f"account-export-ready-{claim.id}")
        if not getattr(result, "ok", False):
            logger.warning("[account_export] ready letter not sent export=%s code=%s", claim.id,
                           getattr(result, "error", None))
    except Exception as exc:
        logger.warning("[account_export] ready letter failed export=%s: %r", claim.id, exc)


async def cleanup(engine: Any, storage: StorageAdapter, now: Optional[datetime] = None) -> dict:
    """Plan section 6 periodic cleanup. Lists the bucket FIRST, then reads the
    DB (CR/SA R3): an object uploaded after the listing is not seen, so it
    cannot be removed by mistake; one uploaded before the DB read is kept
    only if the DB then says it is live."""
    now = now or datetime.now(timezone.utc)
    listed = await asyncio.to_thread(storage.list_prefix, EXPORT_BUCKET, "")
    async with engine.begin() as conn:
        expired = (await conn.execute(text(
            "UPDATE public.account_data_exports SET status = 'expired' "
            "WHERE status = 'ready' AND expires_at <= :now RETURNING object_path"), {"now": now})).all()
        live = (await conn.execute(text(
            "SELECT object_path AS path FROM public.account_data_exports "
            " WHERE status = 'ready' AND expires_at > :now AND object_path IS NOT NULL "
            "UNION ALL "
            "SELECT user_id::text || '/' || id::text || '/' || claim_token::text || '.zip' "
            "  FROM public.account_data_exports "
            " WHERE status = 'building' AND lease_until >= :now AND claim_token IS NOT NULL"), {"now": now})).all()
    keep = {r[0] for r in live}
    stray = [p for p in listed if p not in keep]
    if stray:
        await asyncio.to_thread(storage.remove, EXPORT_BUCKET, stray)
    return {"expired": len(expired), "removed": len(stray)}
