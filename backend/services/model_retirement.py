"""Provider model retirement table and pre-call guard (AUDIODEPR-0051 FR-015).

Pure definitions: nothing here calls a provider or the network.  Adapters
(STT: AUDIODEPR-0051 T002/T006, TTS: T008) call :func:`guard_model` before they
send a request so a model that the provider has already switched off is never
requested.

Behaviour (spec FR-015):
* From ``WARN_WINDOW_DAYS`` days before the retirement date, a configured model
  logs one ``[model_retirement]`` warning per process per day.
* From the retirement date (00:00 UTC) the model is blocked:
  :func:`guard_model` raises :class:`ModelRetiredError`.  The adapter decides
  what that means (fallback STT: skip; TTS: treat as ``off``; primary STT:
  ``config_invalid`` + 502).
* A model that is not in the table is never blocked or warned about.

Dates come from https://developers.openai.com/api/docs/deprecations ("Upcoming deprecations" table, re-read 2026-11-30; first read
2026-11-10, see specs/0051-openai-tts-stt-deprecation/spec.md, "Problem"):
section "2026-10-01: Text-to-speech models" and section
"2026-08-26: Transcription models".  Re-check that page before changing a row.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

logger = logging.getLogger(__name__)

WARN_WINDOW_DAYS = 30

_DEPRECATIONS_URL = "https://developers.openai.com/api/docs/deprecations"

_TTS_RETIRES = date(2027, 1, 6)
_STT_RETIRES = date(2027, 2, 26)
# Dated snapshot with its own earlier shutdown (replacement: the 2025-12-15 snapshot).
_MINI_TRANSCRIBE_0320_RETIRES = date(2027, 1, 20)


@dataclass(frozen=True)
class Retirement:
    model: str
    retires_on: date  # first day (UTC) the provider no longer serves the model
    replacement: str
    source_url: str


@dataclass(frozen=True)
class RetirementStatus:
    model: str
    state: str  # "ok" | "warn" | "retired"
    retires_on: date | None = None
    days_left: int | None = None
    replacement: str | None = None
    reason: str = ""


class ModelRetiredError(RuntimeError):
    """Raised by :func:`guard_model` for a model past its retirement date."""

    def __init__(self, status: RetirementStatus):
        super().__init__(status.reason)
        self.status = status


def _rows(models: tuple[str, ...], retires_on: date, replacement: str) -> dict[str, Retirement]:
    return {m: Retirement(m, retires_on, replacement, _DEPRECATIONS_URL) for m in models}


RETIREMENTS: dict[str, Retirement] = {
    **_rows(
        ("tts-1", "tts-1-hd", "gpt-4o-mini-tts",
         "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"),
        _TTS_RETIRES,
        "gpt-realtime-2.1-mini",
    ),
    **_rows(
        ("whisper-1", "gpt-4o-transcribe", "gpt-4o-mini-transcribe",
         "gpt-4o-mini-transcribe-2025-12-15", "gpt-4o-transcribe-diarize"),
        _STT_RETIRES,
        "gpt-transcribe",
    ),
    **_rows(
        ("gpt-4o-mini-transcribe-2025-03-20",),
        _MINI_TRANSCRIBE_0320_RETIRES,
        "gpt-4o-mini-transcribe-2025-12-15",
    ),
}

# (model, date) pairs already warned about by this process.
_warned: set[tuple[str, date]] = set()


def _today_utc(now: datetime | date | None) -> date:
    if now is None:
        return datetime.now(timezone.utc).date()
    if isinstance(now, datetime):
        if now.tzinfo is not None:
            now = now.astimezone(timezone.utc)
        return now.date()
    return now


def retirement_status(model: str | None, now: datetime | date | None = None) -> RetirementStatus:
    """Classify ``model`` at ``now`` (default: current UTC time). No logging."""
    key = (model or "").strip()
    row = RETIREMENTS.get(key)
    if row is None:
        return RetirementStatus(model=key, state="ok")
    days_left = (row.retires_on - _today_utc(now)).days
    if days_left <= 0:
        return RetirementStatus(
            model=key, state="retired", retires_on=row.retires_on, days_left=days_left,
            replacement=row.replacement,
            reason=(f"model {key} was retired by the provider on {row.retires_on.isoformat()}; "
                    f"use {row.replacement}"),
        )
    if days_left <= WARN_WINDOW_DAYS:
        return RetirementStatus(
            model=key, state="warn", retires_on=row.retires_on, days_left=days_left,
            replacement=row.replacement,
            reason=(f"model {key} is retired by the provider on {row.retires_on.isoformat()} "
                    f"({days_left} days left); replacement {row.replacement}"),
        )
    return RetirementStatus(model=key, state="ok", retires_on=row.retires_on,
                            days_left=days_left, replacement=row.replacement)


def guard_model(model: str | None, now: datetime | date | None = None) -> RetirementStatus:
    """Call before a provider request.

    Logs ``[model_retirement]`` once per model per day inside the warning
    window, and raises :class:`ModelRetiredError` once the model is retired.
    """
    status = retirement_status(model, now)
    today = _today_utc(now)
    if status.state == "warn":
        if (status.model, today) not in _warned:
            _warned.add((status.model, today))
            logger.warning("[model_retirement] %s", status.reason)
    elif status.state == "retired":
        logger.error("[model_retirement] blocked call: %s", status.reason)
        raise ModelRetiredError(status)
    return status


def is_retired(model: str | None, now: datetime | date | None = None) -> bool:
    return retirement_status(model, now).state == "retired"
