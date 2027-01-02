"""AIBUDGET-0033 FR-001 (1098 · D-1429 Commit 3) — AST inventory gate (ratchet mode).

Reopened from #1927 (``9142c2e66``) and adapted to ratchet/enumeration mode until
Commit 2 connects the call sites (after 973, 982, 984, 991, 998, 1018 land in
staging):

- scans every backend module outside ``tests/`` using Python's AST (no source-text
  regex matching);
- lists every paid provider request outside ``ai_budget.guard`` /
  ``ai_budget.guard_sync`` and reconciles against
  ``tests/ai_budget_unguarded_allowlist.tsv`` (only allowed to SHRINK; every row
  must carry a non-empty reason; no new unguarded calls and no stale rows);
- records SDK clients without ``max_retries=0`` and Gemini calls without
  ``request_options retry=None`` as an inventory report (without mutating call
  sites in Commit 1/3);
- verifies the scanner catches a newly seeded unguarded call and a client with
  default retries.
"""

from __future__ import annotations

import ast
import collections
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
SKIP_DIRS = {"tests", "venv", ".venv", "__pycache__", "node_modules"}
ALLOWLIST_PATH = BACKEND / "tests" / "ai_budget_unguarded_allowlist.tsv"

# Modules that build the guard in a local helper: (module, helper name).
GUARD_HELPERS: frozenset[tuple[str, str]] = frozenset({("services/whisper.py", "_stt_guard")})

PROVIDER_HOSTS = (
    "api.elevenlabs.io", "stt.speech.microsoft.com", "api.openai.com",
    "api.anthropic.com", "generativelanguage.googleapis.com",
)
SDK_CLIENTS = {"Anthropic", "AsyncAnthropic", "OpenAI", "AsyncOpenAI"}
GEMINI_SENDS = {"generate_content", "generate_content_async"}
SDK_SENDS = (
    "messages.create", "messages.stream", "completions.create", "responses.create",
    "transcriptions.create", "speech.create", "realtime.connect",
)
SDK_WRAPPERS = (".with_raw_response", ".with_streaming_response")


def _modules() -> list[Path]:
    out = []
    for path in sorted(BACKEND.rglob("*.py")):
        rel = path.relative_to(BACKEND)
        if rel.parts and rel.parts[0] in SKIP_DIRS or any(p in SKIP_DIRS for p in rel.parts):
            continue
        out.append(path)
    return out


def _parents(tree: ast.AST) -> dict[ast.AST, ast.AST]:
    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node
    return parents


def _dotted(node: ast.AST) -> str:
    parts = []
    while isinstance(node, ast.Attribute):
        parts.append(node.attr)
        node = node.value
    if isinstance(node, ast.Name):
        parts.append(node.id)
    return ".".join(reversed(parts))


def _enclosing_fn(node: ast.AST, parents: dict[ast.AST, ast.AST]) -> str:
    current = node
    while current in parents:
        current = parents[current]
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return current.name
    return "<module>"


def _send_sites(tree: ast.AST, source: str) -> list[ast.AST]:
    """Provider request expressions: SDK send attributes, and POSTs in a
    module that names a provider endpoint."""
    names_endpoint = any(host in source for host in PROVIDER_HOSTS)
    sites = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
            dotted = _dotted(node)
            for wrapper in SDK_WRAPPERS:
                dotted = dotted.replace(wrapper, "")
            if node.attr in GEMINI_SENDS:
                sites.append(node)
            elif dotted.endswith(SDK_SENDS):
                sites.append(node)
            elif names_endpoint and node.attr == "post":
                sites.append(node)
    return sites


def _is_guard_item(item: ast.withitem, rel: str) -> bool:
    call = item.context_expr
    if not isinstance(call, ast.Call):
        return False
    name = _dotted(call.func)
    if name in ("ai_budget.guard", "ai_budget.guard_sync"):
        return True
    if rel == "services/ai_budget.py" and name in ("guard", "guard_sync"):
        return True
    return (rel, name) in GUARD_HELPERS


