"""Kiểm tra sổ khai trạng thái trong tiến trình (mục 1445).

Chạy bước nạp module trong tiến trình Python con mới với biến môi trường giả
(không có DATABASE_URL) và có giới hạn thời gian. Xét đối tượng thật khi chạy,
không đọc chữ mã nguồn (TESTPOLICY-0057).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from services.process_state_registry import (
    PROCESS_STATE_KINDS,
    PROCESS_STATE_REGISTRY,
    PROCESS_STATE_STATUSES,
)

BACKEND_DIR = Path(__file__).resolve().parents[1]
SUBPROCESS_TIMEOUT_SECONDS = 60

# Inline script executed in a fresh Python subprocess with a clean environment.
_SCAN_SCRIPT = textwrap.dedent(
    """
    from __future__ import annotations

    import asyncio
    import collections
    import dis
    import importlib
    import inspect
    import json
    import pkgutil
    import sys
    import threading
    import types
    import weakref

    backend_dir = sys.argv[1]
    extra_paths = json.loads(sys.argv[2])
    root_modules = json.loads(sys.argv[3])
    scan_packages = json.loads(sys.argv[4])

    sys.path.insert(0, backend_dir)
    for path in extra_paths:
        sys.path.insert(0, path)

    LOCK_TYPES = (
        type(threading.Lock()),
        type(threading.RLock()),
        threading.Semaphore,
        threading.BoundedSemaphore,
        threading.Event,
        asyncio.Lock,
        asyncio.Event,
        asyncio.Semaphore,
        asyncio.BoundedSemaphore,
    )
    WEAK_TYPES = (
        weakref.WeakValueDictionary,
        weakref.WeakKeyDictionary,
        weakref.WeakSet,
    )
    EMPTY_CONTAINER_TYPES = (dict, set, list, collections.deque)


    def is_lru_cache(obj) -> bool:
        return (
            hasattr(obj, "cache_info")
            and hasattr(obj, "cache_clear")
            and callable(getattr(obj, "cache_info", None))
        )


    def is_lock_obj(obj) -> bool:
        return isinstance(obj, LOCK_TYPES)


    def classify_obj(obj) -> str | None:
        if is_lock_obj(obj):
            return f"lock:{type(obj).__name__}"
        if isinstance(obj, WEAK_TYPES):
            return f"weak:{type(obj).__name__}"
        if is_lru_cache(obj):
            return "lru_cache"
        if isinstance(obj, EMPTY_CONTAINER_TYPES) and len(obj) == 0:
            return f"empty:{type(obj).__name__}"
        return None


    mod_names: list[str] = list(root_modules)
    for pkg_name in scan_packages:
        pkg = importlib.import_module(pkg_name)
        mod_names.append(pkg_name)
        for info in pkgutil.walk_packages(pkg.__path__, prefix=f"{pkg_name}."):
            mod_names.append(info.name)

    seen_mod: set[str] = set()
    ordered_names: list[str] = []
    for name in mod_names:
        if name not in seen_mod:
            seen_mod.add(name)
            ordered_names.append(name)

    modules: dict[str, types.ModuleType] = {}
    import_errors: list[dict[str, str]] = []
    for name in ordered_names:
        try:
            modules[name] = importlib.import_module(name)
        except Exception as exc:
            import_errors.append({"module": name, "error": f"{type(exc).__name__}: {exc}"})

    repo_mod_set = set(modules.keys())
    repo_prefixes = tuple(f"{p}." for p in scan_packages) + tuple(root_modules)


    def is_repo_instance(obj) -> bool:
        if (
            inspect.isclass(obj)
            or inspect.ismodule(obj)
            or inspect.isfunction(obj)
            or inspect.ismethod(obj)
        ):
            return False
        mod = getattr(type(obj), "__module__", "") or ""
        return mod in repo_mod_set or mod.startswith(repo_prefixes)


    keep_refs: list[object] = []
    obj_map: dict[int, tuple[str, list[str]]] = {}


    def record_obj(obj, qualname: str, kind: str) -> None:
        oid = id(obj)
        if oid not in obj_map:
            keep_refs.append(obj)
            obj_map[oid] = (kind, [])
        if qualname not in obj_map[oid][1]:
            obj_map[oid][1].append(qualname)


    for mod_name, mod in sorted(modules.items()):
        for attr_name, val in vars(mod).items():
            if attr_name.startswith("__") and attr_name.endswith("__"):
                continue
            qname = f"{mod_name}.{attr_name}"
            kind = classify_obj(val)
            if kind is not None:
                record_obj(val, qname, kind)
                continue
            if inspect.isclass(val) and (getattr(val, "__module__", "") or "") == mod_name:
                for cls_attr, cls_val in vars(val).items():
                    if cls_attr.startswith("__") and cls_attr.endswith("__"):
                        continue
                    if is_lock_obj(cls_val):
                        record_obj(cls_val, f"{qname}.{cls_attr}", f"lock:{type(cls_val).__name__}")
            elif is_repo_instance(val) and hasattr(val, "__dict__"):
                try:
                    inst_items = list(vars(val).items())
                except TypeError:
                    continue
                for inst_attr, inst_val in inst_items:
                    if inst_attr.startswith("__") and inst_attr.endswith("__"):
                        continue
                    inst_kind = classify_obj(inst_val)
                    if inst_kind is not None:
                        record_obj(inst_val, f"{qname}.{inst_attr}", inst_kind)


    def iter_code_objects(code: types.CodeType):
        yield code
        for const in code.co_consts:
            if isinstance(const, types.CodeType):
                yield from iter_code_objects(const)


    store_globals: dict[str, list[str]] = {}
    for mod_name, mod in sorted(modules.items()):
        for _, val in list(vars(mod).items()):
            funcs = []
            if inspect.isfunction(val) and getattr(val, "__module__", "") == mod_name:
                funcs.append(val)
            elif inspect.isclass(val) and getattr(val, "__module__", "") == mod_name:
                for _, cv in vars(val).items():
                    raw = cv.__func__ if isinstance(cv, (classmethod, staticmethod)) else cv
                    if inspect.isfunction(raw) and getattr(raw, "__module__", "") == mod_name:
                        funcs.append(raw)
            for fn in funcs:
                code = getattr(fn, "__code__", None)
                if code is None:
                    continue
                for cobj in iter_code_objects(code):
                    for instr in dis.get_instructions(cobj):
                        if instr.opname == "STORE_GLOBAL":
                            gname = f"{mod_name}.{instr.argval}"
                            bucket = store_globals.setdefault(gname, [])
                            if fn.__qualname__ not in bucket:
                                bucket.append(fn.__qualname__)

    objects = [
        {"kind": kind, "names": sorted(names)}
        for _, (kind, names) in sorted(obj_map.items(), key=lambda kv: sorted(kv[1][1])[0])
    ]
    all_obj_names = {n for item in objects for n in item["names"]}
    extra_globals = [
        {"name": gname, "functions": sorted(fns)}
        for gname, fns in sorted(store_globals.items())
        if gname not in all_obj_names
    ]
    print(json.dumps({
        "marker": "PROCESS_STATE_SCAN_V1",
        "module_count": len(modules),
        "import_errors": import_errors,
        "objects": objects,
        "extra_globals": extra_globals,
    }))
    """
)


def _clean_env() -> dict[str, str]:
    return {
        "PATH": "/usr/bin:/bin",
        "HOME": "/tmp",
        "SUPABASE_URL": "https://example.supabase.co",
        "SUPABASE_KEY": "fake-anon-key",
        "SUPABASE_SERVICE_ROLE_KEY": "fake-service-role-key",
        "SUPABASE_SERVICE_KEY": "fake-service-role-key",
        "ENVIRONMENT": "test",
    }


def _run_scan(
    *,
    extra_paths: list[Path] | None = None,
    root_modules: list[str] | None = None,
    scan_packages: list[str] | None = None,
) -> dict:
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            _SCAN_SCRIPT,
            str(BACKEND_DIR),
            json.dumps([str(p) for p in (extra_paths or [])]),
            json.dumps(root_modules if root_modules is not None else ["database", "main"]),
            json.dumps(scan_packages if scan_packages is not None else ["routers", "services"]),
        ],
        env=_clean_env(),
        capture_output=True,
        text=True,
        timeout=SUBPROCESS_TIMEOUT_SECONDS,
        check=False,
    )
    assert proc.returncode == 0, f"subprocess failed ({proc.returncode}):\n{proc.stderr}\n{proc.stdout}"
    for line in reversed(proc.stdout.splitlines()):
        if line.startswith("{"):
            payload = json.loads(line)
            if payload.get("marker") == "PROCESS_STATE_SCAN_V1":
                return payload
    raise AssertionError(f"scan marker missing:\n{proc.stdout}\n{proc.stderr}")


def _entry_key(row: dict[str, str]) -> str:
    return f"{row['module']}.{row['name']}"


def _format_suggestion(name: str) -> str:
    mod, _, attr = name.rpartition(".")
    return f'_row("{mod}", "{attr}", "chỉ của tiến trình", "chưa đo", "cần bổ sung"),'


def _reconcile(scan: dict, registry: tuple[dict[str, str], ...]) -> tuple[list[str], list[str], list[str]]:
    import_errors = [f"{e['module']}: {e['error']}" for e in scan["import_errors"]]
    declared = {_entry_key(row) for row in registry}

    undeclared: list[str] = []
    seen_discovered: set[str] = set()

    for obj in scan["objects"]:
        names = obj["names"]
        seen_discovered.update(names)
        if not (set(names) & declared):
            alias_text = ", ".join(names)
            undeclared.append(f"{alias_text} -> {_format_suggestion(names[0])}")

    for item in scan["extra_globals"]:
        gname = item["name"]
        seen_discovered.add(gname)
        if gname not in declared:
            undeclared.append(f"{gname} -> {_format_suggestion(gname)}")

    stale = sorted(declared - seen_discovered)
    return import_errors, undeclared, stale


def test_registry_schema_has_no_duplicates_or_invalid_values():
    seen: set[str] = set()
    for row in PROCESS_STATE_REGISTRY:
        assert row["module"] and row["name"]
        assert row["kind"] in PROCESS_STATE_KINDS, row
        assert row["status"] in PROCESS_STATE_STATUSES, row
        assert row["note"], row
        key = _entry_key(row)
        assert key not in seen, f"duplicate registry entry: {key}"
        seen.add(key)


@pytest.fixture(scope="module")
def real_scan() -> dict:
    return _run_scan()


def test_process_state_registry_matches_runtime_scan(real_scan):
    import_errors, undeclared, stale = _reconcile(real_scan, PROCESS_STATE_REGISTRY)
    assert not import_errors, "modules failed to import:\n" + "\n".join(import_errors)
    assert not undeclared, "undeclared process state:\n" + "\n".join(undeclared)
    assert not stale, "stale registry entries:\n" + "\n".join(stale)


def test_registry_detects_missing_entry(real_scan):
    dropped = PROCESS_STATE_REGISTRY[0]
    dropped_key = _entry_key(dropped)
    _, undeclared, _ = _reconcile(real_scan, PROCESS_STATE_REGISTRY[1:])
    assert any(dropped_key in line for line in undeclared), f"expected missing {dropped_key}, got {undeclared}"


def test_registry_detects_stale_extra_entry(real_scan):
    fake = {
        "module": "services.nonexistent_state_sample",
        "name": "_phantom",
        "kind": "chỉ của tiến trình",
        "status": "chưa đo",
        "note": "tên giả kiểm thử",
        "store_guard": "",
    }
    _, _, stale = _reconcile(real_scan, PROCESS_STATE_REGISTRY + (fake,))
    assert stale == ["services.nonexistent_state_sample._phantom"]


def _write_fake_pkg(tmp_path: Path, pkg_name: str, files: dict[str, str]) -> Path:
    pkg_dir = tmp_path / pkg_name
    pkg_dir.mkdir(parents=True, exist_ok=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    for rel, content in files.items():
        (pkg_dir / rel).write_text(textwrap.dedent(content), encoding="utf-8")
    return tmp_path


def test_mutation_detects_added_lock(tmp_path):
    root = _write_fake_pkg(tmp_path, "fake_ps_lock", {
        "mod.py": """
            import threading
            _extra_lock = threading.Lock()
        """,
    })
    scan = _run_scan(extra_paths=[root], root_modules=[], scan_packages=["fake_ps_lock"])
    _, undeclared, _ = _reconcile(scan, ())
    assert any("fake_ps_lock.mod._extra_lock" in line for line in undeclared), undeclared


def test_mutation_detects_added_weak_key_dictionary(tmp_path):
    root = _write_fake_pkg(tmp_path, "fake_ps_weak", {
        "mod.py": """
            import weakref
            _extra_weak = weakref.WeakKeyDictionary()
        """,
    })
    scan = _run_scan(extra_paths=[root], root_modules=[], scan_packages=["fake_ps_weak"])
    _, undeclared, _ = _reconcile(scan, ())
    assert any("fake_ps_weak.mod._extra_weak" in line for line in undeclared), undeclared


def test_mutation_detects_reassigned_none_global(tmp_path):
    root = _write_fake_pkg(tmp_path, "fake_ps_global", {
        "mod.py": """
            _slot = None

            def assign():
                global _slot
                _slot = object()
        """,
    })
    scan = _run_scan(extra_paths=[root], root_modules=[], scan_packages=["fake_ps_global"])
    _, undeclared, _ = _reconcile(scan, ())
    assert any("fake_ps_global.mod._slot" in line for line in undeclared), undeclared


def test_mutation_detects_module_import_error(tmp_path):
    root = _write_fake_pkg(tmp_path, "fake_ps_broken", {
        "broken.py": """
            raise RuntimeError("import boom")
        """,
    })
    scan = _run_scan(extra_paths=[root], root_modules=[], scan_packages=["fake_ps_broken"])
    import_errors, _, _ = _reconcile(scan, ())
    assert any("fake_ps_broken.broken" in err for err in import_errors), import_errors
