"""Shared deduplicated warning writer for backend `error_logs`.

Extracted from `services.row_growth_alert._alert_once` so background loop
health alerts reuse the exact same SELECT-then-INSERT per-UTC-day pattern
without duplicating DB code.
"""

from __future__ import annotations

from typing import Any

from database import supabase_admin

DEFAULT_ALERT_URL = "/internal/alert"


def alert_once(
    key: str,
    day_start_iso: str,
    message: str,
    extra: dict[str, Any],
    *,
    url: str = DEFAULT_ALERT_URL,
    db: Any | None = None,
) -> bool:
    """Insert one warning into `error_logs` unless `key` is already there today."""
    client = supabase_admin if db is None else db
    existing = (
        client.table("error_logs")
        .select("id")
        .gte("occurred_at", day_start_iso)
        .eq("request_id", key)
        .limit(1)
        .execute()
    ).data or []
    if existing:
        return False
    client.table("error_logs").insert({
        "level": "warning",
        "source": "backend",
        "message": message[:1000],
        "url": url,
        "request_id": key,
        "extra": extra,
    }).execute()
    return True
