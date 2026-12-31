"""ADMINAAL2-0032 lot 03 (T004) — route inventory for the admin AAL2 rule.

1. Only ``GET /admin/mfa/status`` may accept an AAL1 admin under enforcement
   (FR-004). The allow-list is pinned, ``allow_aal1=`` may appear only in that
   route's handler, and EVERY staff route of the real app (``/admin``,
   ``/api/admin``, ``/instructor``) is called directly with an AAL1 admin and
   ``ADMIN_AAL2_ENFORCE=true``: each must raise 403 ``mfa_required``.
2. Every staff route awaits its guard before any other database or service
   call (AST check), so no domain data is read before the 403 (FR-002).
3. Every route of the app is classified: staff, one of the known soft admin
   checks (research.md §1.4 + the quota bypass), or free of admin checks. A
   new admin check outside the staff prefixes fails here until it is reviewed.
4. Step-up (Amendment 1, FR-020): the routes that call ``require_recent_mfa``
   are exactly ``STEP_UP_ROUTES``, each calls it as the statement right after
   its guard, and each refuses a 16-minute-old TOTP under
   ``ADMIN_STEP_UP_ENFORCE=true`` with no database call. Amendment 2 adds the
   conditional ``CONDITIONAL_STEP_UP_ROUTES`` (role-granting access codes,
   guarded only when the normalized ``grants_role`` is non-null) and the
   24-hour new-factor cool-off on every one of them (FR-020a).
"""

from __future__ import annotations

from tests._route_inventory import is_api_route, iter_app_routes
import ast
import asyncio
import inspect
import textwrap
import time
from pathlib import Path

import pytest
from fastapi import HTTPException, Request
from fastapi.routing import APIRoute

import main
import routers.admin as admin_module
import routers.admin_commerce as commerce_module
import routers.auth as auth_module
from config import settings
from services import activation_gate, staff_guard
from services import credits as credits_module
from services.activation_gate import is_staff_path

from tests.test_staff_guard import (  # shared fakes
    TOKENS,
    VERIFIED,
    _AuthClient,
    _DB,
    aal1_claims,
    aal2_claims,
    accept,
    is_mfa_required,
    iso,
)

ROUTERS_DIR = Path(__file__).resolve().parent.parent / "routers"

# Direct guards, and the router-local wrappers whose first statement awaits one.
GUARD_NAMES = frozenset({
    "require_admin",
    "require_instructor",
    "_me",                       # instructor.py: require_instructor, then impersonation
    "_require_curated_admin",    # vocab_units.py
    "_require_private_admin",    # admin_core_attempt_evidence.py
    "resolve_staff_scope",       # services/staff_scope.py: require_instructor, then the class scope (G09-T24)
})
ADMIN_CHECK_NAMES = GUARD_NAMES | {"_is_admin", "holds_admin_privilege", "resolve_staff"}

# Admin checks outside the staff prefixes. Each is a SOFT check: an admin who
# fails the AAL2 rule is treated as a non-admin (tests/test_staff_guard.py).
SOFT_ADMIN_ROUTES = {
    ("GET", "/health/ready"): "unredacted diagnostics",
    ("GET", "/health/quiz-write"): "unredacted diagnostics",
    ("GET", "/health/runtime"): "unredacted diagnostics",
    ("GET", "/health/async-db"): "saturation snapshot (PC-J275)",
    ("GET", "/api/listening/tests/attempts/{attempt_id}/review"): "other user's sealed attempt",
    ("GET", "/api/reading/test/attempts/{attempt_id}/review"): "other user's sealed attempt",
    ("GET", "/api/reading/diagnostic"): "sealed mock attempt diagnostic (READING-DIAGNOSTIC-SEALED-MOCK-1)",
    ("POST", "/sessions"): "admin daily-quota bypass",
    ("GET", "/api/teacher-resources"): "admin views the kit library without an access row (TEACHERKIT-0111)",
    ("POST", "/api/teacher-resources/{resource_id}/files/{kind}/open"): "admin opens a kit file without an access row",
}


def _routes():
    for route in iter_app_routes(main.app):
        if is_api_route(route):
            for method in sorted(route.methods - {"HEAD", "OPTIONS"}):
                yield method, route.path, route


