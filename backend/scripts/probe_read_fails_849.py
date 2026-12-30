#!/usr/bin/env python3
"""Read-failure silent-swallow probe for Mục 849 Nhánh 3 (D-1079 · READ-FAILS-VISIBLE-1).

Manual diagnostic script — reports findings ONLY (does not modify any product
route). Reuses the in-process PostgREST/socket patching approach from mục 835
(``measure_loop_stalls_835.py``) and enforces every F-5 condition:

  1. Rich fake rows (Speaking ``sessions.mode = "test_full"``, flashcards/vocab
     flags enabled, required path/query params synthesized from OpenAPI).
  2. Runs baseline TWICE; fields that differ between the two baseline runs
     (timestamps, random ids) are excluded from fault comparison.
  3. Clears in-process TTL / LRU caches before every baseline and fault run.
  4. Fault-injects every touched table AND every touched ``rpc/<name>`` one at
     a time, verifying the failing target was ACTUALLY hit in that run
     (otherwise recorded as ``unmeasured``, never ``pass``).
  5. Flags ``silent_swallow`` when a faulted run still returns HTTP 200 with
     changed JSON (excluding volatile fields) and NO error signal
     (``failed``, ``unavailable``, ``degraded``, ``failures``, ``partial`` with a
     value that asserts a failure, a ``status`` naming one, or number -> ``null``).
"""

from __future__ import annotations

import argparse
import asyncio
import functools
import json
import os
import re
import socket
import sys
import traceback
from contextlib import ExitStack
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

FAKE_USER_ID = "00000000-0000-4000-8000-000000000001"
FAKE_ID = "00000000-0000-4000-8000-000000000010"
FAKE_ID_2 = "00000000-0000-4000-8000-000000000020"
FAKE_TOKEN = "Bearer fake-849-probe-token"
FAKE_USER = {
    "id": FAKE_USER_ID,
    "email": "learner@aver-probe.local",
    "role": "admin",
    "user_metadata": {"display_name": "Probe User"},
    "app_metadata": {"role": "admin"},
    "feature_flags": {
        "vocab_enabled": True,
        "flashcard_enabled": True,
        "vocab_curated_enabled": True,
        "vocab_book_enabled": True,
    },
}

ERROR_KEY_MARKERS = ("failed", "unavailable", "degraded", "failures", "partial", "status", "error")
FAILURE_STATUS_WORDS = ("fail", "unavailable", "degraded", "partial", "error", "stale", "unknown")
OUT_OF_SCOPE_PREFIXES = ("/openapi", "/docs", "/redoc", "/health", "/webhooks")


def _fake_iso() -> str:
    return "2026-12-24T06:00:00+00:00"


