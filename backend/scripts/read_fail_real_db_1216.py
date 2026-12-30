#!/usr/bin/env python3
"""Mục 1216 Commit 2 (`--db real`) — đo lượt đọc hỏng khi nộp bài.

Reuses the 3 reference templates from `kem-lo32/`:
- HTTP-layer fault-injecting PostgREST proxy (`1216-tram-trung-gian.txt`)
- Local app wrapper with fake AI/STT + outbound network block (`1216-may-chu-ai-gia.txt`)
- Fresh DB clone command builder from template 1085 (`1216-dung-db-moi.txt`)

All URLs, ports, keys, and paths come strictly from environment variables.
Any non-local host is rejected immediately before connecting or executing.
Per-route tables are written OUTSIDE git (`REAL_DB_OUTPUT_PATH`, default
`/Volumes/Kingston SSD/Code/_xuong-tmp/1216-bang.md`).
Private learner-exploitable cases are written OUTSIDE git
(`REAL_DB_PRIVATE_CASES_PATH`, default
`/Volumes/Kingston SSD/Code/_xuong-tmp/1216-ca-rieng.md`).
"""
from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import hmac
import io
import ipaddress
import json
import math
import os
import re
import socket
import struct
import sys
import urllib.parse
import wave
from collections import Counter
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import httpx
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

