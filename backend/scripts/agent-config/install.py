#!/usr/bin/env python3
"""Explicitly install shared agent config while preserving active workspace hooks."""

import json
import os
from pathlib import Path
import shutil
import tempfile


def _plan_standard_entry(root: Path, relative: str, source: Path, mode: str) -> dict | None:
    if not source.exists():
        raise FileNotFoundError(source)
    target = root / relative
    if target.parent.is_symlink():
        raise ValueError(f"Refusing symlinked target parent: {target.parent}")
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
    if not source.exists():
        raise FileNotFoundError(source)
    relative = ".agents/hooks.json"
    target = root / relative
    if target.parent.is_symlink():
        raise ValueError(f"Refusing symlinked target parent: {target.parent}")
    if target.is_symlink():
        raise ValueError(f"Refusing symlinked hooks config: {target}")

    shared_hooks = json.loads(source.read_text(encoding="utf-8"))
    if not isinstance(shared_hooks, dict):
        raise ValueError(f"Refusing non-object shared hooks config: {source}")

    if target.exists():
        if not target.is_file():
            raise ValueError(f"Refusing non-file hooks config: {target}")
        try:
            existing = json.loads(target.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Invalid JSON in hooks config {target}: {exc}") from exc
        if not isinstance(existing, dict):
            raise ValueError(f"Refusing non-object JSON in hooks config: {target}")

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
    if not source.exists():
        raise FileNotFoundError(source)
    target = root / ".agents/hooks"
    if target.parent.is_symlink():
        raise ValueError(f"Refusing symlinked target parent: {target.parent}")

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
            target.write_text(action["content"], encoding="utf-8")
        else:
            shutil.copy2(action["source"], target)
        print(f"Installed {action['relative']}")


if __name__ == "__main__":
    install(Path(__file__).resolve().parents[3])
