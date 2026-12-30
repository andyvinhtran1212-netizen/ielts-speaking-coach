"""Per-request kill-switch flags (ADR-010 / FE migration plan B37).

Every config.py flag is env-based and loads at process start, so turning one
off means a Railway variable change + restart. The FE migration plan's
mutation-pilot checklist requires a kill switch that takes effect WITHOUT a
redeploy: this module reads the ``runtime_flags`` table (migration 155)
through a short in-process cache, so an admin flip is live on every instance
within one cache window.

Semantics:
  * missing row  -> the caller's ``default`` (normally True = enabled)
  * lookup error -> if ``last_known_for`` is given and a prior lookup succeeded
    within that many seconds, returns that last-known value (logged) and skips
    further lookups for ``_ERROR_BACKOFF_SECONDS`` (5 s). Otherwise returns the
    caller's ``on_error`` when given, else its ``default``, logged (fail-open
    by default: the switch must never become its own outage; if the DB is down
    the guarded mutation is failing anyway). A flag that gates a paid AI call
    passes ``on_error=False`` without ``last_known_for`` so an outage disables
    it (AIBUDGET-0033 FR-006); callers that omit ``on_error`` and
    ``last_known_for`` are unchanged.
  * flag row     -> its ``enabled`` value, cached for ``_TTL_SECONDS``

Worst-case flip latency = one TTL window (15 s) — measured against the plan's
kill-switch drill instead of the minutes-long env+restart path, which stays
documented in docs/adr/ADR-010-mutation-kill-switch.md as the fallback.
"""

from __future__ import annotations

import logging
import threading
import time

from fastapi import HTTPException

from database import supabase_admin

logger = logging.getLogger(__name__)

_TTL_SECONDS = 15.0
_ERROR_BACKOFF_SECONDS = 5.0

# Guard only the in-memory dicts below; never hold across I/O.
_lock = threading.Lock()

# key -> (stored_value_or_None, expires_at_monotonic). None = "no row" — the
# absence itself is cached and each caller's ``default`` is resolved at read
# time, so two call sites with different defaults never poison each other.
_cache: dict[str, tuple[bool | None, float]] = {}

# Separate from ``_cache`` so ``is_enabled_strict`` keeps its exact contract
# (FLAG-LAST-KNOWN-1, D-1728):
#   _last_known: key -> (stored_value_or_None, read_started_at_monotonic)
#   _error_until: key -> monotonic timestamp until which retries are skipped
#   _write_seq: key -> monotonic counter bumped after set_flag() succeeds so an
#               in-flight read started before the write cannot overwrite state
_last_known: dict[str, tuple[bool | None, float]] = {}
_error_until: dict[str, float] = {}
_write_seq: dict[str, int] = {}


def clear_cache() -> None:
    """Test hook + post-write invalidation."""
    with _lock:
        _cache.clear()
        _last_known.clear()
        _error_until.clear()


def _flag_query(key: str):
    return lambda db: db.table("runtime_flags").select("enabled").eq("key", key).limit(1)


def _stored(res) -> bool | None:
    rows = res.data or []
    return bool(rows[0]["enabled"]) if rows else None


def _on_lookup_error(key: str, exc: Exception, default: bool, on_error: bool | None) -> bool:
    logger.warning("[runtime_flags] lookup failed for %r: %s", key, exc)
    return default if on_error is None else on_error


def _resolve_last_known(
    key: str,
    now: float,
    last_known_for: float,
    default: bool,
) -> tuple[bool, float] | None:
    """Return ``(value, age_seconds)`` if a fresh last-known value exists."""
    with _lock:
        entry = _last_known.get(key)
    if entry is None:
        return None
    stored, recorded_at = entry
    age = now - recorded_at
    if age <= last_known_for:
        return (default if stored is None else stored, age)
    return None


def _read_preflight(
    key: str,
    now: float,
    default: bool,
    on_error: bool | None,
    last_known_for: float | None,
) -> tuple[bool | None, int]:
    """Return ``(cached_or_backoff_value, write_seq)`` before issuing a DB read."""
    use_last_known = last_known_for is not None and last_known_for > 0
    with _lock:
        hit = _cache.get(key)
        if hit is not None and hit[1] > now:
            return (default if hit[0] is None else hit[0], 0)
        gen = _write_seq.get(key, 0)
        retry_at = _error_until.get(key) if use_last_known else None
    if retry_at is not None and retry_at > now:
        lk = _resolve_last_known(key, now, last_known_for, default)  # type: ignore[arg-type]
        if lk is not None:
            return (lk[0], gen)
        return (default if on_error is None else on_error, gen)
    return (None, gen)


def _record_success(key: str, gen: int, stored: bool | None, started_at: float) -> None:
    """Both ages count from when the read STARTED: the value can be that old, so
    a slow read never stretches the flip latency past one TTL window."""
    with _lock:
        if _write_seq.get(key, 0) != gen:
            return
        _cache[key] = (stored, started_at + _TTL_SECONDS)
        newest = _last_known.get(key)
        if newest is None or newest[1] <= started_at:  # a slower, older read never wins
            _last_known[key] = (stored, started_at)
        _error_until.pop(key, None)