def _fake_row_for_target(target: str) -> dict[str, Any]:
    """Deterministic sample row with F-5 fixes (Speaking mode='test_full', vocab/flashcards enabled)."""
    t = target.lower()
    if t.startswith("rpc/"):
        return {"id": FAKE_ID, "count": 5, "total": 5, "status": "ok"}
    base: dict[str, Any] = {
        "id": FAKE_ID,
        "user_id": FAKE_USER_ID,
        "student_id": FAKE_USER_ID,
        "owner_id": FAKE_USER_ID,
        "created_at": _fake_iso(),
        "updated_at": _fake_iso(),
        "started_at": _fake_iso(),
        "completed_at": _fake_iso(),
        "submitted_at": _fake_iso(),
        "expires_at": "2027-01-01T00:00:00+00:00",
        "resume_expires_at": "2027-01-01T00:00:00+00:00",
        "due_at": "2027-01-01T00:00:00+00:00",
        "next_review_at": "2026-12-20T00:00:00+00:00",
        "status": "published",
        "is_active": True,
        "is_published": True,
        "is_deleted": False,
        "is_sealed": False,
        "is_revoked": False,
        "is_used": True,
        "used_by": FAKE_USER_ID,
        "published": True,
        "title": "Probe Sample",
        "name": "Probe Sample",
        "full_name": "Probe User",
        "slug": "probe-sample",
        "code": "AVER-PROBE1",
        "skill": "listening",
        "mode": "dictation",
        "email": "learner@aver-probe.local",
        "display_name": "Probe User",
        "role": "user",
        "part": 1,
        "order_num": 1,
        "score": 7.0,
        "band": 7.0,
        "overall_band": 7.0,
        "word": "resilient",
        "lemma": "resilient",
        "meaning": "able to recover quickly",
        "definition": "able to recover quickly",
        "feature_flags": {
            "vocab_enabled": True,
            "flashcard_enabled": True,
            "vocab_curated_enabled": True,
            "vocab_book_enabled": True,
        },
        "transcript": "The speaker discusses urban transport improvements.",
        "question_text": "What is the main topic?",
        "text": "Sample text.",
        "cohort_id": FAKE_ID_2,
        "class_id": FAKE_ID_2,
        "course_id": FAKE_ID_2,
        "lesson_id": FAKE_ID_2,
        "session_id": FAKE_ID,
        "content_id": FAKE_ID,
        "exercise_id": FAKE_ID,
        "question_id": FAKE_ID,
        "topic_id": FAKE_ID,
        "attempt_id": FAKE_ID,
        "response_id": FAKE_ID,
        "assignment_id": FAKE_ID,
        "bank_id": FAKE_ID,
        "set_id": FAKE_ID,
        "unit_id": FAKE_ID,
        "card_id": FAKE_ID,
        "stack_id": FAKE_ID,
        "vocab_id": FAKE_ID,
        "vocabulary_id": FAKE_ID,
        "mock_exam_id": FAKE_ID_2,
        "sitting_id": None,
        "test_id": FAKE_ID_2,
        "count": 3,
        "card_count": 3,
        "ease_factor": 2.5,
        "interval_days": 1,
        "lapse_count": 0,
        "review_count": 2,
        "mastery_score": 0.75,
        "payload": {"statements": [], "questions": []},
        "metadata": {},
        "feedback": {},
        "segments": [{"idx": 0, "start": 0.0, "end": 5.0, "transcript": "Sample."}],
    }
    if t == "sessions":
        base.update({
            "mode": "test_full",
            "status": "completed",
            "sitting_id": None,
            "topic": "Urban Transport",
            "topic_title": "Urban Transport",
            "band_fc": 7.0,
            "band_lr": 7.0,
            "band_gra": 7.0,
            "band_p": 7.0,
        })
    elif t == "users":
        base.update({
            "role": "user",
            "is_active": True,
            "feature_flags": {
                "vocab_enabled": True,
                "flashcard_enabled": True,
                "vocab_curated_enabled": True,
                "vocab_book_enabled": True,
            },
        })
    elif t == "access_codes":
        base.update({
            "is_active": True,
            "is_revoked": False,
            "is_used": True,
            "used_by": FAKE_USER_ID,
            "feature_flags": {"vocab_enabled": True, "flashcard_enabled": True},
            "permissions": {"vocab": True, "flashcards": True, "speaking": True},
        })
    elif t in ("feature_flags", "runtime_flags"):
        return {
            "key": "vocab_enabled",
            "name": "vocab_enabled",
            "enabled": True,
            "is_enabled": True,
        }
    elif t == "user_vocabulary":
        base.update({"word": "resilient", "status": "learning", "due_at": "2026-12-20T00:00:00+00:00"})
    elif t == "flashcard_stacks":
        base.update({"name": "My Deck", "card_count": 3})
    elif t == "flashcard_cards":
        base.update({"stack_id": FAKE_ID, "vocab_id": FAKE_ID, "word": "resilient"})
    elif t == "flashcard_reviews":
        base.update({
            "vocab_id": FAKE_ID,
            "next_review_at": "2026-12-20T00:00:00+00:00",
            "due_at": "2026-12-20T00:00:00+00:00",
            "lapse_count": 2,
            "ease_factor": 2.0,
        })
    elif t == "mock_exam_sittings":
        base.update({"status": "released", "sealed": False, "released_at": _fake_iso()})
    elif t == "mock_exam_reviews":
        base.update({
            "status": "released",
            "final_bands": {"listening": 7.0, "reading": 7.0, "writing": 6.5, "speaking": 6.5, "overall": 7.0},
            "released_at": _fake_iso(),
        })
    elif t == "writing_essays":
        base.update({"student_id": FAKE_USER_ID, "status": "delivered", "overall_band": 6.5})
    return base


