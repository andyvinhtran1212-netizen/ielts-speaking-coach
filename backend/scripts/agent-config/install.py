#!/usr/bin/env python3
"""Explicitly install shared agent config while preserving active workspace hooks."""

import json
import os
from pathlib import Path
import shutil
import tempfile


def _no_duplicate_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj: dict[str, object] = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"Duplicate JSON key: {key}")
        obj[key] = value
    return obj


def _reject_json_constant(token: str) -> object:
    raise ValueError(f"Invalid JSON constant: {token}")


def _parse_strict_json_object(path: Path, label: str) -> dict[str, object]:
    try:
        parsed = json.loads(
            path.read_text(encoding="utf-8"),
            object_pairs_hook=_no_duplicate_keys,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise ValueError(f"Invalid JSON in {label} {path}: {exc}") from exc
    if not isinstance(parsed, dict):
        raise ValueError(f"Refusing non-object JSON in {label}: {path}")
    return parsed


def _check_source_type(source: Path, expected: str) -> None:
    if not source.exists():
        raise FileNotFoundError(source)
    if expected == "dir" and not source.is_dir():
        raise ValueError(f"Expected directory source, got {source}")
    if expected == "file" and not source.is_file():
        raise ValueError(f"Expected file source, got {source}")


def _check_target_parent(root: Path, target: Path) -> None:
    cur = root
    for part in target.parent.relative_to(root).parts:
        cur = cur / part
        if cur.is_symlink():
            raise ValueError(f"Refusing symlinked target parent: {cur}")
        if cur.exists() and not cur.is_dir():
            raise ValueError(f"Refusing non-directory target parent: {cur}")


def _atomic_write_bytes(target: Path, data: bytes, mode: int | None = None) -> None:
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb",
            dir=target.parent,
            prefix=f".{target.name}.tmp-",
            delete=False,
        ) as handle:
            tmp_path = Path(handle.name)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if mode is not None:
            os.chmod(tmp_path, mode)
        os.replace(tmp_path, target)
        tmp_path = None
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def _plan_standard_entry(root: Path, relative: str, source: Path, mode: str) -> dict | None:
    _check_source_type(source, "dir" if mode == "link" else "file")
    target = root / relative
    _check_target_parent(root, target)
    link = os.path.relpath(source, target.parent)
    if mode == "link" and target.is_symlink() and os.readlink(target) == link:
        return None
    if mode == "copy" and target.is_file() and not target.is_symlink():
        if target.read_bytes() == source.read_bytes():
            return None
    return {
        "kind": mode,
        "relative": relative,
        "source": source,
        "target": target,
        "link": link,
        "backup": target.exists() or target.is_symlink(),
    }


def _plan_hooks_json(root: Path, source: Path) -> dict | None:
    _check_source_type(source, "file")
    relative = ".agents/hooks.json"
    target = root / relative
    _check_target_parent(root, target)
    if target.is_symlink():
        raise ValueError(f"Refusing symlinked hooks config: {target}")

    shared_hooks = _parse_strict_json_object(source, "shared hooks config")

    if target.exists():
        if not target.is_file():
            raise ValueError(f"Refusing non-file hooks config: {target}")
        existing = _parse_strict_json_object(target, "hooks config")

        conflicts = [
            group_name
            for group_name, group_cfg in shared_hooks.items()
            if group_name in existing and existing[group_name] != group_cfg
        ]
        if conflicts:
            joined = ", ".join(conflicts)
            raise ValueError(f"Refusing conflicting hook group(s) in {target}: {joined}")

        if all(
            group_name in existing and existing[group_name] == group_cfg
            for group_name, group_cfg in shared_hooks.items()
        ):
            return None

        merged = json.dumps({**existing, **shared_hooks}, indent=2) + "\n"
        return {
            "kind": "merge_json",
            "relative": relative,
            "target": target,
            "content": merged,
            "mode": target.stat().st_mode & 0o777,
            "backup": True,
        }

    return {
        "kind": "copy",
        "relative": relative,
        "source": source,
        "target": target,
        "backup": False,
    }