BACKEND_DIR = Path(__file__).resolve().parent.parent
TESTS_DIR = BACKEND_DIR / "tests"
SCRIPTS_DIR = Path(__file__).resolve().parent
for _p in (str(BACKEND_DIR), str(TESTS_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import measure_read_fail_wrong_write_1194 as m1194  # noqa: E402

DEFAULT_OUTPUT_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1216-bang.md")
DEFAULT_PRIVATE_CASES_PATH = Path("/Volumes/Kingston SSD/Code/_xuong-tmp/1216-ca-rieng.md")
LOCAL_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
TIME_SENTINEL = m1194.HAS_TIME_SENTINEL
LABEL_UNMEASURED = m1194.LABEL_UNMEASURED
LABEL_CLEAN_REJECT = m1194.LABEL_CLEAN_REJECT
LABEL_PASS = m1194.LABEL_PASS
LABEL_AUX = m1194.LABEL_AUX
LABEL_WRONG_WRITE_OK = m1194.LABEL_WRONG_WRITE_OK
LABEL_ERR_AFTER_WRITE = m1194.LABEL_ERR_AFTER_WRITE
LABEL_STUCK = m1194.LABEL_STUCK
LABEL_SELF_HEALED = m1194.LABEL_SELF_HEALED

FAULT_57014_BODY: dict[str, Any] = {
    "code": "57014",
    "message": "canceling statement due to statement timeout",
    "details": None,
    "hint": None,
}

# Exact 15 routes in Mục 1216 Commit 2 #8 order (verified against backend/routers/).
@dataclass(frozen=True)
class RealDbRouteSpec:
    order: int
    method: str
    path: str
    group: str
    check_response: bool = False
    is_reading_or_listening: bool = False


TARGET_15_REAL_DB_ROUTES: tuple[RealDbRouteSpec, ...] = (
    RealDbRouteSpec(1, "POST", "/api/reading/test/{test_id}/attempts", "reading", check_response=True, is_reading_or_listening=True),
    RealDbRouteSpec(2, "POST", "/api/reading/test/attempts/{attempt_id}/submit", "reading", check_response=True, is_reading_or_listening=True),
    RealDbRouteSpec(3, "POST", "/api/listening/tests/{test_id}/attempts", "listening", check_response=True, is_reading_or_listening=True),
    RealDbRouteSpec(4, "PATCH", "/api/listening/tests/attempts/{attempt_id}/answers", "listening", check_response=False, is_reading_or_listening=True),
    RealDbRouteSpec(5, "POST", "/api/listening/tests/attempts/{attempt_id}/submit", "listening", check_response=True, is_reading_or_listening=True),
    RealDbRouteSpec(6, "POST", "/sessions", "speaking", check_response=True),
    RealDbRouteSpec(7, "POST", "/sessions/{session_id}/responses", "speaking", check_response=False),
    RealDbRouteSpec(8, "POST", "/api/flashcards/{vocab_id}/review", "vocabulary", check_response=False),
    RealDbRouteSpec(9, "POST", "/api/vocabulary-sets/sessions/{session_id}/submit", "vocabulary", check_response=False),
    RealDbRouteSpec(10, "POST", "/api/vocabulary-sets/{set_id}/sessions", "vocabulary", check_response=True),
    RealDbRouteSpec(11, "POST", "/api/vocabulary-sets/sessions/{session_id}/answers", "vocabulary", check_response=False),
    RealDbRouteSpec(12, "POST", "/api/quiz/course/full-retry", "course", check_response=False),
    RealDbRouteSpec(13, "POST", "/api/quiz/course/pronunciation/submit", "course", check_response=False),
    RealDbRouteSpec(14, "POST", "/sessions/finalize-full-test", "full_test", check_response=False),
    RealDbRouteSpec(15, "POST", "/api/mock-exams/{code}/sittings", "mock_exam", check_response=True),
)

RESPONSE_CHECK_ROUTES: frozenset[tuple[str, str]] = frozenset(
    (spec.method, spec.path) for spec in TARGET_15_REAL_DB_ROUTES if spec.check_response
)


class LocalOnlyError(ValueError):
    """Raised when a URL, host, or DB name violates localhost-only safety rules."""


def _is_local_host(host: str | None) -> bool:
    if not host:
        return False
    h = host.strip().lower().rstrip(".")
    if h in LOCAL_HOSTS:
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def ensure_local_url(url: str, *, name: str = "URL", allowed_schemes: frozenset[str] | None = None) -> str:
    """Validate that *url* points strictly to localhost / loopback."""
    if not url or not isinstance(url, str):
        raise LocalOnlyError(f"{name} is empty or missing")
    parsed = urllib.parse.urlsplit(url.strip())
    schemes = allowed_schemes or frozenset({"http", "https", "postgresql", "postgres"})
    if parsed.scheme.lower() not in schemes:
        raise LocalOnlyError(f"{name} uses disallowed scheme: {parsed.scheme!r}")
    if parsed.hostname is None or not _is_local_host(parsed.hostname):
        raise LocalOnlyError(f"{name} must point to localhost/loopback only, got {parsed.hostname!r}")
    # Guard against ambiguous authority tricks such as http://127.0.0.1@evil.com/
    if parsed.netloc.count("@") > 1:
        raise LocalOnlyError(f"{name} contains ambiguous '@' in authority")
    return url.strip()


SAFE_TEST_DB_NAME_RE = re.compile(r"^aver_1216_(?:test|tmp|probe)(?:_[a-z0-9_]+)?$")
DISPOSABLE_MARKER_NAME = ".aver_1216_disposable_pg"
DISPOSABLE_MARKER_VALUE = "aver-1216-disposable-cluster"


def ensure_safe_test_db_name(db_name: str) -> str:
    """Strictly require the ``aver_1216_(test|tmp|probe)(_...)?`` namespace."""
    cleaned = (db_name or "").strip()
    if not cleaned:
        raise LocalOnlyError("REAL_DB_NAME is empty")
    if not SAFE_TEST_DB_NAME_RE.fullmatch(cleaned):
        raise LocalOnlyError(
            f"REAL_DB_NAME must match {SAFE_TEST_DB_NAME_RE.pattern!r} "
            f"because it is dropped/recreated: {cleaned!r}"
        )
    return cleaned


@dataclass(frozen=True)
class RealDbConfig:
    pg_url: str
    template_db: str
    db_name: str
    pgrst_url: str
    pgrst_bin: str
    proxy_port: int
    app_port: int
    jwt_secret: str
    anon_key: str
    service_key: str
    plog_path: Path
    output_path: Path = DEFAULT_OUTPUT_PATH
    private_cases_path: Path = DEFAULT_PRIVATE_CASES_PATH
    baseline_no_1191_table: Path | None = None
    fake_db_baseline_table: Path | None = None
    pg_data_dir: Path | None = None

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "RealDbConfig":
        e = os.environ if env is None else env
        pg_url = ensure_local_url(
            e.get("REAL_DB_PG_URL", ""),
            name="REAL_DB_PG_URL",
            allowed_schemes=frozenset({"postgresql", "postgres"}),
        )
        pgrst_url = ensure_local_url(
            e.get("REAL_DB_PGRST_URL", ""),
            name="REAL_DB_PGRST_URL",
            allowed_schemes=frozenset({"http", "https"}),
        )
        db_name = ensure_safe_test_db_name(e.get("REAL_DB_NAME", ""))
        template_db = (e.get("REAL_DB_TEMPLATE", "") or "aver_tpl").strip()
        pgrst_bin = (e.get("REAL_DB_PGRST_BIN", "") or "").strip()
        if not pgrst_bin:
            raise LocalOnlyError("REAL_DB_PGRST_BIN is required")
        proxy_port = int(e.get("REAL_DB_PROXY_PORT", "0"))
        app_port = int(e.get("REAL_DB_APP_PORT", "0"))
        if not (1024 <= proxy_port <= 65535 and 1024 <= app_port <= 65535):
            raise LocalOnlyError("REAL_DB_PROXY_PORT and REAL_DB_APP_PORT must be in 1024..65535")
        jwt_secret = e.get("REAL_DB_JWT_SECRET", "")
        if not jwt_secret:
            raise LocalOnlyError("REAL_DB_JWT_SECRET is required")
        anon_key = e.get("REAL_DB_ANON_KEY", "") or _mint_service_jwt(jwt_secret, role="anon")
        service_key = e.get("REAL_DB_SERVICE_KEY", "") or _mint_service_jwt(jwt_secret, role="service_role")
        plog_path = Path(e.get("REAL_DB_PLOG_PATH", "/tmp/pgrst_1216.log"))
        output_path = Path(e.get("REAL_DB_OUTPUT_PATH", str(DEFAULT_OUTPUT_PATH)))
        private_cases_path = Path(e.get("REAL_DB_PRIVATE_CASES_PATH", str(DEFAULT_PRIVATE_CASES_PATH)))
        no_1191 = Path(e["REAL_DB_BASELINE_NO_1191_TABLE"]) if e.get("REAL_DB_BASELINE_NO_1191_TABLE") else None
        fake_tbl = Path(e["REAL_DB_FAKE_BASELINE_TABLE"]) if e.get("REAL_DB_FAKE_BASELINE_TABLE") else None
        return cls(
            pg_url=pg_url,
            template_db=template_db,
            db_name=db_name,
            pgrst_url=pgrst_url,
            pgrst_bin=pgrst_bin,
            proxy_port=proxy_port,
            app_port=app_port,
            jwt_secret=jwt_secret,
            anon_key=anon_key,
            service_key=service_key,
            plog_path=plog_path,
            output_path=output_path,
            private_cases_path=private_cases_path,
            baseline_no_1191_table=no_1191,
            fake_db_baseline_table=fake_tbl,
            pg_data_dir=Path(e["REAL_DB_PG_DATA"]) if e.get("REAL_DB_PG_DATA") else None,
        )


def _mint_service_jwt(secret: str, *, role: str) -> str:
    def _b64(data: bytes) -> bytes:
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    header = _b64(b'{"alg":"HS256","typ":"JWT"}')
    payload = _b64(json.dumps({"role": role, "iss": "supabase", "exp": 4102444800}).encode())
    signing_input = header + b"." + payload
    sig = _b64(hmac.new(secret.encode(), signing_input, hashlib.sha256).digest())
    return (signing_input + b"." + sig).decode()


def ensure_throwaway_cluster(cfg: RealDbConfig) -> None:
    """Refuse unless the live server is the marked disposable cluster in ``REAL_DB_PG_DATA``.

    A loopback port can be a real cluster or a tunnel. libpq variables are
    dropped first: they redirect a loopback URL to another server. The folder
    must also carry the disposable-cluster marker file written by the harness.
    """
    import subprocess

    for var in ("PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS"):
        os.environ.pop(var, None)
    if cfg.pg_data_dir is None or not cfg.pg_data_dir.is_dir():
        raise LocalOnlyError("REAL_DB_PG_DATA must be the data folder of the throwaway cluster")
    own = cfg.pg_data_dir.resolve()
    marker = own / DISPOSABLE_MARKER_NAME
    if not marker.is_file() or marker.is_symlink():
        raise LocalOnlyError(f"missing disposable cluster marker {marker}")
    try:
        marker_text = marker.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise LocalOnlyError(f"cannot read disposable cluster marker {marker}: {exc}") from exc
    if marker_text != DISPOSABLE_MARKER_VALUE:
        raise LocalOnlyError(f"invalid disposable cluster marker in {marker}")
    live = subprocess.run(
        ["psql", "-XqAt", f"{cfg.pg_url.rstrip('/')}/postgres", "-c", "SHOW data_directory"],
        capture_output=True, text=True, timeout=10, check=False,
    )
    if live.returncode or not live.stdout.strip() or (
            Path(live.stdout.strip()).resolve() != own):
        raise LocalOnlyError("the server on this port is not the throwaway cluster")


def build_fresh_db_commands(cfg: RealDbConfig) -> list[list[str]]:
    """Return exact psql commands to clone a fresh DB from template 1085."""
    ensure_local_url(cfg.pg_url, name="REAL_DB_PG_URL", allowed_schemes=frozenset({"postgresql", "postgres"}))
    ensure_safe_test_db_name(cfg.db_name)
    base_url = cfg.pg_url.rstrip("/")
    return [
        [
            "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", f"{base_url}/postgres",
            "-c", f'drop database if exists "{cfg.db_name}" with (force)',
            "-c", f'create database "{cfg.db_name}" template "{cfg.template_db}"',
        ],
        [
            "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", f"{base_url}/{cfg.db_name}",
            "-c", "alter table access_codes alter permissions drop default, alter permissions type jsonb using to_jsonb(permissions)",
        ],
    ]


@dataclass
class FaultProxyState:
    fault_at: int | None = None
    fault_count: int = 1
    reads: int = 0
    rpc_calls: int = 0
    rpc_names: list[str] = field(default_factory=list)
    injected_count: int = 0
    requests: list[str] = field(default_factory=list)
    read_sequence: list[str] = field(default_factory=list)

    def reset(self, *, fault_at: int | None = None, fault_count: int = 1) -> None:
        self.fault_at = fault_at
        self.fault_count = max(1, int(fault_count))
        self.reads = 0
        self.rpc_calls = 0
        self.rpc_names.clear()
        self.injected_count = 0
        self.requests.clear()
        self.read_sequence.clear()

    def should_inject(self, method: str, subpath: str) -> bool:
        """Count GET/HEAD non-RPC reads and return True when fault_at window hits."""
        m = method.upper()
        if m not in ("GET", "HEAD") or subpath.startswith("/rpc/"):
            return False
        self.reads += 1
        idx = self.reads
        self.read_sequence.append(f"{m} {subpath}")
        if self.fault_at is not None and self.fault_at <= idx < self.fault_at + self.fault_count:
            self.injected_count += 1
            return True
        return False

    def snapshot(self) -> dict[str, Any]:
        return {
            "reads": self.reads,
            "rpc_calls": self.rpc_calls,
            "rpc_names": list(self.rpc_names),
            "injected_count": self.injected_count,
            "requests": list(self.requests),
            "read_sequence": list(self.read_sequence),
        }


def create_fault_proxy_app(
    upstream_url: str,
    *,
    plog_path: Path | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[Starlette, FaultProxyState]:
    """Create the HTTP-layer fault-injecting PostgREST proxy (adapted from `1216-tram-trung-gian.txt`)."""
    pg = ensure_local_url(upstream_url, name="upstream_url", allowed_schemes=frozenset({"http", "https"})).rstrip("/")
    state = FaultProxyState()
    client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=60),
        timeout=60,
        trust_env=False,
        transport=transport,
    )

    async def fault_ctrl(request: Request) -> Response:
        body = json.loads(await request.body() or b"{}")
        action = body.get("action", "status")
        if action in ("arm", "reset"):
            state.reset(
                fault_at=body.get("fault_at") if action == "arm" else None,
                fault_count=int(body.get("fault_count", 1)),
            )
            return JSONResponse({"ok": True, **state.snapshot()})
        return JSONResponse(state.snapshot())

    async def rest(request: Request) -> Response:
        subpath = request.url.path[len("/rest/v1"):] or "/"
        norm_q = UUID_RE.sub("#", request.url.query[:200]) if request.url.query else ""
        sig = f"{request.method.upper()} {subpath}" + (f"?{norm_q}" if norm_q else "")
        state.requests.append(sig)
        if subpath.startswith("/rpc/") and request.method.upper() == "POST":
            fn_name = subpath[len("/rpc/"):].strip("/")
            state.rpc_calls += 1
            state.rpc_names.append(fn_name)
        elif state.should_inject(request.method, subpath):
            return JSONResponse(FAULT_57014_BODY, status_code=500)

        headers = {
            k: v
            for k, v in request.headers.items()
            if k.lower() not in ("host", "content-length", "accept-encoding", "connection")
        }
        body = await request.body()
        target = pg + subpath + (("?" + request.url.query) if request.url.query else "")
        upstream_resp = await client.request(request.method, target, headers=headers, content=body)
        if upstream_resp.status_code >= 400 and plog_path is not None:
            with open(plog_path, "a", encoding="utf-8") as fh:
                fh.write(
                    f"{upstream_resp.status_code} {request.method} {subpath}?{request.url.query[:200]} "
                    f"{upstream_resp.text[:300]}\n"
                )
        resp_headers = {
            k: v
            for k, v in upstream_resp.headers.items()
            if k.lower() not in ("transfer-encoding", "content-length", "connection", "content-encoding")
        }
        return Response(upstream_resp.content, upstream_resp.status_code, resp_headers)

    async def auth_user(request: Request) -> Response:
        tok = request.headers.get("authorization", "").split()[-1] if request.headers.get("authorization") else ""
        try:
            payload = json.loads(base64.urlsafe_b64decode(tok.split(".")[1] + "==="))
        except Exception:
            return JSONResponse({"msg": "bad"}, 401)
        return JSONResponse({
            "id": payload["sub"],
            "email": payload["email"],
            "aud": "authenticated",
            "role": "authenticated",
            "email_confirmed_at": "2026-01-01T00:00:00Z",
            "created_at": "2026-01-01T00:00:00Z",
            "user_metadata": {"full_name": "Bia"},
            "app_metadata": {"provider": "google", "providers": ["google"]},
            "factors": [{"id": "f", "status": "verified", "factor_type": "totp"}],
        })

    async def auth_other(_request: Request) -> Response:
        return JSONResponse({"users": []})

    async def storage(request: Request) -> Response:
        p = request.url.path
        if "/object/sign/" in p:
            b = json.loads(await request.body() or b"{}")
            if "paths" in b:
                return JSONResponse([
                    {"path": x, "signedURL": "/object/sign/x/" + x + "?token=t", "error": None}
                    for x in b["paths"]
                ])
            return JSONResponse({"signedURL": p.split("/storage/v1")[1] + "?token=t"})
        if "/object/list" in p:
            return JSONResponse([])
        if request.method in ("GET", "HEAD"):
            return Response(b"RIFF0000WAVE", 200, {"content-type": "audio/mpeg"})
        return JSONResponse({"Key": p.split("/object/")[-1], "Id": "i", "path": p})

    methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
    app = Starlette(routes=[
        Route("/_fault_ctrl", fault_ctrl, methods=["POST"]),
        Route("/rest/v1/{p:path}", rest, methods=methods),
        Route("/auth/v1/user", auth_user),
        Route("/auth/v1/{p:path}", auth_other, methods=methods),
        Route("/storage/v1/{p:path}", storage, methods=methods),
    ])
    return app, state


def install_outbound_network_block() -> Callable[[], None]:
    """Block outbound socket connects outside loopback (adapted from `1216-may-chu-ai-gia.txt`)."""
    orig_connect = socket.socket.connect

    def _guarded_connect(self: socket.socket, address: Any) -> Any:
        if isinstance(address, tuple) and address and address[0] not in ("127.0.0.1", "::1", "localhost"):
            raise OSError(f"chan mang: {address[0]!r}")
        return orig_connect(self, address)

    socket.socket.connect = _guarded_connect  # type: ignore[method-assign]

    def _restore() -> None:
        socket.socket.connect = orig_connect  # type: ignore[method-assign]

    return _restore


def flush_server_caches() -> list[str]:
    """Clear real in-process server TTL caches (1216-tra-lai-1.md #3 & 0500 §5).

    Covers `runtime_flags` (15s), `feature_flags._buyer_cache` (60s),
    `ops_thresholds`, `learner_starters`, `quiz_service._common`
    (`_bank_content_cache` & `_word_cards_cache` — `quiz_bank_cache` has no
    module-level cache), `course_outline`, and the knowledge-point index of `kp_evidence`.
    """
    cleared: list[str] = []
    targets: tuple[tuple[str, str], ...] = (
        ("services.runtime_flags", "clear_cache"),
        ("services.runtime_flags", "_FLAG_CACHE"),
        ("services.runtime_flags", "_cache"),
        ("services.feature_flags", "clear_buyer_cache"),
        ("services.feature_flags", "_buyer_cache"),
        ("services.ops_thresholds", "clear_cache"),
        ("services.ops_thresholds", "_cache"),
        ("services.learner_starters", "clear_cache"),
        ("services.learner_starters", "_cache"),
        ("services.quiz_service._common", "_bank_content_cache"),
        ("services.quiz_service._common", "_word_cards_cache"),
        ("services.course_outline", "clear_course_lesson_binding_cache"),
        ("services.kp_evidence", "reset_kp_index_cache"),
    )
    for mod_name, attr_name in targets:
        mod = sys.modules.get(mod_name)
        if mod is None:
            continue
        obj = getattr(mod, attr_name, None)
        if callable(obj):
            obj()
            cleared.append(f"{mod_name}.{attr_name}()")
        elif obj is not None and callable(getattr(obj, "clear", None)):
            obj.clear()
            cleared.append(f"{mod_name}.{attr_name}.clear()")
    return cleared


# Values read from the clock without an ``_at`` name: compared as "present or not".
CLOCK_VALUE_KEYS = frozenset({"server_now", "time_spent_seconds"})


def _is_clock_key(key: str) -> bool:
    return m1194._is_time_key(key) or key.lower() in CLOCK_VALUE_KEYS


def _uuids_in(value: Any) -> set[str]:
    return {u.lower() for u in UUID_RE.findall(json.dumps(value, default=str))}


def _without_auxiliary(diff: Mapping[str, list[str]]) -> dict[str, list[str]]:
    """Logs and counters are not learner work: a refusal that only logged wrote nothing."""
    return {tbl: cols for tbl, cols in diff.items() if tbl not in m1194.AUXILIARY_TABLES}


def _row_sort_key(row: Mapping[str, Any]) -> str:
    """Stable sort key ignoring UUID values and timestamp strings (keeps presence)."""
    def _scrub(val: Any, *, key_name: str | None = None) -> Any:
        if key_name is not None and _is_clock_key(key_name):
            return TIME_SENTINEL if m1194._has_time_value(val) else None
        if isinstance(val, str):
            return UUID_RE.sub("<uuid>", val)
        if isinstance(val, dict):
            return {k: _scrub(v, key_name=k) for k, v in sorted(val.items())}
        if isinstance(val, list):
            return [_scrub(v, key_name=None) for v in val]
        return val

    scrubbed = {k: _scrub(v, key_name=k) for k, v in sorted(row.items())}
    return json.dumps(scrubbed, sort_keys=True, ensure_ascii=False, default=str)


def _ordinalize_value(val: Any, mapping: dict[str, str], *, key_name: str | None = None) -> Any:
    if key_name is not None and _is_clock_key(key_name):
        return TIME_SENTINEL if m1194._has_time_value(val) else None
    if isinstance(val, str):
        def _repl(match: re.Match[str]) -> str:
            u = match.group(0).lower()
            if u not in mapping:
                mapping[u] = f"<id:{sum(v.startswith('<id:') for v in mapping.values()) + 1}>"
            return mapping[u]

        return UUID_RE.sub(_repl, val)
    if isinstance(val, dict):
        return {
            k: _ordinalize_value(v, mapping, key_name=k)
            for k, v in sorted(val.items())
        }
    if isinstance(val, list):
        return [_ordinalize_value(v, mapping, key_name=None) for v in val]
    return val


def normalize_random_ids_ordinal(
    snapshot: Mapping[str, list[dict[str, Any]]],
    *,
    keep: frozenset[str] | set[str] = frozenset(),
) -> dict[str, list[dict[str, Any]]]:
    """Sort rows stably (ignoring IDs/clock strings), then ordinalize UUIDs `<id:N>`.

    Never drops ID columns, so mis-linked foreign keys (e.g. artifact_id
    attached to the wrong attempt_id) ALWAYS show up as a diff.
    Preserves Commit 1 recursive timestamp presence rules.
    """
    # ``keep``: IDs that both sides share are fixed fixtures, compared literally. Auxiliary
    # tables are numbered last, so an extra log row does not renumber the exam tables.
    mapping: dict[str, str] = {u: u for u in keep}
    out: dict[str, list[dict[str, Any]]] = {}
    for tbl in sorted(snapshot.keys(), key=lambda name: (name in m1194.AUXILIARY_TABLES, name)):
        sorted_rows = sorted(snapshot[tbl], key=_row_sort_key)
        out[tbl] = [
            {k: _ordinalize_value(v, mapping, key_name=k) for k, v in sorted(row.items())}
            for row in sorted_rows
        ]
    return out


def diff_real_db_snapshots(
    a: Mapping[str, list[dict[str, Any]]],
    b: Mapping[str, list[dict[str, Any]]],
) -> dict[str, list[str]]:
    """Diff two real-DB snapshots using ordinalized IDs + recursive timestamp presence."""
    shared = _uuids_in(a) & _uuids_in(b)
    na = normalize_random_ids_ordinal(a, keep=shared)
    nb = normalize_random_ids_ordinal(b, keep=shared)
    return m1194.diff_snapshots(na, nb, ignore_keys=frozenset(), preserve_time_presence=True)


def compare_response_bodies(
    clean_body: Any,
    fault_body: Any,
    *,
    keep: frozenset[str] | set[str] = frozenset(),
) -> tuple[bool, str]:
    """Compare HTTP response payloads (ordinalized IDs + recursive timestamp presence).

    ``keep``: seeded IDs, compared literally; only IDs the request created are numbered.

    Returns `(equal, summary)`. Catches HTTP 200 responses with wrong score,
    wrong correct count, or wrong paper/test ID.
    """
    map_clean: dict[str, str] = {u: u for u in keep}
    map_fault: dict[str, str] = {u: u for u in keep}
    nc = _ordinalize_value(clean_body, map_clean)
    nf = _ordinalize_value(fault_body, map_fault)
    if nc == nf:
        return True, "giống phản hồi sạch"
    if isinstance(nc, dict) and isinstance(nf, dict):
        changed = sorted(k for k in set(nc.keys()) | set(nf.keys()) if nc.get(k) != nf.get(k))
        return False, f"khác phản hồi({','.join(changed)})"
    return False, "khác phản hồi"


def check_clean_read_sequence_determinism(
    seq_run_1: Sequence[str],
    seq_run_2: Sequence[str],
) -> tuple[bool, str]:
    """Verify two clean runs hit the exact same `/rest/v1/` read sequence."""
    if list(seq_run_1) == list(seq_run_2):
        return True, "ổn định"
    return False, f"dãy đọc khác ({len(seq_run_1)} vs {len(seq_run_2)})"


def classify_real_db_fault(
    *,
    clean_status: int | str,
    fault_status: int | str,
    replay_status: int | str | None,
    seed_snap: Mapping[str, list[dict[str, Any]]],
    clean_snap: Mapping[str, list[dict[str, Any]]],
    fault_snap: Mapping[str, list[dict[str, Any]]],
    replay_snap: Mapping[str, list[dict[str, Any]]] | None,
    clean_body: Any = None,
    fault_body: Any = None,
    check_response: bool = False,
    clean_reads_stable: bool = True,
    followup_status: int | str | None = None,
    followup_snap: Mapping[str, list[dict[str, Any]]] | None = None,
) -> tuple[str, str, str]:
    """Classify one real-DB fault observation with ordinal IDs + response check."""
    if not clean_reads_stable:
        return LABEL_UNMEASURED, "dãy đọc không ổn định giữa 2 lượt sạch", "-"
    if not (isinstance(clean_status, int) and 200 <= clean_status < 300):
        return LABEL_UNMEASURED, f"clean_status={clean_status}", "-"

    diff_vs_clean = diff_real_db_snapshots(clean_snap, fault_snap)
    diff_vs_seed = _without_auxiliary(diff_real_db_snapshots(seed_snap, fault_snap))
    summary = m1194._format_diff(diff_vs_clean)

    replay_diff_s = "-"
    replay_ok = False
    if replay_snap is not None:
        r_diff = _without_auxiliary(diff_real_db_snapshots(clean_snap, replay_snap))
        replay_diff_s = m1194._format_diff(r_diff, empty="giống lượt sạch")
        replay_ok = isinstance(replay_status, int) and 200 <= replay_status < 300 and not r_diff

    healed_on_followup = (
        followup_snap is not None
        and isinstance(followup_status, int)
        and 200 <= followup_status < 300
        and not diff_real_db_snapshots(clean_snap, followup_snap)
    )

    fault_is_2xx = isinstance(fault_status, int) and 200 <= fault_status < 300
    if fault_is_2xx:
        if check_response:
            body_ok, body_note = compare_response_bodies(clean_body, fault_body, keep=_uuids_in(seed_snap))
            if not body_ok:
                detail = f"{body_note}; {summary}" if diff_vs_clean else body_note
                return LABEL_WRONG_WRITE_OK, detail, replay_diff_s
        if not diff_vs_clean:
            return LABEL_PASS, "giống lượt sạch", replay_diff_s
        if set(diff_vs_clean.keys()).issubset(m1194.AUXILIARY_TABLES):
            return LABEL_AUX, summary, replay_diff_s
        if healed_on_followup:
            return LABEL_SELF_HEALED, summary, "giống lượt sạch (lượt sau)"
        return LABEL_WRONG_WRITE_OK, summary, replay_diff_s

    if diff_vs_seed:
        return LABEL_ERR_AFTER_WRITE, m1194._format_diff(diff_vs_seed), replay_diff_s
    if replay_ok:
        return LABEL_CLEAN_REJECT, "từ chối, 0 ghi, gửi lại đạt", replay_diff_s
    if healed_on_followup:
        return LABEL_SELF_HEALED, summary, "giống lượt sạch (lượt sau)"
    return LABEL_STUCK, summary, replay_diff_s


@dataclass(frozen=True)
class MilestoneReport:
    without_1191_reading_red: bool | None
    fake_clean_reject_matches_real: bool | None
    two_runs_identical: bool | None
    notes: dict[str, str] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "without_1191_reading_red": self.without_1191_reading_red,
            "fake_clean_reject_matches_real": self.fake_clean_reject_matches_real,
            "two_runs_identical": self.two_runs_identical,
        }
        if self.notes:
            out["notes"] = dict(self.notes)
        return out