def _handle_error(
    key: str,
    gen: int,
    exc: Exception,
    default: bool,
    on_error: bool | None,
    last_known_for: float | None,
) -> bool:
    if last_known_for is not None and last_known_for > 0:
        done_at = time.monotonic()
        with _lock:
            if _write_seq.get(key, 0) == gen:
                _error_until[key] = done_at + _ERROR_BACKOFF_SECONDS
        lk = _resolve_last_known(key, done_at, last_known_for, default)
        if lk is not None:
            value, age = lk
            logger.warning(
                "[runtime_flags] lookup failed for %r; using last-known value %s (age=%.1fs): %s",
                key, value, age, exc,
            )
            return value
    return _on_lookup_error(key, exc, default, on_error)


def is_enabled(
    key: str,
    default: bool = True,
    *,
    on_error: bool | None = None,
    last_known_for: float | None = None,
) -> bool:
    """Return the flag state, reading through the in-process cache.

    ``on_error`` is returned when the lookup fails (not cached); ``None`` keeps
    the fail-open ``default``. When ``last_known_for`` (seconds) is given, a
    lookup error falls back to the most recent successful read if it is within
    that window and backs off retries for ``_ERROR_BACKOFF_SECONDS`` (5 s).
    """
    now = time.monotonic()
    preflight, gen = _read_preflight(key, now, default, on_error, last_known_for)
    if preflight is not None:
        return preflight

    try:
        stored = _stored(_flag_query(key)(supabase_admin).execute())
    except Exception as exc:  # see module docstring
        return _handle_error(key, gen, exc, default, on_error, last_known_for)

    _record_success(key, gen, stored, now)
    return default if stored is None else stored


class FlagLookupError(RuntimeError):
    """The flag could not be read. Raised only by :func:`is_enabled_strict`."""


def is_enabled_strict(key: str, default: bool = False) -> bool:
    """:func:`is_enabled` (same cache and TTL) that raises
    :class:`FlagLookupError` when the lookup fails instead of returning a
    fallback. For a flag whose "off" must be a deliberate choice, never an
    outage: COURSEACCESS-0055 plan 5.4 step 1 (``credit_metering``)."""
    now = time.monotonic()
    hit = _cache.get(key)
    if hit is not None and hit[1] > now:
        return default if hit[0] is None else hit[0]
    try:
        stored = _stored(_flag_query(key)(supabase_admin).execute())
    except Exception as exc:
        logger.warning("[runtime_flags] lookup failed for %r: %s", key, exc)
        raise FlagLookupError(key) from exc
    _cache[key] = (stored, now + _TTL_SECONDS)
    return default if stored is None else stored


async def ais_enabled(
    key: str,
    default: bool = True,
    *,
    run,
    on_error: bool | None = None,
    last_known_for: float | None = None,
) -> bool:
    """:func:`is_enabled` (same cache, TTL, ``on_error`` and ``last_known_for``)
    with a cache miss awaited through ``run(build)``.

    PC-J05: ``run`` is the async-DB facade's ``aexecute``, handed in by /auth/me
    when ``USE_ASYNC_DB`` is on. This module never picks the client itself, so
    the facade allowlist (ASYNCAUTH-0036 FR-005) stays the routers that call it.
    """
    now = time.monotonic()
    preflight, gen = _read_preflight(key, now, default, on_error, last_known_for)
    if preflight is not None:
        return preflight

    try:
        stored = _stored(await run(_flag_query(key)))
    except Exception as exc:  # see module docstring
        return _handle_error(key, gen, exc, default, on_error, last_known_for)

    _record_success(key, gen, stored, now)
    return default if stored is None else stored


def set_flag(key: str, enabled: bool, note: str | None = None,
             updated_by: str | None = None) -> dict:
    """Upsert a flag, invalidate cache, and update last-known after write succeeds."""
    row = {
        "key": key,
        "enabled": enabled,
        "note": note,
        "updated_by": updated_by,
    }
    res = supabase_admin.table("runtime_flags").upsert(row).execute()
    stored = (res.data or [row])[0]
    written_at = time.monotonic()
    with _lock:
        _cache.pop(key, None)
        _error_until.pop(key, None)
        _write_seq[key] = _write_seq.get(key, 0) + 1
        _last_known[key] = (bool(stored["enabled"]), written_at)
    return stored


def require_flag(key: str, default: bool = True, *, on_error: bool | None = None):
    """FastAPI dependency factory for mutation endpoints (adopted per-endpoint
    at mutation-pilot time — see the plan's mutation ledger).

        @router.post("/thing", dependencies=[Depends(require_flag("thing_write"))])

    A paid-AI route passes ``on_error=False`` (see :func:`is_enabled`).
    """
    def _guard() -> None:
        # Omitted on_error leaves the call exactly as before.
        extra = {} if on_error is None else {"on_error": on_error}
        if not is_enabled(key, default=default, **extra):
            # `error_code` (not `code`): the central 5xx sanitizer
            # (services/errors.py safe_detail, P0-5) only passes through a
            # dict detail carrying `error_code` — any other 5xx detail is
            # REPLACED with the generic internal-error body. Proven live on
            # staging 2026-07-13: with `code` the kill-switch contract never
            # reached clients.
            raise HTTPException(
                status_code=503,
                detail={
                    "error_code": "feature_disabled",
                    "flag": key,
                    "message": "Tính năng này đang tạm khóa để bảo trì. Vui lòng thử lại sau.",
                },
            )
    return _guard
