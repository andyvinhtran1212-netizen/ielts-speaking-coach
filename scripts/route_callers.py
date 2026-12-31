#!/usr/bin/env python3
"""Map every FastAPI route in ``backend/main.py`` to its callers in the repo.

Read-only inventory tool for Mục 1162 · D-1520 (ROUTES-NO-CALLER-MAP-1).
Extracts routes directly from ``main.app`` (never by regex-scanning router files),
matches frontend, Next server, script/CI, background-loop, webhook, and self-call
references, skips test files and ``legacy-html-retired`` (including symlinks
pointing into it), and emits a deterministic Markdown table (+ optional JSON).

Zero permission/authorization commentary is emitted into the output table.

A frontend path takes its HTTP method from the whole request call it is written in, over any number of lines.
Python files are read with ``ast``: string expressions only, never comments or docstrings.
Known limits, left out on purpose because they need a type checker. Each one can only keep a route listed as called,
and the row then says that the method could not be read:
- a path kept in a variable or returned by a helper (``const url = '/x'; fetch(url, {method: 'POST'})``) counts for
  every method of that path;
- so does a request whose method or options come from a variable or a spread;
- a page address, a type name, a comment in a frontend file, or a string in a log call that spells the same path as an
  API route counts as a caller.
``route_callers_overrides.json`` records the routes a person has read by hand; "nobody calls it" there gives way to a
call that names the method.
"""
from __future__ import annotations

import argparse
import ast
import functools
import inspect
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Iterable

LABEL_ACTIVE = "Đang dùng"
LABEL_LEGACY = "Chỉ trang cũ gọi"
LABEL_SCRIPT_CI = "Chỉ script hoặc CI"
LABEL_EXTERNAL = "Bên ngoài gọi"
LABEL_DYNAMIC = "Ghép động, cần người đọc"
LABEL_UNUSED = "Không thấy ai gọi"
NOTE_METHOD_UNREAD = "chưa đọc được phương thức tại nơi gọi"

# Known external callbacks / probes (matched by path prefix or exact path).
_EXTERNAL_EXACT = {
    "/health",
    "/healthz",
    "/ready",
    "/readyz",
    "/robots.txt",
    "/favicon.ico",
    "/sitemap.xml",
    "/api/payments/sepay/webhook",
    "/api/payments/webhook",
    "/api/webhooks/sepay",
    "/api/webhooks/resend",
    "/api/webhooks/stripe",
    "/webhooks/sepay",
    "/webhooks/resend",
}
_EXTERNAL_PREFIXES = (
    "/health/",
    "/webhooks/",
    "/api/webhooks/",
)

# Keywords indicating a route could plausibly be called by an external content/
# video/import/export tool outside this repository.
_OUTSIDE_REPO_RE = re.compile(
    r"(import|export|upload|seed|sync|backfill|ingest|content|explanation|audio|video|tts|package|catalog|dump|backup)",
    re.IGNORECASE,
)

# Regexes to extract URL-like literals and template strings from JS/TS/Py/YAML.
_TEMPLATE_EXPR_RE = re.compile(r"\$\{[^}]*\}")
_PY_FSTRING_EXPR_RE = re.compile(r"\{[^{}]*\}")
_ROUTE_PARAM_RE = re.compile(r"\{[^/}]+\}")

_FRONTEND_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"}
_SCRIPT_EXTS = {".py", ".sh", ".mjs", ".js", ".ts", ".yml", ".yaml"}
_TEST_EXTS = {".py", ".ts", ".tsx", ".js", ".jsx", ".mjs"}

_ITEM_SPEC_RE = re.compile(r"\b(?:D-\d{2,4}|S-\d{2,4}|FR-\d{2,4}|SPEC[-_A-Z0-9]+|MUC-\d{2,4}|[A-Z][A-Z0-9]+-\d{4})\b")

# Known retired/legacy-only UI helper flag files/markers (only used when no active caller exists).
_LEGACY_FLAG_PATTERNS: list[tuple[str, str]] = [
    ("ADMIN_FRAME_V2", "ADMIN_FRAME_V2"),
    ("EXAM_ROOM_NEXT_NATIVE", "EXAM_ROOM_NEXT_NATIVE"),
    ("SPEAKING_NEXT_NATIVE", "SPEAKING_NEXT_NATIVE"),
    ("WRITING_NEXT_NATIVE", "WRITING_NEXT_NATIVE"),
    ("READING_NEXT_NATIVE", "READING_NEXT_NATIVE"),
    ("LISTENING_NEXT_NATIVE", "LISTENING_NEXT_NATIVE"),
    ("VOCAB_NEXT_NATIVE", "VOCAB_NEXT_NATIVE"),
    ("LEGACY_UI", "LEGACY_UI"),
]

# Dynamic overrides verified manually during 1162 audit (path, method) -> (label, ref).
# Kept empty by default unless explicitly supplied via --overrides-json.


@dataclass(frozen=True)
class RouteInfo:
    method: str
    path: str
    endpoint_module: str
    endpoint_name: str
    endpoint_file: str
    endpoint_line: int
    include_in_schema: bool
    docstring: str
    regex: re.Pattern[str] = field(compare=False, hash=False)
    static_segments: int = field(compare=False, hash=False)
    param_count: int = field(compare=False, hash=False)
    segments: tuple[str, ...] = field(compare=False, hash=False)


def _ensure_offline_env() -> None:
    defaults = {
        "SUPABASE_URL": "http://127.0.0.1:9999",
        "SUPABASE_SERVICE_KEY": "offline-route-callers-dummy",
        "SUPABASE_ANON_KEY": "offline-route-callers-dummy",
        "OPENAI_API_KEY": "offline-route-callers-dummy",
        "GEMINI_API_KEY": "offline-route-callers-dummy",
        "ANTHROPIC_API_KEY": "offline-route-callers-dummy",
        "AZURE_SPEECH_KEY": "offline-route-callers-dummy",
        "AZURE_SPEECH_REGION": "eastus",
        "RESEND_API_KEY": "offline-route-callers-dummy",
    }
    for k, v in defaults.items():
        os.environ.setdefault(k, v)


def _normalize_path(path: str) -> str:
    if not path:
        return "/"
    p = path.split("?", 1)[0].split("#", 1)[0]
    p = re.sub(r"/{2,}", "/", p)
    if len(p) > 1 and p.endswith("/"):
        p = p.rstrip("/")
    return p


def _compile_route_pattern(path: str) -> tuple[re.Pattern[str], int, int, tuple[str, ...]]:
    norm = _normalize_path(path)
    segs = tuple(s for s in norm.strip("/").split("/") if s)
    parts: list[str] = ["^"]
    static_count = 0
    param_count = 0
    for seg in segs:
        parts.append("/")
        if _ROUTE_PARAM_RE.fullmatch(seg):
            parts.append("[^/?#]+")
            param_count += 1
        elif "{" in seg and "}" in seg:
            sub = _ROUTE_PARAM_RE.sub(r"[^/?#]+", re.escape(seg).replace(r"\{", "{").replace(r"\}", "}"))
            parts.append(sub)
            param_count += 1
        else:
            parts.append(re.escape(seg))
            static_count += 1
    if not segs:
        parts.append("/")
    parts.append(r"/?$")
    return re.compile("".join(parts)), static_count, param_count, segs


def _endpoint_meta(repo_root: Path, endpoint) -> tuple[str, str, str, int, str]:
    mod = getattr(endpoint, "__module__", "") or ""
    name = getattr(endpoint, "__name__", "") or ""
    doc = inspect.getdoc(endpoint) or ""
    file_rel = ""
    line_no = 0
    try:
        unwrapped = inspect.unwrap(endpoint)
        src_file = inspect.getsourcefile(unwrapped)
        if src_file:
            p = Path(src_file).resolve()
            try:
                file_rel = p.relative_to(repo_root.resolve()).as_posix()
            except ValueError:
                file_rel = p.as_posix()
        _, line_no = inspect.getsourcelines(unwrapped)
    except (OSError, TypeError):
        pass
    return mod, name, file_rel, line_no, doc