class FaultProbeState:
    """Tracks every DB table/rpc touched and injects targeted APIError faults."""

    def __init__(self, backend_root: Path | None = None) -> None:
        self.backend_root = backend_root
        self.fault_target: str | None = None
        self.fault_hit = False
        self.touched: list[str] = []
        self.returned_empty: set[str] = set()
        self.culprits: dict[str, str] = {}
        self.call_count = 0
        self.max_calls = 80

    def reset(self, fault_target: str | None = None) -> None:
        self.fault_target = fault_target
        self.fault_hit = False
        self.touched = []
        self.returned_empty = set()
        self.culprits = {}
        self.call_count = 0

    def _caller(self) -> str:
        frames = traceback.extract_stack()[:-2]
        bstr = str(self.backend_root) if self.backend_root else ""
        chosen = None
        for fr in reversed(frames):
            fn = fr.filename
            if "probe_read_fails_849.py" in fn or "unittest/mock.py" in fn or "server_timing.py" in fn:
                continue
            if bstr and fn.startswith(bstr):
                rel = os.path.relpath(fn, bstr)
                chosen = f"{rel}:{fr.lineno}:{fr.name}"
                if rel.startswith(("routers/", "services/", "main.py")):
                    break
            elif chosen is None and ("/routers/" in fn or "/services/" in fn):
                chosen = f"{fn}:{fr.lineno}:{fr.name}"
        return chosen or "unknown"

    def handle(self, target: str, *, single_mode: str | None = None, offset: int = 0) -> Any:
        self.call_count += 1
        if self.call_count > self.max_calls:
            raise RuntimeError(f"probe_query_loop_cap:{target}")
        if target not in self.touched:
            self.touched.append(target)
        if self.fault_target == target:
            self.fault_hit = True
            self.culprits[target] = self._caller()
            from postgrest.exceptions import APIError
            raise APIError({
                "code": "PGRST000",
                "message": f"injected_fault:{target}",
                "details": None,
                "hint": None,
            })
        if offset > 0:
            # Stop pagination loops cleanly after the first sample page.
            return SimpleNamespace(data=[], count=1)
        row = _fake_row_for_target(target)
        if not row:
            self.returned_empty.add(target)
            return SimpleNamespace(data=None if single_mode == "maybe_single" else [], count=0)
        if single_mode in ("single", "maybe_single"):
            return SimpleNamespace(data=row, count=1)
        return SimpleNamespace(data=[row], count=1)


def clear_in_process_caches() -> None:
    """Clear known TTL dicts and functools.lru_cache functions across app modules."""
    for mod_name, mod in list(sys.modules.items()):
        if mod is None or not (
            mod_name == "main"
            or mod_name.startswith(("services.", "routers."))
        ):
            continue
        fn = getattr(mod, "clear_cache", None)
        if callable(fn):
            try:
                fn()
            except Exception:
                pass
        for attr_name in dir(mod):
            try:
                val = getattr(mod, attr_name)
            except Exception:
                continue
            if callable(val) and hasattr(val, "cache_clear") and hasattr(val, "cache_info"):
                try:
                    val.cache_clear()
                except Exception:
                    pass
            elif attr_name in ("_cache", "_CACHE", "_MEMO") and isinstance(val, dict):
                val.clear()


