"""
services/feature_flags.py — System-level feature flag reads.

Uses the service-role Supabase client intentionally:
  - `users.feature_flags` is system metadata, not user content.
  - Reading it with the service role is the same pattern as reading roles/permissions —
    it requires no RLS bypass of user-owned rows.
  - The service-role key is never exposed to route responses; it stays in this layer.
"""

import asyncio
import logging
import threading
import time

from database import supabase_admin

logger = logging.getLogger(__name__)


def _per_user_flag_query(user_id: str):
    return lambda db: db.table("users").select("feature_flags").eq("id", user_id).limit(1)


def _flag_value(row, key: str) -> bool:
    flags = (row.data or [{}])[0].get("feature_flags") or {}
    return flags.get(key) is True


def _per_user_flag(user_id: str, key: str) -> bool:
    """
    Single shared lookup against users.feature_flags.  Strict True (not truthy);
    any DB error denies.
    """
    try:
        return _flag_value(_per_user_flag_query(user_id)(supabase_admin).execute(), key)
    except Exception as e:
        logger.warning("[feature_flags] lookup failed for key=%s (default deny): %s", key, e)
        return False


async def _aper_user_flag(user_id: str, key: str, run) -> bool:
    """:func:`_per_user_flag` with the read awaited through ``run(build)``.

    PC-J05: ``run`` is the async-DB facade's ``aexecute``, handed in by /auth/me
    when ``USE_ASYNC_DB`` is on. This module never picks the client itself, so
    the facade allowlist (ASYNCAUTH-0036 FR-005) stays the routers that call it.
    """
    try:
        return _flag_value(await run(_per_user_flag_query(user_id)), key)
    except Exception as e:
        logger.warning("[feature_flags] lookup failed for key=%s (default deny): %s", key, e)
        return False


def is_vocab_bank_enabled(user_id: str, global_flag: bool) -> bool:
    """
    Return True only when the global flag is on AND the user's per-user flag is
    explicitly True.  Missing key / False / DB error all deny.

    Args:
        user_id: Supabase user UUID.
        global_flag: Value of settings.VOCAB_BANK_FEATURE_FLAG_ENABLED.
    """
    if not global_flag:
        return False
    return _per_user_flag(user_id, "vocab_enabled")


def is_d1_enabled(user_id: str, global_flag: bool) -> bool:
    """Phase D: D1 fill-blank.  Same default-deny semantics as vocab bank."""
    if not global_flag:
        return False
    return _per_user_flag(user_id, "d1_enabled")


def is_d3_enabled(user_id: str, global_flag: bool) -> bool:
    """Phase D: D3 speak-with-target (deferred to Phase E).  Same default-deny."""
    if not global_flag:
        return False
    return _per_user_flag(user_id, "d3_enabled")


def is_flashcard_enabled(user_id: str, global_flag: bool) -> bool:
    """Phase D Wave 2: Flashcards.  Same default-deny semantics as vocab/D1."""
    if not global_flag:
        return False
    return _per_user_flag(user_id, "flashcard_enabled")


async def ais_flashcard_enabled(user_id: str, global_flag: bool, *, run) -> bool:
    """:func:`is_flashcard_enabled` with the per-user read awaited via ``run``."""
    if not global_flag:
        return False
    return await _aper_user_flag(user_id, "flashcard_enabled", run)


def is_vocab_curated_enabled(user_id: str) -> bool:
    """Curated Vocab Wiki cohort gate. Runtime kill switches are checked apart."""
    return _per_user_flag(user_id, "vocab_curated_enabled")


# ── LEARNERCORE-0063 FR-072: new learner UI switch ──────────────────────────
#
# learner_v2_enabled = runtime_flags('learner_v2_all')
#                      OR (runtime_flags('learner_v2')
#                          AND (users.feature_flags.learner_v2 is True
#                               OR the user has an online-course entitlement))
#
# Both runtime keys default to off; on a lookup error they hold their last-known
# value for up to 600 s (with 5 s retry backoff; FLAG-LAST-KNOWN-1, D-1728) and
# deny only when expired or never read: the new UI is opt-in, so an uncached
# outage must fall back to the current pages, never open the new tree to
# everyone. `learner_v2` is the kill switch for per-learner opt-ins and for
# buyers; it is read first, so with the switch off no per-user read runs, and
# turning it off on a healthy store sends everyone back to the old UI within
# one runtime-flag cache window (15 s). Turning it off via SQL while the store
# is unreachable can take up to 600 s; an admin flip via `set_flag` takes
# effect immediately in that process. Per-user `users.feature_flags.learner_v2`
# and buyer entitlement lookups remain fail-closed (no last-known fallback).
# `per_user` lets /auth/me pass the flag from the users row it already read
# instead of a second lookup.
#
# BUYER-LEARNER-V2-ACCESS-1 (D-354): confirming an order never writes
# users.feature_flags, so a buyer of an online course counts as opted in
# (``entitlements.has_ever_had_online_course``). That read fails closed and is
# cached per user in this process, but only a yes (for ``_BUYER_TTL_SECONDS``):
# a no and an error are never cached, so the first read after an order is
# confirmed sees the new entitlement in every process ("Bắt đầu học" must land
# on the course, not on /course/assigned).