def extract_routes(repo_root: Path) -> list[RouteInfo]:
    """Load FastAPI routes directly from ``backend/main.py`` ``main.app``."""
    _ensure_offline_env()
    backend_dir = str((repo_root / "backend").resolve())
    if backend_dir not in sys.path:
        sys.path.insert(0, backend_dir)

    cwd_prev = os.getcwd()
    try:
        os.chdir(backend_dir)
        import main  # type: ignore
    finally:
        os.chdir(cwd_prev)

    from fastapi.routing import APIRoute

    raw_items: list[tuple[str, str, object, bool]] = []
    for r in main.app.routes:
        if isinstance(r, APIRoute):
            for m in sorted((r.methods or set()) - {"HEAD", "OPTIONS"}):
                raw_items.append((m.upper(), _normalize_path(r.path), r.endpoint, bool(r.include_in_schema)))
        elif hasattr(r, "effective_route_contexts"):
            for ctx in r.effective_route_contexts():
                path = getattr(ctx, "path", None)
                methods = getattr(ctx, "methods", None) or set()
                endpoint = getattr(ctx, "endpoint", None)
                include_in_schema = bool(getattr(ctx, "include_in_schema", True))
                if not path or endpoint is None:
                    continue
                for m in sorted(set(methods) - {"HEAD", "OPTIONS"}):
                    raw_items.append((m.upper(), _normalize_path(path), endpoint, include_in_schema))

    dedup: dict[tuple[str, str], RouteInfo] = {}
    for method, path, endpoint, inc_schema in raw_items:
        key = (method, path)
        if key in dedup:
            continue
        mod, name, file_rel, line_no, doc = _endpoint_meta(repo_root, endpoint)
        regex, static_cnt, param_cnt, segs = _compile_route_pattern(path)
        dedup[key] = RouteInfo(
            method=method,
            path=path,
            endpoint_module=mod,
            endpoint_name=name,
            endpoint_file=file_rel,
            endpoint_line=line_no,
            include_in_schema=inc_schema,
            docstring=doc,
            regex=regex,
            static_segments=static_cnt,
            param_count=param_cnt,
            segments=segs,
        )
    return sorted(dedup.values(), key=lambda r: (r.path, r.method))


def _is_retired_or_symlink_to_retired(path: Path) -> bool:
    s = path.as_posix()
    if "legacy-html-retired" in s:
        return True
    try:
        resolved = path.resolve().as_posix()
        if "legacy-html-retired" in resolved:
            return True
    except OSError:
        return True
    return False


def _iter_files(repo_root: Path, rel_paths: Iterable[str], exts: set[str], *, skip_tests: bool = True) -> list[Path]:
    seen_real: set[Path] = set()
    out: list[Path] = []
    for rel in rel_paths:
        target = repo_root / rel
        if not target.exists():
            continue
        if target.is_file():
            candidates = [target]
        else:
            candidates = sorted(p for p in target.rglob("*") if p.is_file())
        for p in candidates:
            if p.suffix.lower() not in exts:
                continue
            if "__pycache__" in p.parts or "node_modules" in p.parts or ".next" in p.parts:
                continue
            if _is_retired_or_symlink_to_retired(p):
                continue
            rel_p = p.relative_to(repo_root).as_posix()
            if skip_tests and (
                rel_p.startswith("backend/tests/")
                or rel_p.startswith("frontend/tests/")
            ):
                continue
            try:
                real = p.resolve()
            except OSError:
                continue
            if real in seen_real:
                continue
            seen_real.add(real)
            out.append(p)
    return sorted(out, key=lambda p: p.relative_to(repo_root).as_posix())


def _iter_literals(line: str, *, is_python: bool = False) -> list[tuple[str, int]]:
    """Scan single-, double-, and backtick-quoted literals, keeping nested backticks
    inside JS ``${...}`` template expressions intact. Returns ``(content, end_pos)``."""
    out: list[tuple[str, int]] = []
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if ch in ("'", '"'):
            quote = ch
            j = i + 1
            buf: list[str] = []
            while j < n:
                c = line[j]
                if c == "\\" and j + 1 < n:
                    buf.append(line[j + 1])
                    j += 2
                    continue
                if c == quote:
                    out.append(("".join(buf), j + 1))
                    i = j + 1
                    break
                buf.append(c)
                j += 1
            else:
                i = j
        elif ch == "`" and not is_python:
            j = i + 1
            buf = []
            while j < n:
                c = line[j]
                if c == "\\" and j + 1 < n:
                    buf.append(line[j + 1])
                    j += 2
                    continue
                if c == "$" and j + 1 < n and line[j + 1] == "{":
                    buf.append("${")
                    j += 2
                    depth = 1
                    while j < n and depth > 0:
                        ic = line[j]
                        if ic == "\\" and j + 1 < n:
                            buf.append(line[j : j + 2])
                            j += 2
                            continue
                        if ic == "{":
                            depth += 1
                        elif ic == "}":
                            depth -= 1
                        buf.append(ic)
                        j += 1
                    continue
                if c == "`":
                    out.append(("".join(buf), j + 1))
                    i = j + 1
                    break
                buf.append(c)
                j += 1
            else:
                i = j
        else:
            i += 1
    return out


def _strip_js_query_templates(text: str) -> str:
    """Remove trailing optional query-string ``${cond ? `?a=${b}` : ''}`` expressions
    (including one level of nested ``${...}``) so ``/foo${qs}`` stays ``/foo``."""
    out: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        if text[i] == "$" and i + 1 < n and text[i + 1] == "{":
            # Find matching '}' accounting for nested braces.
            depth = 1
            j = i + 2
            while j < n and depth > 0:
                if text[j] == "{":
                    depth += 1
                elif text[j] == "}":
                    depth -= 1
                j += 1
            expr = text[i + 2 : j - 1]
            expr_s = expr.strip()
            # Drop optional query-string expressions cleanly.
            if (
                "?`" in expr
                or "`?" in expr
                or "'?" in expr
                or '"?' in expr
                or re.fullmatch(r"(?:qs|query|queryString|queryStr|params|search|suffix|tail)", expr_s, re.IGNORECASE)
            ):
                i = j
                continue
            out.append(text[i:j])
            i = j
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def _fold_concat_expressions(raw_line: str) -> list[str]:
    """Fold JS/TS string concatenations like ``'/a/' + encodeURIComponent(id) + '/b'``
    into ``'/a/{param}/b'`` so routes with middle path params match accurately."""
    results: list[str] = []
    # Match quoted path start followed by one or more `+ <expr>` segments.
    concat_re = re.compile(
        r"""(['"])(/[^'"\n]*)\1((?:\s*\+\s*(?:['"][^'"\n]*['"]|[A-Za-z0-9_$.]+\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)|[A-Za-z0-9_$.]+))+)"""
    )
    for m in concat_re.finditer(raw_line):
        buf = m.group(2)
        rest = m.group(3)
        parts = re.split(r"\s*\+\s*", rest.strip())
        for part in parts:
            if not part:
                continue
            if (part[0] in ("'", '"') and part[-1] == part[0] and len(part) >= 2):
                lit = part[1:-1]
                # Stop at query string start.
                if lit.startswith("?") or lit.startswith("&"):
                    break
                buf += lit.split("?", 1)[0]
            else:
                # Skip trailing query-string variables.
                if re.search(r"(?:qs|query|params|search|tail)$", part, re.IGNORECASE):
                    break
                if buf.endswith("/"):
                    buf += "{param}"
                elif not buf.endswith("{param}"):
                    buf += "{param}"
        if buf and buf.startswith("/"):
            results.append(buf)
    return results