def _flatten_json(value: Any, prefix: str = "$") -> dict[str, Any]:
    out: dict[str, Any] = {}
    if isinstance(value, dict):
        if not value:
            out[prefix] = {}
        for k, v in value.items():
            out.update(_flatten_json(v, f"{prefix}.{k}"))
    elif isinstance(value, list):
        if not value:
            out[prefix] = []
        for idx, item in enumerate(value):
            out.update(_flatten_json(item, f"{prefix}[{idx}]"))
    else:
        out[prefix] = value
    return out


def _leaf_key(path: str) -> str:
    seg = path.rsplit(".", 1)[-1]
    return re.sub(r"\[\d+\]$", "", seg).lower()


def _asserts_failure(leaf_key: str, before: Any, after: Any) -> bool:
    """True when an error-named field now SAYS something failed.

    The name alone is not enough: ``failed_calls`` 1 -> 0 is a zeroed counter and
    ``lookup_failed`` True -> False a cleared flag, both of which hide a swallow.
    """
    if isinstance(after, bool):
        return after and before is not True
    if isinstance(after, (int, float)):
        was = before if isinstance(before, (int, float)) and not isinstance(before, bool) else 0
        return after > was
    if isinstance(after, str):
        if "status" in leaf_key:
            return any(word in after.lower() for word in FAILURE_STATUS_WORDS)
        return bool(after.strip())
    return False


def classify_fault_result(
    *,
    base1: Any,
    base2: Any,
    fault_status: int,
    fault_body: Any,
    fault_hit: bool,
    target_empty_in_base: bool = False,
) -> dict[str, Any]:
    """Compare a faulted run against two baselines under F-5 rules."""
    if not fault_hit:
        return {"verdict": "unmeasured", "reason": "fault_target_not_hit", "diff_paths": [], "signals": []}
    if fault_status >= 400:
        return {"verdict": "flagged_error", "reason": f"http_{fault_status}", "diff_paths": [], "signals": []}
    if target_empty_in_base:
        return {"verdict": "unmeasured", "reason": "empty_sample_table", "diff_paths": [], "signals": []}

    f1 = _flatten_json(base1)
    f2 = _flatten_json(base2)
    volatile = {k for k in (set(f1) | set(f2)) if f1.get(k, "__MISSING__") != f2.get(k, "__MISSING__")}
    ff = _flatten_json(fault_body)
    all_keys = (set(f1) | set(ff)) - volatile
    diff_paths = sorted(k for k in all_keys if f1.get(k, "__MISSING__") != ff.get(k, "__MISSING__"))

    signals: list[str] = []
    for k in diff_paths:
        lk = _leaf_key(k)
        b_val = f1.get(k, "__MISSING__")
        f_val = ff.get(k, "__MISSING__")
        if f_val == "__MISSING__":
            # A field that disappeared says nothing: a list row dropped by a
            # swallowed read takes its own "status" along.
            continue
        error_named = "._errors." in k or any(marker in lk for marker in ERROR_KEY_MARKERS)
        if error_named and _asserts_failure(lk, b_val, f_val):
            signals.append(f"key:{k}={f_val!r}")
        elif (lk == "stale" or lk.endswith("_stale")) and b_val in ("__MISSING__", False) and f_val is True:
            # Explicit degraded-data flag used by class assignments & quiz report endpoints.
            signals.append(f"stale:{k}=True")
        elif f_val is None and isinstance(b_val, (int, float)):
            # Sheet 849: null is a signal only in place of a number (or a flag).
            # A name, a date or a block turned null reads as "there is none".
            signals.append(f"null:{k}")

    # A null beside a real number that turned into 0 does not explain the 0.
    zeroed = [k for k in diff_paths if type(f1.get(k)) in (int, float) and f1[k] and ff.get(k) == 0]
    if zeroed and all(sig.startswith("null:") for sig in signals):
        signals = []

    if not diff_paths:
        return {
            "verdict": "unchanged",
            "reason": "no_visible_diff_after_fault",
            "diff_paths": [],
            "signals": [],
        }
    if signals:
        return {
            "verdict": "flagged_error",
            "reason": "error_signal_present",
            "diff_paths": diff_paths,
            "signals": signals,
        }
    return {
        "verdict": "silent_swallow",
        "reason": "http_200_changed_without_error_signal",
        "diff_paths": diff_paths,
        "signals": [],
    }


