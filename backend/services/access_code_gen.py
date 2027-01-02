"""
services/access_code_gen.py — CSPRNG access-code generation (F07).

Access codes are bearer credentials: whoever types one into /auth/activate gets
its entitlement. They were previously minted with `random.choices` (Mersenne
Twister, predictable from observed output) over 36 chars × 8 = ~41 bits. This
module uses `secrets.choice` and a longer format:

    XXXX-XXXX-XXXX   12 symbols from a 31-char alphabet ≈ 59.4 bits

The alphabet drops visually ambiguous characters (0/O, 1/I/L) so codes read
aloud or copied by hand are not mistyped. Activation is an exact match after
`strip().upper()`, so legacy 8-char codes keep working unchanged.

Collision handling (shared by every admin insert site):
  1. dedupe within the batch,
  2. pre-check the batch against existing `access_codes.code`,
  3. on a Postgres unique violation (23505) for `code`, regenerate and retry.
"""

from __future__ import annotations

import logging
import re
import secrets
import time
from typing import Any, Callable
import unicodedata
import uuid

import httpx

logger = logging.getLogger(__name__)

# 2-9 + A-Z minus I, L, O  → 8 + 23 = 31 symbols.
ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
_ALPHABET_SET = frozenset(ALPHABET)
GROUPS = 3
GROUP_LEN = 4

# Zero-width characters + all whitespace removed during paste normalization.
_STRIP_CHARS_RE = re.compile(r"[\u200b-\u200d\u2060\ufeff\s]+")
# Unicode dash variants mapped to ASCII hyphen-minus.
_DASH_CHARS_RE = re.compile(r"[\u2010-\u2015\u2212\ufe58\ufe63]")


def normalize_access_code(value: str) -> str:
    """Normalize pasted access codes (ACCESS-CODE-NORMALIZE-1 / #219).

    Order: NFKC -> strip zero-width (U+200B-200D, U+2060, U+FEFF) and all
    whitespace -> map Unicode dashes (U+2010-2015, U+2212, U+FE58, U+FE63)
    to ASCII '-' -> uppercase.
    """
    if not isinstance(value, str):
        return ""
    text = unicodedata.normalize("NFKC", value)
    text = _STRIP_CHARS_RE.sub("", text)
    text = _DASH_CHARS_RE.sub("-", text)
    return text.upper()


def access_code_candidates(value: str) -> list[str]:
    """Return normalized lookup candidates for `/auth/activate`.

    Always includes the normalized value (unless empty). Adds the grouped
    `XXXX-XXXX-XXXX` form ONLY when the normalized value is exactly 12 chars,
    contains no hyphen, and every char is in `ALPHABET`.
    """
    code = normalize_access_code(value)
    if not code:
        return []
    candidates = [code]
    if (
        len(code) == GROUPS * GROUP_LEN
        and "-" not in code
        and all(ch in _ALPHABET_SET for ch in code)
    ):
        candidates.append(
            "-".join(code[i:i + GROUP_LEN] for i in range(0, len(code), GROUP_LEN))
        )
    return candidates

# Insert attempts = 1 initial + this many retries after a code collision.
MAX_INSERT_RETRIES = 3
# Keep PostgREST `code=in.(...)` / `id=in.(...)` URLs short.
_PRECHECK_CHUNK = 50
# Maximum elapsed seconds from initial send where an uncertain write may be resent.
UNCERTAIN_RETRY_WINDOW_SECONDS = 30.0
# SQLSTATEs where a write may have committed before the reply was lost.
_UNCERTAIN_SQLSTATES = frozenset({"57P01", "57P02", "57P03"})


def generate_access_code() -> str:
    """One CSPRNG code in the format XXXX-XXXX-XXXX."""
    return "-".join(
        "".join(secrets.choice(ALPHABET) for _ in range(GROUP_LEN))
        for _ in range(GROUPS)
    )