def _collect_file_consts(lines: list[str]) -> dict[str, str]:
    consts: dict[str, str] = {}
    # JS/TS: capture const/let/var path assignments (including template literals with ${...})
    # AND simple arrow helpers `const fn = (...) => '/path/...'`
    lit_pat = re.compile(
        r"""(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:\([^)]*\)\s*=>\s*)?(['"`])(/[^'"`\n]*)\2"""
    )
    # Derived concatenation: `const admissions = base + '/admissions';`
    derived_pat = re.compile(
        r"""(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*(['"`])(/[^'"`\n]*)\3"""
    )
    # Pass 1: simple JS concatenation const (`const base = '/a/' + encodeURIComponent(id)`)
    # MUST run before lit_pat so we don't store a truncated prefix before `+ ...`.
    concat_const_pat = re.compile(
        r"""(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"])(/[^'"\n]*)\2\s*\+"""
    )
    for line in lines:
        m = concat_const_pat.search(line)
        if m:
            folded = _fold_concat_expressions(line[m.start(2):])
            if folded:
                consts[m.group(1)] = _normalize_path(folded[0])
    # Pass 2: direct literals & templates (normalizing inner ${...} to {param})
    for line in lines:
        for m in lit_pat.finditer(line):
            name, _, raw = m.group(1), m.group(2), m.group(3)
            if name in consts:
                continue
            norm = _strip_js_query_templates(raw)
            norm = re.sub(r"\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}", "{param}", norm)
            norm = norm.split("?", 1)[0].split("#", 1)[0]
            if norm.startswith("/"):
                consts[name] = _normalize_path(norm)
    # Pass 3: derived variables (`const admissions = base + '/admissions'`)
    for _ in range(2):
        for line in lines:
            for m in derived_pat.finditer(line):
                name, base_name, _, suffix = m.group(1), m.group(2), m.group(3), m.group(4)
                if base_name in consts:
                    consts[name] = _normalize_path(consts[base_name].rstrip("/") + suffix)
    return consts


