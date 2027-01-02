"""
services.grading_orchestrator — Sprint 14.3

The retry + fallback chain that sits between :mod:`services.claude_grader`
and the concrete LLM providers. Honors Andy's locks:

  L1  Order: Claude Haiku 4.5 → Gemini 2.5 → Claude Sonnet 4.6
  L2  Retry on transient: 5xx / 429 / 529 / network / timeout
  L3  Don't retry on permanent: 4xx / auth / validation / refusal
  L4  1 retry per provider with exponential backoff + ±25 % jitter
  L6  Silent to the user — orchestration is invisible until everything
      fails (then L8: existing "AI tạm thời không khả dụng" stub)
  L7  Telemetry: one :class:`FallbackEvent` per attempt, returned to
      the caller for persistence in `grading_events` (migration 073)

The orchestrator owns *transport-level* resilience. JSON parsing,
schema validation, and post-processing all stay in
:mod:`services.claude_grader` — that layer can retry the orchestrator
with a corrective prompt when the LLM's output doesn't parse, and the
orchestrator transparently does its full chain again.
"""

from __future__ import annotations

import asyncio
import logging
import random
import time
from typing import Sequence

from .grading_providers import (
    AbstractGradingProvider,
    AllProvidersFailedError,
    NonRetryableError,
    RetryableError,
)
from .grading_providers.errors import FallbackEvent

logger = logging.getLogger(__name__)


# L1 — locked provider order. This stays Haiku-first and is used by the
# *off-topic judge* (a cheap binary task that must not incur grader-tier cost).
DEFAULT_PROVIDER_ORDER: tuple[str, ...] = (
    "claude_haiku",
    "gemini",
    "claude_sonnet",
)

# Audit 2026-07-02 — the *grader* uses a configurable primary model
# (settings.SPEAKING_GRADING_MODEL, registered under "grading_primary" by
# build_default) and falls back to the Anthropic chain. The judge keeps the
# DEFAULT order above, so upgrading the grader never touches judge cost.
# "grading_primary" is skipped gracefully (a FallbackEvent, then next provider)
# when it isn't configured — e.g. SPEAKING_GRADING_MODEL="" or the matching key
# is missing — so the chain degrades to Haiku → Sonnet.
GRADING_PROVIDER_ORDER: tuple[str, ...] = (
    "grading_primary",
    "claude_haiku",
    "claude_sonnet",
)

# Anthropic slot (services.ai_router). Prepended to the grader order when the
# speaking_grading order puts "anthropic" before "gemini" (the existing chain
# then follows unchanged as the fallback), appended when it comes after.
ANTHROPIC_PRIMARY_SLOT = "anthropic_primary"


def grading_provider_order(settings_obj=None) -> tuple[str, ...]:
    """Effective Speaking grader order for the current configuration."""
    from services import ai_router

    position = ai_router.anthropic_position("speaking_grading", "gemini", settings_obj)
    if position == "first":
        return (ANTHROPIC_PRIMARY_SLOT, *GRADING_PROVIDER_ORDER)
    if position == "after":
        return (*GRADING_PROVIDER_ORDER, ANTHROPIC_PRIMARY_SLOT)
    return GRADING_PROVIDER_ORDER


# L4 — retry policy. The +1 is the original attempt; we retry exactly
# once on transient errors before escalating to the next provider.
RETRY_ATTEMPTS_PER_PROVIDER = 1
INITIAL_BACKOFF_SECONDS = 1.0
JITTER_RATIO = 0.25
PROVIDER_ATTEMPT_TIMEOUT_SECONDS = 45.0
TOTAL_GRADING_TIMEOUT_SECONDS = 120.0