ROUTES = list(_routes())
STAFF_ROUTES = [(m, p, r) for m, p, r in ROUTES if is_staff_path(p)]


def _call_name(call: ast.Call) -> str | None:
    f = call.func
    if isinstance(f, ast.Name):
        return f.id
    if isinstance(f, ast.Attribute):
        return f.attr
    return None


def _fn_ast(fn) -> ast.AST:
    return ast.parse(textwrap.dedent(inspect.getsource(inspect.unwrap(fn)))).body[0]


def _called_names(fn) -> set[str]:
    return {_call_name(n) for n in ast.walk(_fn_ast(fn)) if isinstance(n, ast.Call)}


# ── 1. The AAL1 allow-list ───────────────────────────────────────────────────

def test_aal1_allow_list_is_only_mfa_status():
    assert staff_guard.AAL1_ALLOWED_ADMIN_ROUTES == frozenset({("GET", "/admin/mfa/status")})


def test_allow_aal1_keyword_appears_only_in_the_mfa_status_handler():
    allowed_handlers = {
        (r.endpoint.__module__, r.endpoint.__name__)
        for m, p, r in ROUTES if (m, p) in staff_guard.AAL1_ALLOWED_ADMIN_ROUTES
    }
    offenders = []
    for path in sorted(ROUTERS_DIR.rglob("*.py")):
        parts = path.relative_to(ROUTERS_DIR).with_suffix("").parts
        module = ".".join(("routers",) + (parts[:-1] if parts[-1] == "__init__" else parts))
        tree = ast.parse(path.read_text())
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            uses = any(
                isinstance(n, ast.Call) and any(k.arg == "allow_aal1" for k in n.keywords)
                for n in ast.walk(fn)
            )
            if uses and fn.name != "require_admin" and (module, fn.name) not in allowed_handlers:
                offenders.append(f"{path.name}:{fn.lineno} {fn.name}")
    assert not offenders, f"allow_aal1 used outside GET /admin/mfa/status: {offenders}"


@pytest.fixture
def aal1_admin(live_activation_gate, monkeypatch):
    TOKENS.clear()
    db = _DB()
    for module in (admin_module, activation_gate, commerce_module):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(auth_module, "_get_auth_http_client", lambda: _AuthClient([]))
    monkeypatch.setattr(settings, "ADMIN_AAL2_ENFORCE", True)
    token = accept("admin-active", aal1_claims("admin-active"), factors=VERIFIED)
    yield f"Bearer {token}", db
    TOKENS.clear()


def _auth_param(route: APIRoute) -> str | None:
    for param in route.dependant.header_params:
        if (param.alias or param.name).lower() == "authorization":
            return param.name
    return None


def _fake_request(method: str, path: str) -> Request:
    return Request({
        "type": "http", "method": method, "path": path, "raw_path": path.encode(),
        "query_string": b"", "headers": [], "path_params": {},
    })


def _call_endpoint(route: APIRoute, method: str, bearer: str, overrides: dict | None = None):
    """Call the handler directly with the bearer and inert placeholders: the
    guard is awaited first (section 2), so nothing else is ever used.
    ``overrides`` supplies real arguments (a conditional step-up's body)."""
    kwargs = {}
    auth_name = _auth_param(route)
    for name, param in inspect.signature(route.endpoint).parameters.items():
        if overrides and name in overrides:
            kwargs[name] = overrides[name]
        elif name == auth_name:
            kwargs[name] = bearer
        elif param.annotation is Request or param.annotation == "Request":
            kwargs[name] = _fake_request(method, route.path)
        else:
            kwargs[name] = None

    async def go():
        ctx = staff_guard.begin_request({"method": method, "path": route.path})
        try:
            result = route.endpoint(**kwargs)
            if inspect.isawaitable(result):
                result = await result
            return result
        finally:
            staff_guard.reset_request(ctx)

    return asyncio.run(go())


def test_every_staff_route_takes_the_bearer():
    missing = [f"{m} {p}" for m, p, r in STAFF_ROUTES if _auth_param(r) is None]
    assert not missing, f"staff routes without an Authorization header param: {missing}"