def verify_milestones(
    *,
    reading_labels_without_1191: Sequence[str] | None = None,
    fake_clean_reject_route_label: str | None = None,
    run1_labels: Mapping[tuple[str, int], str] | None = None,
    run2_labels: Mapping[tuple[str, int], str] | None = None,
    notes: Mapping[str, str] | None = None,
) -> MilestoneReport:
    """Evaluate the 3 mandatory Commit 2 milestone checks."""
    merged_notes = dict(notes or {})
    no_1191_red: bool | None = None
    if reading_labels_without_1191 is not None:
        no_1191_red = any(lbl in m1194.ERROR_LABELS for lbl in reading_labels_without_1191)
    else:
        merged_notes.setdefault("without_1191_reading_red", "chua_co_REAL_DB_BASELINE_NO_1191_TABLE")
    fake_match: bool | None = None
    if fake_clean_reject_route_label is not None:
        fake_match = fake_clean_reject_route_label == LABEL_CLEAN_REJECT
    else:
        merged_notes.setdefault("fake_clean_reject_matches_real", "chua_co_duong_Tu_choi_sach_trong_fake_baseline")
    identical: bool | None = None
    if run1_labels is not None and run2_labels is not None:
        identical = dict(run1_labels) == dict(run2_labels)
    else:
        merged_notes.setdefault("two_runs_identical", "chua_chay_du_2_luot")
    return MilestoneReport(
        without_1191_reading_red=no_1191_red,
        fake_clean_reject_matches_real=fake_match,
        two_runs_identical=identical,
        notes=merged_notes,
    )


def suite_exit_code(rows: Sequence["RealDbRow"], milestones: MilestoneReport) -> int:
    """Non-zero when a read was not measured or the two measurements disagree."""
    unmeasured = any(r.label == LABEL_UNMEASURED for r in rows)
    return 1 if unmeasured or milestones.two_runs_identical is False else 0