def _collect_string_unions(lines: list[str]) -> dict[str, list[str]]:
    """Collect simple TS literal union parameters like ``action: 'a' | 'b' | 'c'``."""
    unions: dict[str, list[str]] = {}
    pat = re.compile(r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*((?:['"][a-z0-9_-]+['"]\s*\|\s*)+['"][a-z0-9_-]+['"])""")
    for line in lines:
        for m in pat.finditer(line):
            vals = re.findall(r"""['"]([a-z0-9_-]+)['"]""", m.group(2))
            if vals:
                unions[m.group(1)] = vals
    return unions


def _collect_exported_path_helpers(files: list[Path]) -> dict[str, str]:
    """Index ``export function fooPath(...) { return `/...`; }`` across frontend lib/app."""
    helpers: dict[str, str] = {}
    fn_pat = re.compile(r"""export\s+(?:function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)|const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\([^)]*\)\s*=>)""")
    for p in files:
        if p.suffix.lower() not in (".ts", ".tsx", ".js", ".mjs"):
            continue
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        lines = text.splitlines()
        for i, line in enumerate(lines):
            m = fn_pat.search(line)
            if not m:
                continue
            name = m.group(1) or m.group(2)
            if not re.search(r"(?:Path|Url|Endpoint|Route)$", name):
                continue
            snippet = " ".join(lines[i:i + 4])
            tm = re.search(r"""(['"`])(/(?:api|admin|instructor)/[^'"`\n]*)\1""", snippet)
            if tm:
                raw = _strip_js_query_templates(tm.group(2))
                raw = re.sub(r"\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}", "{param}", raw)
                helpers[name] = _normalize_path(raw.split("?", 1)[0])
    return helpers


def _extract_url_candidates_from_line(
    line: str,
    *,
    is_python: bool = False,
    file_consts: dict[str, str] | None = None,
    string_unions: dict[str, list[str]] | None = None,
) -> list[tuple[str, bool, bool]]:
    """Return list of ``(candidate_path, is_dynamic, is_prefix_only)`` from one line."""
    out: list[tuple[str, bool, bool]] = []
    # Skip pure comment lines (except keeping URLs in email templates inside strings, which start with code).
    stripped = line.lstrip()
    if stripped.startswith("#") or stripped.startswith("//") or stripped.startswith("* "):
        return out
    # Skip JSX/HTML page link lines so `<Link href="/admin/courses">` is never mistaken for an API call.
    if not is_python and re.search(r"""\b(?:href|to)\s*=\s*['"`{]|\brouter\.(?:push|replace)\s*\(|\bredirect\s*\(""", line):
        # Still allow lines that explicitly contain an API client call.
        if not re.search(r"""\b(?:fetch|api\.|getBrowserJson|postBrowserJson|patchBrowserJson|deleteBrowserJson|putBrowserJson)""", line):
            return out

    consts = file_consts or {}
    unions = string_unions or {}

    def _clean_url(raw: str) -> str:
        s = raw.strip()
        m_origin = re.match(r"^https?://[^/\s]+(/.*)$", s)
        if m_origin:
            return m_origin.group(1)
        m_var_origin = re.match(r"^(?:\$\{[^}]+\}|\{[^{}]+\})(/.*)$", s)
        if m_var_origin:
            # Only strip origin if the var name looks like an origin/host base (NOT a path const!).
            m_vname = re.match(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}", s)
            if m_vname and m_vname.group(1) in consts:
                return s
            return m_var_origin.group(1)
        return s

    def _expand_ternary_or_consts(raw: str) -> list[str]:
        # Expand `${NAME}` or `${fn(...)}` at the start when known in file_consts.
        m_const = re.match(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?\}(/.*)?$", raw)
        if m_const and m_const.group(1) in consts:
            expanded = consts[m_const.group(1)].rstrip("/") + (m_const.group(2) or "")
            # Also expand trailing `${unionVar}` (e.g. `${path}/${action}`)
            m_tail_u = re.search(r"/\$\{([A-Za-z_][A-Za-z0-9_]*)\}$", expanded)
            if m_tail_u and m_tail_u.group(1) in unions:
                prefix = expanded[: m_tail_u.start()]
                return [f"{prefix}/{v}" for v in unions[m_tail_u.group(1)]]
            return [expanded]
        # Expand trailing `${unionVar}` on literal/template path (e.g. `/api/enrollment-orders/{order_code}/${action}`)
        m_tail_u2 = re.search(r"/\$\{([A-Za-z_][A-Za-z0-9_]*)\}$", raw)
        if m_tail_u2 and m_tail_u2.group(1) in unions:
            prefix = raw[: m_tail_u2.start()]
            return [f"{prefix}/{v}" for v in unions[m_tail_u2.group(1)]]
        # Expand `${cond ? '/a' : '/b'}/rest`
        m_tern = re.match(r"""^\$\{[^?}]+\?\s*['"](/[^'"]+)['"]\s*:\s*['"](/[^'"]+)['"]\s*\}(/.*)?$""", raw)
        if m_tern:
            tail = m_tern.group(3) or ""
            return [m_tern.group(1) + tail, m_tern.group(2) + tail]
        return [raw]

    def _push(raw: str, *, force_dynamic: bool = False, force_prefix: bool = False) -> None:
        if "/" not in raw:
            return
        for expanded in _expand_ternary_or_consts(raw):
            cleaned = _clean_url(expanded)
            if not is_python and "${" in cleaned:
                cleaned = _strip_js_query_templates(cleaned)
            if not cleaned.startswith("/"):
                continue
            if cleaned.startswith("//") or cleaned.startswith("/_next/") or cleaned.startswith("/assets/"):
                continue
            if cleaned.startswith("/css/") or cleaned.startswith("/js/") or cleaned.startswith("/icons/"):
                continue
            if cleaned.startswith("/reading-illustrations/") or cleaned.startswith("/audio/"):
                continue
            if cleaned in ("/", "/n", "/g", "/i"):
                continue
            cleaned = cleaned.split("?", 1)[0].split("#", 1)[0]
            is_dynamic = force_dynamic
            is_prefix_only = force_prefix
            if "${" in cleaned:
                is_dynamic = True
                cleaned = re.sub(r"\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}", "{param}", cleaned)
            if is_python and "{" in cleaned and "}" in cleaned:
                is_dynamic = True
                cleaned = _PY_FSTRING_EXPR_RE.sub("{param}", cleaned)
            if "%s" in cleaned or "%(" in cleaned:
                is_dynamic = True
                cleaned = re.sub(r"%\([^)]+\)s|%s", "{param}", cleaned)
            # Collapse accidental `{param}{param}` or `foo{param}` trailing query marker
            cleaned = re.sub(r"(?:\{param\})+", "{param}", cleaned)
            if cleaned.endswith("{param}") and not cleaned.endswith("/{param}"):
                cleaned = cleaned[:-len("{param}")]
            norm = _normalize_path(cleaned)
            if len(norm) >= 2:
                out.append((norm, is_dynamic, is_prefix_only))

    # 1. Fold JS/TS string concatenations first (including `baseVar + '/tail'`).
    if not is_python and "+" in line:
        for folded in _fold_concat_expressions(line):
            _push(folded, force_dynamic=True)
        # Also catch `varName + '/suffix'` or `varName + '/sub/' + expr + '/tail'`
        vcat_re = re.compile(
            r"""\b([A-Za-z_][A-Za-z0-9_]*)\s*\+\s*((?:['"][^'"\n]*['"]|[A-Za-z0-9_$.]+\([^()\n]*\)|[A-Za-z0-9_$.]+)(?:\s*\+\s*(?:['"][^'"\n]*['"]|[A-Za-z0-9_$.]+\([^()\n]*\)|[A-Za-z0-9_$.]+))*)"""
        )
        for vm in vcat_re.finditer(line):
            vname = vm.group(1)
            if vname not in consts:
                continue
            buf = consts[vname].rstrip("/")
            parts = re.split(r"\s*\+\s*", vm.group(2).strip())
            for part in parts:
                if not part:
                    continue
                if part[0] in ("'", '"') and part[-1] == part[0] and len(part) >= 2:
                    lit = part[1:-1]
                    if lit.startswith("?") or lit.startswith("&"):
                        break
                    buf += lit.split("?", 1)[0]
                else:
                    if re.search(r"(?:qs|query|params|search|tail)$", part, re.IGNORECASE):
                        break
                    if buf.endswith("/"):
                        buf += "{param}"
                    elif not buf.endswith("{param}"):
                        buf += "{param}"
            _push(buf, force_dynamic=False)

    # 2. Extract standalone quoted / template literals (brace-aware for JS backticks).
    for raw, end_pos in _iter_literals(line, is_python=is_python):
        if "/" not in raw:
            continue
        tail = line[end_pos:end_pos + 12].lstrip()
        is_concat_tail = tail.startswith("+")
        if is_concat_tail and not is_python and raw.startswith("/"):
            if any(c.startswith(_normalize_path(raw)) and len(c) > len(_normalize_path(raw)) for c, _, _ in out):
                continue
        _push(raw, force_dynamic=is_concat_tail, force_prefix=(is_concat_tail and raw.endswith("/")))

    # 3. Also catch raw YAML/shell paths like `curl ... /health/ready` or `http://127.0.0.1:8000/api/...`
    for m in re.finditer(r"https?://[^\s'\"`)]+(/[^\s'\"`?#,)]*)", line):
        path_only = _normalize_path(m.group(1))
        if len(path_only) >= 2 and not path_only.startswith("/_next/"):
            is_dyn = ("{" in path_only or "$" in path_only)
            p_clean = _TEMPLATE_EXPR_RE.sub("{param}", path_only)
            p_clean = re.sub(r"\$[A-Za-z_][A-Za-z0-9_]*", "{param}", p_clean)
            out.append((_normalize_path(p_clean), is_dyn, False))

    return out


def _match_candidate_to_routes(
    candidate: str,
    is_dynamic: bool,
    is_prefix_only: bool,
    routes: list[RouteInfo],
    exact_by_path: dict[str, list[RouteInfo]],
    by_first_seg: dict[str, list[RouteInfo]],
    line_method_hint: str | None = None,
) -> tuple[list[RouteInfo], bool]:
    """Return ``(matched_routes, is_ambiguous_dynamic)``."""
    segs = tuple(s for s in candidate.strip("/").split("/") if s)
    if not segs:
        return [], False

    # 1. Exact path string match (only if non-parameterized candidate matches exact route).
    if candidate in exact_by_path:
        hits = exact_by_path[candidate]
        if line_method_hint:
            narrowed = [r for r in hits if r.method == line_method_hint]
            return narrowed, False
        return hits, False

    # 2. Full regex match against parameterized routes (prefer highest static segment count).
    pool = by_first_seg.get(segs[0], routes)
    full_hits: list[RouteInfo] = []
    if not is_prefix_only:
        for r in pool:
            if len(r.segments) != len(segs):
                continue
            ok = True
            for rseg, cseg in zip(r.segments, segs):
                if _ROUTE_PARAM_RE.fullmatch(rseg):
                    continue
                if cseg == "{param}":
                    ok = False
                    break
                if rseg != cseg:
                    ok = False
                    break
            if ok:
                full_hits.append(r)

    if full_hits:
        best_static = max(r.static_segments for r in full_hits)
        best = [r for r in full_hits if r.static_segments == best_static]
        if line_method_hint:
            narrowed = [r for r in best if r.method == line_method_hint]
            return narrowed, False
        return best, False

    # 3. Dynamic candidate where a segment is `{param}` or string ends with `+`:
    #    match routes sharing the longest literal prefix (>= 2 segments).
    if is_dynamic or is_prefix_only:
        lit_prefix: list[str] = []
        for s in segs:
            if s == "{param}" or "{" in s:
                break
            lit_prefix.append(s)
        if len(lit_prefix) >= 2:
            dyn_hits = [
                r for r in pool
                if len(r.segments) >= len(lit_prefix)
                and tuple(r.segments[:len(lit_prefix)]) == tuple(lit_prefix)
            ]
            if dyn_hits:
                if line_method_hint:
                    narrowed = [r for r in dyn_hits if r.method == line_method_hint]
                    if narrowed:
                        dyn_hits = narrowed
                    else:
                        return [], False
                return dyn_hits, True

    return [], False


def _detect_method_hint(line: str) -> str | None:
    # Explicit `method: 'POST'` / `send(id, 'GET', ...)` / `call("STUDENT", "PATCH", ...)`
    m_arg = re.search(r"""method\s*[:=]\s*['"](DELETE|PATCH|PUT|POST|GET)['"]""", line, re.IGNORECASE)
    if m_arg:
        return m_arg.group(1).upper()
    m_send = re.search(r"""\b(?:send|call|request)\s*\([^,\n]+,\s*['"](DELETE|PATCH|PUT|POST|GET)['"]""", line, re.IGNORECASE)
    if m_send:
        return m_send.group(1).upper()
    for m, pat in (
        ("DELETE", r"""\.(?:delete|deleteWith|del)\s*(?:<[^>]*>)?\s*\(|\bdeleteBrowserJson\w*\s*\("""),
        ("PATCH", r"""\.(?:patch|patchWith)\s*(?:<[^>]*>)?\s*\(|\bpatchBrowserJson\w*\s*\("""),
        ("PUT", r"""\.(?:put|putWith)\s*(?:<[^>]*>)?\s*\(|\bputBrowserJson\w*\s*\("""),
        ("POST", r"""\.(?:post|postWith)\s*(?:<[^>]*>)?\s*\(|\bpostBrowserJson\w*\s*\("""),
        ("GET", r"""\.(?:get|getWith)\s*(?:<[^>]*>)?\s*\(|\bgetBrowserJson\w*\s*\("""),
    ):
        if re.search(pat, line):
            return m
    return None


_JS_CALL_RE = re.compile(
    r"""(?<![\w$.])((?:(?<=[)\]])\s*\??\.\s*)?[A-Za-z_$][\w$]*(?:\s*[?!]?\.\s*[A-Za-z_$][\w$]*|\s*\[['"]\w+['"]\])*)"""  # a.b, a?.b, a!.b, a['b'], a().b
    r"""\s*(?:\?\.\s*)?([(<])"""
)
_JS_TYPE_ARGS_MAX_CHARS = 600
_JS_PLAIN_RUN_RE = re.compile(r"""[^'"`/()\[\]{}]+""")
_JS_TEMPLATE_RUN_RE = re.compile(r"[^`$\\\n]+")
_JS_NOT_CALLEES = frozenset({"if", "for", "while", "switch", "catch", "function", "return", "typeof", "await", "async"})
_JS_CALLEE_METHODS = {
    "get": "GET", "getWith": "GET", "post": "POST", "postWith": "POST", "put": "PUT", "putWith": "PUT",
    "patch": "PATCH", "patchWith": "PATCH", "delete": "DELETE", "deleteWith": "DELETE", "del": "DELETE",
}
_JS_CALL_MAX_CHARS = 6000


@dataclass
class _JsCall:
    """One ``callee(...)`` expression, read from the name to the matching closing bracket."""

    start: int
    open: int
    end: int
    args: list[tuple[int, int]]
    methods: frozenset[str] | None  # None: this call says nothing about the HTTP method
    opaque: bool = False  # a request whose method is decided elsewhere (a variable, a spread)


def _js_mask(text: str, pos: int, limit: int) -> tuple[str, int]:
    """Read from the opening bracket at ``pos`` to its match.

    Returns the text with string bodies and comments blanked (same length, quotes kept) and the end offset,
    or -1 when the bracket is not closed within ``limit`` characters.
    """
    out: list[str] = []
    stack: list[str] = []
    i, n = pos, min(len(text), pos + limit)
    prev = ""  # last significant character, to tell a regex literal from a division
    while i < n:
        ch = text[i]
        if stack and stack[-1] == "`":
            if ch == "\\":
                out.append("  ")
                i += 2
                continue
            if ch == "`":
                stack.pop()
                out.append(ch)
                prev = ch
            elif text.startswith("${", i):
                stack.append("}")
                out.append(" {")
                i += 2
                prev = "{"
                continue
            else:
                run = _JS_TEMPLATE_RUN_RE.match(text, i, n)
                size = len(run.group(0)) if run else 1
                out.append("\n" if ch == "\n" else " " * size)
                i += size
                continue
            i += 1
            continue
        plain = _JS_PLAIN_RUN_RE.match(text, i, n)
        if plain:
            out.append(plain.group(0))
            prev = plain.group(0).rstrip()[-1:] or prev
            i = plain.end()
            continue
        if ch in "'\"":
            j = i + 1
            while j < n and text[j] not in (ch, "\n"):
                j += 2 if text[j] == "\\" else 1
            if j < n and text[j] == ch:
                out.append(ch + " " * (j - i - 1) + ch)
                i, prev = j + 1, ch
                continue
        elif ch == "`":
            stack.append("`")
        elif text.startswith("//", i) or text.startswith("/*", i):
            j = text.find("\n", i) if text[i + 1] == "/" else text.find("*/", i) + 2
            if j < i + 2:
                return "", -1
            out.append(re.sub(r"[^\n]", " ", text[i:j]))
            i = j
            continue
        elif ch == "/" and prev and prev in "(,=:[!&|?{;>":
            m = re.compile(r"/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n\[])+/").match(text, i)
            if m:
                out.append(" " * len(m.group(0)))
                i, prev = m.end(), "/"
                continue
        elif ch in "([{":
            stack.append({"(": ")", "[": "]", "{": "}"}[ch])
        elif ch in ")]}":
            if not stack or stack[-1] != ch:
                return "", -1
            stack.pop()
            if not stack:
                out.append(ch)
                return "".join(out), i + 1
        out.append(ch)
        prev = ch
        i += 1
    return "", -1


def _js_split_top(masked: str, start: int, end: int) -> list[tuple[int, int]]:
    """Split ``masked[start:end]`` on commas that are not inside a nested bracket or template."""
    parts: list[tuple[int, int]] = []
    depth, begin = 0, start
    for i in range(start, end):
        ch = masked[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append((begin, i))
            begin = i + 1
    if masked[begin:end].strip():
        parts.append((begin, end))
    return parts


def _js_method_values(expr: str) -> frozenset[str]:
    """Methods named by ``'POST'`` or ``isNew ? 'POST' : 'PUT'``; empty when another value may be used.

    A second ``?`` in the expression (a nested choice, ``?.``, ``??``) also gives empty: every method then counts.
    """
    expr = re.sub(r"\s+as\s+const\s*$", "", expr.strip())
    one = re.fullmatch(r"""['"`](DELETE|PATCH|PUT|POST|GET)['"`]""", expr, re.IGNORECASE)
    if one:
        return frozenset({one.group(1).upper()})
    two = re.fullmatch(
        r"""[^;{}?]*\?\s*['"`](DELETE|PATCH|PUT|POST|GET)['"`]\s*:\s*['"`](DELETE|PATCH|PUT|POST|GET)['"`]""",
        expr, re.IGNORECASE)
    return frozenset(m.upper() for m in two.groups()) if two else frozenset()


def _js_skip_type_args(text: str, pos: int) -> int:
    """Offset of the ``(`` after the type arguments opening at ``pos``, or -1 (a comparison, a JSX tag)."""
    depth = 0
    for i in range(pos, min(len(text), pos + _JS_TYPE_ARGS_MAX_CHARS)):
        ch = text[i]
        if ch == "<":
            depth += 1
        elif ch == ">" and text[i - 1] != "=":
            depth -= 1
            if depth == 0:
                after = re.compile(r"\s*\(").match(text, i + 1)
                return after.end() - 1 if after else -1
        elif ch in "()" and depth == 0:
            return -1
    return -1


def _js_read_call(text: str, m: re.Match) -> _JsCall | None:
    open_at = m.end() - 1
    if m.group(2) == "<":
        open_at = _js_skip_type_args(text, open_at)
        if open_at < 0:
            return None
    masked, end = _js_mask(text, open_at, _JS_CALL_MAX_CHARS)
    if end < 0:
        return None
    args = [(open_at + a, open_at + b) for a, b in _js_split_top(masked, 1, len(masked) - 1)]
    call = _JsCall(m.start(), open_at, end, args, None)
    callee = re.sub(r"\[['\"](\w+)['\"]\]", r".\1", re.sub(r"[\s?!]", "", m.group(1)))
    last = callee.rsplit(".", 1)[-1]
    if "." in callee and last in _JS_CALLEE_METHODS:
        call.methods = frozenset({_JS_CALLEE_METHODS[last]})
        return call
    m_json = re.match(r"(get|post|put|patch|delete)BrowserJson", last)
    if m_json:
        call.methods = frozenset({m_json.group(1).upper()})
        return call
    is_fetch = callee in ("fetch", "window.fetch", "globalThis.fetch", "self.fetch")
    for idx, (a, b) in enumerate(args):
        raw, view = text[a:b].strip(), masked[a - open_at:b - open_at].strip()
        named = _js_method_values(raw) if re.search(r"['\"`](?:DELETE|PATCH|PUT|POST|GET)['\"`]", raw) else frozenset()
        if named and not view.startswith("{"):
            call.methods = named
            return call
        if not (view.startswith("{") and view.endswith("}")):
            if is_fetch and idx == 1:
                call.opaque = True
            continue
        blank = masked[a - open_at:b - open_at]
        lead = a + len(blank) - len(blank.lstrip())
        entries = _js_split_top(view, 1, len(view) - 1)
        for at, (ka, kb) in enumerate(entries):
            entry = text[lead + ka:lead + kb].strip()
            key = re.match(r"""(?:/\*.*?\*/\s*|//[^\n]*\n\s*)*['"]?method['"]?\s*(:)?""", entry, re.DOTALL)
            if key and (key.group(1) or key.end() == len(entry)):
                overridden = any(view[x:y].strip().startswith("...") for x, y in entries[at + 1:])
                call.methods = None if overridden else _js_method_values(entry[key.end():]) or None
                call.opaque = call.methods is None
                return call
            if view[ka:kb].strip().startswith("...") and (is_fetch or idx > 0):
                call.opaque = True
    if is_fetch and args and re.match(r"\s*new\s+Request\b", text[args[0][0]:args[0][1]]):
        call.opaque = True  # the method is in the Request
    if is_fetch and not call.opaque:
        call.methods = frozenset({"GET"})  # the platform default when no method is given
    return call


@functools.lru_cache(maxsize=None)
def _js_calls(text: str) -> list[_JsCall]:
    found = []
    for m in _JS_CALL_RE.finditer(text):
        if m.group(1) in _JS_NOT_CALLEES:
            continue
        call = _js_read_call(text, m)
        if call is not None:
            found.append(call)
    return found


def _js_call_around(text: str, calls: list[_JsCall], pos: int) -> tuple[_JsCall, tuple[int, int]] | None:
    """The innermost request call that has the literal at ``pos`` among its arguments."""
    for call in sorted((c for c in calls if c.open < pos < c.end), key=lambda c: -c.open):
        span = next(((a, b) for a, b in call.args if a <= pos < b), None)
        if span is None or re.search(r"=>|\bfunction\b", text[span[0]:pos]):
            # Inside a callback: the call around it is not the one sending this path. When it opened on an
            # earlier line, do not let that line name the method either.
            if span and "\n" in text[call.start:pos]:
                close = text.find(text[pos], pos + 1)
                return _JsCall(call.start, call.open, call.end, [], None, True), (pos, close + 1)  # this path only
            return None
        if call.methods or call.opaque:
            return call, span
    return None


def _detect_legacy_flag(text: str) -> str | None:
    for needle, flag in _LEGACY_FLAG_PATTERNS:
        if needle in text:
            return flag
    return None


def _build_route_indexes(routes: list[RouteInfo]):
    exact_by_path: dict[str, list[RouteInfo]] = defaultdict(list)
    by_first_seg: dict[str, list[RouteInfo]] = defaultdict(list)
    for r in routes:
        exact_by_path[r.path].append(r)
        if r.segments:
            by_first_seg[r.segments[0]].append(r)
    return exact_by_path, by_first_seg


_NON_CALLER_BACKEND_FILES = frozenset({
    "backend/services/activation_gate.py",
    "backend/services/trial_evidence.py",
})


_PY_VERBS = {"get": "GET", "post": "POST", "put": "PUT", "patch": "PATCH", "delete": "DELETE"}
_PY_METHOD_NAMES = frozenset(_PY_VERBS.values())


def _py_text(node: ast.AST, consts: dict[str, str]) -> str | None:
    """The text of a string expression, with ``{param}`` for every part known only at run time."""
    if isinstance(node, ast.Constant):
        return node.value if isinstance(node.value, str) else None
    if isinstance(node, ast.JoinedStr):
        out = ""
        for part in node.values:
            if isinstance(part, ast.Constant):
                out += str(part.value)
            else:
                name = part.value.id if isinstance(part.value, ast.Name) else ""
                out += consts.get(name, "{param}")
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        sides = [_py_text(side, consts) for side in (node.left, node.right)]
        if sides == [None, None]:
            return None
        names = [side.id if isinstance(side, ast.Name) else "" for side in (node.left, node.right)]
        return "".join(consts.get(name, "{param}") if text is None else text for text, name in zip(sides, names))
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
        left = _py_text(node.left, consts)
        return None if left is None else re.sub(r"%\(\w+\)[sd]|%[sd]", "{param}", left)
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format"
            and isinstance(node.func.value, ast.Constant) and isinstance(node.func.value.value, str)):
        return re.sub(r"\{[^{}]*\}", "{param}", node.func.value.value)
    return None


def _py_named_methods(node: ast.AST | None) -> set[str]:
    if isinstance(node, ast.Constant):
        words = set(node.value.split()) if isinstance(node.value, str) else set()  # "POST", "GET PATCH"
        return words if words <= _PY_METHOD_NAMES else set()
    if isinstance(node, ast.IfExp):
        sides = [_py_named_methods(node.body), _py_named_methods(node.orelse)]
        return sides[0] | sides[1] if all(sides) else set()
    return set()


def _py_call_methods(call: ast.Call) -> set[str] | None:
    """HTTP methods a call names; an empty set when it leaves the method open, None when it is no request."""
    name = call.func.attr if isinstance(call.func, ast.Attribute) else getattr(call.func, "id", "")
    keywords = {k.arg: k.value for k in call.keywords}
    if "method" in keywords or None in keywords:
        return _py_named_methods(keywords.get("method"))
    if isinstance(call.func, ast.Attribute) and name in _PY_VERBS:
        return {_PY_VERBS[name]}
    for arg in call.args:
        if _py_named_methods(arg):
            return _py_named_methods(arg)
    if name in ("urlopen", "Request"):  # urllib: POST when a body is given
        return {"POST"} if "data" in keywords or len(call.args) > 1 else {"GET"}
    return None


def _py_path_strings(text: str, *, skip_route_defs: bool) -> list[tuple[int, str, set[str]]]:
    """``(line, text, methods)`` for every string expression of a Python file, docstrings and comments left out."""
    tree = ast.parse(text)
    consts = {
        target.id: node.value.value
        for node in ast.walk(tree) if isinstance(node, ast.Assign)
        and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str) and node.value.value.startswith("/")
        for target in node.targets if isinstance(target, ast.Name)
    }
    found: list[tuple[int, str, set[str]]] = []

    def _visit(node: ast.AST, methods: set[str]) -> None:
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            return  # a docstring
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            methods = set()
            if skip_route_defs and not isinstance(node, ast.Lambda):
                for child in ast.iter_child_nodes(node):
                    if child not in node.decorator_list:
                        _visit(child, methods)
                return
        value = _py_text(node, consts)
        if value is not None:
            found.append((node.lineno, value, methods))
            for child in ast.walk(node):  # a path can sit inside an f-string: f"{api('/x')}"
                if isinstance(child, ast.Call) and _py_text(child, consts) is None:
                    _visit(child, methods)
            return
        if isinstance(node, ast.Call):
            if skip_route_defs and getattr(node.func, "id", "") == "APIRouter":
                return
            named = _py_call_methods(node)
            methods = methods if named is None else named
        elif isinstance(node, (ast.Tuple, ast.List)):
            named = set().union(*[_py_named_methods(item) for item in node.elts]) if node.elts else set()
            methods = named or methods  # ("GET", "/x")
        for child in ast.iter_child_nodes(node):
            _visit(child, methods)

    _visit(tree, set())
    return found


@functools.lru_cache(maxsize=None)
def _scan_python_file(text: str, *, skip_route_defs: bool) -> list[tuple[int, tuple[str, bool, bool], set[str]]]:
    """``(line, candidate, methods)`` for the paths in a Python file."""
    out = []
    for line, value, methods in _py_path_strings(text, skip_route_defs=skip_route_defs):
        if "/" not in value:
            continue
        rows = value.split("\n")
        for offset, row in enumerate(rows):
            # A one-line string is the path itself; a longer one is a script or a message that may quote paths.
            quoted = "'" + row.replace("\\", "").replace("'", "") + "'" if len(rows) == 1 else row
            hint = methods
            if len(rows) > 1:
                named = _detect_method_hint(row)
                hint = {named} if named else set()
            for candidate in _extract_url_candidates_from_line(quoted, is_python=True):
                out.append((line + offset, candidate, hint))
    return out


def _scan_files_for_routes(
    repo_root: Path,
    files: list[Path],
    routes: list[RouteInfo],
    exact_by_path: dict[str, list[RouteInfo]],
    by_first_seg: dict[str, list[RouteInfo]],
    *,
    skip_own_route_def: bool = False,
    exported_helpers: dict[str, str] | None = None,
    called: set[tuple[str, str]] | None = None,
) -> tuple[dict[tuple[str, str], list[str]], dict[tuple[str, str], list[str]]]:
    """References by route, literal and dynamic. ``called`` collects the routes whose method the call itself names."""
    static_hits: dict[tuple[str, str], list[str]] = defaultdict(list)
    dynamic_hits: dict[tuple[str, str], list[str]] = defaultdict(list)
    helpers = exported_helpers or {}

    for path in files:
        try:
            rel = path.relative_to(repo_root).as_posix()
        except ValueError:
            rel = path.as_posix()
        if skip_own_route_def and rel in _NON_CALLER_BACKEND_FILES:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        def _record(ln: int, candidate: tuple[str, bool, bool], hints: set[str | None]) -> None:
            matched, is_ambig = [], False
            for hint in sorted(hints or {None}, key=str):
                hits, ambig = _match_candidate_to_routes(*candidate, routes, exact_by_path, by_first_seg, hint)
                if called is not None and hint and not ambig:
                    called.update((r.method, r.path) for r in hits)
                matched, is_ambig = matched + hits, is_ambig or ambig
            ref = f"{rel}:{ln}"
            for r in matched:
                key = (r.method, r.path)
                if skip_own_route_def and rel == r.endpoint_file and abs(ln - r.endpoint_line) <= 8:
                    continue
                bucket = dynamic_hits if is_ambig else static_hits
                if len(bucket[key]) < 5 and ref not in bucket[key]:
                    bucket[key].append(ref)

        if path.suffix.lower() == ".py":
            for ln, candidate, methods in _scan_python_file(text, skip_route_defs=skip_own_route_def):
                _record(ln, candidate, methods)
            continue

        lines = text.splitlines()
        file_consts = dict(helpers)
        file_consts.update(_collect_file_consts(lines))
        string_unions = _collect_string_unions(lines)

        # Also recognize simple suffix-wrapper helpers in JS/TS like:
        # `const leaseRequest = useCallback((attemptId, suffix = '') => window.api.postWith(`/api/.../write-lease${suffix}`, ...))`
        suffix_helpers: dict[str, tuple[str, str]] = {}
        js_text = "\n".join(lines)
        for hm in re.finditer(
            r"""(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:useCallback\(\s*)?\([^)]*suffix[^)]*\)\s*=>[\s\S]{0,160}?`(/(?:api|admin|instructor)/[^`]*?)\$\{suffix\}`""",
            js_text,
        ):
            base_p = re.sub(r"\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}", "{param}", hm.group(2))
            suffix_helpers[hm.group(1)] = (_normalize_path(base_p), _detect_method_hint(hm.group(0)) or "")

        js_calls: list[_JsCall] | None = None  # read on the first line that names a path
        line_starts = [0]
        for text_line in lines:
            line_starts.append(line_starts[-1] + len(text_line) + 1)

        for ln, line in enumerate(lines, 1):
            scan_line = line
            nxt_starts_plus = ln < len(lines) and lines[ln].lstrip().startswith("+")
            if line.rstrip().endswith("+") or nxt_starts_plus:
                parts = [line.rstrip()]
                k = ln
                while k < len(lines) and k < ln + 3:
                    nxt = lines[k].strip()
                    if not parts[-1].endswith("+") and not nxt.startswith("+"):
                        break
                    parts.append(nxt)
                    k += 1
                scan_line = " ".join(parts)

            candidates = _extract_url_candidates_from_line(
                scan_line, file_consts=file_consts, string_unions=string_unions,
            )
            # Check previous 1 line too when method call wraps across lines (e.g. `window.api.get(\n  '/path'\n)`).
            prev_line = lines[ln - 2] if ln >= 2 else ""
            # Only a call left open on the previous line counts: `next.delete(key);` on a Set
            # is a finished statement and says nothing about the path below it.
            method_hint = _detect_method_hint(scan_line)
            if not method_hint and prev_line.rstrip().endswith(("(", ",", "?", ":", "=>")):
                method_hint = _detect_method_hint(prev_line)

            # Expand calls to suffix-wrapper helpers (e.g. `leaseRequest(id, '/renew', ...)`)
            for sh_name, (sh_base, sh_method) in suffix_helpers.items():
                call_text = scan_line
                at = line.find(f"{sh_name}(")
                if at >= 0:
                    _, call_end = _js_mask(js_text, line_starts[ln - 1] + at + len(sh_name), _JS_CALL_MAX_CHARS)
                    if call_end > 0:  # the arguments may run over several lines
                        call_text = " ".join(js_text[line_starts[ln - 1] + at:call_end].split())
                for cm in re.finditer(rf"""\b{re.escape(sh_name)}\s*\([^,\n]+,\s*['"](/[a-z0-9_/-]+)['"]""", call_text):
                    candidates.append((_normalize_path(sh_base + cm.group(1)), False, False))
                    if not method_hint and sh_method:
                        method_hint = sh_method

            if not candidates:
                continue
            # A path written inside a request call takes the method of that whole call, whatever line it is on.
            by_call: dict[str, set[str | None]] = defaultdict(set)
            if js_calls is None:
                js_calls = _js_calls(js_text)
            for lit in re.finditer(r"['\"`]", line):
                around = _js_call_around(js_text, js_calls, line_starts[ln - 1] + lit.start())
                if around is None:
                    continue
                call, (arg_a, arg_b) = around
                arg_text = " ".join(js_text[arg_a:arg_b].split())
                for cand, _, _ in _extract_url_candidates_from_line(
                        arg_text, file_consts=file_consts, string_unions=string_unions):
                    by_call[cand].update(call.methods or {None})
            for candidate in candidates:
                _record(ln, candidate, by_call.get(candidate[0]) or {method_hint})
    return static_hits, dynamic_hits


def _extract_spec_markers(repo_root: Path, r: RouteInfo) -> list[str]:
    markers: list[str] = []
    seen: set[str] = set()
    chunks = [r.docstring]
    if r.endpoint_file and r.endpoint_line > 0:
        p = repo_root / r.endpoint_file
        if p.exists():
            try:
                lines = p.read_text(encoding="utf-8", errors="replace").splitlines()
                start = max(0, r.endpoint_line - 12)
                end = min(len(lines), r.endpoint_line + 2)
                chunks.append("\n".join(lines[start:end]))
            except OSError:
                pass
    for chunk in chunks:
        for m in _ITEM_SPEC_RE.findall(chunk):
            if m not in seen:
                seen.add(m)
                markers.append(m)
    return markers[:5]


def _classify_all(
    repo_root: Path,
    routes: list[RouteInfo],
    *,
    extra_frontend_files: list[Path] | None = None,
    overrides: dict[str, dict[str, str]] | None = None,
) -> tuple[list[dict], dict[str, int]]:
    exact_by_path, by_first_seg = _build_route_indexes(routes)

    fe_files = _iter_files(
        repo_root,
        [
            "frontend/app",
            "frontend/components",
            "frontend/lib",
            "frontend/public/js",
            "frontend/proxy.ts",
            "frontend/next.config.ts",
            "frontend/instrumentation.ts",
            "frontend/instrumentation-client.ts",
        ],
        _FRONTEND_EXTS,
        skip_tests=True,
    )
    if extra_frontend_files:
        fe_files.extend(extra_frontend_files)
        fe_files = sorted(fe_files, key=lambda p: p.as_posix())

    script_ci_files = _iter_files(
        repo_root,
        [".github/workflows", "backend/scripts", "scripts", "loadtest", "backend/jobs"],
        _SCRIPT_EXTS,
        skip_tests=True,
    )
    backend_self_files = _iter_files(
        repo_root,
        ["backend/main.py", "backend/services", "backend/routers"],
        {".py"},
        skip_tests=True,
    )
    test_files = _iter_files(
        repo_root,
        ["backend/tests", "frontend/tests"],
        _TEST_EXTS,
        skip_tests=False,
    )

    exported_helpers = _collect_exported_path_helpers(fe_files)
    fe_called: set[tuple[str, str]] = set()
    fe_static, fe_dynamic = _scan_files_for_routes(
        repo_root, fe_files, routes, exact_by_path, by_first_seg, exported_helpers=exported_helpers, called=fe_called,
    )
    sc_static, sc_dynamic = _scan_files_for_routes(repo_root, script_ci_files, routes, exact_by_path, by_first_seg)
    self_static, self_dynamic = _scan_files_for_routes(
        repo_root, backend_self_files, routes, exact_by_path, by_first_seg, skip_own_route_def=True,
    )
    test_static, _ = _scan_files_for_routes(repo_root, test_files, routes, exact_by_path, by_first_seg)

    # Pre-read file flags for legacy fallback check.
    legacy_flag_cache: dict[str, str | None] = {}

    def _file_flag(ref: str) -> str | None:
        rel = ref.rsplit(":", 1)[0]
        if rel not in legacy_flag_cache:
            p = repo_root / rel
            if p.exists():
                legacy_flag_cache[rel] = _detect_legacy_flag(p.read_text(encoding="utf-8", errors="replace"))
            else:
                legacy_flag_cache[rel] = None
        return legacy_flag_cache[rel]

    rows: list[dict] = []
    counts: Counter[str] = Counter()
    overrides = overrides or {}

    for r in routes:
        key = (r.method, r.path)
        key_str = f"{r.method} {r.path}"
        fe_s = fe_static.get(key, [])
        fe_d = fe_dynamic.get(key, [])
        sc_s = sc_static.get(key, [])
        sc_d = sc_dynamic.get(key, [])
        bk_s = self_static.get(key, [])
        bk_d = self_dynamic.get(key, [])
        tests_hit = sorted({ref.rsplit(":", 1)[0] for ref in test_static.get(key, [])})[:5]

        outside_repo = "có" if _OUTSIDE_REPO_RE.search(r.path) else ""
        label = LABEL_UNUSED
        refs: list[str] = []
        note = ""

        ov = overrides.get(key_str)
        if ov and not (ov["label"] == LABEL_UNUSED and key in fe_called):  # a new call outdates "nobody calls it"
            label = ov["label"]
            refs = ov.get("refs", [])
            note = ov.get("note", "")
        elif fe_s:
            label = LABEL_ACTIVE
            refs = fe_s[:3]
        elif r.path in _EXTERNAL_EXACT or r.path.startswith(_EXTERNAL_PREFIXES):
            label = LABEL_EXTERNAL
            refs = [f"{r.endpoint_file}:{r.endpoint_line}"] if r.endpoint_file else []
        elif sc_s or bk_s:
            label = LABEL_SCRIPT_CI
            refs = (sc_s + bk_s)[:3]
        elif fe_d or sc_d or bk_d:
            label = LABEL_DYNAMIC
            refs = (fe_d + sc_d + bk_d)[:3]
        else:
            label = LABEL_UNUSED
            refs = []

        # Refine `Đang dùng` if ALL frontend references live inside a flagged legacy-only module.
        if label == LABEL_ACTIVE and refs:
            flags = [_file_flag(ref) for ref in fe_s]
            if flags and all(f is not None for f in flags) and any("legacy" in ref.lower() for ref in fe_s):
                label = LABEL_LEGACY
                note = f"cờ: {flags[0]}"

        if label == LABEL_ACTIVE and not note and key not in fe_called:
            note = NOTE_METHOD_UNREAD
        counts[label] += 1
        rows.append({
            "method": r.method,
            "path": r.path,
            "label": label,
            "refs": refs,
            "note": note,
            "endpoint": f"{r.endpoint_file}:{r.endpoint_line}" if r.endpoint_file else f"{r.endpoint_module}.{r.endpoint_name}",
            "include_in_schema": r.include_in_schema,
            "outside_repo": outside_repo,
            "tests": tests_hit if label == LABEL_UNUSED else [],
            "specs": _extract_spec_markers(repo_root, r) if label == LABEL_UNUSED else [],
        })

    return rows, dict(counts)


def _render_markdown(base_sha: str, rows: list[dict], counts: dict[str, int]) -> str:
    total = len(rows)
    lines = [
        "# Bảng rà nơi gọi toàn bộ đường máy chủ (Mục 1162 · D-1520)",
        "",
        f"- **SHA nền:** `{base_sha}` (`origin/staging`)",
        f"- **Tổng số đường (`main.app`, bỏ `HEAD`/`OPTIONS`):** **{total}**",
        f"- **{LABEL_ACTIVE}:** **{counts.get(LABEL_ACTIVE, 0)}**",
        f"- **{LABEL_LEGACY}:** **{counts.get(LABEL_LEGACY, 0)}**",
        f"- **{LABEL_SCRIPT_CI}:** **{counts.get(LABEL_SCRIPT_CI, 0)}**",
        f"- **{LABEL_EXTERNAL}:** **{counts.get(LABEL_EXTERNAL, 0)}**",
        f"- **{LABEL_DYNAMIC}:** **{counts.get(LABEL_DYNAMIC, 0)}**",
        f"- **{LABEL_UNUSED}:** **{counts.get(LABEL_UNUSED, 0)}**",
        f"- Trong số đường đang dùng, **{sum(1 for r in rows if r['note'] == NOTE_METHOD_UNREAD)}** đường có ghi chú \"{NOTE_METHOD_UNREAD}\": giao diện có nhắc đường đó, nhưng có thể chỉ gọi bằng phương thức khác.",
        "",
        "- **Lưu ý phạm vi:** nhãn \"Không thấy ai gọi\" chỉ phản ánh **trong kho này** (không quét kho nội dung riêng, video-making hay script tay trên Mac mini). Trước khi xoá thật phải đếm lượt gọi trên prod. Không ghi nhận xét về quyền vào trong bảng này.",
        "- **Tái tạo bằng 1 lệnh:** `PYTHONPATH=backend python3 scripts/route_callers.py --out <file.md>`",
        "",
        "## 1. Bảng đầy đủ mọi đường",
        "",
        "| Method | Đường | Nhãn | Nơi gọi / Ghi chú | Có thể có nơi gọi ngoài kho |",
        "|---|---|---|---|---|",
    ]
    for row in rows:
        ref_parts = [f"`{r}`" for r in row["refs"]]
        if row["note"]:
            ref_parts.append(row["note"])
        ref_cell = ", ".join(ref_parts) if ref_parts else f"(handler `{row['endpoint']}`)"
        lines.append(
            f"| `{row['method']}` | `{row['path']}` | {row['label']} | {ref_cell} | {row['outside_repo']} |"
        )

    unused = [r for r in rows if r["label"] == LABEL_UNUSED]
    lines.extend([
        "",
        f"## 2. Chi tiết các đường `{LABEL_UNUSED}` ({len(unused)} đường)",
        "",
        "| Method | Đường | Tệp test đang gọi | Mục / spec | Có thể có nơi gọi ngoài kho |",
        "|---|---|---|---|---|",
    ])
    for row in unused:
        tests_s = ", ".join(f"`{t}`" for t in row["tests"]) or "—"
        specs_s = ", ".join(f"`{s}`" for s in row["specs"]) or "—"
        lines.append(
            f"| `{row['method']}` | `{row['path']}` | {tests_s} | {specs_s} | {row['outside_repo']} |"
        )

    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Map every FastAPI route in main.app to its repo callers.")
    ap.add_argument("--repo-root", default=str(Path(__file__).resolve().parent.parent))
    ap.add_argument("--out", default="", help="Write Markdown table to this path (default: stdout)")
    ap.add_argument("--json-out", default="", help="Optional JSON output path")
    ap.add_argument("--overrides-json", default="", help="Optional manual review overrides JSON")
    ap.add_argument("--no-overrides", action="store_true", help="Ignore default scripts/route_callers_overrides.json")
    ap.add_argument("--base-sha", default="", help="Override git SHA header")
    args = ap.parse_args(argv)

    repo_root = Path(args.repo_root).resolve()
    base_sha = args.base_sha
    if not base_sha:
        try:
            base_sha = subprocess.check_output(
                ["git", "-C", str(repo_root), "rev-parse", "--short", "HEAD"],
                text=True,
            ).strip()
        except Exception:
            base_sha = "unknown"

    overrides = {}
    if not args.no_overrides:
        default_ov = Path(__file__).resolve().parent / "route_callers_overrides.json"
        ov_path = Path(args.overrides_json) if args.overrides_json else (default_ov if default_ov.exists() else None)
        if ov_path and ov_path.exists():
            overrides = json.loads(ov_path.read_text(encoding="utf-8"))

    routes = extract_routes(repo_root)
    rows, counts = _classify_all(repo_root, routes, overrides=overrides)
    md = _render_markdown(base_sha, rows, counts)

    if args.out:
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(md, encoding="utf-8")
    else:
        sys.stdout.write(md)

    if args.json_out:
        jp = Path(args.json_out)
        jp.parent.mkdir(parents=True, exist_ok=True)
        jp.write_text(json.dumps({"base_sha": base_sha, "counts": counts, "rows": rows}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