def test_every_staff_route_refuses_an_aal1_admin_under_enforcement(aal1_admin):
    bearer, db = aal1_admin
    offenders = []
    for method, path, route in STAFF_ROUTES:
        if (method, path) in staff_guard.AAL1_ALLOWED_ADMIN_ROUTES:
            continue
        try:
            _call_endpoint(route, method, bearer)
        except HTTPException as exc:
            if exc.status_code == 403 and is_mfa_required(exc):
                continue
            offenders.append(f"{method} {path}: HTTP {exc.status_code} {exc.detail!r}"[:200])
        except Exception as exc:  # reached handler code with placeholders
            offenders.append(f"{method} {path}: {type(exc).__name__}: {exc}"[:200])
        else:
            offenders.append(f"{method} {path}: returned without the guard refusing")
    assert len(STAFF_ROUTES) > 300  # sanity: the whole app was walked
    assert not offenders, "staff routes that do not answer 403 mfa_required to an AAL1 admin:\n  " + "\n  ".join(offenders)
    assert db.touched == [] and db.inserts == []


def test_allow_listed_routes_that_exist_admit_an_aal1_admin(aal1_admin):
    bearer, _db = aal1_admin
    for method, path, route in STAFF_ROUTES:
        if (method, path) not in staff_guard.AAL1_ALLOWED_ADMIN_ROUTES:
            continue
        try:
            _call_endpoint(route, method, bearer)
        except HTTPException as exc:
            assert not is_mfa_required(exc), f"{method} {path} must accept AAL1 (FR-004)"
        except Exception:
            pass  # past the guard; placeholders broke the handler


# ── 2. The guard runs before anything else ───────────────────────────────────

def _module_functions(module_name: str) -> dict[str, ast.AST]:
    import importlib

    # A split package (BACKENDSPLIT-0076, routers.listening) lists its
    # submodules in _SUBMODULES; read the module-level functions of all of them.
    module = importlib.import_module(module_name)
    functions = {}
    for part in (module, *getattr(module, "_SUBMODULES", ())):
        for n in ast.parse(inspect.getsource(part)).body:
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                assert n.name not in functions, n.name
                functions[n.name] = n
    return functions