class GradingOrchestrator:
    """Holds a map of provider_name → provider instance and exposes
    :meth:`invoke` that walks the fallback chain.

    Construction is pure (no I/O); inject providers in tests via the
    `providers=` mapping. Production callers use :func:`build_default`
    which reads :mod:`config.settings` to construct adapters lazily.
    """

    def __init__(
        self,
        providers: dict[str, AbstractGradingProvider],
        *,
        feature: str | None = None,
    ):
        self._providers = dict(providers)
        # AIOPS-0024 — when set, non-success attempts are written to the
        # routing-layer failure log (ai_provider_failures).
        self._feature = feature

    @property
    def providers(self) -> dict[str, AbstractGradingProvider]:
        return dict(self._providers)

    async def invoke(
        self,
        system_prompt: str,
        user_message: str,
        **kwargs,
    ) -> tuple[str, list[FallbackEvent]]:
        """Walk `order`; return ``(raw_text, events)`` on first success.

        Raises :class:`AllProvidersFailedError` (carrying the events
        list) if every provider in `order` exhausts its retries.
        """
        from services.rate_limit import enforce_ai_kill_switch

        enforce_ai_kill_switch(self._feature or "speaking_grading")
        events: list[FallbackEvent] = []
        cancelled = False
        try:
            return await self._walk(events, system_prompt, user_message, **kwargs)
        except asyncio.CancelledError:
            cancelled = True
            raise
        finally:
            self._record_failures(events, cancelled=cancelled)

    def _record_failures(self, events: list[FallbackEvent], *, cancelled: bool = False) -> None:
        """One failure-log row per non-success attempt (AIOPS-0024 FR-007).

        Outcome: ``retry`` when the next attempt is the same slot,
        ``fallback`` when another slot follows, ``final`` when none does.
        A cancelled call never ran to its end, so its last error is recorded as
        the step the chain was moving to, not as ``final``.
        """
        if not self._feature:
            return
        from services import ai_failure_log

        for index, event in enumerate(events):
            if event.outcome == "success":
                continue
            following = events[index + 1] if index + 1 < len(events) else None
            if following is not None and following.provider == event.provider:
                outcome = "retry"
            elif following is not None:
                outcome = "fallback"
            elif cancelled:
                retries = getattr(
                    self._providers.get(event.provider), "retry_attempts", RETRY_ATTEMPTS_PER_PROVIDER,
                )
                will_retry = event.outcome == "retryable_error" and event.attempt < retries
                outcome = "retry" if will_retry else "fallback"
            else:
                outcome = "final"
            provider = self._providers.get(event.provider)
            model = (getattr(provider, "model", None) or getattr(provider, "model_name", None)
                     if provider is not None else None)
            ai_failure_log.record(
                feature=self._feature,
                provider=ai_failure_log.provider_for(event.provider, model),
                model=model,
                route_slot=event.provider,
                attempt=event.attempt,
                error_type=ai_failure_log.normalize_error_type(event.error_status, event.error_type),
                error_code=event.error_status or event.error_type,
                outcome=outcome,
            )

    async def _walk(
        self,
        events: list[FallbackEvent],
        system_prompt: str,
        user_message: str,
        *,
        user_id: str | None = None,
        session_id: str | None = None,
        order: Sequence[str] = DEFAULT_PROVIDER_ORDER,
        sleep: callable = asyncio.sleep,   # injectable for tests
        attempt_timeout_seconds: float = PROVIDER_ATTEMPT_TIMEOUT_SECONDS,
        total_timeout_seconds: float = TOTAL_GRADING_TIMEOUT_SECONDS,
        max_total_timeout_seconds: float | None = None,
    ) -> tuple[str, list[FallbackEvent]]:
        # The Anthropic-primary slot runs ahead of the existing chain; its one
        # attempt gets its own time so the chain keeps its original budget.
        slot = self._providers.get(ANTHROPIC_PRIMARY_SLOT)
        if slot is not None and ANTHROPIC_PRIMARY_SLOT in order:
            total_timeout_seconds += attempt_timeout_seconds
        if max_total_timeout_seconds is not None:
            total_timeout_seconds = min(total_timeout_seconds, max(0.0, float(max_total_timeout_seconds)))
        deadline = time.monotonic() + total_timeout_seconds

        for idx, provider_name in enumerate(order):
            provider = self._providers.get(provider_name)
            if provider is None:
                logger.warning(
                    "[orchestrator] provider '%s' not configured — skipping",
                    provider_name,
                )
                events.append(FallbackEvent(
                    provider=provider_name,
                    attempt=0,
                    outcome="non_retryable",
                    latency_ms=0,
                    error_status="not_configured",
                    error_type="ProviderMissing",
                ))
                continue

            has_following_provider = any(
                self._providers.get(next_name) is not None for next_name in order[idx + 1:]
            )
            retries = getattr(provider, "retry_attempts", RETRY_ATTEMPTS_PER_PROVIDER)
            for attempt in range(retries + 1):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    events.append(FallbackEvent(
                        provider=provider_name,
                        attempt=attempt,
                        outcome="retryable_error",
                        latency_ms=0,
                        error_status="total_timeout",
                        error_type="TimeoutError",
                    ))
                    raise AllProvidersFailedError(events=events)
                attempt_limit = min(attempt_timeout_seconds, remaining)
                reserve_active = (
                    max_total_timeout_seconds is not None
                    and has_following_provider
                    and provider_name == order[0]
                )
                if reserve_active:
                    from services.speaking_submission import GRADING_FALLBACK_RESERVE_SECONDS
                    reserved_limit = remaining - GRADING_FALLBACK_RESERVE_SECONDS
                    if reserved_limit <= 0:
                        logger.info(
                            "[orchestrator] %s reserve reached (%.1fs left) — escalating",
                            provider_name, remaining,
                        )
                        break
                    attempt_limit = min(attempt_limit, reserved_limit)
                start = time.monotonic()
                try:
                    async with asyncio.timeout(attempt_limit):
                        raw = await provider.invoke(
                            system_prompt,
                            user_message,
                            user_id=user_id,
                            session_id=session_id,
                        )
                except TimeoutError as exc:
                    events.append(FallbackEvent(
                        provider=provider_name,
                        attempt=attempt,
                        outcome="retryable_error",
                        latency_ms=int((time.monotonic() - start) * 1000),
                        error_status="timeout",
                        error_type=type(exc).__name__,
                    ))
                    if attempt < retries:
                        backoff = INITIAL_BACKOFF_SECONDS * (2 ** attempt)
                        jitter = backoff * JITTER_RATIO * (random.random() * 2 - 1)
                        retry_budget = max(0.0, deadline - time.monotonic())
                        if reserve_active:
                            retry_budget = max(0.0, retry_budget - GRADING_FALLBACK_RESERVE_SECONDS)
                            if retry_budget <= 0:
                                logger.info(
                                    "[orchestrator] %s reserve reached before retry — escalating",
                                    provider_name,
                                )
                                break
                        delay = min(max(0.0, backoff + jitter), retry_budget)
                        logger.info(
                            "[orchestrator] %s exceeded %.1fs — backoff %.2fs (attempt %d/%d)",
                            provider_name, attempt_limit, delay,
                            attempt + 1, RETRY_ATTEMPTS_PER_PROVIDER,
                        )
                        await sleep(delay)
                        continue
                    logger.info(
                        "[orchestrator] %s timeout budget exhausted — escalating",
                        provider_name,
                    )
                    break
                except NonRetryableError as exc:
                    events.append(FallbackEvent(
                        provider=provider_name,
                        attempt=attempt,
                        outcome="non_retryable",
                        latency_ms=int((time.monotonic() - start) * 1000),
                        error_status=str(exc.status) if exc.status is not None else None,
                        error_type=type(exc.original).__name__ if exc.original else "NonRetryableError",
                    ))
                    logger.info(
                        "[orchestrator] %s NonRetryable status=%s — escalating",
                        provider_name, exc.status,
                    )
                    break  # skip remaining retries for this provider
                except RetryableError as exc:
                    events.append(FallbackEvent(
                        provider=provider_name,
                        attempt=attempt,
                        outcome="retryable_error",
                        latency_ms=int((time.monotonic() - start) * 1000),
                        error_status=str(exc.status) if exc.status is not None else None,
                        error_type=type(exc.original).__name__ if exc.original else "RetryableError",
                    ))
                    if attempt < retries:
                        backoff = INITIAL_BACKOFF_SECONDS * (2 ** attempt)
                        jitter = backoff * JITTER_RATIO * (random.random() * 2 - 1)
                        delay = max(0.0, backoff + jitter)
                        logger.info(
                            "[orchestrator] %s Retryable status=%s — backoff %.2fs (attempt %d/%d)",
                            provider_name, exc.status, delay,
                            attempt + 1, RETRY_ATTEMPTS_PER_PROVIDER,
                        )
                        await sleep(min(delay, max(0.0, deadline - time.monotonic())))
                        continue
                    logger.info(
                        "[orchestrator] %s Retryable budget exhausted — escalating",
                        provider_name,
                    )
                    break
                else:
                    events.append(FallbackEvent(
                        provider=provider_name,
                        attempt=attempt,
                        outcome="success",
                        latency_ms=int((time.monotonic() - start) * 1000),
                    ))
                    logger.info(
                        "[orchestrator] served_by=%s model=%s attempt=%d",
                        provider_name,
                        getattr(provider, "model", None) or getattr(provider, "model_name", None),
                        attempt,
                    )
                    return raw, events

        raise AllProvidersFailedError(events=events)


