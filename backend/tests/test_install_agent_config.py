"""Checkout and explicit migration must retain previously ignored agent files."""

import importlib.util
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
SHARED = ROOT / "backend/scripts/agent-config"


def git(root, *args):
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()


def seed_shared(root):
    shutil.copytree(SHARED, root / "backend/scripts/agent-config")


def run_install(root, *, check=True):
    return subprocess.run(
        [sys.executable, str(root / "backend/scripts/agent-config/install.py")],
        cwd=root, capture_output=True, text=True, check=check,
    )


def snapshot_tree(root: Path) -> dict[str, tuple[str, object]]:
    snap: dict[str, tuple[str, object]] = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            snap[rel] = ("symlink", os.readlink(path))
        elif path.is_dir():
            snap[rel] = ("dir", None)
        else:
            snap[rel] = ("file", path.read_bytes())
    return snap


def load_installer(root: Path):
    spec = importlib.util.spec_from_file_location(
        "agent_config_install",
        root / "backend/scripts/agent-config/install.py",
    )
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def test_checkout_then_install_preserves_all_ignored_customizations(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.name", "Agent Config Test")
    git(root, "config", "user.email", "agent-config@example.test")
    # Historical ignore policy, before shared files were introduced.
    (root / ".gitignore").write_text(".agents/\n.claude/\nfrontend/CLAUDE.md\n")
    git(root, "add", ".gitignore")
    git(root, "commit", "-qm", "parent")
    parent = git(root, "rev-parse", "HEAD")
    seed_shared(root)
    (root / ".gitignore").write_bytes((ROOT / ".gitignore").read_bytes())
    git(root, "add", ".")
    git(root, "commit", "-qm", "shared config")
    head = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "-q", parent)

    originals = {
        ".agents/agents/personal.md": "personal agent",
        ".agents/rules/personal.md": "personal rule",
        ".agents/skills/personal/SKILL.md": "personal Codex skill",
        ".agents/hooks/personal.py": "# personal hook",
        ".agents/hooks.json": '{"personal": true}',
        ".agents/mcp_config.json": '{"mcpServers": {"local": {}}}',
        ".claude/skills/personal/SKILL.md": "personal Claude skill",
        ".claude/launch.json": '{"custom": true}',
        "frontend/CLAUDE.md": "personal frontend instructions",
        ".claude/settings.local.json": '{"keep": true}',
    }
    for relative, content in originals.items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    git(root, "checkout", "-q", head)
    for relative, content in originals.items():
        assert (root / relative).read_text() == content
    assert not (root / ".agent-config-backups").exists()
    run_install(root)
    backups = list((root / ".agent-config-backups").iterdir())
    assert len(backups) == 1
    for relative, content in originals.items():
        if relative.endswith("settings.local.json") or relative == ".agents/hooks/personal.py":
            path = root / relative
        else:
            path = backups[0] / relative
        assert path.read_text() == content

    assert (root / ".agents/agents").resolve() == root / "backend/scripts/agent-config/agents"
    assert (root / ".agents/rules").resolve() == root / "backend/scripts/agent-config/rules"
    assert (root / ".agents/skills").resolve() == root / "backend/scripts/agent-config/skills"
    assert not (root / ".agents/hooks").is_symlink()
    assert (root / ".agents/hooks/personal.py").read_text() == "# personal hook"
    for shared_hook in ("pre-tool-safety-guard.py", "session-start-memory.py"):
        hook_dst = root / ".agents/hooks" / shared_hook
        assert hook_dst.is_symlink()
        assert hook_dst.resolve() == root / "backend/scripts/agent-config/hooks" / shared_hook

    merged_hooks = json.loads((root / ".agents/hooks.json").read_text())
    shared_hooks = json.loads((SHARED / "hooks.json").read_text())
    assert merged_hooks["personal"] is True
    assert merged_hooks["shared-memory-reminder"] == shared_hooks["shared-memory-reminder"]
    assert merged_hooks["safety-guard"] == shared_hooks["safety-guard"]

    assert (root / ".agents/mcp_config.json").read_bytes() == (SHARED / "mcp_config.json").read_bytes()
    assert (root / ".claude/skills").resolve() == root / "backend/scripts/agent-config/skills"
    assert (root / ".claude/launch.json").read_bytes() == (SHARED / "launch.json").read_bytes()
    assert (root / "frontend/CLAUDE.md").read_bytes() == (SHARED / "frontend-claude.md").read_bytes()
    assert git(root, "status", "--porcelain") == ""

    second = run_install(root)
    assert "already installed" in second.stdout
    assert list((root / ".agent-config-backups").iterdir()) == backups