def _first_statement(fn: ast.AST):
    body = list(fn.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
        body = body[1:]  # docstring
    while body and isinstance(body[0], (ast.Import, ast.ImportFrom)):
        body = body[1:]  # local imports run no query
    return body[0] if body else None


def _awaited_call(stmt) -> ast.Call | None:
    """The call in ``await f(...)``, ``x = await f(...)``, ``return await f(...)``
    or ``x = (await f(...))[key]``."""
    value = getattr(stmt, "value", None)
    if isinstance(value, ast.Subscript):  # caller = (await guard(...))["id"]
        value = value.value
    if isinstance(value, ast.Await) and isinstance(value.value, ast.Call):
        return value.value
    return None


def _guards_first(fn: ast.AST, functions: dict[str, ast.AST], seen: frozenset = frozenset()) -> bool:
    call = _awaited_call(_first_statement(fn))
    if call is None:
        return False
    name = _call_name(call)
    if name in GUARD_NAMES:
        return True
    # A same-module helper that is itself guard-first (e.g. publish wrappers),
    # provided the bearer is passed straight through.
    passes_bearer = any(
        isinstance(a, ast.Name) and a.id == "authorization" for a in call.args
    ) or any(k.arg == "authorization" for k in call.keywords)
    helper = functions.get(name)
    return bool(helper is not None and passes_bearer and name not in seen
                and _guards_first(helper, functions, seen | {name}))


def test_guard_wrappers_await_the_shared_guard_first():
    for module_name, wrapper in [
        ("routers.instructor", "_me"),
        ("routers.vocab_units", "_require_curated_admin"),
    ]:
        fn = _module_functions(module_name)[wrapper]
        call = _awaited_call(_first_statement(fn))
        assert call is not None and _call_name(call) in {"require_admin", "require_instructor"}, wrapper
    scope = _module_functions("services.staff_scope")["resolve_staff_scope"]
    call = _awaited_call(_first_statement(scope))
    assert call is not None and _call_name(call) == "require_instructor"
    assert [a.id for a in call.args if isinstance(a, ast.Name)] == ["authorization"]
    evidence = _module_functions("routers.admin_core_attempt_evidence")["_require_private_admin"]
    assert "require_admin" in {_call_name(n) for n in ast.walk(evidence.body[1].body[0]) if isinstance(n, ast.Call)}


def test_every_staff_route_awaits_its_guard_before_any_other_call():
    cache: dict[str, dict] = {}
    offenders = []
    for method, path, route in STAFF_ROUTES:
        module = route.endpoint.__module__
        functions = cache.setdefault(module, _module_functions(module))
        fn = functions.get(route.endpoint.__name__) or _fn_ast(route.endpoint)
        if not _guards_first(fn, functions):
            first = _first_statement(fn)
            offenders.append(f"{method} {path} ({module}.{route.endpoint.__name__}): "
                             f"{ast.unparse(first)[:100] if first else '<empty>'}")
    assert not offenders, (
        "staff routes whose first statement is not `await <guard>(...)` — the guard "
        "must run before any database or service call:\n  " + "\n  ".join(offenders)
    )


# ── 3. Every route is classified ─────────────────────────────────────────────

def _called_names_with_thread_helpers(fn) -> set[str]:
    names = _called_names(fn)
    mod_funcs = _module_functions(fn.__module__)
    for node in ast.walk(_fn_ast(fn)):
        if (
            isinstance(node, ast.Call)
            and _call_name(node) in ("to_thread", "run_in_threadpool")
            and node.args
            and isinstance(node.args[0], ast.Name)
            and node.args[0].id in mod_funcs
        ):
            helper_ast = mod_funcs[node.args[0].id]
            names |= {_call_name(n) for n in ast.walk(helper_ast) if isinstance(n, ast.Call)}
    return names


def test_admin_checks_outside_staff_paths_are_the_known_soft_checks():
    found = {
        (m, p) for m, p, r in ROUTES
        if not is_staff_path(p) and _called_names_with_thread_helpers(r.endpoint) & ADMIN_CHECK_NAMES
    }
    assert found == set(SOFT_ADMIN_ROUTES), (
        "admin checks outside /admin, /api/admin and /instructor changed. Review "
        "the AAL2 rule for it and update SOFT_ADMIN_ROUTES:\n"
        f"  new: {sorted(found - set(SOFT_ADMIN_ROUTES))}\n"
        f"  gone: {sorted(set(SOFT_ADMIN_ROUTES) - found)}"
    )


@pytest.mark.asyncio
async def test_soft_checks_go_through_the_staff_guard(monkeypatch):
    # The soft helpers call require_admin (inherit the rule) and the quota
    # bypass calls holds_admin_privilege; none reads users.role itself.
    for module_name in ("routers.health", "routers.listening", "routers.reading_student"):
        fn = _module_functions(module_name)["_is_admin"]
        guard_name = "require_admin"
        if module_name == "routers.listening":
            # P3-9 calls the imported canonical guard rather than the route
            # wrapper. Verify both the import's origin and the invoked alias.
            assert any(isinstance(n, ast.ImportFrom) and n.module == "routers.admin"
                       and any(a.name == "require_admin" and a.asname == "_staff_admin_guard"
                               for a in n.names) for n in ast.walk(fn))
            guard_name = "_staff_admin_guard"
        assert guard_name in {
            _call_name(n) for n in ast.walk(fn) if isinstance(n, ast.Call)
        }, module_name

    # Behavioral check on POST /sessions (TESTPOLICY-0057): quota bypass follows
    # staff_guard.holds_admin_privilege, not a raw users.role lookup.
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from routers import sessions as sessions_router

    def _fake_db():
        class _Rpc:
            def execute(self):
                return SimpleNamespace(data=[{
                    "id": "sess-staff-guard",
                    "user_id": "u-guard",
                    "mode": "practice_single",
                    "part": 1,
                    "topic": "Work",
                    "started_at": "2026-12-23T00:00:00+00:00",
                    "status": "in_progress",
                }])
        return SimpleNamespace(rpc=lambda *_a, **_kw: _Rpc())

    monkeypatch.setattr(sessions_router, "supabase_admin", _fake_db())
    monkeypatch.setattr(
        sessions_router, "get_supabase_user",
        AsyncMock(return_value={"id": "u-guard", "email": "u@example.test"}),
    )
    monkeypatch.setattr(sessions_router, "_require_active", lambda _uid: None)
    monkeypatch.setattr(sessions_router, "_require_permission", lambda _uid, _mode: None)
    monkeypatch.setattr(sessions_router, "_resolve_full_test_attempt_id", lambda _uid, _b: None)
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda *_a: None)
    monkeypatch.setattr(sessions_router, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions_router, "admit_start", lambda **_k: None)
    monkeypatch.setattr(sessions_router, "bind_owned_attempt", lambda *_a, **_kw: None)
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", False)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", False)
    monkeypatch.setattr(
        sessions_router, "get_user_session_quota",
        lambda _uid: {"unlimited": False, "used": 5, "limit": 5},
    )

    body = sessions_router.CreateSessionBody(mode="practice", part=1, topic="Work")

    monkeypatch.setattr(
        sessions_router.staff_guard, "holds_admin_privilege",
        lambda *_a, **_kw: True,
    )
    admin_res = await sessions_router.create_session(body, authorization="Bearer fake")
    assert admin_res["session_id"] == "sess-staff-guard"

    monkeypatch.setattr(
        sessions_router.staff_guard, "holds_admin_privilege",
        lambda *_a, **_kw: False,
    )
    with pytest.raises(HTTPException) as exc_info:
        await sessions_router.create_session(body, authorization="Bearer fake")
    assert exc_info.value.status_code == 429