def _extract_target(builder: Any) -> str:
    req = getattr(builder, "request", None)
    raw = getattr(req, "path", None) if req is not None else getattr(builder, "path", None)
    if raw is not None:
        s = str(raw).split("?", 1)[0].rstrip("/")
        if "/rpc/" in s:
            return "rpc/" + s.split("/rpc/", 1)[1].strip("/")
        if s:
            return s.rsplit("/", 1)[-1]
    return "unknown"


def _extract_offset(builder: Any) -> int:
    req = getattr(builder, "request", None)
    params = getattr(req, "params", None) if req is not None else None
    if params is not None and hasattr(params, "get"):
        raw = params.get("offset")
        if raw is not None:
            try:
                return int(raw)
            except (TypeError, ValueError):
                return 0
    return 0


def _install_patches(stack: ExitStack, state: FaultProbeState) -> None:
    def _guard_socket(orig):
        def _blocked(self: socket.socket, address: Any, *args: Any, **kwargs: Any):
            if self.family in (socket.AF_INET, socket.AF_INET6):
                raise RuntimeError(f"Real network blocked by 849 probe: {address!r}")
            return orig(self, address, *args, **kwargs)
        return _blocked

    stack.enter_context(patch.object(socket.socket, "connect", _guard_socket(socket.socket.connect)))
    stack.enter_context(patch.object(socket.socket, "connect_ex", _guard_socket(socket.socket.connect_ex)))

    import postgrest._sync.request_builder as sync_rb
    import postgrest._async.request_builder as async_rb

    def _sync_exec(sm: str | None):
        def _fn(self: Any, *args: Any, **kwargs: Any) -> Any:
            return state.handle(_extract_target(self), single_mode=sm, offset=_extract_offset(self))
        return _fn

    def _async_exec(sm: str | None):
        async def _fn(self: Any, *args: Any, **kwargs: Any) -> Any:
            return state.handle(_extract_target(self), single_mode=sm, offset=_extract_offset(self))
        return _fn

    for mod, factory, prefix in ((sync_rb, _sync_exec, "Sync"), (async_rb, _async_exec, "Async")):
        for suffix in (
            "ExplainRequestBuilder", "FilterRequestBuilder", "MaybeSingleRequestBuilder",
            "QueryRequestBuilder", "RPCFilterRequestBuilder", "SelectRequestBuilder",
            "SingleRequestBuilder",
        ):
            cls = getattr(mod, prefix + suffix, None)
            if isinstance(cls, type) and hasattr(cls, "execute"):
                sm = "maybe_single" if "MaybeSingle" in suffix else ("single" if "Single" in suffix else None)
                stack.enter_context(patch.object(cls, "execute", factory(sm)))

    import httpx
    orig_async_send = httpx.AsyncClient.send

    async def _fake_async_send(self: Any, request: httpx.Request, *args: Any, **kwargs: Any):
        if isinstance(self._transport, httpx.ASGITransport):
            return await orig_async_send(self, request, *args, **kwargs)
        return httpx.Response(200, json={"ok": True}, request=request)

    def _fake_sync_send(self: Any, request: httpx.Request, *args: Any, **kwargs: Any):
        return httpx.Response(200, json={"ok": True}, request=request)

    stack.enter_context(patch.object(httpx.Client, "send", _fake_sync_send))
    stack.enter_context(patch.object(httpx.AsyncClient, "send", _fake_async_send))


def _enable_learner_gates(stack: ExitStack) -> None:
    """Open the two global gates (default off) inside this process only."""
    from config import settings

    for name in ("VOCAB_BANK_FEATURE_FLAG_ENABLED", "FLASHCARD_ENABLED"):
        stack.enter_context(patch.object(settings, name, True))