def test_install_preserves_and_executes_both_custom_and_shared_hooks(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    (root / "HANDOFF.md").write_text("# handoff\n")

    custom_hook = root / ".agents/hooks/custom-approval.py"
    custom_hook.parent.mkdir(parents=True, exist_ok=True)
    custom_hook.write_text(
        "#!/usr/bin/env python3\n"
        "import json, sys\n"
        "payload = json.load(sys.stdin)\n"
        "print(json.dumps({'decision': 'allow', 'hook': 'custom', 'tool': payload.get('toolCall', {}).get('name')}))\n",
        encoding="utf-8",
    )
    custom_hooks_json = {
        "custom-approval": {
            "PreToolUse": [
                {
                    "matcher": "run_command",
                    "hooks": [
                        {
                            "type": "command",
                            "command": "python3 ./hooks/custom-approval.py",
                            "timeout": 5,
                        }
                    ],
                }
            ]
        }
    }
    (root / ".agents/hooks.json").write_text(json.dumps(custom_hooks_json, indent=2) + "\n", encoding="utf-8")

    run_install(root)
    backups = list((root / ".agent-config-backups").iterdir())
    assert len(backups) == 1
    assert json.loads((backups[0] / ".agents/hooks.json").read_text()) == custom_hooks_json

    merged = json.loads((root / ".agents/hooks.json").read_text())
    assert set(merged.keys()) == {"custom-approval", "shared-memory-reminder", "safety-guard"}

    def run_hook_cmd(command: str, payload: dict) -> dict:
        proc = subprocess.run(
            shlex.split(command),
            cwd=root / ".agents",
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            check=True,
        )
        return json.loads(proc.stdout)

    custom_cmd = merged["custom-approval"]["PreToolUse"][0]["hooks"][0]["command"]
    assert run_hook_cmd(custom_cmd, {"toolCall": {"name": "run_command"}}) == {
        "decision": "allow",
        "hook": "custom",
        "tool": "run_command",
    }

    guard_cmd = merged["safety-guard"]["PreToolUse"][0]["hooks"][0]["command"]
    assert run_hook_cmd(
        guard_cmd,
        {"toolCall": {"name": "run_command", "args": {"CommandLine": "git status"}}},
    ) == {"decision": "allow"}
    force_res = run_hook_cmd(
        guard_cmd,
        {"toolCall": {"name": "run_command", "args": {"CommandLine": "git push --force origin staging"}}},
    )
    assert force_res["decision"] == "force_ask"

    session_cmd = merged["shared-memory-reminder"]["SessionStart"][0]["command"]
    session_res = run_hook_cmd(session_cmd, {"cwd": str(root)})
    assert "HANDOFF.md" in session_res["injectSteps"][0]["systemMessage"]["systemMessage"]


@pytest.mark.parametrize(
    "case",
    [
        "conflicting_group",
        "invalid_json",
        "non_dict_json",
        "nan_json",
        "duplicate_key_json",
        "conflicting_script",
        "external_hooks_symlink",
        "symlinked_hooks_json",
        "non_dir_hooks",
        "non_dir_frontend_parent",
    ],
)
def test_install_refuses_hook_conflicts_without_mutating_workspace(tmp_path, case):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    (root / ".agents/skills").mkdir(parents=True)
    (root / ".agents/skills/sentinel").write_text("keep original")

    hooks_dir = root / ".agents/hooks"
    hooks_json = root / ".agents/hooks.json"
    expected_json_text = '{"custom": true}\n'
    external_dir = tmp_path / "external-hooks"
    external_json = tmp_path / "external-hooks.json"

    if case == "conflicting_group":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text(json.dumps({"safety-guard": {"PreToolUse": []}}))
    elif case == "invalid_json":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text("{invalid json")
    elif case == "non_dict_json":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text('["not-an-object"]')
    elif case == "nan_json":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text('{"threshold": NaN}')
    elif case == "duplicate_key_json":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text('{"custom": 1, "custom": 2}')
    elif case == "conflicting_script":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text(expected_json_text)
        (hooks_dir / "pre-tool-safety-guard.py").write_text("# conflicting local script\n")
    elif case == "external_hooks_symlink":
        external_dir.mkdir()
        (external_dir / "custom.py").write_text("# external hook\n")
        hooks_dir.symlink_to(external_dir, target_is_directory=True)
        hooks_json.write_text(expected_json_text)
    elif case == "symlinked_hooks_json":
        hooks_dir.mkdir(parents=True)
        external_json.write_text(expected_json_text)
        hooks_json.symlink_to(external_json)
    elif case == "non_dir_hooks":
        hooks_dir.write_text("not a directory")
        hooks_json.write_text(expected_json_text)
    elif case == "non_dir_frontend_parent":
        hooks_dir.mkdir(parents=True)
        hooks_json.write_text(expected_json_text)
        (root / "frontend").write_text("regular file blocking frontend/CLAUDE.md")

    before = snapshot_tree(root)
    result = run_install(root, check=False)
    assert result.returncode != 0
    assert "ValueError" in result.stderr
    assert snapshot_tree(root) == before
    assert not (root / ".agent-config-backups").exists()
    if case == "symlinked_hooks_json":
        assert external_json.read_text() == expected_json_text
    if case == "external_hooks_symlink":
        assert (external_dir / "custom.py").read_text() == "# external hook\n"


def test_atomic_hooks_json_replace_failure_leaves_original_intact(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    (root / ".agents/hooks").mkdir(parents=True)
    original = '{"custom": true}\n'
    hooks_json = root / ".agents/hooks.json"
    hooks_json.write_text(original, encoding="utf-8")

    installer = load_installer(root)
    real_replace = os.replace

    def fail_on_hooks_json(src, dst):
        if Path(dst) == hooks_json:
            raise OSError("simulated atomic replace failure")
        return real_replace(src, dst)

    monkeypatch.setattr(installer.os, "replace", fail_on_hooks_json)
    with pytest.raises(OSError, match="simulated atomic replace failure"):
        installer.install(root)

    assert hooks_json.read_text(encoding="utf-8") == original
    assert [p.name for p in (root / ".agents").iterdir() if ".tmp-" in p.name] == []


def test_install_skips_backup_dir_when_no_existing_target_is_displaced(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    (root / ".agents/hooks").mkdir(parents=True)
    (root / ".agents/hooks/personal.py").write_text("# personal hook\n")

    run_install(root)
    assert not (root / ".agent-config-backups").exists()
    assert (root / ".agents/hooks/personal.py").read_text() == "# personal hook\n"
    assert (root / ".agents/hooks/pre-tool-safety-guard.py").is_symlink()
    assert (root / ".agents/hooks.json").read_bytes() == (SHARED / "hooks.json").read_bytes()


def test_install_preserves_external_and_dangling_symlinks(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    external = tmp_path / "personal-skills"
    external.mkdir()
    (external / "sentinel").write_text("keep external content")
    (root / ".agents").mkdir()
    (root / ".agents/skills").symlink_to(external, target_is_directory=True)
    (root / ".claude").mkdir()
    (root / ".claude/skills").symlink_to("../missing-skills")
    run_install(root)
    backup = next((root / ".agent-config-backups").iterdir())
    assert os.readlink(backup / ".agents/skills") == str(external)
    assert os.readlink(backup / ".claude/skills") == "../missing-skills"
    assert (external / "sentinel").read_text() == "keep external content"


@pytest.mark.parametrize("relative", [".agents", ".claude", "frontend", ".agent-config-backups"])
def test_install_refuses_symlinked_parents_before_replacing_any_target(tmp_path, relative):
    root = tmp_path / "repo"
    root.mkdir()
    seed_shared(root)
    (root / ".agents").mkdir()
    (root / ".agents/skills").mkdir()
    (root / ".agents/skills/sentinel").write_text("keep original")
    external = tmp_path / "external"
    if relative == ".agents":
        (root / ".agents").rename(external)
    else:
        external.mkdir()
    (root / relative).symlink_to(external, target_is_directory=True)
    result = run_install(root, check=False)
    assert result.returncode != 0
    assert "Refusing symlinked" in result.stderr
    assert (root / ".agents/skills/sentinel").read_text() == "keep original"
    if relative != ".agent-config-backups":
        assert not (root / ".agent-config-backups").exists()