# ── 4. Step-up routes (Amendment 1, FR-020) ──────────────────────────────────

# Every route that depends on require_recent_mfa. The AIBUDGET-0033 raise /
# end-raise routes join this list when they land (PC-J138).
STEP_UP_ROUTES = frozenset({
    ("PATCH", "/admin/users/{user_id}/role"),
    ("PATCH", "/admin/users/{user_id}/active"),
    ("POST", "/admin/users/{user_id}/revoke-sessions"),
    # COURSEACCESS-0055 Q13 amendment (G04-T15): every class conversion.
    ("POST", "/admin/credits/convert-class"),
    # ADMINIA-0074 FR-055: revoking a code in use from the danger zone.
    ("POST", "/admin/access-codes/{code_id}/revoke-used"),
})

# Amendment 2 (FR-020, option c): routes whose step-up depends on the request.
# Each maps to (guarded handler args, unguarded handler args) and the exact
# pure normalization that decides it.
_UID = "00000000-0000-4000-8000-000000000001"


def _adjust(delta: int):
    return commerce_module.AdjustCredits(entitlement_id=_UID, delta=delta, reason="Sửa lượt chấm cho học viên",
                                         request_key="00000000-0000-4000-8000-0000000000aa")


def _grant(credits):
    extra = {} if credits is None else {"credits": credits}
    return commerce_module.GrantEntitlement(user_id=_UID, product_id=_UID, reason="Cấp quyền luyện lại",
                                            request_key="00000000-0000-4000-8000-0000000000bb", **extra)


CONDITIONAL_STEP_UP_ROUTES = {
    ("POST", "/admin/access-codes/generate"): {
        "guarded": lambda: {"body": admin_module.GenerateCodesRequest(
            count=1, grants_role=" INSTRUCTOR ", intended_email="new-teacher@example.test")},
        "ordinary": lambda: {"body": admin_module.GenerateCodesRequest(count=1, grants_role="  ")},
        "normalize": "grants_role = (body.grants_role or '').strip().lower() or None",
        "condition": "grants_role is not None",
    },
    # COURSEACCESS-0055 Q13 / plan 5.3: large credit grants (threshold 50).
    ("POST", "/admin/credits/adjust"): {
        "guarded": lambda: {"body": _adjust(51)},
        "ordinary": lambda: {"body": _adjust(50)},
        "normalize": "step_up_credits = abs(body.delta)",
        "condition": "step_up_credits > CREDIT_STEP_UP_THRESHOLD",
    },
    ("POST", "/admin/entitlements"): {
        "guarded": lambda: {"body": _grant(None)},
        "ordinary": lambda: {"body": _grant(50)},
        "normalize": "step_up_credits = CREDIT_STEP_UP_THRESHOLD + 1 if body.credits is None else body.credits",
        "condition": "step_up_credits > CREDIT_STEP_UP_THRESHOLD",
    },
    # COURSEACCESS-0055 Q13 (G04-T12): a class grant always, else > 50 credits.
    ("POST", "/admin/credits/grant-extra"): {
        "guarded": lambda: {"body": commerce_module.GrantExtra(
            cohort_id="11111111-1111-1111-1111-111111111111", credits=1, reason="bù bài lỗi",
            request_key="22222222-2222-2222-2222-222222222222")},
        "ordinary": lambda: {"body": commerce_module.GrantExtra(
            user_ids=["33333333-3333-3333-3333-333333333333"],
            entitlement_id="44444444-4444-4444-4444-444444444444", credits=50, reason="bù bài lỗi",
            request_key="22222222-2222-2222-2222-222222222222")},
        "normalize": "needs_step_up = body.needs_step_up",
        "condition": "needs_step_up",
    },
}
ALL_STEP_UP_ROUTES = STEP_UP_ROUTES | frozenset(CONDITIONAL_STEP_UP_ROUTES)