def _plan_hooks_dir(root: Path, source: Path) -> list[dict]:
    _check_source_type(source, "dir")
    target = root / ".agents/hooks"
    _check_target_parent(root, target)

    dir_link = os.path.relpath(source, target.parent)
    if target.is_symlink():
        if os.readlink(target) == dir_link:
            return []
        raise ValueError(f"Refusing external hooks symlink: {target}")

    if target.exists():
        if not target.is_dir():
            raise ValueError(f"Refusing non-directory hooks target: {target}")
        actions = []
        for src_file in sorted(source.iterdir(), key=lambda p: p.name):
            if src_file.name.startswith(".") or src_file.name == "__pycache__":
                continue
            if not src_file.is_file():
                continue
            dst = target / src_file.name
            script_link = os.path.relpath(src_file, dst.parent)
            if dst.is_symlink():
                if os.readlink(dst) == script_link:
                    continue
                raise ValueError(f"Refusing conflicting hook script symlink: {dst}")
            if dst.exists():
                if dst.is_file() and dst.read_bytes() == src_file.read_bytes():
                    continue
                raise ValueError(f"Refusing conflicting hook script: {dst}")
            actions.append(
                {
                    "kind": "link_file",
                    "relative": f".agents/hooks/{src_file.name}",
                    "target": dst,
                    "link": script_link,
                    "backup": False,
                }
            )
        return actions

    return [
        {
            "kind": "link",
            "relative": ".agents/hooks",
            "target": target,
            "link": dir_link,
            "backup": False,
        }
    ]


def install(root: Path) -> None:
    shared = root / "backend/scripts/agent-config"
    standard_entries = [
        (".agents/agents", shared / "agents", "link"),
        (".agents/rules", shared / "rules", "link"),
        (".agents/skills", shared / "skills", "link"),
        (".agents/mcp_config.json", shared / "mcp_config.json", "copy"),
        (".claude/skills", shared / "skills", "link"),
        (".claude/launch.json", shared / "launch.json", "copy"),
        ("frontend/CLAUDE.md", shared / "frontend-claude.md", "copy"),
    ]
    pending: list[dict] = []
    for relative, source, mode in standard_entries:
        action = _plan_standard_entry(root, relative, source, mode)
        if action is not None:
            pending.append(action)

    pending.extend(_plan_hooks_dir(root, shared / "hooks"))
    hooks_json_action = _plan_hooks_json(root, shared / "hooks.json")
    if hooks_json_action is not None:
        pending.append(hooks_json_action)

    if not pending:
        print("Shared agent config is already installed.")
        return

    backup_root = root / ".agent-config-backups"
    if backup_root.is_symlink():
        raise ValueError(f"Refusing symlinked backup directory: {backup_root}")
    if backup_root.exists() and not backup_root.is_dir():
        raise ValueError(f"Refusing non-directory backup directory: {backup_root}")

    if any(action["backup"] for action in pending):
        backup_root.mkdir(exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix="install-", dir=backup_root))
        print(f"Backup directory: {backup}", flush=True)
        # Move displaced standard targets or copy existing merged JSON before writing.
        # Renaming a symlink preserves the link itself and never writes through it.
        for action in pending:
            if not action["backup"]:
                continue
            target = action["target"]
            saved = backup / action["relative"]
            saved.parent.mkdir(parents=True, exist_ok=True)
            if action["kind"] == "merge_json":
                shutil.copy2(target, saved)
            elif target.exists() or target.is_symlink():
                target.rename(saved)

    for action in pending:
        target = action["target"]
        kind = action["kind"]
        target.parent.mkdir(parents=True, exist_ok=True)
        if kind == "link":
            target.symlink_to(action["link"], target_is_directory=True)
        elif kind == "link_file":
            target.symlink_to(action["link"], target_is_directory=False)
        elif kind == "merge_json":
            _atomic_write_bytes(target, action["content"].encode("utf-8"), action["mode"])
        else:
            source = action["source"]
            _atomic_write_bytes(target, source.read_bytes(), source.stat().st_mode & 0o777)
        print(f"Installed {action['relative']}")


if __name__ == "__main__":
    install(Path(__file__).resolve().parents[3])