def build_default(
    settings_obj,
    *,
    feature: str = "speaking_grading",
    operation: str = "grade_response",
) -> GradingOrchestrator:
    """Construct the production orchestrator from a settings-like object.

    Tolerant of missing keys: if `GEMINI_API_KEY` is empty, the Gemini
    slot is skipped and the chain degrades to Haiku → Sonnet (Order C
    from the commission). The orchestrator logs every missing-provider
    skip as a FallbackEvent so the gap is auditable.
    """
    from .grading_providers.claude import (
        ClaudeHaikuProvider,
        ClaudeProvider,
        ClaudeSonnetProvider,
    )
    from .grading_providers.gemini import GeminiProvider

    providers: dict[str, AbstractGradingProvider] = {}
    anthropic_key = getattr(settings_obj, "ANTHROPIC_API_KEY", "") or ""
    gemini_key    = getattr(settings_obj, "GEMINI_API_KEY", "")    or ""

    if anthropic_key:
        providers["claude_haiku"] = ClaudeHaikuProvider(
            api_key=anthropic_key, usage_feature=feature, usage_operation=operation,
        )
        providers["claude_sonnet"] = ClaudeSonnetProvider(
            api_key=anthropic_key, usage_feature=feature, usage_operation=operation,
        )
    if gemini_key:
        providers["gemini"] = GeminiProvider(
            api_key=gemini_key, usage_feature=feature, usage_operation=operation,
        )

    # Audit 2026-07-02 — register the configurable grader primary. Routed by
    # model-id prefix so a single env knob (SPEAKING_GRADING_MODEL) can select a
    # Gemini or Claude model for the grader without touching provider wiring.
    grading_model = (getattr(settings_obj, "SPEAKING_GRADING_MODEL", "") or "").strip()
    primary = _build_grading_primary(
        grading_model, anthropic_key, gemini_key,
        feature=feature, operation=operation,
    )
    if primary is not None:
        providers["grading_primary"] = primary

    from services import ai_router

    if feature == "speaking_grading" and ai_router.anthropic_position(
        "speaking_grading", "gemini", settings_obj,
    ):
        # Room for four Vietnamese feedback blocks + improved_response; the cap
        # only bounds output, cost follows the actual length.
        claude_primary = ClaudeProvider(
            api_key=anthropic_key, max_tokens=4096,
            usage_feature=feature, usage_operation=operation,
        )
        claude_primary.model = ai_router.anthropic_model("speaking_grading", settings_obj)
        claude_primary.provider_name = ANTHROPIC_PRIMARY_SLOT
        # One attempt: on 429/5xx/timeout go straight to the existing chain.
        claude_primary.retry_attempts = 0
        providers[ANTHROPIC_PRIMARY_SLOT] = claude_primary

    # AIOPS-0024 FR-007 covers the Speaking grading chain; other users of this
    # orchestrator (the off-topic judge) keep their grading_events telemetry only.
    return GradingOrchestrator(
        providers, feature=feature if feature == "speaking_grading" else None,
    )