def generate_unique_codes(count: int, exclude: set[str] | frozenset[str] = frozenset()) -> list[str]:
    """`count` distinct codes, none of which appear in `exclude`."""
    out: list[str] = []
    seen = set(exclude)
    while len(out) < count:
        code = generate_access_code()
        if code not in seen:
            seen.add(code)
            out.append(code)
    return out


def is_unique_violation(exc: Exception) -> bool:
    """True when a supabase-py/postgrest exception is a Postgres 23505."""
    code = getattr(exc, "code", None) or getattr(exc, "pgcode", None)
    if code == "23505":
        return True
    msg = str(exc)
    return "23505" in msg or "duplicate key" in msg.lower()


def _error_detail(exc: Exception) -> str:
    return " ".join(
        str(part)
        for part in (getattr(exc, "details", None), getattr(exc, "message", None), exc)
        if part
    )


def is_id_collision(exc: Exception) -> bool:
    """True when a Postgres 23505 specifically names the `id` primary key column."""
    if not is_unique_violation(exc):
        return False
    detail = _error_detail(exc)
    if re.search(r"Key\s*\(\s*id\s*\)\s*=", detail, re.IGNORECASE):
        return True
    if "access_codes_pkey" in detail.lower() and "Key (" not in detail:
        return True
    return False


def _is_code_collision(exc: Exception) -> bool:
    """A 23505 caused by the `code` column. When Postgres names the key
    (`Key (col)=(...)`) or the `access_codes_pkey` constraint and it is some
    other column, regenerating codes cannot help, so it is not treated as a
    collision."""
    if not is_unique_violation(exc):
        return False
    if is_id_collision(exc):
        return False
    detail = _error_detail(exc)
    if "Key (" in detail and "Key (code)" not in detail:
        return False
    return True


def existing_codes(table: Callable[[], Any], codes: list[str]) -> set[str]:
    """Subset of `codes` already present in access_codes. Best effort: a failed
    pre-check is logged and treated as "none found" — the insert's unique-
    violation retry remains the authoritative guard."""
    found: set[str] = set()
    wanted = set(codes)
    try:
        for i in range(0, len(codes), _PRECHECK_CHUNK):
            chunk = codes[i:i + _PRECHECK_CHUNK]
            res = table().select("code").in_("code", chunk).execute()
            for row in (getattr(res, "data", None) or []):
                value = row.get("code") if isinstance(row, dict) else None
                if value in wanted:
                    found.add(value)
    except Exception as exc:
        logger.warning("access_codes pre-check failed (continuing with insert retry): %s", exc)
    return found


def insert_one_with_unique_code(table: Callable[[], Any], row: dict) -> tuple[Any, str]:
    """Single-row variant of insert_with_unique_codes; inserts `row` as an
    object (not a one-element list), matching the original call shape."""
    result, codes = _insert(table, [row], single=True)
    return result, codes[0]


def insert_with_unique_codes(table: Callable[[], Any], rows: list[dict]) -> tuple[Any, list[str]]:
    """Assign a fresh unique code to each row and insert them in one statement.

    `table` returns a new `access_codes` query builder per call. Returns
    `(execute_result, codes)`. A bulk insert is a single statement, so a 23505
    rolls back the whole batch and every code is regenerated before retrying.
    Re-raises the last error after MAX_INSERT_RETRIES retries, or immediately for
    any non-collision error.
    """
    return _insert(table, rows, single=False)


def _is_uncertain_code(code: Any) -> bool:
    if isinstance(code, bool) or code is None:
        return False
    if isinstance(code, int):
        return 500 <= code < 600
    text = str(code).strip().upper()
    if not text:
        return False
    if text.isdigit() and len(text) == 3:
        status = int(text)
        return 500 <= status < 600
    if len(text) == 5 and text.startswith("08"):
        return True
    return text in _UNCERTAIN_SQLSTATES