async def wait_background_tasks(timeout_seconds: float = 5.0) -> None:
    """Yield and wait for pending asyncio tasks spawned by a request before snapshotting."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_seconds
    current = asyncio.current_task()
    while True:
        pending = [t for t in asyncio.all_tasks(loop) if t is not current and not t.done()]
        if not pending:
            return
        remaining = deadline - loop.time()
        if remaining <= 0:
            return
        await asyncio.wait(pending, timeout=min(remaining, 0.2))


@dataclass(frozen=True)
class RealDbRow:
    order: int
    method: str
    path: str
    read_idx: int
    rpc_calls: int
    rpc_names: tuple[str, ...]
    fault_kind: str
    fault_status: int | str
    replay_status: int | str | None
    fault_diff: str
    replay_diff: str
    label: str


READING_SUBMIT_ROUTE = "POST /api/reading/test/attempts/{attempt_id}/submit"
# Read by the sign-in guard on every route, so a match there proves nothing about the route.
GUARD_TABLES = frozenset({"users", "runtime_flags", "account_deletion_requests"})


def _table_cells(path: Path) -> list[list[str]]:
    """Cells of every data row of a measurement table; a missing file is an error."""
    return [
        [cell.strip().strip("`*") for cell in line.strip().strip("|").split(" | ")]
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.startswith("| ")
    ]


def match_fake_clean_reject(
    fake_rows: Sequence[Sequence[str]],
    real_labels: Mapping[tuple[str, str], Sequence[str]],
) -> tuple[str, str, str] | None:
    """First read that the fake store calls a clean reject and Postgres measured too.

    The same route and the same table are compared. Read numbers cannot be: the two
    drivers sign in differently, so they count different reads. Any other label on
    Postgres for that table wins, so a disagreement is never hidden.
    """
    for cells in fake_rows:
        if cells[-1] != LABEL_CLEAN_REJECT:
            continue
        for (route_name, table), labels in real_labels.items():
            if route_name in cells and table in cells and table not in GUARD_TABLES:
                return route_name, table, next((x for x in labels if x != LABEL_CLEAN_REJECT), LABEL_CLEAN_REJECT)
    return None


def render_real_db_table(
    rows: Sequence[RealDbRow],
    *,
    base_label: str,
    milestones: MilestoneReport,
) -> str:
    label_counts = Counter(r.label for r in rows)
    route_keys = {(r.method, r.path) for r in rows}
    rpc_routes = sum(
        1 for spec in TARGET_15_REAL_DB_ROUTES
        if any(r.method == spec.method and r.path == spec.path and r.rpc_calls > 0 for r in rows)
    )
    lines = [
        "# Bảng đo Mục 1216 Commit 2 — chế độ `--db real` (đo lượt đọc hỏng khi nộp bài)",
        "",
        f"- **Nền đo:** `{base_label}`",
        "- **Giới hạn phép so giờ:** công cụ thấy ca **thiếu giờ** (có ↔ trống ở mọi tầng JSON, gồm `created_at` và `updated_at`), **không** thấy ca **sai giờ** (hai mốc giờ khác nhau đều gom thành `<has_time>`).",
        f"- **Tổng số đường:** `{len(route_keys)}/{len(TARGET_15_REAL_DB_ROUTES)}` · **Đường có gọi hàm SQL (RPC):** `{rpc_routes}`",
        f"- **Đếm nhãn:** `{dict(sorted(label_counts.items()))}`",
        f"- **3 mốc:** `{milestones.as_dict()}`",
        "",
        "| # | Đường | Đọc # | Số RPC | Hàm RPC | Kiểu hỏng | Mã lỗi | Mã gửi lại | Khác biệt lúc hỏng | Khác biệt sau gửi lại | Nhãn |",
        "|---:|---|---:|---:|---|---|---|---|---|---|---|",
    ]
    for r in rows:
        rpcs = ", ".join(r.rpc_names) if r.rpc_names else "-"
        rs = str(r.replay_status) if r.replay_status is not None else "-"
        lines.append(
            f"| {r.order} | `{r.method} {r.path}` | {r.read_idx} | {r.rpc_calls} | `{rpcs}` | "
            f"`{r.fault_kind}` | `{r.fault_status}` | `{rs}` | `{r.fault_diff}` | `{r.replay_diff}` | {r.label} |"
        )
    return "\n".join(lines) + "\n"


SEED_USER_ID = "11111111-1111-4111-8111-111111111111"
SEED_USER_EMAIL = "seed1216@example.test"
SEED_TEST_CODE = "SEED-R-1216"
SEED_ATTEMPT_ID = "33333333-3333-4333-8333-333333333333"

# One activated learner and one invented four-question paper. The submitted answers
# below: 1 and 2 right, 3 wrong, 4 right only through the second accepted spelling kept in
# ``web_explanation_objects``. A failed read that is swallowed there lowers the score.
READING_SEED_SQL = f"""
INSERT INTO auth.users (id, email) VALUES ('{SEED_USER_ID}', '{SEED_USER_EMAIL}') ON CONFLICT DO NOTHING;
INSERT INTO users (id, email, display_name, role, is_active, onboarding_completed)
VALUES ('{SEED_USER_ID}', '{SEED_USER_EMAIL}', 'Seed 1216', 'user', true, true)
ON CONFLICT (id) DO UPDATE SET is_active = true, role = 'user';
WITH code AS (
  INSERT INTO access_codes (id, code, is_used, used_by, used_at, permissions)
  VALUES ('66666666-6666-4666-8666-666666666666', 'SEED-1216', true, '{SEED_USER_ID}', now(), '["reading", "listening", "writing"]'::jsonb)
  RETURNING id
)
INSERT INTO user_code_assignments (id, user_id, code_id, is_active)
SELECT '77777777-7777-4777-8777-777777777777', '{SEED_USER_ID}', id, true FROM code;
INSERT INTO reading_tests (id, test_id, title, passage_count, total_questions, status, is_public)
VALUES ('22222222-2222-4222-8222-222222222222', '{SEED_TEST_CODE}', 'Seed Reading 1216', 1, 4, 'published', true);
INSERT INTO reading_passages (id, library, slug, title, body_markdown, test_id, passage_order, status)
VALUES ('44444444-4444-4444-8444-444444444444', 'l3_test', 'seed-r-1216-p1', 'Seed passage', 'An invented paragraph.',
        '22222222-2222-4222-8222-222222222222', 1, 'published');
INSERT INTO reading_questions (id, passage_id, q_num, question_type, prompt, answer, skill_tag, order_num)
SELECT ('55555555-5555-4555-8555-55555555555' || n)::uuid, '44444444-4444-4444-8444-444444444444', n, 'short_answer', 'Invented question ' || n,
       jsonb_build_object('answer', 'word' || n), 'detail', n
FROM generate_series(1, 4) n;
INSERT INTO web_explanation_objects (id, object_id, content_version, source_test_key, skill, book_number, test_number,
  question_number, reading_test_id, payload, source_hash, audit_verdict, rights_status, editorial_status,
  serving_status, is_current)
VALUES ('88888888-8888-4888-8888-888888888888', 'cambridge-13-test-1-reading-q04', 'seed-v1', 'seed', 'reading', 13, 1, 4,
  '22222222-2222-4222-8222-222222222222',
  '{{"audit": {{"release_adjudication": {{"override_version": "cambridge-release-overrides/1.0"}}}},
     "item": {{"answer": {{"canonical": "word4", "accepted_forms": ["word4", "other4"]}}}}}}'::jsonb,
  'seed', 'PASS', 'seed', 'seed', 'seed', true);
"""

READING_SUBMIT_ATTEMPT_SQL = f"""
INSERT INTO reading_test_attempts (id, user_id, test_id, status, attempt_purpose)
VALUES ('{SEED_ATTEMPT_ID}', '{SEED_USER_ID}', '22222222-2222-4222-8222-222222222222', 'in_progress', 'practice');
"""

READING_SUBMIT_BODY: dict[str, Any] = {
    "answers": [{"q_num": n, "user_answer": text} for n, text in enumerate(("word1", "word2", "wrong", "other4"), 1)]
}

# Listening seed IDs — verified against backend/migrations/{056,065,066,068,157,224,258,295}.
SEED_LISTENING_TEST_UUID = "91111111-1111-4111-8111-111111111111"
SEED_LISTENING_TEST_CODE = "SEED-L-1216"
SEED_LISTENING_CONTENT_ID = "92222222-2222-4222-8222-222222222222"
SEED_LISTENING_EXERCISE_ID = "93333333-3333-4333-8333-333333333333"
SEED_LISTENING_ATTEMPT_ID = "94444444-4444-4444-8444-444444444444"

# As for Reading, "other4" is accepted for question 4 only through
# ``web_explanation_objects``: a swallowed failure of that read lowers the score.
# The start route answers 422 without a full-audio path on the test row.
# Constraints verified from migrations:
# - listening_tests: test_id (NOT NULL UNIQUE active), title (NOT NULL),
#   test_type (NOT NULL mig 157, CHECK in full/mini/drill/practice), status, is_public (mig 258).
# - listening_content: source_type (CHECK allows 'test_section' mig 066),
#   audio_storage_path/audio_duration_seconds(>0)/audio_size_bytes(>0)/accent_tag/transcript/title (NOT NULL mig 056),
#   test_id/section_num(1..4) (mig 066).
# - listening_exercises: content_id (NOT NULL FK), exercise_type (CHECK allows 'mini_test'), payload (JSONB), status.
LISTENING_SEED_SQL = f"""
INSERT INTO listening_tests (id, test_id, title, test_type, status, is_public,
  full_audio_storage_path, full_audio_duration_seconds)
VALUES ('{SEED_LISTENING_TEST_UUID}', '{SEED_LISTENING_TEST_CODE}', 'Seed Listening 1216', 'full', 'published', true,
  'seed/listening-1216-full.mp3', 60);
INSERT INTO listening_content (
  id, test_id, section_num, source_type,
  audio_storage_path, audio_duration_seconds, audio_size_bytes,
  accent_tag, transcript, status, title
)
VALUES (
  '{SEED_LISTENING_CONTENT_ID}', '{SEED_LISTENING_TEST_UUID}', 1, 'test_section',
  'seed/listening-1216.mp3', 60, 1024,
  'uk_rp', 'Invented listening transcript.', 'published', 'Seed Section 1'
);
INSERT INTO listening_exercises (id, content_id, exercise_type, payload, order_num, status)
VALUES (
  '{SEED_LISTENING_EXERCISE_ID}', '{SEED_LISTENING_CONTENT_ID}', 'mini_test',
  '{{"questions": [{{"q_num": 1, "prompt": "Q1"}}, {{"q_num": 2, "prompt": "Q2"}}, {{"q_num": 3, "prompt": "Q3"}}, {{"q_num": 4, "prompt": "Q4"}}],
     "answers": [
       {{"q_num": 1, "answer": "word1", "alternatives": []}},
       {{"q_num": 2, "answer": "word2", "alternatives": []}},
       {{"q_num": 3, "answer": "word3", "alternatives": []}},
       {{"q_num": 4, "answer": "word4", "alternatives": []}}
     ]}}'::jsonb,
  1, 'published'
);
INSERT INTO web_explanation_objects (id, object_id, content_version, source_test_key, skill, book_number, test_number,
  question_number, listening_test_id, payload, source_hash, audit_verdict, rights_status, editorial_status,
  serving_status, is_current)
VALUES ('95555555-5555-4555-8555-555555555555', 'cambridge-13-test-1-listening-q04', 'seed-v1', 'seed', 'listening', 13, 1, 4,
  '{SEED_LISTENING_TEST_UUID}',
  '{{"audit": {{"release_adjudication": {{"override_version": "cambridge-release-overrides/1.0"}}}},
     "item": {{"answer": {{"canonical": "word4", "accepted_forms": ["word4", "other4"]}}}}}}'::jsonb,
  'seed', 'PASS', 'seed', 'seed', 'seed', true);