def _patch_auth(stack: ExitStack, main_mod: Any) -> None:
    from fastapi import Header

    async def _fake_user(authorization: str | None = Header(default=None)) -> dict[str, Any]:
        return dict(FAKE_USER)

    import routers.auth as auth_mod
    import services.activation_gate as gate_mod

    main_mod.app.dependency_overrides[auth_mod.get_supabase_user] = _fake_user
    main_mod.app.dependency_overrides[gate_mod.require_active_learner] = _fake_user
    for mod_name, mod in list(sys.modules.items()):
        if mod is None or not (mod_name == "main" or mod_name.startswith("routers.")):
            continue
        for attr in ("get_supabase_user", "_require_auth", "get_current_user", "require_admin", "require_instructor"):
            if hasattr(mod, attr):
                stack.enter_context(patch.object(mod, attr, _fake_user))


def _fill_path(path: str) -> str:
    def _sub(match: re.Match[str]) -> str:
        name = match.group(1).lower()
        if "idx" in name or name in ("num", "page", "index", "number"):
            return "0"
        if name == "slug":
            return "probe-sample"
        if name == "skill":
            return "listening"
        if name == "mode":
            return "dictation"
        if name == "word":
            return "resilient"
        if name == "part":
            return "1"
        return FAKE_ID
    return re.sub(r"\{([^}:]+)(?::[^}]+)?\}", _sub, path)


def _query_params_for(spec: dict[str, Any]) -> dict[str, str]:
    params: dict[str, str] = {}
    for p in spec.get("parameters", []) or []:
        if p.get("in") != "query" or not p.get("required"):
            continue
        name = p["name"]
        sch = p.get("schema") or {}
        if "enum" in sch and sch["enum"]:
            params[name] = str(sch["enum"][0])
        elif sch.get("type") == "integer":
            params[name] = str(max(1, int(sch.get("minimum", 1))))
        elif sch.get("type") == "boolean":
            params[name] = "false"
        elif "id" in name.lower():
            params[name] = FAKE_ID
        else:
            params[name] = "probe"
    return params


def _walk_get_routes(app: Any) -> list[tuple[str, str, str]]:
    from fastapi.routing import APIRoute

    def _walk(rtr: Any, prefix: str = ""):
        for r in getattr(rtr, "routes", []):
            if isinstance(r, APIRoute):
                yield prefix + r.path, r
            elif hasattr(r, "original_router"):
                p = prefix + (getattr(getattr(r, "include_context", None), "prefix", "") or "")
                yield from _walk(r.original_router, p)

    out: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for path, r in _walk(app):
        if "GET" not in (r.methods or set()) or path in seen:
            continue
        seen.add(path)
        out.append((path, f"{r.endpoint.__module__}.{r.endpoint.__qualname__}", r.endpoint.__module__))
    return sorted(out, key=lambda x: x[0])