def _build_grading_primary(
    model_id: str,
    anthropic_key: str,
    gemini_key: str,
    *,
    feature: str = "speaking_grading",
    operation: str = "grade_response",
) -> AbstractGradingProvider | None:
    """Construct the grader's primary provider from a model id.

    Returns ``None`` when the model id is empty or its provider key is missing —
    the orchestrator then skips "grading_primary" (logging a FallbackEvent) and
    the grader degrades to the Haiku → Sonnet fallback chain. Kept module-level
    so the prefix routing is unit-testable without settings.
    """
    if not model_id:
        return None

    from .grading_providers.claude import ClaudeProvider
    from .grading_providers.gemini import GeminiProvider

    lowered = model_id.lower()
    if lowered.startswith(("claude", "anthropic")):
        if not anthropic_key:
            logger.warning(
                "[orchestrator] SPEAKING_GRADING_MODEL=%s needs ANTHROPIC_API_KEY "
                "— falling back to Haiku chain", model_id,
            )
            return None
        provider = ClaudeProvider(
            api_key=anthropic_key,
            usage_feature=feature,
            usage_operation=operation,
        )
        provider.model = model_id
        provider.provider_name = "grading_primary"
        return provider

    if lowered.startswith("gemini"):
        if not gemini_key:
            logger.warning(
                "[orchestrator] SPEAKING_GRADING_MODEL=%s needs GEMINI_API_KEY "
                "— falling back to Haiku chain", model_id,
            )
            return None
        provider = GeminiProvider(
            api_key=gemini_key,
            model_name=model_id,
            usage_feature=feature,
            usage_operation=operation,
        )
        provider.provider_name = "grading_primary"
        return provider

    logger.warning(
        "[orchestrator] SPEAKING_GRADING_MODEL=%s has an unrecognized prefix "
        "(expected claude-*/anthropic-*/gemini-*) — falling back to Haiku chain",
        model_id,
    )
    return None