"""

# Constraints verified from migrations:
# - listening_test_attempts: test_id/user_id (NOT NULL FK mig 068),
#   resume_expires_at (NOT NULL, DEFAULT dropped mig 224!), status, answers (JSONB), attempt_purpose (mig 306).
LISTENING_ATTEMPT_SQL = f"""
INSERT INTO listening_test_attempts (
  id, test_id, user_id, status, answers, started_at, resume_expires_at, attempt_purpose
)
VALUES (
  '{SEED_LISTENING_ATTEMPT_ID}', '{SEED_LISTENING_TEST_UUID}', '{SEED_USER_ID}', 'in_progress',
  '[{{"q_num": 1, "user_answer": "word1"}}, {{"q_num": 2, "user_answer": "word2"}}, {{"q_num": 4, "user_answer": "other4"}}]'::jsonb,
  now(), now() + interval '1 hour', 'practice'
);
"""

LISTENING_PATCH_BODY: dict[str, Any] = {"q_num": 3, "user_answer": "word3"}

# Vocabulary / flashcard seed IDs — verified against backend/migrations/{019,027,110,317}.
SEED_FLASHCARD_VOCAB_ID = "95111111-1111-4111-8111-111111111111"
SEED_FLASHCARD_REVIEW_ID = "95222222-2222-4222-8222-222222222222"
SEED_FLASHCARD_CLIENT_REVIEW_ID = "95333333-3333-4333-8333-333333333333"
SEED_VOCAB_CARD_ID = "96111111-1111-4111-8111-111111111111"
SEED_VOCAB_SET_ID = "96222222-2222-4222-8222-222222222222"
SEED_VOCAB_SESSION_LEARN_ID = "96333333-3333-4333-8333-333333333333"
SEED_VOCAB_SESSION_TEST_ID = "96444444-4444-4444-8444-444444444444"
SEED_VOCAB_CLIENT_START_ID = "96555555-5555-4555-8555-555555555555"
SEED_VOCAB_CLIENT_ANSWER_ID = "96666666-6666-4666-8666-666666666666"
SEED_VOCAB_CLIENT_SUBMIT_ID = "96777777-7777-4777-8777-777777777777"

# Mock exam seed IDs — verified against backend/migrations/{145,154,445}.
SEED_MOCK_EXAM_ID = "97111111-1111-4111-8111-111111111111"
SEED_MOCK_EXAM_CODE = "MOCK-1216-A"

# Constraints verified from migrations 019 & 027:
# - users.feature_flags: {"flashcard_enabled": true} (services/feature_flags.py:88).
# - user_vocabulary: source_type IN ('used_well','needs_review','upgrade_suggested','manual'); ``mastery_status`` was dropped by migration 055.
# - flashcard_reviews: UNIQUE(user_id, vocabulary_id), ease_factor in [1.3,3.0], interval_days/review_count/lapse_count >= 0.
FLASHCARD_SEED_SQL = f"""
UPDATE users SET feature_flags = COALESCE(feature_flags, '{{}}'::jsonb) || '{{"flashcard_enabled": true}}'::jsonb
WHERE id = '{SEED_USER_ID}';
INSERT INTO user_vocabulary (id, user_id, headword, definition_vi, category, source_type, is_archived)
VALUES ('{SEED_FLASHCARD_VOCAB_ID}', '{SEED_USER_ID}', 'resilient', 'kiên cường', 'topic', 'manual', false);
INSERT INTO flashcard_reviews (id, user_id, vocabulary_id, next_review_at, ease_factor, interval_days, review_count, lapse_count)
VALUES ('{SEED_FLASHCARD_REVIEW_ID}', '{SEED_USER_ID}', '{SEED_FLASHCARD_VOCAB_ID}', now() - interval '1 hour', 2.5, 1, 1, 0);
"""

# Constraints verified from migrations 110 & 317:
# - vocab_cards: slug UNIQUE NOT NULL, headword NOT NULL, category NOT NULL.
# - vocabulary_sets: status IN ('draft','published','archived'), created_by FK auth.users(id).
# - vocabulary_set_revisions: PK(set_id, revision), cards jsonb NOT NULL.
VOCAB_SET_SEED_SQL = f"""
INSERT INTO vocab_cards (id, slug, headword, category, gloss_vi, definition_en, example)
VALUES ('{SEED_VOCAB_CARD_ID}', 'seed-resilient-1216', 'resilient', 'seed-1216', 'kiên cường', 'able to recover quickly', 'She is resilient under pressure.');
INSERT INTO vocabulary_sets (id, title, description, status, version, published_revision, card_ids, library, course_ids, cohort_ids, created_by)
VALUES ('{SEED_VOCAB_SET_ID}', 'Seed Vocab Set 1216', 'Synthetic set', 'published', 1, 1, ARRAY['{SEED_VOCAB_CARD_ID}']::uuid[], true, '{{}}'::uuid[], '{{}}'::uuid[], '{SEED_USER_ID}');
INSERT INTO vocabulary_set_revisions (set_id, revision, title, description, cards, library, course_ids, cohort_ids)
VALUES (
  '{SEED_VOCAB_SET_ID}', 1, 'Seed Vocab Set 1216', 'Synthetic set',
  '[{{"id": "{SEED_VOCAB_CARD_ID}", "slug": "seed-resilient-1216", "category": "seed-1216", "headword": "resilient", "gloss_vi": "kiên cường", "definition_en": "able to recover quickly", "example": "She is resilient under pressure."}}]'::jsonb,
  true, '{{}}'::uuid[], '{{}}'::uuid[]
);
"""

_VOCAB_SET_ITEMS_JSON = (
    f'[{{"card_id": "{SEED_VOCAB_CARD_ID}", "prompt": "kiên cường", "expected": "resilient", '
    f'"card": {{"id": "{SEED_VOCAB_CARD_ID}", "slug": "seed-resilient-1216", "category": "seed-1216", '
    f'"headword": "resilient", "gloss_vi": "kiên cường", "definition_en": "able to recover quickly", '
    f'"example": "She is resilient under pressure."}}}}]'
)

VOCAB_SESSION_LEARN_SQL = f"""
INSERT INTO vocabulary_set_sessions (id, user_id, set_id, revision, title, mode, start_payload, items, answers, completed)
VALUES (
  '{SEED_VOCAB_SESSION_LEARN_ID}', '{SEED_USER_ID}', '{SEED_VOCAB_SET_ID}', 1,
  'Seed Vocab Set 1216', 'learn',
  '{{"client_id": "{SEED_VOCAB_SESSION_LEARN_ID}", "mode": "learn", "review_only": false}}'::jsonb,
  '{_VOCAB_SET_ITEMS_JSON}'::jsonb, '[]'::jsonb, false
);
"""

VOCAB_SESSION_TEST_SQL = f"""
INSERT INTO vocabulary_set_sessions (id, user_id, set_id, revision, title, mode, start_payload, items, answers, completed)
VALUES (
  '{SEED_VOCAB_SESSION_TEST_ID}', '{SEED_USER_ID}', '{SEED_VOCAB_SET_ID}', 1,
  'Seed Vocab Set 1216', 'test',
  '{{"client_id": "{SEED_VOCAB_SESSION_TEST_ID}", "mode": "test", "review_only": false}}'::jsonb,
  '{_VOCAB_SET_ITEMS_JSON}'::jsonb, '[]'::jsonb, false
);
"""

# Constraints verified from migrations 145, 154, 445:
# - mock_exams: code UNIQUE NOT NULL, title NOT NULL, status IN ('draft','published','archived'),
#   exam_mode IN ('sequential','retake','live','self_paced').
# - cohort_id NULL => open to any eligible activated user.
# - trg_mock_paper_reference (migration 306) refuses a mock exam linked to a public paper.
MOCK_EXAM_SEED_SQL = f"""
UPDATE reading_tests SET is_public = false WHERE id = '22222222-2222-4222-8222-222222222222';
UPDATE listening_tests SET is_public = false WHERE id = '{SEED_LISTENING_TEST_UUID}';
INSERT INTO mock_exams (id, code, title, listening_test_id, reading_test_id, exam_mode, status, is_open)
VALUES (
  '{SEED_MOCK_EXAM_ID}', '{SEED_MOCK_EXAM_CODE}', 'Seed Mock Exam 1216',
  '{SEED_LISTENING_TEST_UUID}', '22222222-2222-4222-8222-222222222222',
  'sequential', 'published', true
);
"""

FLASHCARD_REVIEW_BODY: dict[str, Any] = {
    "rating": "good",
    "client_review_id": SEED_FLASHCARD_CLIENT_REVIEW_ID,
}
VOCAB_START_BODY: dict[str, Any] = {
    "client_id": SEED_VOCAB_CLIENT_START_ID,
    "mode": "test",
    "review_only": False,
}
VOCAB_ANSWER_BODY: dict[str, Any] = {
    "client_id": SEED_VOCAB_CLIENT_ANSWER_ID,
    "index": 0,
    "answer": "resilient",
}
VOCAB_SUBMIT_BODY: dict[str, Any] = {
    "client_id": SEED_VOCAB_CLIENT_SUBMIT_ID,
    "answers": ["resilient"],
}

# Speaking / Full Test / Course seed IDs — verified against backend/migrations/{033,060,118,126,177,187,189,200,222,224,230,309}.
SEED_SPEAKING_SESSION_ID = "98111111-1111-4111-8111-111111111111"
SEED_SPEAKING_QUESTION_ID = "98222222-2222-4222-8222-222222222222"
SEED_FT_ATTEMPT_ID = "98300000-0000-4000-8000-000000000000"
SEED_FT_P1_ID = "98311111-1111-4111-8111-111111111111"
SEED_FT_P2_ID = "98322222-2222-4222-8222-222222222222"
SEED_FT_P3_ID = "98333333-3333-4333-8333-333333333333"
SEED_COHORT_ID = "99111111-1111-4111-8111-111111111111"
SEED_STUDENT_ID = "99222222-2222-4222-8222-222222222222"
SEED_COURSE_BANK_ID = "99333333-3333-4333-8333-333333333333"
SEED_ASSIGNMENT_ID = "99444444-4444-4444-8444-444444444444"
SEED_ASSIGNMENT_ITEM_ID = "99555555-5555-4555-8555-555555555555"
SEED_COURSE_PRON_SET_ID = "99666666-6666-4666-8666-666666666666"
SEED_COURSE_PRON_CLIENT_ID = "99777777-7777-4777-8777-777777777777"

# Speaking scopes from routers/sessions.py _MODE_SCOPE: practice -> practice_single, test_full -> practice_full.
SPEAKING_ACCESS_CODE_SQL = """
UPDATE access_codes
SET permissions = '["reading", "listening", "writing", "practice_single", "practice_full"]'::jsonb
WHERE id = '66666666-6666-4666-8666-666666666666';
"""

# Constraints verified from migrations 126, 200, 224:
# - sessions.resume_expires_at is NOT NULL (DEFAULT dropped in mig 224).
# - questions: session_id, part, order_num (UNIQUE), question_text, question_type.
SPEAKING_SESSION_SQL = f"""
INSERT INTO sessions (id, user_id, mode, part, topic, status, started_at, resume_expires_at)
VALUES (
  '{SEED_SPEAKING_SESSION_ID}', '{SEED_USER_ID}', 'practice', 1,
  'Seed Speaking 1216', 'in_progress', now(), now() + interval '1 hour'
);
INSERT INTO questions (id, session_id, part, order_num, question_text, question_type, cue_card_bullets, cue_card_reflection)
VALUES (
  '{SEED_SPEAKING_QUESTION_ID}', '{SEED_SPEAKING_SESSION_ID}', 1, 1,
  'Where did you grow up, and do you still live there?', 'place', NULL, NULL
);
"""

# Full Test chain (migrations 200 & 224):
# - 3 test_full sessions sharing full_test_attempt_id, parts 1/2/3, resume_expires_at NOT NULL.
# - Canonical 9/1/5 questions + 15 graded responses so _bg_finalize_full_test completes on first poll.
FULL_TEST_SEED_SQL = f"""
INSERT INTO sessions (id, user_id, mode, part, topic, status, full_test_attempt_id, started_at, resume_expires_at)
VALUES
  ('{SEED_FT_P1_ID}', '{SEED_USER_ID}', 'test_full', 1, 'Seed Full Test P1', 'in_progress', '{SEED_FT_ATTEMPT_ID}', now(), now() + interval '1 hour'),
  ('{SEED_FT_P2_ID}', '{SEED_USER_ID}', 'test_full', 2, 'Seed Full Test P2', 'in_progress', '{SEED_FT_ATTEMPT_ID}', now(), now() + interval '1 hour'),
  ('{SEED_FT_P3_ID}', '{SEED_USER_ID}', 'test_full', 3, 'Seed Full Test P3', 'in_progress', '{SEED_FT_ATTEMPT_ID}', now(), now() + interval '1 hour');
INSERT INTO questions (id, session_id, part, order_num, question_text, question_type, cue_card_bullets, cue_card_reflection)
SELECT ('98410000-0000-4000-8000-00000000000' || n)::uuid, '{SEED_FT_P1_ID}', 1, n,
       'Invented P1 question ' || n, 'personal', NULL, NULL
FROM generate_series(1, 9) n;
INSERT INTO questions (id, session_id, part, order_num, question_text, question_type, cue_card_bullets, cue_card_reflection)
VALUES (
  '98420000-0000-4000-8000-000000000001', '{SEED_FT_P2_ID}', 2, 1,
  'Describe a useful book you read.', 'cuecard',
  '["What it was", "When you read it"]'::jsonb, 'Explain why it was useful.'
);
INSERT INTO questions (id, session_id, part, order_num, question_text, question_type, cue_card_bullets, cue_card_reflection)
SELECT ('98430000-0000-4000-8000-00000000000' || n)::uuid, '{SEED_FT_P3_ID}', 3, n,
       'Invented P3 question ' || n, 'opinion', NULL, NULL
FROM generate_series(1, 5) n;
INSERT INTO responses (id, session_id, question_id, transcript, feedback, overall_band, stt_status, grading_status)
SELECT ('98510000-0000-4000-8000-00000000000' || n)::uuid, '{SEED_FT_P1_ID}',
       ('98410000-0000-4000-8000-00000000000' || n)::uuid,
       'Seed full test part 1 answer.',
       '{{"band_fc": 7, "band_lr": 7, "band_gra": 7, "band_p": 7, "overall_band": 7.0}}'::jsonb,
       7.0, 'completed', 'completed'