def _guarded(node: ast.AST, parents: dict, rel: str) -> bool:
    current = node
    while current in parents:
        current = parents[current]
        if isinstance(current, (ast.With, ast.AsyncWith)) and any(
                _is_guard_item(item, rel) for item in current.items):
            return True
        if isinstance(current, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            # The guard must be in the same function as the send: a nested
            # function defined inside a guard block may run outside it.
            return False
    return False


def _scan() -> dict[str, dict]:
    found: dict[str, dict] = {}
    for path in _modules():
        rel = path.relative_to(BACKEND).as_posix()
        source = path.read_text(encoding="utf-8")
        if not any(k in source for k in ("anthropic", "openai", "generativeai", "generate_content",
                                         *PROVIDER_HOSTS)):
            continue
        tree = ast.parse(source, filename=rel)
        parents = _parents(tree)
        sites = _send_sites(tree, source)
        clients = [n for n in ast.walk(tree) if isinstance(n, ast.Call)
                   and _dotted(n.func).split(".")[-1] in SDK_CLIENTS]
        if sites or clients:
            found[rel] = {"tree": tree, "parents": parents, "sites": sites, "clients": clients}
    return found


def _read_allowlist(path: Path = ALLOWLIST_PATH) -> dict[str, tuple[int, str]]:
    out: dict[str, tuple[int, str]] = {}
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("key\t"):
            continue
        parts = raw.split("\t")
        assert len(parts) == 3, f"{path}:{lineno}: expected 3 tab-separated columns (key, count, reason)"
        key, count_s, reason = (p.strip() for p in parts)
        assert key not in out, f"{path}:{lineno}: duplicate allowlist key {key!r}"
        assert reason, f"{path}:{lineno}: allowlist row {key!r} must include a non-empty reason"
        count = int(count_s)
        assert count > 0, f"{path}:{lineno}: count must be > 0 for {key!r}"
        out[key] = (count, reason)
    return out


def _unguarded_counts(scan: dict[str, dict]) -> collections.Counter[str]:
    counts: collections.Counter[str] = collections.Counter()
    for rel, entry in sorted(scan.items()):
        for site in entry["sites"]:
            if not _guarded(site, entry["parents"], rel):
                fn = _enclosing_fn(site, entry["parents"])
                counts[f"{rel}::{fn}::{_dotted(site)}"] += 1
    return counts


def _violations(actual: collections.Counter[str], allowed: dict[str, tuple[int, str]]) -> list[str]:
    errs: list[str] = []
    for key, cnt in sorted(actual.items()):
        if key not in allowed:
            errs.append(f"New unguarded AI call (not in allowlist): {key} (count={cnt})")
        elif cnt > allowed[key][0]:
            errs.append(f"Unguarded AI call count grew: {key} ({allowed[key][0]} -> {cnt})")
    for key, (max_cnt, _reason) in sorted(allowed.items()):
        cur = actual.get(key, 0)
        if cur == 0:
            errs.append(f"Stale allowlist entry (remove to shrink): {key}")
        elif cur < max_cnt:
            errs.append(f"Allowlist count can shrink: {key} ({max_cnt} -> {cur})")
    return errs


def _no_retry_options(call: ast.Call) -> bool:
    for kw in call.keywords:
        if kw.arg != "request_options":
            continue
        value = kw.value
        if isinstance(value, ast.Call) and _dotted(value.func).endswith("gemini_request_options"):
            return True
        if isinstance(value, ast.Dict):
            return any(isinstance(k, ast.Constant) and k.value == "retry"
                       and isinstance(v, ast.Constant) and v.value is None
                       for k, v in zip(value.keys, value.values))
    return False


SCAN = _scan()


def test_the_scan_finds_the_known_provider_modules():
    # Guards the gate itself: if the patterns stop matching, it would pass
    # vacuously.
    assert {"services/ai_router.py", "services/whisper.py", "services/tts_audio.py",
            "services/azure_pronunciation.py", "services/listening_renderer.py",
            "services/grading_providers/gemini.py"} <= set(SCAN)
    assert sum(len(v["sites"]) for v in SCAN.values()) >= 25


def test_unguarded_ai_calls_match_shrinking_allowlist():
    actual = _unguarded_counts(SCAN)
    allowed = _read_allowlist()
    errors = _violations(actual, allowed)
    assert not errors, "\n" + "\n".join(errors)


def test_retry_defaults_inventory_is_non_empty_and_reported():
    # Enumeration only in 1098 Commit 3 (call sites are untouched until Commit 2).
    clients_default = [
        f"{rel}:{call.lineno} {_dotted(call.func)}"
        for rel, v in sorted(SCAN.items())
        for call in v["clients"]
        if not any(kw.arg == "max_retries" and isinstance(kw.value, ast.Constant) and kw.value.value == 0
                   for kw in call.keywords)
    ]
    gemini_default = [
        f"{rel}:{site.lineno} {_dotted(site)}"
        for rel, v in sorted(SCAN.items())
        for site in v["sites"]
        if isinstance(site, ast.Attribute) and site.attr in GEMINI_SENDS
        and not (isinstance(v["parents"].get(site), ast.Call) and _no_retry_options(v["parents"][site]))
    ]
    assert len(clients_default) == 8, clients_default  # 9 -> 8: 973 sets max_retries=0 in whisper.py
    assert len(gemini_default) == 14, gemini_default


@pytest.mark.parametrize("call", [
    "c.messages.create()", "c.messages.stream()", "c.messages.with_raw_response.create()",
    "c.chat.completions.create()", "c.responses.create()", "c.realtime.connect()",
    "c.audio.speech.with_streaming_response.create()", "m.generate_content('x')",
    "requests.post(U)", "session.post(U)", "httpx.AsyncClient().post(U)",
])
def test_the_scan_sees_every_known_way_to_send(call):
    source = f"U = 'https://api.openai.com/v1'\nasync def f(c, m, session):\n    return {call}\n"
    assert len(_send_sites(ast.parse(source), source)) == 1


def test_the_gate_flags_an_unguarded_request():
    # Synthetic module: an unguarded send and a client with default retries are
    # both caught; a guarded send is not.
    source = (
        "import anthropic\nfrom services import ai_budget\n"
        "async def bad(c):\n    return await c.messages.create(model='m')\n"
        "async def good(c):\n"
        "    async with ai_budget.guard('anthropic', 'm', 'f', 1.0, request_key='k'):\n"
        "        return await c.messages.create(model='m')\n"
        "client = anthropic.Anthropic(api_key='x')\n"
    )
    tree = ast.parse(source)
    parents = _parents(tree)
    sites = _send_sites(tree, source)
    assert [(_guarded(s, parents, "x.py"), s.lineno) for s in sites] == [(False, 4), (True, 7)]
    client = next(n for n in ast.walk(tree) if isinstance(n, ast.Call) and _dotted(n.func) == "anthropic.Anthropic")
    assert not any(kw.arg == "max_retries" for kw in client.keywords)
    # Ratchet violation catches a newly seeded unguarded call.
    errs = _violations(
        collections.Counter({"x.py::bad::c.messages.create": 1}),
        {},
    )
    assert errs == ["New unguarded AI call (not in allowlist): x.py::bad::c.messages.create (count=1)"]