def _route_fn(route: APIRoute, cache: dict) -> ast.AST:
    module = route.endpoint.__module__
    functions = cache.setdefault(module, _module_functions(module))
    return functions.get(route.endpoint.__name__) or _fn_ast(route.endpoint)


def test_routes_that_use_require_recent_mfa_are_exactly_the_step_up_routes():
    found = {(m, p) for m, p, r in ROUTES if "require_recent_mfa" in _called_names(r.endpoint)}
    assert found == ALL_STEP_UP_ROUTES, (
        f"new: {sorted(found - ALL_STEP_UP_ROUTES)}  missing: {sorted(ALL_STEP_UP_ROUTES - found)}"
    )
    # Nothing outside the route handlers calls it (a helper would hide which
    # routes are covered).
    callers = []
    # rglob: router packages (routers/admin/, routers/listening/) count too;
    # a package's __init__.py is the package module itself.
    for path in sorted(ROUTERS_DIR.rglob("*.py")):
        parts = path.relative_to(ROUTERS_DIR).with_suffix("").parts
        module = ".".join(("routers",) + (parts[:-1] if parts[-1] == "__init__" else parts))
        for fn in ast.walk(ast.parse(path.read_text())):
            if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
                isinstance(n, ast.Call) and _call_name(n) == "require_recent_mfa" for n in ast.walk(fn)
            ):
                callers.append((module, fn.name))
    handlers = {(r.endpoint.__module__, r.endpoint.__name__) for m, p, r in ROUTES if (m, p) in ALL_STEP_UP_ROUTES}
    assert set(callers) == handlers and len(callers) == len(ALL_STEP_UP_ROUTES)


def test_step_up_is_the_statement_right_after_the_guard():
    cache: dict = {}
    offenders = []
    for method, path, route in ROUTES:
        if (method, path) not in STEP_UP_ROUTES:
            continue
        fn = _route_fn(route, cache)
        body = list(fn.body)
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
            body = body[1:]
        guard, step_up = body[0], body[1] if len(body) > 1 else None
        call = _awaited_call(guard)
        ok = (
            call is not None and _call_name(call) == "require_admin"
            and isinstance(guard, ast.Assign) and isinstance(guard.targets[0], ast.Name)
            and isinstance(step_up, ast.Expr) and isinstance(step_up.value, ast.Call)
            and _call_name(step_up.value) == "require_recent_mfa"
            and [ast.unparse(a) for a in step_up.value.args] == [guard.targets[0].id, "authorization"]
        )
        if not ok:
            offenders.append(f"{method} {path}: {ast.unparse(guard)[:80]} / "
                             f"{ast.unparse(step_up)[:80] if step_up else '<none>'}")
    assert not offenders, "step-up must directly follow `x = await require_admin(authorization)`:\n  " + \
        "\n  ".join(offenders)