async def run_probe(backend_dir: Path, only: tuple[str, ...] = ()) -> dict[str, Any]:
    os.environ["SUPABASE_URL"] = "https://example.supabase.co"
    os.environ["SUPABASE_SERVICE_KEY"] = "test-service-key"
    # Vocabulary bank and flashcards build a per-learner client from this key.
    os.environ["SUPABASE_ANON_KEY"] = "test-anon-key"
    os.environ["OPENAI_API_KEY"] = "test-openai-key"
    os.environ["ANTHROPIC_API_KEY"] = "test-anthropic-key"
    os.environ["ENVIRONMENT"] = "test"
    os.environ["AI_KILL_SWITCH"] = "false"

    sys.path.insert(0, str(backend_dir))
    state = FaultProbeState(backend_root=backend_dir)
    findings: list[dict[str, Any]] = []
    unchanged_rows: list[dict[str, Any]] = []
    measured_routes: set[str] = set()
    unmeasured_routes: list[tuple[str, str]] = []
    out_of_scope_routes: list[tuple[str, str]] = []

    with ExitStack() as stack:
        _install_patches(stack, state)
        import httpx
        import main as main_mod

        _patch_auth(stack, main_mod)
        _enable_learner_gates(stack)
        openapi = main_mod.app.openapi()
        paths_spec = openapi.get("paths", {})
        routes = [
            route for route in _walk_get_routes(main_mod.app)
            if not only or route[0].startswith(only)
        ]

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=main_mod.app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            for path, handler, _mod in routes:
                if path.startswith(OUT_OF_SCOPE_PREFIXES) or path.endswith("/export/pdf"):
                    out_of_scope_routes.append((path, "ngoài phạm vi (hệ thống/PDF/webhook)"))
                    continue
                url = _fill_path(path)
                qparams = _query_params_for(paths_spec.get(path, {}).get("get", {}))
                headers = {"Authorization": FAKE_TOKEN}

                clear_in_process_caches()
                state.reset(None)
                try:
                    r1 = await asyncio.wait_for(
                        client.get(url, params=qparams, headers=headers),
                        timeout=5.0,
                    )
                except asyncio.TimeoutError:
                    unmeasured_routes.append((path, "baseline timeout (>5s)"))
                    continue
                if r1.status_code != 200:
                    unmeasured_routes.append((path, f"baseline HTTP {r1.status_code}"))
                    continue
                ctype = r1.headers.get("content-type", "")
                if "application/json" not in ctype:
                    out_of_scope_routes.append((path, f"ngoài phạm vi ({ctype or 'non-json'})"))
                    continue
                touched = list(state.touched)
                empty_in_base = set(state.returned_empty)
                if not touched:
                    unmeasured_routes.append((path, "baseline không chạm bảng/rpc nào"))
                    continue
                base1 = r1.json()

                clear_in_process_caches()
                state.reset(None)
                try:
                    r2 = await asyncio.wait_for(
                        client.get(url, params=qparams, headers=headers),
                        timeout=5.0,
                    )
                except asyncio.TimeoutError:
                    unmeasured_routes.append((path, "baseline-2 timeout (>5s)"))
                    continue
                if r2.status_code != 200:
                    unmeasured_routes.append((path, f"baseline-2 HTTP {r2.status_code}"))
                    continue
                base2 = r2.json()

                measured_routes.add(path)
                for target in touched:
                    clear_in_process_caches()
                    state.reset(target)
                    try:
                        rf = await asyncio.wait_for(
                            client.get(url, params=qparams, headers=headers),
                            timeout=5.0,
                        )
                    except asyncio.TimeoutError:
                        unmeasured_routes.append((f"{path} [{target}]", "fault timeout (>5s)"))
                        continue
                    fbody: Any = None
                    if "application/json" in rf.headers.get("content-type", ""):
                        try:
                            fbody = rf.json()
                        except Exception:
                            fbody = None
                    res = classify_fault_result(
                        base1=base1,
                        base2=base2,
                        fault_status=rf.status_code,
                        fault_body=fbody,
                        fault_hit=state.fault_hit,
                        target_empty_in_base=target in empty_in_base,
                    )
                    row = {
                        "route": path,
                        "handler": handler,
                        "target": target,
                        "fault_status": rf.status_code,
                        "culprit": state.culprits.get(target, "unknown"),
                        **res,
                    }
                    if res["verdict"] == "silent_swallow":
                        findings.append(row)
                    elif res["verdict"] == "unchanged":
                        unchanged_rows.append(row)
                    elif res["verdict"] == "unmeasured":
                        unmeasured_routes.append((f"{path} [{target}]", res["reason"]))

    return {
        "measured_200_count": len(measured_routes),
        "measured_routes": sorted(measured_routes),
        "unmeasured_count": len(unmeasured_routes),
        "out_of_scope_count": len(out_of_scope_routes),
        "findings": findings,
        "unchanged": unchanged_rows,
        "unmeasured": unmeasured_routes,
        "out_of_scope": out_of_scope_routes,
    }


