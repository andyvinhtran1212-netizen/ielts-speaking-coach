"""1098 · D-1429 (Commit 1): runtime switch ``ai_budget_guard`` (default OFF),
lazy estimator callable, ``guard_sync``, and admin ``AI_KILL_SWITCH`` checks."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from types import SimpleNamespace

import pytest

from services import ai_budget, ai_budget_config, d1_content_gen, runtime_flags, vocab_enrichment
from services.ai_budget import AIBudgetRefused
from services.rate_limit import PaidAIQuotaRefused


class _FakeQuery:
    def __init__(self, rows=None, error: Exception | None = None):
        self._rows = rows if rows is not None else []
        self._error = error

    def select(self, *_a, **_kw):
        return self

    def eq(self, *_a, **_kw):
        return self

    def limit(self, *_a, **_kw):
        return self

    async def execute(self):
        if self._error is not None:
            raise self._error
        return SimpleNamespace(data=self._rows)


class _FakeAsyncClient:
    def __init__(self, rows=None, error: Exception | None = None):
        self._rows = rows
        self._error = error
        self.calls = 0

    def table(self, name: str):
        assert name == "runtime_flags"
        self.calls += 1
        return _FakeQuery(self._rows, self._error)


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    runtime_flags.clear_cache()
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    monkeypatch.setattr(ai_budget_config._settings_source(), "AI_BUDGET_MODE", "", raising=False)
    for scope in ai_budget_config.SCOPES:
        monkeypatch.setattr(
            ai_budget_config._settings_source(),
            ai_budget_config.env_var_for(scope),
            "",
            raising=False,
        )
    yield
    runtime_flags.clear_cache()


def _install_flag_client(monkeypatch, rows=None, error: Exception | None = None) -> _FakeAsyncClient:
    import database

    client = _FakeAsyncClient(rows=rows, error=error)

    async def _get():
        return client

    monkeypatch.setattr(database, "get_supabase_async", _get)
    return client


def test_flag_missing_row_and_error_default_off_with_log(monkeypatch, caplog):
    # Missing row -> OFF (False), cached for 15 s.
    client = _install_flag_client(monkeypatch, rows=[])
    assert asyncio.run(ai_budget.is_guard_enabled()) is False
    assert asyncio.run(ai_budget.is_guard_enabled()) is False
    assert client.calls == 1

    # Error reading flag -> OFF (False) with warning log (not cached).
    runtime_flags.clear_cache()
    _install_flag_client(monkeypatch, error=RuntimeError("db down"))
    with caplog.at_level(logging.WARNING):
        assert asyncio.run(ai_budget.is_guard_enabled()) is False
    assert "ai_budget_guard" in caplog.text

    # Enabled row -> ON (True).
    runtime_flags.clear_cache()
    _install_flag_client(monkeypatch, rows=[{"enabled": True}])
    assert asyncio.run(ai_budget.is_guard_enabled()) is True


@pytest.mark.parametrize(
    "provider,model",
    [
        ("anthropic", "claude-sonnet-5-5"),
        ("openai", "whisper-1"),
        ("azure", "pronunciation"),
        ("google", "gemini-3.8-flash"),
    ],
)
@pytest.mark.parametrize("mode", [None, "shadow"])
def test_switch_off_allows_all_providers_with_missing_rpc_and_zero_calls(monkeypatch, provider, model, mode):
    """Replays kem-lo24/bud.txt with switch OFF: 0 RPCs, all 4 providers succeed."""
    _install_flag_client(monkeypatch, rows=[])
    rpc_calls = []

    async def _missing_rpc(name, params):
        rpc_calls.append((name, params))
        raise RuntimeError("function public.fn_ai_budget_reserve does not exist")

    monkeypatch.setattr(ai_budget, "_rpc", _missing_rpc)

    async def _run():
        async with ai_budget.guard(
            provider, model, "speaking_grading", 0.01, request_key="k", mode=mode,
        ) as lease:
            assert lease.recorded is False
            assert lease.reservation.decision == "guard_disabled"

    asyncio.run(_run())
    assert rpc_calls == []


def test_switch_off_skips_callable_estimator_for_unpriced_model_and_keeps_errors(monkeypatch):
    _install_flag_client(monkeypatch, rows=[])
    rpc_calls = []
    est_calls = []

    async def _missing_rpc(name, params):
        rpc_calls.append(name)
        raise RuntimeError("function public.fn_ai_budget_reserve does not exist")

    monkeypatch.setattr(ai_budget, "_rpc", _missing_rpc)

    def _boom_estimator():
        est_calls.append(1)
        raise AIBudgetRefused("config_invalid", scope="google", detail="no_estimate:unpriced")

    class _ProviderErr(RuntimeError):
        status_code = 429

    async def _run():
        # Normal body succeeds without calling estimator.
        async with ai_budget.guard(
            "google", "unpriced-model-x", "f", _boom_estimator, request_key="k1",
        ) as lease:
            assert lease.recorded is False
        # Provider error propagates unchanged with 0 close_scope RPCs.
        with pytest.raises(_ProviderErr):
            async with ai_budget.guard(
                "google", "unpriced-model-x", "f", _boom_estimator, request_key="k2",
            ):
                raise _ProviderErr("prepayment credits are depleted")

    asyncio.run(_run())
    assert est_calls == []
    assert rpc_calls == []


def test_guard_sync_off_runs_body_without_rpc_or_estimator(monkeypatch):
    import database

    monkeypatch.setattr(
        database,
        "thread_supabase_admin",
        lambda: SimpleNamespace(table=lambda _n: SimpleNamespace(
            select=lambda *_a: SimpleNamespace(
                eq=lambda *_a: SimpleNamespace(
                    limit=lambda *_a: SimpleNamespace(execute=lambda: SimpleNamespace(data=[]))
                )
            )
        )),
    )
    rpc_calls = []
    est_calls = []

    async def _missing_rpc(name, params):
        rpc_calls.append(name)
        raise RuntimeError("function public.fn_ai_budget_reserve does not exist")

    monkeypatch.setattr(ai_budget, "_rpc", _missing_rpc)

    def _est():
        est_calls.append(1)
        raise AIBudgetRefused("config_invalid", scope="google")

    entered = []
    with ai_budget.guard_sync("google", "unpriced", "f", _est, request_key="ks") as lease:
        entered.append(lease.recorded)

    assert entered == [False]
    assert est_calls == []
    assert rpc_calls == []


def test_guard_sync_on_bounds_hung_rpc(monkeypatch):
    import database

    monkeypatch.setattr(ai_budget, "RPC_TIMEOUT_SECONDS", 0.1)
    runtime_flags.clear_cache()

    def _fake_thread_client():
        class _Table:
            def select(self, *_a):
                return self

            def eq(self, *_a):
                return self

            def limit(self, *_a):
                return self

            def execute(self):
                return SimpleNamespace(data=[{"enabled": True}])

        class _RpcCall:
            def execute(self):
                time.sleep(0.5)
                return SimpleNamespace(data={"granted": True})

        return SimpleNamespace(
            table=lambda _n: _Table(),
            rpc=lambda _n, _p: _RpcCall(),
        )

    monkeypatch.setattr(database, "thread_supabase_admin", _fake_thread_client)

    t0 = time.monotonic()
    with pytest.raises(AIBudgetRefused) as exc_info:
        with ai_budget.guard_sync("openai", "whisper-1", "stt", 0.01, request_key="hung"):
            raise AssertionError("body must not run")
    elapsed = time.monotonic() - t0
    assert exc_info.value.reason == "budget_unavailable"
    assert elapsed < 0.45


def test_kill_switch_stops_guard_guard_sync_and_both_admin_gemini_paths(monkeypatch):
    _install_flag_client(monkeypatch, rows=[])
    monkeypatch.setenv("AI_KILL_SWITCH", "true")

    # 1. guard (switch OFF) refuses before body.
    async def _try_async():
        async with ai_budget.guard("google", "gemini-2.5-flash", "f", 0.01, request_key="ka"):
            raise AssertionError("must not enter")

    with pytest.raises(AIBudgetRefused) as exc_a:
        asyncio.run(_try_async())
    assert exc_a.value.reason == "kill_switch"

    # 2. guard_sync (switch OFF) refuses before body.
    with pytest.raises(AIBudgetRefused) as exc_s:
        with ai_budget.guard_sync("google", "gemini-2.5-flash", "f", 0.01, request_key="ks"):
            raise AssertionError("must not enter")
    assert exc_s.value.reason == "kill_switch"

    # 3. Both admin Gemini paths refuse with 0 generate_content calls.
    calls = []

    class _FakeModel:
        def __init__(self, *a, **kw):
            pass

        def generate_content(self, *a, **kw):
            calls.append("gemini")
            raise AssertionError("Gemini must not be called")

    monkeypatch.setattr(d1_content_gen.genai, "GenerativeModel", _FakeModel)
    monkeypatch.setattr(vocab_enrichment.genai, "GenerativeModel", _FakeModel)

    with pytest.raises(d1_content_gen.GeminiBatchError) as exc_d1:
        d1_content_gen._generate_single_chunk(["apple"])
    assert isinstance(exc_d1.value.__cause__, PaidAIQuotaRefused)
    with pytest.raises(vocab_enrichment.VocabEnrichmentError) as exc_ve:
        vocab_enrichment._enrich_single_chunk(["apple"])
    assert isinstance(exc_ve.value.__cause__, PaidAIQuotaRefused)
    assert calls == []


def test_switch_on_shadow_reserves_once_and_cancel_does_not_double_settle(monkeypatch):
    _install_flag_client(monkeypatch, rows=[{"enabled": True}])
    calls = []

    async def _fake_rpc(name, params):
        calls.append(name)
        if name == "fn_ai_budget_reserve":
            return {
                "granted": True,
                "replay": False,
                "reservations": [
                    {
                        "id": str(uuid.uuid4()),
                        "line_no": 1,
                        "provider": "openai",
                        "estimate_usd": 0.01,
                    }
                ],
            }
        return {"status": "settled"}

    monkeypatch.setattr(ai_budget, "_rpc", _fake_rpc)

    # Normal shadow call: 1 reserve + 1 settle.
    async def _ok():
        async with ai_budget.guard(
            "openai", "whisper-1", "stt", lambda: 0.01, request_key="ok1", mode="shadow",
        ) as lease:
            assert lease.recorded is True
            lease.settle(0.005)

    asyncio.run(_ok())
    assert calls == ["fn_ai_budget_reserve", "fn_ai_budget_settle"]

    # Cancelled mid-body: 1 reserve, 0 settle RPCs from cancelled task (sweeper settles once).
    calls.clear()

    async def _cancel():
        async with ai_budget.guard(
            "openai", "whisper-1", "stt", lambda: 0.01, request_key="c1", mode="shadow",
        ):
            raise asyncio.CancelledError()

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(_cancel())
    assert calls == ["fn_ai_budget_reserve"]


def _unpriced():
    return ai_budget.estimate("google", "unpriced-model-x", input_text="p", max_tokens=10)


@pytest.mark.parametrize("sync", [False, True])
def test_switch_on_shadow_lets_an_unpriced_model_through(monkeypatch, sync):
    """Shadow only observes: an estimate that cannot be computed must not block the learner."""
    rpc_calls = []

    async def _rpc(name, params):
        rpc_calls.append(name)

    async def _on():
        return True

    monkeypatch.setattr(ai_budget, "is_guard_enabled", _on)
    monkeypatch.setattr(ai_budget, "_rpc", _rpc)
    args = ("google", "unpriced-model-x", "f", _unpriced)

    if sync:
        with ai_budget.guard_sync(*args, request_key="u", mode="shadow") as lease:
            decision = lease.reservation.decision
    else:
        async def _run():
            async with ai_budget.guard(*args, request_key="u", mode="shadow") as lease:
                return lease.reservation.decision
        decision = asyncio.run(_run())
    assert decision == "would_refuse" and rpc_calls == []


def test_switch_on_enforce_still_refuses_an_unpriced_model(monkeypatch):
    async def _on():
        return True

    monkeypatch.setattr(ai_budget, "is_guard_enabled", _on)

    async def _run():
        async with ai_budget.guard("google", "unpriced-model-x", "f", _unpriced,
                                   request_key="u", mode="enforce"):
            raise AssertionError("must not enter")

    with pytest.raises(AIBudgetRefused) as err:
        asyncio.run(_run())
    assert err.value.reason == "config_invalid" and err.value.scope == "google"


def test_admin_d1_batch_answers_the_kill_switch_as_paused(monkeypatch, caplog):
    from fastapi import HTTPException
    from routers import exercises

    async def _admin(_authorization):
        return {"id": "admin"}

    monkeypatch.setattr(exercises, "require_admin", _admin)
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    body = exercises.AdminGenerateBatchRequest(words=["apple"], count=1)
    with caplog.at_level(logging.WARNING):
        with pytest.raises(HTTPException) as err:
            asyncio.run(exercises.admin_generate_d1_batch(body, authorization="Bearer x"))
    assert err.value.status_code == 502
    assert "AI is paused (AI_KILL_SWITCH)" in caplog.text


def test_admin_vocab_backfill_stops_quietly_on_the_kill_switch(monkeypatch, caplog):
    from routers.admin import vocab

    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    monkeypatch.setattr(vocab, "_backfill_select_candidates",
                        lambda *_a: [{"id": "v1", "headword": "apple"}])
    with caplog.at_level(logging.WARNING):
        vocab._backfill_run("job", 10)
    assert "AI is paused (AI_KILL_SWITCH)" in caplog.text


def test_generate_content_sync_logs_usage_when_guard_off(monkeypatch):
    import database
    from services import ai_usage_logger

    monkeypatch.setattr(
        database,
        "thread_supabase_admin",
        lambda: SimpleNamespace(table=lambda _n: SimpleNamespace(
            select=lambda *_a: SimpleNamespace(
                eq=lambda *_a: SimpleNamespace(
                    limit=lambda *_a: SimpleNamespace(execute=lambda: SimpleNamespace(data=[]))
                )
            )
        )),
    )
    recorded_rows = []
    monkeypatch.setattr(ai_usage_logger, "_insert", recorded_rows.append)

    fake_response = SimpleNamespace(
        text="ok",
        usage_metadata=SimpleNamespace(
            prompt_token_count=12,
            candidates_token_count=34,
            total_token_count=46,
        ),
    )

    class _FakeModel:
        def generate_content(self, prompt, request_options=None):
            assert prompt == "hello"
            assert request_options == {"retry": None}
            return fake_response

    result = ai_budget.generate_content_sync(
        _FakeModel(),
        "gemini-2.5-flash",
        "hello",
        feature="operator_script",
        operation="audit_item",
    )
    assert result is fake_response
    assert len(recorded_rows) == 1
    row = recorded_rows[0]
    assert row["service"] == "gemini"
    assert row["model"] == "gemini-2.5-flash"
    assert row["feature"] == "operator_script"
    assert row["operation"] == "audit_item"
    assert row["input_tokens"] == 12
    assert row["output_tokens"] == 34