LEARNER_V2_USER_KEY = "learner_v2"
LEARNER_V2_SWITCH = "learner_v2"
LEARNER_V2_ALL = "learner_v2_all"
_LEARNER_V2_LAST_KNOWN_SECONDS = 600.0

_BUYER_TTL_SECONDS = 60.0
_BUYER_CACHE_MAX = 4096
_buyer_cache: dict[str, tuple[float, bool]] = {}
_buyer_lock = threading.Lock()


def clear_buyer_cache() -> None:
    with _buyer_lock:
        _buyer_cache.clear()


def _cached_buyer(user_id: str) -> bool | None:
    with _buyer_lock:
        hit = _buyer_cache.get(user_id)
    if hit is None or hit[0] <= time.monotonic():
        return None
    return hit[1]


def _online_buyer(user_id: str) -> bool:
    """True when the user has ever held an online-course entitlement.

    Fail-closed: a read error is logged and answers False. Only a yes is
    cached; a no is read again on the next request.
    """
    cached = _cached_buyer(user_id)
    if cached is not None:
        return cached
    from services import entitlements  # local: entitlements imports database too

    try:
        value = bool(entitlements.has_ever_had_online_course(user_id))
    except Exception as e:  # noqa: BLE001 - deny on any read failure
        logger.warning("[feature_flags] online-course lookup failed user=%s (default deny): %s",
                       user_id, e.__class__.__name__)
        return False
    if not value:
        return False
    with _buyer_lock:
        if len(_buyer_cache) >= _BUYER_CACHE_MAX:
            _buyer_cache.clear()
        _buyer_cache[user_id] = (time.monotonic() + _BUYER_TTL_SECONDS, True)
    return True


def is_learner_v2_enabled(user_id: str, *, per_user: bool | None = None) -> bool:
    from services import runtime_flags  # local: runtime_flags imports database too

    if runtime_flags.is_enabled(
        LEARNER_V2_ALL,
        default=False,
        on_error=False,
        last_known_for=_LEARNER_V2_LAST_KNOWN_SECONDS,
    ):
        return True
    if not runtime_flags.is_enabled(
        LEARNER_V2_SWITCH,
        default=False,
        on_error=False,
        last_known_for=_LEARNER_V2_LAST_KNOWN_SECONDS,
    ):
        return False
    opted_in = (_per_user_flag(user_id, LEARNER_V2_USER_KEY)
                if per_user is None else per_user is True)
    if opted_in:
        return True
    return _online_buyer(user_id)


async def ais_learner_v2_enabled(user_id: str, *, run, per_user: bool | None = None) -> bool:
    """:func:`is_learner_v2_enabled` with every read awaited (users via ``run``,
    the entitlement read via a worker thread on a cache miss)."""
    from services import runtime_flags

    if await runtime_flags.ais_enabled(
        LEARNER_V2_ALL,
        default=False,
        run=run,
        on_error=False,
        last_known_for=_LEARNER_V2_LAST_KNOWN_SECONDS,
    ):
        return True
    if not await runtime_flags.ais_enabled(
        LEARNER_V2_SWITCH,
        default=False,
        run=run,
        on_error=False,
        last_known_for=_LEARNER_V2_LAST_KNOWN_SECONDS,
    ):
        return False
    opted_in = (await _aper_user_flag(user_id, LEARNER_V2_USER_KEY, run)
                if per_user is None else per_user is True)
    if opted_in:
        return True
    cached = _cached_buyer(user_id)
    if cached is not None:
        return cached
    return await asyncio.to_thread(_online_buyer, user_id)
