"""Free-trial service (0047 T002): eligibility, open/closed state, limits.

Pure decision functions first (no I/O, table-tested); the thin async readers
below them use the service role and fail closed. This module does not call a
provider and writes no activation-evidence table (FR-022 SA N25). Reservation
and settlement go through migration 371 ``fn_trial_reserve`` /
``fn_trial_settle`` (one RPC each, request_key UUIDv4 per user).
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Mapping
from zoneinfo import ZoneInfo

logger = logging.getLogger(__name__)

VN_TZ = ZoneInfo("Asia/Saigon")
TRIAL_ROLES = ("user", "student")
TRIAL_PROVIDER = "google"
RPC_TIMEOUT_SECONDS = 2.0
FLAG_NAME = "free_trial_enabled"
IN_FLIGHT_HOURS = 4  # FR-003 / SA F7: stale reservations stop blocking after 4 h

ELIGIBLE, FORBIDDEN, UNAVAILABLE = "eligible", "forbidden", "unavailable"


class TrialUnavailable(Exception):
    """A read/RPC failed or returned an unusable shape: 503 trial_unavailable."""


# ── kill switch / open state ────────────────────────────────────────────────

def _switch_on(raw: str | None) -> bool:
    return raw is not None and raw.strip().lower() not in ("", "off")


def kill_switch_on(env: Mapping[str, str] | None = None) -> bool:
    """FR-021: unset or 'off' (case-insensitive, trimmed) is off; anything else,
    including garbage, is ON. The platform AI_KILL_SWITCH blocks trial too."""
    env = os.environ if env is None else env
    return _switch_on(env.get("TRIAL_KILL_SWITCH")) or _switch_on(env.get("AI_KILL_SWITCH"))


# Env names the spec does not fix (FR-035 says only "dedicated trial keys");
# chosen here, documented in the PR, and checked by test_trial_open.
SECRET_ENV = ("TURNSTILE_SECRET_KEY", "TURNSTILE_SITE_KEY",
              "TRIAL_ANTHROPIC_API_KEY", "TRIAL_OPENAI_API_KEY")
PLATFORM_KEY_ENV = {"TRIAL_ANTHROPIC_API_KEY": "ANTHROPIC_API_KEY",
                    "TRIAL_OPENAI_API_KEY": "OPENAI_API_KEY"}
BUDGET_ENV = tuple(f"AI_BUDGET_TRIAL_{p}_USD_{v}" for p in ("DAILY", "TOTAL")
                   for v in ("ANTHROPIC", "OPENAI", "TOTAL"))


def _positive_finite(raw: str | None) -> bool:
    try:
        value = float((raw or "").strip())
    except ValueError:
        return False
    return value == value and 0 < value < float("inf")


def misconfigured(env: Mapping[str, str] | None = None, *, invariant_ok: bool | None = None,
                  captcha_required: bool | None = None) -> bool:
    """FR-035: True when any condition that forces reason=paused holds (besides
    the kill switches). Missing/unreadable runtime flags count as not ok."""
    env = os.environ if env is None else env
    if invariant_ok is not True or captcha_required is not True:
        return True
    if any(not (env.get(n) or "").strip() for n in SECRET_ENV):
        return True
    if any(env.get(t, "").strip() == env.get(p, "").strip() for t, p in PLATFORM_KEY_ENV.items()
           if (env.get(p) or "").strip()):
        return True  # dedicated key must differ from the platform key
    if len((env.get("TRIAL_HASH_SALT") or "").encode()) < 32:
        return True
    return any(not _positive_finite(env.get(n)) for n in BUDGET_ENV)


def hash_value(value: str, env: Mapping[str, str] | None = None) -> str:
    """HMAC-SHA256(TRIAL_HASH_SALT, value); never stores raw email/IP (FR-008)."""
    import hashlib
    import hmac

    env = os.environ if env is None else env
    salt = (env.get("TRIAL_HASH_SALT") or "").encode()
    if len(salt) < 32:
        raise TrialUnavailable("TRIAL_HASH_SALT missing or short")
    return hmac.new(salt, value.encode(), hashlib.sha256).hexdigest()


def trial_open(*, flag_enabled: bool | None, kill: bool, closed_reason: str | None = None):
    """FR-035: the one open/closed decision -> (open, reason).

    flag_enabled None (missing or read error) counts as OFF (FR-020).
    closed_reason is a cap/config reason from the ledger (daily_cap, total_cap,
    paused); the kill switch always wins."""
    if kill:
        return False, "paused"
    if not flag_enabled:
        return False, "disabled"
    if closed_reason:
        return False, closed_reason
    return True, None


def next_vn_midnight(now: datetime | None = None) -> datetime:
    now = (now or datetime.now(timezone.utc)).astimezone(VN_TZ)
    return (now.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1))


def status_payload(*, open_: bool, reason: str | None, eligible: bool,
                   now: datetime | None = None) -> dict[str, Any]:
    """FR-020 status body. daily_cap carries reopens_at (00:00 VN next day)."""
    body: dict[str, Any] = {"open": bool(open_), "eligible": bool(eligible)}
    if reason:
        body["reason"] = reason
    if reason == "daily_cap":
        body["reopens_at"] = next_vn_midnight(now).isoformat()
    return body


# ── eligibility (FR-001) ────────────────────────────────────────────────────

_GMAIL = {"gmail.com", "googlemail.com"}


def normalize_email(email: str | None) -> str | None:
    """FR-007: lowercase; '+tag' dropped everywhere, dots only for Gmail."""
    if not email or "@" not in email:
        return None
    local, _, domain = email.strip().lower().rpartition("@")
    local = local.split("+", 1)[0]
    if domain in _GMAIL:
        local, domain = local.replace(".", ""), "gmail.com"
    return f"{local}@{domain}" if local and domain else None


def _provider_ok(auth_user: Mapping[str, Any]) -> bool:
    """Provider and verification come from the authenticated user only
    (app_metadata / identities / email_confirmed_at), never user_metadata."""
    if not auth_user.get("email_confirmed_at"):
        return False
    app_meta = auth_user.get("app_metadata") or {}
    if app_meta.get("provider") == TRIAL_PROVIDER:
        return True
    return any((i or {}).get("provider") == TRIAL_PROVIDER for i in auth_user.get("identities") or [])


def decide_eligibility(user_row: Mapping[str, Any] | None, auth_user: Mapping[str, Any],
                       *, trial_blocked: bool = False, tombstoned: bool = False) -> str:
    """FR-001 as a pure table. Returns ELIGIBLE, FORBIDDEN or UNAVAILABLE.

    Strict, fail-closed (SA N12): a missing row is FORBIDDEN; a result without
    the ``first_activated_at`` key (column not selected/migrated) is
    UNAVAILABLE; ``is_active`` must be exactly False."""
    if user_row is None:
        return FORBIDDEN
    if "first_activated_at" not in user_row:
        return UNAVAILABLE
    for key in ("role", "is_active", "suspended_at"):
        if key not in user_row:
            return UNAVAILABLE
    role = user_row["role"]
    if role is None:
        logger.warning("[trial] eligibility: users.role is NULL; refusing (Q-19)")
        return FORBIDDEN
    if role not in TRIAL_ROLES:
        return FORBIDDEN
    if user_row["is_active"] is not False:
        return FORBIDDEN
    if user_row["first_activated_at"] is not None or user_row["suspended_at"] is not None:
        return FORBIDDEN
    if not _provider_ok(auth_user) or trial_blocked or tombstoned:
        return FORBIDDEN
    return ELIGIBLE


# ── limits for fn_trial_reserve (migration 371) ─────────────────────────────

def _env_num(env: Mapping[str, str], name: str, default: float) -> float:
    try:
        return float(env.get(name, default))
    except (TypeError, ValueError):
        return float(default)


def _cap(env: Mapping[str, str], name: str) -> float:
    """Caps have no silent default: missing/invalid is a paused programme
    (FR-035) and must never reach the RPC as an invented number."""
    if not _positive_finite(env.get(name)):
        raise TrialUnavailable(f"{name} missing or invalid")
    return float(env[name])


def build_limits(kind: str, env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """p_limits for fn_trial_reserve. Defaults are the spec's (FR-003/FR-004,
    plan.md); every value is validated again inside the function."""
    env = os.environ if env is None else env
    if kind not in ("speaking", "writing"):
        raise ValueError("unknown trial kind")
    k = kind.upper()
    reserve = (
        {"reserve_anthropic_usd": 0.05, "reserve_openai_usd": 0.012}
        if kind == "speaking" else
        {"reserve_anthropic_usd": 0.34, "reserve_openai_usd": 0.0}
    )
    return {
        "day_count": int(_env_num(env, f"TRIAL_{k}_PER_DAY", 5 if kind == "speaking" else 1)),
        "total_count": int(_env_num(env, f"TRIAL_{k}_TOTAL", 20 if kind == "speaking" else 5)),
        "in_flight_hours": IN_FLIGHT_HOURS,
        **reserve,
        "day_cap_anthropic": _cap(env, "AI_BUDGET_TRIAL_DAILY_USD_ANTHROPIC"),
        "day_cap_openai": _cap(env, "AI_BUDGET_TRIAL_DAILY_USD_OPENAI"),
        "day_cap_total": _cap(env, "AI_BUDGET_TRIAL_DAILY_USD_TOTAL"),
        "total_cap_anthropic": _cap(env, "AI_BUDGET_TRIAL_TOTAL_USD_ANTHROPIC"),
        "total_cap_openai": _cap(env, "AI_BUDGET_TRIAL_TOTAL_USD_OPENAI"),
        "total_cap_total": _cap(env, "AI_BUDGET_TRIAL_TOTAL_USD_TOTAL"),
    }


_UUID4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def valid_request_key(value: Any) -> str | None:
    """FR-003: request_key is a client UUIDv4; returns the canonical string."""
    if not isinstance(value, str) or not _UUID4.match(value.lower()):
        return None
    return str(uuid.UUID(value))


async def _run(query: Any) -> Any:
    """Await one supabase async-client query (the client is the async facade)."""
    return await query.execute()


# ── readers (service role, fail-closed) ─────────────────────────────────────

async def _select_user(user_id: str) -> Mapping[str, Any] | None:
    from database import get_supabase_async

    client = await get_supabase_async()
    resp = await _run(client.table("users")
                  .select("role,is_active,first_activated_at,suspended_at")
                  .eq("id", user_id).limit(2))
    rows = resp.data or []
    if len(rows) > 1:
        raise TrialUnavailable("duplicate users row")
    return rows[0] if rows else None


async def select_suspended(user_id: str) -> bool:
    """True when users.suspended_at is set. Reads only columns that exist
    before migration 371, so a closed-state status never depends on it
    (FR-020). Raises TrialUnavailable on a failed read."""
    from database import get_supabase_async

    try:
        client = await get_supabase_async()
        resp = await asyncio.wait_for(
            _run(client.table("users").select("suspended_at").eq("id", user_id).limit(1)),
            RPC_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001
        raise TrialUnavailable("suspended read failed") from exc
    rows = resp.data or []
    return bool(rows and rows[0].get("suspended_at") is not None)


async def _select_trial_block(user_id: str, email_key: str | None) -> tuple[bool, bool]:
    from database import get_supabase_async

    client = await get_supabase_async()
    acct = await _run(client.table("trial_accounts").select("blocked").eq("user_id", user_id).limit(1))
    blocked = bool(acct.data and acct.data[0].get("blocked") is True)
    tombstoned = False
    if email_key:
        tomb = await _run(client.table("trial_email_tombstones").select("ever_activated")
                          .eq("email_norm_hash", hash_value(email_key)).limit(1))
        tombstoned = bool(tomb.data and tomb.data[0].get("ever_activated") is True)
    return blocked, tombstoned


async def is_trial_eligible(user_id: str, auth_user: Mapping[str, Any]) -> bool:
    """FR-001, the single eligibility entry point. Raises TrialUnavailable on
    any read failure or unusable shape (503); never returns True on doubt."""
    try:
        row = await asyncio.wait_for(_select_user(user_id), RPC_TIMEOUT_SECONDS)
        blocked, tombstoned = await asyncio.wait_for(
            _select_trial_block(user_id, normalize_email(auth_user.get("email"))),
            RPC_TIMEOUT_SECONDS)
    except TrialUnavailable:
        raise
    except Exception as exc:  # noqa: BLE001 - every read failure fails closed
        logger.warning("[trial] eligibility read failed: %s", type(exc).__name__)
        raise TrialUnavailable("read failed") from exc
    verdict = decide_eligibility(row, auth_user, trial_blocked=blocked, tombstoned=tombstoned)
    if verdict == UNAVAILABLE:
        raise TrialUnavailable("users row shape")
    return verdict == ELIGIBLE


# ── caps and flags (FR-004, FR-006, FR-020) ─────────────────────────────────

def cap_reason(rows: list[Mapping[str, Any]], limits: Mapping[str, Any], today: str) -> str | None:
    """'daily_cap' / 'total_cap' once a hard cap is spent, else None. rows are
    trial_spend_ledger rows; total wins over daily (it never reopens)."""
    from decimal import Decimal

    def amount(r):
        return Decimal(str(r.get("spent_usd") or 0))

    total = {"anthropic": Decimal(0), "openai": Decimal(0)}
    day = dict(total)
    for r in rows:
        prov = r.get("provider")
        if prov not in total:
            continue
        total[prov] += amount(r)
        if str(r.get("vn_day")) == today:
            day[prov] += amount(r)

    def hit(spent, kind):
        caps = {"anthropic": Decimal(str(limits[f"{kind}_cap_anthropic"])),
                "openai": Decimal(str(limits[f"{kind}_cap_openai"]))}
        return (any(spent[p] >= caps[p] for p in spent)
                or sum(spent.values()) >= Decimal(str(limits[f"{kind}_cap_total"])))

    if hit(total, "total"):
        return "total_cap"
    if hit(day, "day"):
        return "daily_cap"
    return None


async def read_flag(key: str) -> bool | None:
    """runtime_flags value, None when missing or unreadable (counts as OFF).
    Uses the sync reader off the event loop: ASYNCAUTH-0036 FR-005 keeps the
    async facade and ais_enabled to routers/auth.py."""
    from services import runtime_flags

    try:
        return await asyncio.to_thread(runtime_flags.is_enabled, key, False, on_error=False)
    except Exception:  # noqa: BLE001
        return None


async def closed_reason(limits: Mapping[str, Any], today: str) -> str | None:
    """Ledger read; raises TrialUnavailable on any failure (fail-closed)."""
    from database import get_supabase_async

    try:
        client = await get_supabase_async()
        resp = await asyncio.wait_for(
            _run(client.table("trial_spend_ledger").select("vn_day,provider,spent_usd")),
            RPC_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001
        raise TrialUnavailable("ledger read failed") from exc
    return cap_reason(resp.data or [], limits, today)


async def closed_without_schema(env: Mapping[str, str] | None = None) -> tuple[bool, str] | None:
    """The closed answers that need neither migration 371 nor any trial secret:
    kill switch (paused), flag off/missing/unreadable (disabled), misconfigured
    (paused). Only runtime_flags (older table, cached) and env are read, so a
    programme that is off or unconfigured answers the same before and after 371.
    None means the programme is live and the caller may use trial tables."""
    env = os.environ if env is None else env
    if kill_switch_on(env):
        return False, "paused"
    flag = await read_flag(FLAG_NAME)
    if not flag:
        return False, "disabled"
    invariant = await read_flag("trial_invariant_ok")
    captcha = await read_flag("trial_captcha_required")
    if misconfigured(env, invariant_ok=invariant, captcha_required=captcha):
        return False, "paused"
    return None


async def live_state(env: Mapping[str, str] | None = None) -> tuple[bool, str | None]:
    """For a live programme only (closed_without_schema() returned None): the
    spend-ledger read decides open vs daily_cap/total_cap. Raises TrialUnavailable."""
    env = os.environ if env is None else env
    today = datetime.now(timezone.utc).astimezone(VN_TZ).date().isoformat()
    reason = await closed_reason(build_limits("speaking", env), today)
    return trial_open(flag_enabled=True, kill=False, closed_reason=reason)


async def current_state(env: Mapping[str, str] | None = None) -> tuple[bool, str | None]:
    """The one open/closed answer for config/status/write routes (FR-035)."""
    closed = await closed_without_schema(env)
    if closed is not None:
        return closed
    return await live_state(env)


# ── per-user read budget (FR-038, SA N29/N36) ───────────────────────────────

class TrialReadLimited(Exception):
    """429 trial_read_limit: over budget, or the counter itself failed (closed)."""


_CAS_ATTEMPTS = 5


async def read_hit(user_id: str, env: Mapping[str, str] | None = None,
                   now: datetime | None = None) -> None:
    """Count one authenticated read in trial_rate_events (kind read_user, key
    HMAC(salt, user_id), 1-minute window); raise TrialReadLimited past
    TRIAL_READ_PER_MIN (default 60) or on ANY counter failure (fail closed).

    Atomic without a new function: the row is created with count=1 or bumped with
    ``UPDATE ... SET count=prev+1 WHERE count=prev`` and retried on a lost race,
    so two concurrent reads can never both take the same slot. Uses only the
    service-role INSERT/UPDATE grants migration 371 gives trial_rate_events."""
    from database import get_supabase_async

    env = os.environ if env is None else env
    limit = int(_env_num(env, "TRIAL_READ_PER_MIN", 60))
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    window = now.replace(second=0, microsecond=0).isoformat()
    day = now.astimezone(VN_TZ).date().isoformat()
    try:
        key = hash_value(user_id, env)
        client = await get_supabase_async()

        def rows(q):
            return asyncio.wait_for(_run(q), RPC_TIMEOUT_SECONDS)

        for _ in range(_CAS_ATTEMPTS):
            cur = await rows(client.table("trial_rate_events").select("count")
                             .eq("key_hash", key).eq("kind", "read_user")
                             .eq("window_start", window).limit(1))
            if not cur.data:
                try:
                    await rows(client.table("trial_rate_events").insert(
                        {"key_hash": key, "kind": "read_user", "vn_day": day,
                         "window_start": window, "count": 1}))
                    return
                except Exception:  # noqa: BLE001 - lost the insert race: re-read
                    continue
            prev = int(cur.data[0]["count"])
            if prev >= limit:
                raise TrialReadLimited("over budget")
            upd = await rows(client.table("trial_rate_events").update({"count": prev + 1})
                             .eq("key_hash", key).eq("kind", "read_user")
                             .eq("window_start", window).eq("count", prev))
            if upd.data:
                return
        raise TrialReadLimited("contended")
    except TrialReadLimited:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.warning("[trial] read counter failed: %s", type(exc).__name__)
        raise TrialReadLimited("counter failed") from exc


# ── reserve / settle (migration 371, one RPC each) ──────────────────────────

class TrialRefused(Exception):
    """fn_trial_reserve refused. reason is one of no_account, blocked, duplicate,
    in_flight, daily_limit, total_limit, day_budget, total_budget, limits_invalid;
    ``data`` is the RPC answer (a duplicate carries reservation_id and status, so
    the route can replay the old result). The route maps reasons to 4xx/503."""

    def __init__(self, reason: str, data: Mapping[str, Any] | None = None):
        super().__init__(reason)
        self.reason = reason
        self.data = dict(data or {})


# fn_trial_reserve budget refusals read to the user as the status reasons.
BUDGET_REASON = {"day_budget": "daily_cap", "total_budget": "total_cap"}
SETTLE_OUTCOMES = ("settled", "released", "timeout_settled")


async def _rpc(name: str, params: dict[str, Any]) -> Any:
    from database import get_supabase_async

    client = await get_supabase_async()
    resp = await asyncio.wait_for(_run(client.rpc(name, params)), RPC_TIMEOUT_SECONDS)
    return resp.data


async def reserve(user_id: str, kind: str, request_key: str,
                  env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """FR-003/004: atomically reserve one turn plus the per-provider budget.
    Fail-closed: any RPC/shape problem is TrialUnavailable (503), never a
    provider call. request_key must already be a valid UUIDv4."""
    if valid_request_key(request_key) is None:
        raise ValueError("request_key must be a UUIDv4")
    limits = build_limits(kind, env)
    try:
        data = await _rpc("fn_trial_reserve", {"p_user_id": user_id, "p_kind": kind,
                                               "p_request_key": request_key, "p_limits": limits})
    except Exception as exc:  # noqa: BLE001
        logger.warning("[trial] reserve rpc failed: %s", type(exc).__name__)
        raise TrialUnavailable("reserve failed") from exc
    if isinstance(data, list) and len(data) == 1:
        data = data[0]
    if not isinstance(data, dict) or "granted" not in data:
        raise TrialUnavailable("reserve shape")
    if data["granted"] is not True:
        raise TrialRefused(str(data.get("reason") or "refused"), data)
    return data


async def settle(user_id: str, reservation_id: str, outcome: str,
                 actual_anthropic_usd: float | None, actual_openai_usd: float | None) -> None:
    """Close a reservation. outcome: 'settled' counts the turn, 'timeout_settled'
    counts it after a timeout past the send, 'released' returns it. A NULL actual means the provider cost what was reserved (the
    function bounds the ledger at the hold). Callers retry on TrialUnavailable
    but must re-read state on reservation_not_found (second settle)."""
    if outcome not in SETTLE_OUTCOMES:
        raise ValueError("unknown settle outcome")
    try:
        await _rpc("fn_trial_settle", {"p_user_id": user_id, "p_reservation_id": reservation_id,
                                       "p_outcome": outcome,
                                       "p_actual_anthropic_usd": actual_anthropic_usd,
                                       "p_actual_openai_usd": actual_openai_usd})
    except Exception as exc:  # noqa: BLE001
        if "reservation_not_found" in str(exc) or "P0002" in str(exc):
            # A second settle (or one for another user's/closed reservation):
            # not retryable, the caller re-reads the reservation state.
            raise TrialRefused("reservation_not_found") from exc
        raise TrialUnavailable("settle failed") from exc