def render_markdown(report: dict[str, Any], base_sha: str) -> str:
    lines = [
        "# Bảng đo Mục 849 Nhánh 3 (D-1079) — Tự động tìm chỗ nuốt lỗi khi đọc DB/RPC hỏng",
        "",
        f"- **Nền đo:** `staging` @ `{base_sha}` (môi trường giả lập in-process, 0 mạng, 0 AI, 0 ghi DB).",
        "- **Tuân thủ F-5:** dữ liệu giả `sessions.mode='test_full'`, bật quyền `vocab_enabled`/`flashcard_enabled` cùng hai công tắc chung trong tiến trình đo, chạy baseline 2 lần loại trường dao động, xoá cache trước mỗi lượt, xác nhận chạm bảng/RPC hỏng trước khi chấm, trường có tên báo lỗi chỉ tính khi giá trị mới báo lỗi (cờ bật, bộ đếm tăng, có chữ), `null` chỉ tính là dấu lỗi khi baseline khác `null`, và `stale`/`*_stale` chỉ tính là dấu lỗi khi đổi từ `False`/vắng sang `True`.",
        "",
        "## Tổng hợp phạm vi",
        "",
        f"- **Đường trả 200 đã đo:** `{report['measured_200_count']}`",
        f"- **Đường / lượt chưa đo:** `{report['unmeasured_count']}`",
        f"- **Đường ngoài phạm vi:** `{report['out_of_scope_count']}`",
        "",
        "*(Lưu ý: bảng này chỉ liệt kê các trường hợp bộ đo phát hiện trên dữ liệu giả hiện có; **không** kết luận ngoài bảng là không còn chỗ nào nuốt lỗi.)*",
        "",
        f"## Các chỗ nghi nuốt lỗi (`{len(report['findings'])}` lượt — `HTTP 200`, nội dung đổi, không có dấu lỗi)",
        "",
        "| Route | Bảng / RPC hỏng | Trường đổi | Hàm chạm lỗi (`tệp:dòng`) | Handler |",
        "|---|---|---|---|---|",
    ]
    if not report["findings"]:
        lines.append("| *(không phát hiện ca `silent_swallow` rõ rệt trong lượt đo này)* | — | — | — | — |")
    else:
        for f in report["findings"]:
            diff_preview = ", ".join(f["diff_paths"][:4])
            if len(f["diff_paths"]) > 4:
                diff_preview += f" (+{len(f['diff_paths']) - 4})"
            lines.append(
                f"| `{f['route']}` | `{f['target']}` | `{diff_preview}` | `{f['culprit']}` | `{f['handler']}` |"
            )

    lines += [
        "",
        f"## Lượt trả 200 nhưng không đổi so với baseline (`{len(report['unchanged'])}` lượt — có thể dùng fallback/giá trị mặc định trùng mẫu)",
        "",
        "| Route | Bảng / RPC hỏng | Hàm chạm lỗi (`tệp:dòng`) |",
        "|---|---|---|",
    ]
    for u in report["unchanged"]:
        lines.append(f"| `{u['route']}` | `{u['target']}` | `{u['culprit']}` |")

    lines += [
        "",
        f"## Đường / lượt chưa đo (`{len(report['unmeasured'])}`)",
        "",
        "| Đường | Lý do |",
        "|---|---|",
    ]
    for p, reason in report["unmeasured"]:
        lines.append(f"| `{p}` | {reason} |")

    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Probe GET routes for silent read-error swallowing (Mục 849 P3).")
    parser.add_argument("--backend", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--base-sha", default="997a22762eb8ac6a35cbdefc7d3b780ce0ee9604")
    parser.add_argument("--only", nargs="*", default=[], help="Route prefixes; default: every GET route.")
    args = parser.parse_args()

    report = asyncio.run(run_probe(args.backend.resolve(), tuple(args.only)))
    md = render_markdown(report, args.base_sha)
    args.out_md.write_text(md, encoding="utf-8")
    print(json.dumps({
        "measured_200_count": report["measured_200_count"],
        "measured_routes": report["measured_routes"],
        "unmeasured_count": report["unmeasured_count"],
        "out_of_scope_count": report["out_of_scope_count"],
        "findings_count": len(report["findings"]),
        "unchanged_count": len(report["unchanged"]),
        "out_md": str(args.out_md),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