def is_uncertain_write_error(exc: Exception) -> bool:
    """True only when a write may have committed before its reply was lost.

    Typed / code-based classification (no substring matching on error text):
      - httpx timeout or transport/connection errors
      - PostgREST/APIError with HTTP 5xx numeric code
      - SQLSTATE class 08 (connection exception), 57P01, 57P02, 57P03
    All other SQLSTATEs (including 57014, 23502, 23503, 23505, 40P01, 55P03)
    are definite and return False.
    """
    if isinstance(exc, (httpx.TimeoutException, httpx.TransportError)):
        return True
    code = getattr(exc, "code", None)
    if code is not None and str(code).strip() != "":
        return _is_uncertain_code(code)
    pgcode = getattr(exc, "pgcode", None) or getattr(exc, "sqlstate", None)
    if pgcode is not None and str(pgcode).strip() != "":
        return _is_uncertain_code(pgcode)
    return False


class _ReadbackResult:
    """Matches PostgREST APIResponse `.data` shape for read-back recovery."""

    def __init__(self, data: list[dict]):
        self.data = data


def _fetch_rows_by_ids(table: Callable[[], Any], ids: list[str]) -> list[dict]:
    """Read back rows via the caller's `table()` factory, ordered by `ids`.

    Chunked by `_PRECHECK_CHUNK` to keep PostgREST `id=in.(...)` URLs short.
    Preserves caller scoping (e.g. `instructor_db(me).table("access_codes")`).
    """
    found_by_id: dict[str, dict] = {}
    for i in range(0, len(ids), _PRECHECK_CHUNK):
        chunk = ids[i:i + _PRECHECK_CHUNK]
        res = table().select("*").in_("id", chunk).execute()
        for row in (getattr(res, "data", None) or []):
            if isinstance(row, dict) and row.get("id") is not None:
                found_by_id[str(row["id"])] = row
    return [found_by_id[rid] for rid in ids if rid in found_by_id]


def _codes_from_db_rows(rows: Any, ids: list[str], fallback: list[str]) -> list[str]:
    """Extract `code` values from DB rows ordered by `ids`, falling back only
    when DB returned no rows matching `ids` (e.g. minimal test fakes)."""
    if not isinstance(rows, list) or not rows:
        return fallback
    by_id: dict[str, dict] = {}
    for r in rows:
        if isinstance(r, dict) and r.get("id") is not None:
            by_id[str(r["id"])] = r
    if all(rid in by_id and by_id[rid].get("code") is not None for rid in ids):
        return [str(by_id[rid]["code"]) for rid in ids]
    return fallback