def test_conditional_step_up_follows_the_guard_and_its_pure_normalization():
    # `x = await require_admin(authorization)`, then the pure normalization,
    # then `if <condition>: require_recent_mfa(x, authorization)` and nothing
    # else in that branch — before any other statement of the handler.
    cache: dict = {}
    seen = []
    for method, path, route in ROUTES:
        spec = CONDITIONAL_STEP_UP_ROUTES.get((method, path))
        if spec is None:
            continue
        fn = _route_fn(route, cache)
        body = list(fn.body)
        if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
            body = body[1:]
        guard, normalize, branch = body[0], body[1], body[2]
        call = _awaited_call(guard)
        assert call is not None and _call_name(call) == "require_admin", (method, path)
        assert isinstance(guard, ast.Assign) and isinstance(guard.targets[0], ast.Name)
        assert ast.unparse(normalize) == spec["normalize"], (method, path, ast.unparse(normalize))
        assert isinstance(branch, ast.If) and ast.unparse(branch.test) == spec["condition"]
        assert branch.orelse == [] and len(branch.body) == 1, (method, path)
        step_up = branch.body[0]
        assert isinstance(step_up, ast.Expr) and isinstance(step_up.value, ast.Call)
        assert _call_name(step_up.value) == "require_recent_mfa"
        assert [ast.unparse(a) for a in step_up.value.args] == [guard.targets[0].id, "authorization"]
        # The guard is the only call before the branch.
        assert [n for n in ast.walk(normalize) if isinstance(n, ast.Call)
                and _call_name(n) not in ("strip", "lower", "abs", "len")] == []
        seen.append((method, path))
    assert set(seen) == set(CONDITIONAL_STEP_UP_ROUTES)


def test_every_step_up_route_refuses_a_stale_totp_before_any_db_call(live_activation_gate, monkeypatch):
    TOKENS.clear()
    db = _DB()
    for module in (admin_module, activation_gate, commerce_module):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(auth_module, "_get_auth_http_client", lambda: _AuthClient([]))
    monkeypatch.setattr(settings, "ADMIN_AAL2_ENFORCE", True)
    monkeypatch.setattr(settings, "ADMIN_STEP_UP_ENFORCE", True)
    monkeypatch.setattr(settings, "ADMIN_STEP_UP_MINUTES", 15)
    # AAL2 is valid for FR-001 (well inside 12 h), but older than 15 minutes.
    token = accept("admin-active", aal2_claims("admin-active", totp_age=16 * 60), factors=VERIFIED)
    engine_calls: list = []

    class _NoEngine:
        def __getattr__(self, name):
            engine_calls.append(name)
            raise AssertionError(f"engine.{name} reached")

    monkeypatch.setattr(admin_module, "_db_engine", _NoEngine())
    try:
        refused = _refuse_every_step_up_route(token)
        assert set(refused) == ALL_STEP_UP_ROUTES
        assert all("reason" not in detail for detail in refused.values())  # old factor: stale TOTP only
        assert db.touched == [] and db.inserts == [] and engine_calls == []
    finally:
        TOKENS.clear()


def _refuse_every_step_up_route(token: str) -> dict:
    refused = {}
    for method, path, route in ROUTES:
        if (method, path) not in ALL_STEP_UP_ROUTES:
            continue
        spec = CONDITIONAL_STEP_UP_ROUTES.get((method, path))
        with pytest.raises(HTTPException) as ei:
            _call_endpoint(route, method, f"Bearer {token}", spec["guarded"]() if spec else None)
        assert ei.value.status_code == 403, (method, path, ei.value.detail)
        assert ei.value.detail["code"] == "step_up_required", (method, path)
        refused[(method, path)] = ei.value.detail
    return refused


@pytest.fixture
def step_up_db(live_activation_gate, monkeypatch):
    TOKENS.clear()
    db = _DB()
    # services.credits: the grant-extra handler's own DB reads (G04-T12).
    for module in (admin_module, activation_gate, commerce_module, credits_module):
        monkeypatch.setattr(module, "supabase_admin", db)
    monkeypatch.setattr(auth_module, "_get_auth_http_client", lambda: _AuthClient([]))
    monkeypatch.setattr(settings, "ADMIN_AAL2_ENFORCE", True)
    monkeypatch.setattr(settings, "ADMIN_STEP_UP_ENFORCE", True)
    monkeypatch.setattr(settings, "ADMIN_STEP_UP_MINUTES", 15)
    engine_calls: list = []

    class _NoEngine:
        def __getattr__(self, name):
            engine_calls.append(name)
            raise AssertionError(f"engine.{name} reached")

    monkeypatch.setattr(admin_module, "_db_engine", _NoEngine())
    yield db, engine_calls
    TOKENS.clear()