FROM generate_series(1, 9) n;
INSERT INTO responses (id, session_id, question_id, transcript, feedback, overall_band, stt_status, grading_status)
VALUES (
  '98520000-0000-4000-8000-000000000001', '{SEED_FT_P2_ID}',
  '98420000-0000-4000-8000-000000000001',
  'Seed full test part 2 answer.',
  '{{"band_fc": 7, "band_lr": 7, "band_gra": 7, "band_p": 7, "overall_band": 7.0}}'::jsonb,
  7.0, 'completed', 'completed'
);
INSERT INTO responses (id, session_id, question_id, transcript, feedback, overall_band, stt_status, grading_status)
SELECT ('98530000-0000-4000-8000-00000000000' || n)::uuid, '{SEED_FT_P3_ID}',
       ('98430000-0000-4000-8000-00000000000' || n)::uuid,
       'Seed full test part 3 answer.',
       '{{"band_fc": 7, "band_lr": 7, "band_gra": 7, "band_p": 7, "overall_band": 7.0}}'::jsonb,
       7.0, 'completed', 'completed'
FROM generate_series(1, 5) n;
"""

# Course assignment & pronunciation seed (migrations 033, 060, 118, 177, 187, 189, 222, 230, 309):
# - cohorts.is_active=true; students linked via user_id & cohort_id.
# - quiz_banks.skill_area='course', grammar_* columns NULL (satisfies mig 309 CHECK).
# - class_assignments.skill='course' (allowed mig 187), publish_at NULL, due_at in future.
# - class_assignment_items.mastery carries a completed 'retry_full' attempt with section_attempt_pending=false.
COURSE_SEED_SQL = f"""
INSERT INTO cohorts (id, name, is_active)
VALUES ('{SEED_COHORT_ID}', 'Seed Cohort 1216', true);
INSERT INTO students (id, student_code, full_name, user_id, cohort_id)
VALUES ('{SEED_STUDENT_ID}', 'SEED-STU-1216', 'Seed Student 1216', '{SEED_USER_ID}', '{SEED_COHORT_ID}');
INSERT INTO quiz_banks (id, code, title, skill_area, meta, words_count, is_published)
VALUES ('{SEED_COURSE_BANK_ID}', 'SEED-C-1216', 'Seed Course 1216', 'course', '{{}}'::jsonb, 1, true);
INSERT INTO class_assignments (id, cohort_id, skill, content_id, content_config, title, due_at, status)
VALUES (
  '{SEED_ASSIGNMENT_ID}', '{SEED_COHORT_ID}', 'course', '{SEED_COURSE_BANK_ID}',
  '{{"pass_pct": 80}}'::jsonb, 'Seed Course Assignment 1216', now() + interval '7 days', 'published'
);
INSERT INTO class_assignment_items (id, assignment_id, student_id, state, opened_at, mastery)
VALUES (
  '{SEED_ASSIGNMENT_ITEM_ID}', '{SEED_ASSIGNMENT_ID}', '{SEED_STUDENT_ID}', 'opened',
  now() - interval '10 minutes',
  '{{"active_section_attempt_no": 1, "section_attempt_pending": false,
     "attempts": [{{"phase": "run", "completed": true, "pct": 40.0, "next_action": "retry_full", "sessions": [], "duration_sec": 60}}]}}'::jsonb
);
"""

# course_pronunciation_sets (migration 222): content_hash NOT NULL, sentences/playback_rates JSON arrays.
COURSE_PRON_SET_SQL = f"""
INSERT INTO course_pronunciation_sets (
  id, bank_id, title, locale, provider, voice_engine, voice,
  content_hash, playback_rates, sentences, is_active
)
VALUES (
  '{SEED_COURSE_PRON_SET_ID}', '{SEED_COURSE_BANK_ID}', 'Seed Pron 1216',
  'en-GB', 'azure', 'kokoro', 'bf_emma', 'seed-1216', '[0.85, 1.0]'::jsonb,
  '[{{"id": "s1", "order": 1, "text": "Hello world"}}]'::jsonb, true
);
"""

SPEAKING_CREATE_BODY: dict[str, Any] = {
    "mode": "practice",
    "part": 1,
    "topic": "Seed Speaking 1216",
}
COURSE_FULL_RETRY_BODY: dict[str, Any] = {
    "bank_id": SEED_COURSE_BANK_ID,
    "class_item": SEED_ASSIGNMENT_ITEM_ID,
}
FULL_TEST_FINALIZE_BODY: dict[str, Any] = {
    "p1_id": SEED_FT_P1_ID,
    "p2_id": SEED_FT_P2_ID,
    "p3_id": SEED_FT_P3_ID,
}

_FAKE_TRANSCRIPT_1216 = (
    "I grew up in a quiet coastal town where people value community and outdoor life. "
    "Every morning I walked along the shoreline before school, which helped me stay relaxed. "
    "Even though I live in a larger city now, I still visit my hometown whenever I have time."
)


def _make_synthetic_wav_bytes(*, duration_s: float = 0.8, sample_rate: int = 16_000, freq_hz: float = 440.0) -> bytes:
    """Build a valid audible mono 16-bit PCM WAV (>=350 ms, peak > -60 dBFS) using stdlib."""
    frame_count = int(sample_rate * duration_s)
    frames = bytearray()
    for i in range(frame_count):
        sample = int(16_000 * math.sin(2.0 * math.pi * freq_hz * i / sample_rate))
        frames.extend(struct.pack("<h", sample))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(frames))
    return buf.getvalue()


class _AsyncioWithoutWaiting:
    """The asyncio module with ``sleep`` cut to one loop turn."""

    def __getattr__(self, name: str) -> Any:
        return getattr(asyncio, name)

    @staticmethod
    async def sleep(_seconds: float) -> None:
        await asyncio.sleep(0)


@contextmanager
def _fake_ai_providers_for_route(path: str):
    """Install deterministic in-process fake AI/STT stubs for real-DB runs (0 paid/network calls)."""
    with ExitStack() as stack:
        def _patch(obj: Any, attr: str, value: Any) -> None:
            orig = getattr(obj, attr)
            setattr(obj, attr, value)
            stack.callback(setattr, obj, attr, orig)

        if path == "/sessions/{session_id}/responses":
            from routers import grading as grading_router

            async def _fake_stt(_audio_bytes: bytes, *, filename: str = "audio.wav") -> dict[str, Any]:
                return {
                    "transcript": _FAKE_TRANSCRIPT_1216,
                    "duration_seconds": 25.0,
                    "confidence": 0.95,
                    "transcript_model": "fake-whisper-1216",
                    "segments": [],
                }

            async def _fake_grade(**_kwargs: Any) -> dict[str, Any]:
                return {
                    "band_fc": 6,
                    "band_lr": 6,
                    "band_gra": 6,
                    "band_p": 6,
                    "overall_band": 6.0,
                    "strengths": ["Clear structure."],
                    "improvements": ["Use more varied vocabulary."],
                    "fc_feedback": "Clear.",
                    "lr_feedback": "Clear.",
                    "gra_feedback": "Clear.",
                    "p_feedback": "Clear.",
                    "grammar_issues": [],
                    "vocabulary_issues": [],
                    "corrections": [],
                    "grammar_recommendations": [],
                    "model_used": "fake-claude-1216",
                }

            class _NoopJudge:
                async def judge(self, **_kwargs: Any) -> None:
                    return None

            class _NoopGrammar:
                async def check(self, *_args: Any, **_kwargs: Any) -> None:
                    return None

            async def _fake_pron_safe(*_args: Any, **_kwargs: Any) -> None:
                return None

            async def _fake_pron_sampled(*_args: Any, **_kwargs: Any) -> tuple[None, Any]:
                return None, grading_router.PronSample("unavailable")

            _patch(grading_router, "transcribe_from_bytes", _fake_stt)
            _patch(grading_router.claude_grader, "grade_response", _fake_grade)
            _patch(grading_router, "get_judge", lambda: _NoopJudge())
            _patch(grading_router, "get_grammar_check_service", lambda: _NoopGrammar())
            _patch(grading_router, "_assess_pronunciation_safe", _fake_pron_safe)
            _patch(grading_router, "_assess_pronunciation_sampled", _fake_pron_sampled)
        elif path == "/api/quiz/course/pronunciation/submit":
            from services import course_pronunciation as cp_service

            async def _fake_azure(**_kwargs: Any) -> dict[str, Any]:
                return {
                    "pronunciation_score": 85.0,
                    "accuracy_score": 86.0,
                    "fluency_score": 84.0,
                    "completeness_score": 100.0,
                    "words": [
                        {"word": "hello", "accuracy_score": 86.0, "error_type": "None", "phonemes": []},
                        {"word": "world", "accuracy_score": 86.0, "error_type": "None", "phonemes": []},
                    ],
                    "short_summary": [],
                    "raw_payload": {"DisplayText": "Hello world"},
                }

            _patch(cp_service.azure_pronunciation, "assess_pronunciation", _fake_azure)
        elif path == "/api/flashcards/{vocab_id}/review":
            # Off by default in config.py; the per-learner flag comes from FLASHCARD_SEED_SQL.
            from routers import flashcards as flashcards_router

            _patch(flashcards_router.settings, "FLASHCARD_ENABLED", True)
        elif path == "/sessions/finalize-full-test":
            # The finalizer waits 8 s before each poll of grades that are already seeded.
            # The polls stay; only the waiting goes, about 8 of the 14 minutes of a full run.
            from routers import sessions as sessions_router

            _patch(sessions_router, "asyncio", _AsyncioWithoutWaiting())
        yield


SUPPORTED_LIVE_PATHS: frozenset[str] = frozenset({
    "/api/reading/test/{test_id}/attempts",
    "/api/reading/test/attempts/{attempt_id}/submit",
    "/api/listening/tests/{test_id}/attempts",
    "/api/listening/tests/attempts/{attempt_id}/answers",
    "/api/listening/tests/attempts/{attempt_id}/submit",
    "/sessions",
    "/sessions/{session_id}/responses",
    "/api/flashcards/{vocab_id}/review",
    "/api/vocabulary-sets/sessions/{session_id}/submit",
    "/api/vocabulary-sets/{set_id}/sessions",
    "/api/vocabulary-sets/sessions/{session_id}/answers",
    "/api/quiz/course/full-retry",
    "/api/quiz/course/pronunciation/submit",
    "/sessions/finalize-full-test",
    "/api/mock-exams/{code}/sittings",
})



def _mint_learner_jwt(secret: str) -> str:
    """A learner session token carrying the identity the auth stub returns."""
    def _b64(data: bytes) -> bytes:
        return base64.urlsafe_b64encode(data).rstrip(b"=")

    claims = {"sub": SEED_USER_ID, "email": SEED_USER_EMAIL, "role": "authenticated",
              "aud": "authenticated", "aal": "aal1", "exp": 4102444800}
    signing_input = _b64(b'{"alg":"HS256","typ":"JWT"}') + b"." + _b64(json.dumps(claims).encode())
    sig = _b64(hmac.new(secret.encode(), signing_input, hashlib.sha256).digest())
    return (signing_input + b"." + sig).decode()


def start_proxy_server(cfg: RealDbConfig) -> str:
    """Listen on ``REAL_DB_PROXY_PORT``: the app reaches its database through this
    address, so the proxy must be a real server, not an in-process transport."""
    import threading
    import time

    import uvicorn

    app, _state = create_fault_proxy_app(cfg.pgrst_url, plog_path=cfg.plog_path)
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=cfg.proxy_port, log_level="error"))
    threading.Thread(target=server.run, name="fault-proxy-1216", daemon=True).start()
    deadline = time.monotonic() + 10
    while not server.started:
        if time.monotonic() > deadline:
            raise RuntimeError(f"fault proxy did not start on port {cfg.proxy_port}")
        time.sleep(0.05)
    return f"http://127.0.0.1:{cfg.proxy_port}"


def wait_postgrest_ready(cfg: RealDbConfig, *, timeout_seconds: float = 40.0) -> None:
    """PostgREST loses its connections when the database is recreated: wait until it
    serves the seeded paper again, three times in a row, before measuring."""
    import time

    deadline = time.monotonic() + timeout_seconds
    good = 0
    with httpx.Client(trust_env=False, timeout=5) as client:
        while good < 3:
            try:
                resp = client.get(
                    f"{cfg.pgrst_url.rstrip('/')}/reading_tests?select=test_id&test_id=eq.{SEED_TEST_CODE}",
                    headers={"Authorization": f"Bearer {cfg.service_key}"},
                )
                good = good + 1 if resp.status_code == 200 and resp.json() else 0
            except httpx.HTTPError:
                good = 0
            if good < 3:
                if time.monotonic() > deadline:
                    raise RuntimeError("PostgREST did not come back after the database was recreated")
                time.sleep(0.05)


def make_reading_live_measure_fn(
    *,
    app: Any | None = None,
    proxy_app: Any | None = None,
    proxy_state: FaultProxyState | None = None,
    run_sql: Callable[[str, str], str] | None = None,
    clone_db: Callable[[RealDbConfig], None] | None = None,
    auth_token: str | None = None,
    snapshot_tables: Sequence[str] | None = None,
) -> Callable[[RealDbRouteSpec, RealDbConfig, int | None], dict[str, Any]]:
    """Build an end-to-end measurement callback for the first 2 Reading routes.

    Per call:
    1. Clones a fresh DB from template 1085 (via `clone_db` or `build_fresh_db_commands`).
    2. Seeds synthetic Reading test (+ attempt row for submit).
    3. Flushes server caches (`flush_server_caches()`) inside the app process.
    4. Arms the HTTP fault-injecting proxy (`/_fault_ctrl`).
    5. Calls the real FastAPI route (with outbound network blocked).
    6. Waits for background tasks (`wait_background_tasks()`).
    7. Snapshots Postgres tables (`run_sql`) and returns status, body, snap,
       `read_sequence`, `rpc_calls`, and `rpc_names`.
    """
    import subprocess

    def _default_clone_db(cfg: RealDbConfig) -> None:
        ensure_throwaway_cluster(cfg)
        for cmd in build_fresh_db_commands(cfg):
            subprocess.run(cmd, check=True, capture_output=True, text=True)

    def _default_run_sql(db_url: str, sql: str) -> str:
        proc = subprocess.run(
            ["psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-tAq", db_url],
            input=sql,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode:
            raise RuntimeError(f"psql failed: {proc.stderr.strip()[:600]}")
        return proc.stdout.strip()

    # One loop for every request: the app keeps async clients bound to their first loop.
    runner = asyncio.Runner()
    live_proxy_url: list[str] = []
    do_clone = clone_db or _default_clone_db
    do_sql = run_sql or _default_run_sql

    def _snapshot(db_url: str) -> dict[str, list[dict[str, Any]]]:
        """Every public table, so a write outside the exam tables is seen too."""
        tables = list(snapshot_tables or ())
        if not tables:
            tables = do_sql(
                db_url,
                "SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1",
            ).split()
        body = " UNION ALL ".join(
            f"SELECT '{tbl}' AS tbl, json_agg(t) AS rows FROM \"{tbl}\" t" for tbl in tables
        )
        raw = do_sql(db_url, f"SELECT COALESCE(json_object_agg(tbl, rows) FILTER (WHERE rows IS NOT NULL), '{{}}') FROM ({body}) s")
        return json.loads(raw or "{}")

    def _measure(spec: RealDbRouteSpec, cfg: RealDbConfig, fault_idx: int | None) -> dict[str, Any]:
        if spec.path not in SUPPORTED_LIVE_PATHS:
            return {"status": "unmeasured", "reason": "pending_fixture", "read_sequence": []}

        db_url = f"{cfg.pg_url.rstrip('/')}/{cfg.db_name}"
        do_clone(cfg)
        do_sql(db_url, READING_SEED_SQL)
        if spec.group == "listening":
            do_sql(db_url, LISTENING_SEED_SQL)
            if spec.path != "/api/listening/tests/{test_id}/attempts":
                do_sql(db_url, LISTENING_ATTEMPT_SQL)
        elif spec.path == "/api/flashcards/{vocab_id}/review":
            do_sql(db_url, FLASHCARD_SEED_SQL)
        elif spec.path == "/api/vocabulary-sets/{set_id}/sessions":
            do_sql(db_url, VOCAB_SET_SEED_SQL)
        elif spec.path == "/api/vocabulary-sets/sessions/{session_id}/answers":
            do_sql(db_url, VOCAB_SET_SEED_SQL)
            do_sql(db_url, VOCAB_SESSION_LEARN_SQL)
        elif spec.path == "/api/vocabulary-sets/sessions/{session_id}/submit":
            do_sql(db_url, VOCAB_SET_SEED_SQL)
            do_sql(db_url, VOCAB_SESSION_TEST_SQL)
        elif spec.path == "/sessions":
            do_sql(db_url, SPEAKING_ACCESS_CODE_SQL)
        elif spec.path == "/sessions/{session_id}/responses":
            do_sql(db_url, SPEAKING_ACCESS_CODE_SQL)
            do_sql(db_url, SPEAKING_SESSION_SQL)
        elif spec.path == "/sessions/finalize-full-test":
            do_sql(db_url, SPEAKING_ACCESS_CODE_SQL)
            do_sql(db_url, FULL_TEST_SEED_SQL)
        elif spec.path == "/api/quiz/course/full-retry":
            do_sql(db_url, COURSE_SEED_SQL)
        elif spec.path == "/api/quiz/course/pronunciation/submit":
            do_sql(db_url, COURSE_SEED_SQL)
            do_sql(db_url, COURSE_PRON_SET_SQL)
        elif spec.group == "mock_exam":
            do_sql(db_url, LISTENING_SEED_SQL)
            do_sql(db_url, MOCK_EXAM_SEED_SQL)
        elif "submit" in spec.path:
            do_sql(db_url, READING_SUBMIT_ATTEMPT_SQL)
        if app is None:
            if not live_proxy_url:
                live_proxy_url.append(start_proxy_server(cfg))
            wait_postgrest_ready(cfg)
        seed_snap = _snapshot(db_url)

        async def _call_once(f_idx: int | None) -> dict[str, Any]:
            restore_net = install_outbound_network_block()
            try:
                flush_server_caches()
                local_app = app
                if local_app is None:
                    import main as backend_main
                    local_app = backend_main.app

                with _fake_ai_providers_for_route(spec.path if app is None else ""):
                    if live_proxy_url:
                        ctrl = httpx.AsyncClient(base_url=live_proxy_url[0], trust_env=False)
                    else:
                        ctrl = httpx.AsyncClient(
                            transport=httpx.ASGITransport(app=proxy_app), base_url="http://127.0.0.1"
                        )
                    async with ctrl as proxy_client:
                        await proxy_client.post(
                            "/_fault_ctrl",
                            json={"action": "arm", "fault_at": f_idx, "fault_count": 1},
                        )
                        tok = auth_token or _mint_learner_jwt(cfg.jwt_secret)
                        headers = {"Authorization": f"Bearer {tok}"}
                        async with httpx.AsyncClient(
                            transport=httpx.ASGITransport(app=local_app, raise_app_exceptions=False),
                            base_url="http://127.0.0.1",
                        ) as api_client:
                            if spec.path == "/api/reading/test/attempts/{attempt_id}/submit":
                                resp = await api_client.post(
                                    f"/api/reading/test/attempts/{SEED_ATTEMPT_ID}/submit",
                                    headers=headers,
                                    json=READING_SUBMIT_BODY,
                                )
                            elif spec.path == "/api/reading/test/{test_id}/attempts":
                                resp = await api_client.post(
                                    f"/api/reading/test/{SEED_TEST_CODE}/attempts",
                                    headers=headers,
                                    json={},
                                )
                            elif spec.path == "/api/listening/tests/{test_id}/attempts":
                                resp = await api_client.post(
                                    f"/api/listening/tests/{SEED_LISTENING_TEST_UUID}/attempts",
                                    headers=headers,
                                    json={},
                                )
                            elif spec.path == "/api/listening/tests/attempts/{attempt_id}/answers":
                                resp = await api_client.patch(
                                    f"/api/listening/tests/attempts/{SEED_LISTENING_ATTEMPT_ID}/answers",
                                    headers=headers,
                                    json=LISTENING_PATCH_BODY,
                                )
                            elif spec.path == "/api/listening/tests/attempts/{attempt_id}/submit":
                                resp = await api_client.post(
                                    f"/api/listening/tests/attempts/{SEED_LISTENING_ATTEMPT_ID}/submit",
                                    headers=headers,
                                    json={},
                                )
                            elif spec.path == "/sessions":
                                resp = await api_client.post(
                                    "/sessions",
                                    headers=headers,
                                    json=SPEAKING_CREATE_BODY,
                                )
                            elif spec.path == "/sessions/{session_id}/responses":
                                resp = await api_client.post(
                                    f"/sessions/{SEED_SPEAKING_SESSION_ID}/responses",
                                    headers=headers,
                                    data={"question_id": SEED_SPEAKING_QUESTION_ID},
                                    files={"audio_file": ("answer.wav", _make_synthetic_wav_bytes(), "audio/wav")},
                                )
                            elif spec.path == "/api/flashcards/{vocab_id}/review":
                                resp = await api_client.post(
                                    f"/api/flashcards/{SEED_FLASHCARD_VOCAB_ID}/review",
                                    headers=headers,
                                    json=FLASHCARD_REVIEW_BODY,
                                )
                            elif spec.path == "/api/vocabulary-sets/{set_id}/sessions":
                                resp = await api_client.post(
                                    f"/api/vocabulary-sets/{SEED_VOCAB_SET_ID}/sessions",
                                    headers=headers,
                                    json=VOCAB_START_BODY,
                                )
                            elif spec.path == "/api/vocabulary-sets/sessions/{session_id}/answers":
                                resp = await api_client.post(
                                    f"/api/vocabulary-sets/sessions/{SEED_VOCAB_SESSION_LEARN_ID}/answers",
                                    headers=headers,
                                    json=VOCAB_ANSWER_BODY,
                                )
                            elif spec.path == "/api/vocabulary-sets/sessions/{session_id}/submit":
                                resp = await api_client.post(
                                    f"/api/vocabulary-sets/sessions/{SEED_VOCAB_SESSION_TEST_ID}/submit",
                                    headers=headers,
                                    json=VOCAB_SUBMIT_BODY,
                                )
                            elif spec.path == "/api/quiz/course/full-retry":
                                resp = await api_client.post(
                                    "/api/quiz/course/full-retry",
                                    headers=headers,
                                    json=COURSE_FULL_RETRY_BODY,
                                )
                            elif spec.path == "/api/quiz/course/pronunciation/submit":
                                resp = await api_client.post(
                                    "/api/quiz/course/pronunciation/submit",
                                    headers=headers,
                                    data={
                                        "bank_id": SEED_COURSE_BANK_ID,
                                        "class_item": SEED_ASSIGNMENT_ITEM_ID,
                                        "client_id": SEED_COURSE_PRON_CLIENT_ID,
                                        "sentence_ids": json.dumps(["s1"]),
                                        "duration_sec": "1",
                                    },
                                    files=[("recordings", ("s1.wav", _make_synthetic_wav_bytes(), "audio/wav"))],
                                )
                            elif spec.path == "/sessions/finalize-full-test":
                                resp = await api_client.post(
                                    "/sessions/finalize-full-test",
                                    headers=headers,
                                    json=FULL_TEST_FINALIZE_BODY,
                                )
                            elif spec.path == "/api/mock-exams/{code}/sittings":
                                resp = await api_client.post(
                                    f"/api/mock-exams/{SEED_MOCK_EXAM_CODE}/sittings",
                                    headers=headers,
                                    json={},
                                )
                            else:
                                raise ValueError(f"Unsupported live path: {spec.path}")
                        bg_wait = 15.0 if spec.path == "/sessions/finalize-full-test" else 5.0
                        await wait_background_tasks(timeout_seconds=bg_wait)
                        p_status = (await proxy_client.post("/_fault_ctrl", json={"action": "status"})).json()
                try:
                    body = resp.json()
                except Exception:
                    body = resp.text
                return {
                    "status": resp.status_code,
                    "body": body,
                    "snap": _snapshot(db_url),
                    "seed_snap": seed_snap,
                    "read_sequence": p_status.get("read_sequence", []),
                    "rpc_calls": p_status.get("rpc_calls", 0),
                    "rpc_names": p_status.get("rpc_names", []),
                }
            finally:
                restore_net()

        result = runner.run(_call_once(fault_idx))
        if fault_idx is not None and not (isinstance(result["status"], int) and 200 <= result["status"] < 300):
            replay = runner.run(_call_once(None))
            result["replay_status"] = replay["status"]
            result["replay_snap"] = replay["snap"]
        return result

    return _measure


def run_real_db_suite(
    cfg: RealDbConfig,
    *,
    measure_fn: Callable[[RealDbRouteSpec, RealDbConfig, int | None], dict[str, Any]] | None = None,
    base_label: str = "real-db-local",
) -> tuple[list[RealDbRow], MilestoneReport, int]:
    """Run the 15-route real-DB measurement loop, fill 3 milestones, write table.

    Returns ``(rows, milestones, exit_code)``.
    If Postgres is unreachable OR any route remains unmeasured, ``exit_code``
    is strictly non-zero (never exits 0 without a measured table).
    """
    import subprocess

    rows: list[RealDbRow] = []
    run1_labels: dict[tuple[str, int], str] = {}
    run2_labels: dict[tuple[str, int], str] = {}
    reading_no_1191_labels: list[str] = []
    fake_clean_reject_label: str | None = None
    real_table_labels: dict[tuple[str, str], list[str]] = {}

    def _default_pg_available() -> bool:
        try:
            proc = subprocess.run(
                ["psql", "-X", "-q", "-tAc", "select 1", f"{cfg.pg_url.rstrip('/')}/postgres"],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            return proc.returncode == 0
        except (OSError, subprocess.SubprocessError):
            return False

    if measure_fn is None:
        if not _default_pg_available():
            milestones = verify_milestones()
            for spec in TARGET_15_REAL_DB_ROUTES:
                rows.append(RealDbRow(
                    order=spec.order,
                    method=spec.method,
                    path=spec.path,
                    read_idx=0,
                    rpc_calls=0,
                    rpc_names=(),
                    fault_kind="clean",
                    fault_status="unmeasured",
                    replay_status=None,
                    fault_diff="postgres_unavailable",
                    replay_diff="-",
                    label=LABEL_UNMEASURED,
                ))
            cfg.output_path.parent.mkdir(parents=True, exist_ok=True)
            cfg.output_path.write_text(
                render_real_db_table(rows, base_label=base_label, milestones=milestones),
                encoding="utf-8",
            )
            return rows, milestones, 2
        # Postgres is reachable locally — wire the real end-to-end driver for
        # all 15 supported routes.
        measure_fn = make_reading_live_measure_fn()

    # Injected / live runner loop: for each of the 15 routes, run 2 clean checks,
    # fault every GET/HEAD read index 1..N, replay on non-2xx, record RPC counts.
    for spec in TARGET_15_REAL_DB_ROUTES:
        route_key = f"{spec.method} {spec.path}"
        try:
            clean1 = measure_fn(spec, cfg, None)
            clean2 = measure_fn(spec, cfg, None)
        except RuntimeError as exc:
            # One route whose seed the schema refuses must not lose the other fourteen.
            first_line = str(exc).splitlines()[0][:160].replace("|", "/")
            rows.append(RealDbRow(
                order=spec.order, method=spec.method, path=spec.path, read_idx=0,
                rpc_calls=0, rpc_names=(), fault_kind="seed", fault_status="unmeasured",
                replay_status=None, fault_diff=f"gieo lỗi: {first_line}",
                replay_diff="-", label=LABEL_UNMEASURED,
            ))
            continue
        stable, stab_note = check_clean_read_sequence_determinism(
            clean1.get("read_sequence", ()),
            clean2.get("read_sequence", ()),
        )
        rpc_calls = int(clean1.get("rpc_calls", 0))
        rpc_names = tuple(clean1.get("rpc_names", ()))
        if not stable or not (isinstance(clean1.get("status"), int) and 200 <= clean1["status"] < 300):
            reason = stab_note if not stable else f"clean_status={clean1.get('status')}"
            rows.append(RealDbRow(
                order=spec.order,
                method=spec.method,
                path=spec.path,
                read_idx=0,
                rpc_calls=rpc_calls,
                rpc_names=rpc_names,
                fault_kind="clean",
                fault_status=clean1.get("status", "unmeasured"),
                replay_status=None,
                fault_diff=reason,
                replay_diff="-",
                label=LABEL_UNMEASURED,
            ))
            continue

        # Two clean runs that differ mean a column the comparison cannot handle (a random
        # code, a duration): every label of this route would then be wrong.
        clean_diff = diff_real_db_snapshots(clean1.get("snap", {}), clean2.get("snap", {}))
        same_body, body_note = compare_response_bodies(clean1.get("body"), clean2.get("body"))
        if clean_diff or not same_body:
            rows.append(RealDbRow(
                order=spec.order, method=spec.method, path=spec.path, read_idx=0,
                rpc_calls=rpc_calls, rpc_names=rpc_names, fault_kind="clean",
                fault_status=clean1["status"], replay_status=None,
                fault_diff=f"hai lượt sạch khác nhau: {m1194._format_diff(clean_diff)}"
                           + ("" if same_body else f"; {body_note}"),
                replay_diff="-", label=LABEL_UNMEASURED,
            ))
            continue

        read_count = len(clean1.get("read_sequence", ()))
        if read_count == 0:
            rows.append(RealDbRow(
                order=spec.order,
                method=spec.method,
                path=spec.path,
                read_idx=0,
                rpc_calls=rpc_calls,
                rpc_names=rpc_names,
                fault_kind="clean",
                fault_status=clean1["status"],
                replay_status=None,
                fault_diff="no_reads",
                replay_diff="-",
                label=LABEL_UNMEASURED,
            ))
            continue

        for ridx in range(1, read_count + 1):
            obs1 = measure_fn(spec, cfg, ridx)
            obs2 = measure_fn(spec, cfg, ridx)
            lbl1, fdiff1, rdiff1 = classify_real_db_fault(
                clean_status=clean1["status"],
                fault_status=obs1.get("status", 500),
                replay_status=obs1.get("replay_status"),
                seed_snap=obs1.get("seed_snap", clean1.get("seed_snap", {})),
                clean_snap=clean1.get("snap", {}),
                fault_snap=obs1.get("snap", {}),
                replay_snap=obs1.get("replay_snap"),
                clean_body=clean1.get("body"),
                fault_body=obs1.get("body"),
                check_response=spec.check_response,
                clean_reads_stable=True,
                followup_status=obs1.get("followup_status"),
                followup_snap=obs1.get("followup_snap"),
            )
            lbl2, _, _ = classify_real_db_fault(
                clean_status=clean1["status"],
                fault_status=obs2.get("status", 500),
                replay_status=obs2.get("replay_status"),
                seed_snap=obs2.get("seed_snap", clean1.get("seed_snap", {})),
                clean_snap=clean1.get("snap", {}),
                fault_snap=obs2.get("snap", {}),
                replay_snap=obs2.get("replay_snap"),
                clean_body=clean1.get("body"),
                fault_body=obs2.get("body"),
                check_response=spec.check_response,
                clean_reads_stable=True,
                followup_status=obs2.get("followup_status"),
                followup_snap=obs2.get("followup_snap"),
            )
            run1_labels[(route_key, ridx)] = lbl1
            table = str(clean1["read_sequence"][ridx - 1]).split(" ", 1)[-1].strip("/")
            real_table_labels.setdefault((route_key, table), []).append(lbl1)
            run2_labels[(route_key, ridx)] = lbl2
            if spec.path == "/api/reading/test/attempts/{attempt_id}/submit" and obs1.get("without_1191"):
                reading_no_1191_labels.append(lbl1)
            if obs1.get("fake_was_clean_reject") and fake_clean_reject_label is None:
                fake_clean_reject_label = lbl1
            rows.append(RealDbRow(
                order=spec.order,
                method=spec.method,
                path=spec.path,
                read_idx=ridx,
                rpc_calls=int(obs1.get("rpc_calls", rpc_calls)),
                rpc_names=tuple(obs1.get("rpc_names", rpc_names)),
                fault_kind="read_fail_1x",
                fault_status=obs1.get("status", "unmeasured"),
                replay_status=obs1.get("replay_status"),
                fault_diff=fdiff1,
                replay_diff=rdiff1,
                label=lbl1,
            ))

    # Milestones 1 and 2 compare this run with two tables measured beforehand.
    milestone_notes: dict[str, str] = {}
    if fake_clean_reject_label is None and cfg.fake_db_baseline_table is not None:
        found = match_fake_clean_reject(_table_cells(cfg.fake_db_baseline_table), real_table_labels)
        if found is None:
            milestone_notes["fake_clean_reject_matches_real"] = (
                "khong_tim_thay_luot_doc_Tu_choi_sach_chung_voi_bang_kho_gia"
            )
        else:
            route_name, table, fake_clean_reject_label = found
            milestone_notes["fake_clean_reject_matches_real"] = f"doi_chieu_bang_kho_gia:{route_name} {table}"
    if not reading_no_1191_labels and cfg.baseline_no_1191_table is not None:
        reading_no_1191_labels = [
            cells[-1] for cells in _table_cells(cfg.baseline_no_1191_table)
            if READING_SUBMIT_ROUTE in cells and cells[-1] != LABEL_UNMEASURED
        ]
        milestone_notes["without_1191_reading_red"] = (
            f"bang_nen_khong_1191:{len(reading_no_1191_labels)}_luot_doc"
            if reading_no_1191_labels else "bang_nen_khong_1191_khong_co_dong_nop_Reading"
        )

    milestones = verify_milestones(
        reading_labels_without_1191=reading_no_1191_labels or None,
        fake_clean_reject_route_label=fake_clean_reject_label,
        run1_labels=run1_labels or None,
        run2_labels=run2_labels or None,
        notes=milestone_notes,
    )
    cfg.output_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.output_path.write_text(
        render_real_db_table(rows, base_label=base_label, milestones=milestones),
        encoding="utf-8",
    )
    return rows, milestones, suite_exit_code(rows, milestones)


def run_real_db_cli(env: Mapping[str, str] | None = None) -> int:
    """Entry point invoked by `measure_read_fail_wrong_write_1194.py --db real`.

    Strictly validates localhost-only environment configuration first, then runs
    `run_real_db_suite(cfg)`. Exits NON-ZERO whenever Postgres is unavailable
    or any route remains `"Chưa đo"` (never exits 0 without a measured table).
    """
    cfg = RealDbConfig.from_env(env)
    _ = build_fresh_db_commands(cfg)
    rows, milestones, rc = run_real_db_suite(cfg)
    label_counts = dict(sorted(Counter(r.label for r in rows).items()))
    print(
        f"real_db_done rc={rc} routes={len(TARGET_15_REAL_DB_ROUTES)} "
        f"labels={label_counts} milestones={milestones.as_dict()} "
        f"output={cfg.output_path}"
    )
    return rc


if __name__ == "__main__":
    raise SystemExit(run_real_db_cli())