def _insert(table: Callable[[], Any], rows: list[dict], *, single: bool) -> tuple[Any, list[str]]:
    # Pre-assign stable UUIDs ONCE before any write so lost-reply retries reuse
    # the exact same ids (even across code regenerations on 23505 collisions).
    caller_supplied_ids = any(row.get("id") for row in rows)
    ids = [str(row.get("id") or uuid.uuid4()) for row in rows]
    rejected: set[str] = set()
    attempt = 0
    started_at = time.monotonic()
    resent_uncertain = False

    while True:
        codes = generate_unique_codes(len(rows), exclude=rejected)
        for _ in range(MAX_INSERT_RETRIES):
            taken = existing_codes(table, codes)
            if not taken:
                break
            rejected |= taken
            replacements = iter(generate_unique_codes(len(taken), exclude=rejected | set(codes)))
            codes = [next(replacements) if c in taken else c for c in codes]
        payload = [{**row, "id": rid, "code": code} for row, rid, code in zip(rows, ids, codes)]

        # Inner loop runs at most 1 resend on an uncertain error for this payload.
        while True:
            try:
                result = table().insert(payload[0] if single else payload).execute()
                return result, _codes_from_db_rows(getattr(result, "data", None), ids, codes)
            except Exception as exc:
                # Point 4: On 23505, ALWAYS read back by `id` BEFORE _is_code_collision,
                # because _is_code_collision returns False when the duplicate key is `id`.
                if is_unique_violation(exc):
                    # When the caller supplied an idempotency `id` and we have NOT
                    # resent after an uncertain error, none of our inserts can have
                    # landed: a row with that `id` belongs to a competing request. Never
                    # adopt it here — an `id` collision goes back to the caller, which
                    # validates the payload and reports `replayed=True` (Mục 916 vs 1219).
                    if caller_supplied_ids and not resent_uncertain:
                        if is_id_collision(exc):
                            raise
                        found = []
                    else:
                        found = _fetch_rows_by_ids(table, ids)
                    if len(found) == len(ids):
                        return _ReadbackResult(found), [str(r["code"]) for r in found]
                    if found:
                        raise
                    if not _is_code_collision(exc) or attempt >= MAX_INSERT_RETRIES:
                        raise
                    attempt += 1
                    rejected |= set(codes)
                    logger.warning(
                        "access_codes insert hit a unique violation; regenerating %d code(s) (retry %d/%d)",
                        len(codes), attempt, MAX_INSERT_RETRIES,
                    )
                    break

                # Point 2 & 3: Only typed/code-based uncertain errors trigger read-back.
                if not is_uncertain_write_error(exc):
                    raise

                can_resend = (
                    not resent_uncertain
                    and (time.monotonic() - started_at) <= UNCERTAIN_RETRY_WINDOW_SECONDS
                )
                try:
                    found = _fetch_rows_by_ids(table, ids)
                except Exception as read_exc:
                    if not can_resend:
                        raise exc from read_exc
                    logger.warning(
                        "access_codes read-back failed after uncertain insert; resending once with same ids: %s",
                        read_exc,
                    )
                    resent_uncertain = True
                    continue

                if len(found) == len(ids):
                    return _ReadbackResult(found), [str(r["code"]) for r in found]
                if found or not can_resend:
                    raise
                resent_uncertain = True
                logger.warning(
                    "access_codes insert outcome uncertain and 0 rows found; resending once with same ids"
                )


def insert_row_idempotent(
    table: Callable[[], Any],
    row: dict[str, Any],
    *,
    select_cols: str = "*",
) -> dict[str, Any] | None:
    """Insert one row with a server-generated UUID ``id`` so a lost reply can
    read back by ``id`` and resend at most once without duplicating (1219/1257).

    Always overwrites any caller-supplied ``id``. Happy path runs strictly ONE
    ``insert`` call with zero extra queries. Explicit SQL errors propagate
    untouched (except a 23505 whose read-back finds our own ``id``).
    """
    row_id = str(uuid.uuid4())
    payload = {**row, "id": row_id}

    def _read_back() -> dict[str, Any] | None:
        found = (
            table().select(select_cols).eq("id", row_id).limit(1).execute().data or []
        )
        return found[0] if found else None

    started_at = time.monotonic()
    resent = False
    while True:
        try:
            res = table().insert(payload).execute()
            data = res.data or []
            return data[0] if data else None
        except Exception as exc:
            if is_unique_violation(exc):
                try:
                    found = _read_back()
                except Exception as read_exc:
                    raise exc from read_exc
                if found is not None:
                    return found
                raise

            if not is_uncertain_write_error(exc):
                raise

            can_resend = (
                not resent
                and (time.monotonic() - started_at) <= UNCERTAIN_RETRY_WINDOW_SECONDS
            )
            try:
                found = _read_back()
            except Exception as read_exc:
                if not can_resend:
                    raise exc from read_exc
                resent = True
                logger.warning(
                    "idempotent insert read-back failed; resending once id=%s: %s",
                    row_id, read_exc,
                )
                continue

            if found is not None:
                return found
            if not can_resend:
                raise
            resent = True
            logger.warning(
                "idempotent insert outcome uncertain and row missing; resending once id=%s",
                row_id,
            )