def test_every_step_up_route_refuses_a_recent_factor_with_a_fresh_totp_before_any_db_call(step_up_db):
    # FR-020a: a factor verified an hour ago (next to an old backup) refuses
    # step-up however fresh the TOTP; FR-001 itself still passes.
    db, engine_calls = step_up_db
    recent = time.time() - 3600
    factors = VERIFIED + [{"id": "f-new", "factor_type": "totp", "status": "verified",
                           "created_at": iso(recent), "updated_at": iso(recent)}]
    token = accept("admin-active", aal2_claims("admin-active", totp_age=5), factors=factors)
    refused = _refuse_every_step_up_route(token)
    assert set(refused) == ALL_STEP_UP_ROUTES
    assert all(d["reason"] == "new_factor_cooloff" for d in refused.values()), refused
    assert db.touched == [] and db.inserts == [] and engine_calls == []


def test_ordinary_branch_of_a_conditional_route_takes_no_step_up(step_up_db, monkeypatch):
    # Negative control: same stale TOTP + recent factor, but a body the
    # normalization maps to "no step-up" reaches the handler's own DB call.
    db, _engine_calls = step_up_db
    called = []
    monkeypatch.setattr(staff_guard, "require_recent_mfa", lambda *a: called.append(a))
    recent = time.time() - 3600
    factors = [{"id": "f-new", "factor_type": "totp", "status": "verified",
                "created_at": iso(recent), "updated_at": iso(recent)}]
    token = accept("admin-active", aal2_claims("admin-active", totp_age=16 * 60), factors=factors)
    for method, path, route in ROUTES:
        spec = CONDITIONAL_STEP_UP_ROUTES.get((method, path))
        if spec is None:
            continue
        db.touched.clear()
        before = len(called)
        with pytest.raises(HTTPException) as ei:  # the fake DB's 418, wrapped by the handler
            _call_endpoint(route, method, f"Bearer {token}", spec["ordinary"]())
        assert ei.value.status_code != 403, (method, path, ei.value.detail)
        assert db.touched, (method, path)  # the handler's own DB call ran
        assert len(called) == before, (method, path)
        with pytest.raises(HTTPException):  # the spy lets the guarded body through too
            _call_endpoint(route, method, f"Bearer {token}", spec["guarded"]())
    assert len(called) == len(CONDITIONAL_STEP_UP_ROUTES)  # only the guarded body called it


# ── SA-2335-R7-C2: no admin route feeds client input into lifecycle writes ─


_LIFECYCLE = ("expire_entitlements", "carry")


def test_no_router_passes_client_input_to_expire_or_carry_writes():
    """Only ``expire_entitlements_after_confirm`` (moved from the router to
    ``services/enrollment_orders.py`` by SEPAY-STEP0-CONFIRM-EXTRACT-1) calls a
    lifecycle function (``fn_credit_expire_entitlements``); its arguments are
    its own ``user_id`` parameter, constants and ``settings``. That the user is
    the order's, read back from the database and never from the request, is
    now checked by behaviour in ``test_enrollment_confirm_service.py`` and
    ``test_admin_enrollment_orders_api.py::test_confirm_lifecycle_ignores_body_fields``."""
    found = []
    for path in [*sorted(ROUTERS_DIR.glob("*.py")), ROUTERS_DIR.parent / "services" / "enrollment_orders.py"]:
        tree = ast.parse(path.read_text())
        for fn in ast.walk(tree):
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for call in ast.walk(fn):
                if not (isinstance(call, ast.Call) and call.args and isinstance(call.args[0], ast.Constant)
                        and isinstance(call.args[0].value, str) and call.args[0].value.startswith("fn_")
                        and any(word in call.args[0].value for word in _LIFECYCLE)):
                    continue
                found.append((path.stem, fn.name, call.args[0].value))
                params = call.args[1]
                assert isinstance(params, ast.Dict)
                for value in params.values:
                    ok = (isinstance(value, ast.Constant)
                          or (isinstance(value, ast.Name) and value.id == "user_id")
                          or (isinstance(value, ast.Attribute) and isinstance(value.value, ast.Name)
                              and value.value.id == "settings"))
                    assert ok, (path.stem, fn.name, ast.unparse(value))
    assert found == [("enrollment_orders", "expire_entitlements_after_confirm", "fn_credit_expire_entitlements")]
