#!/usr/bin/env python3
"""Print K-08 PR metadata checklist and exact <sha12>:<path> units for topic branches."""
from __future__ import annotations

import argparse
import importlib.util
import subprocess
import sys
from pathlib import Path

_GIT_PATHS_SPEC = importlib.util.spec_from_file_location(
    "_aver_git_paths", Path(__file__).resolve().parent / "lib" / "git_paths.py"
)
assert _GIT_PATHS_SPEC and _GIT_PATHS_SPEC.loader
_git_paths = importlib.util.module_from_spec(_GIT_PATHS_SPEC)
_GIT_PATHS_SPEC.loader.exec_module(_git_paths)

HIGH_RISK_PATH_RE = _git_paths.HIGH_RISK_PATH_RE

BASE_CANDIDATES = (
    "refs/remotes/origin/staging",
    "refs/remotes/swarm-sync/staging",
    "staging",
)


def _git(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def _git_bytes(root: Path, *args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        capture_output=True,
        text=False,
        check=False,
    )


_decode_z_paths = _git_paths.decode_z_paths
_safe_display = _git_paths.safe_display_path


def resolve_base(root: Path, explicit_base: str | None) -> str | None:
    if explicit_base:
        res = _git(root, "rev-parse", "--verify", "-q", f"{explicit_base}^{{commit}}")
        return res.stdout.strip() if res.returncode == 0 else None
    for candidate in BASE_CANDIDATES:
        res = _git(root, "rev-parse", "--verify", "-q", f"{candidate}^{{commit}}")
        if res.returncode == 0:
            return res.stdout.strip()
    return None


def collect_topic_units(root: Path, base_sha: str, head_sha: str) -> list[str]:
    rev_list = _git(root, "rev-list", "--reverse", head_sha, "--not", base_sha)
    if rev_list.returncode != 0:
        return []
    units: list[str] = []
    for rev in rev_list.stdout.splitlines():
        if not rev:
            continue
        parents = _git(root, "rev-list", "--parents", "-n", "1", rev)
        parent_count = max(0, len(parents.stdout.split()) - 1)
        diff = _git_bytes(
            root,
            "diff-tree",
            *(["--cc"] if parent_count > 1 else []),
            "--no-commit-id",
            "--name-only",
            "-z",
            "-r",
            rev,
        )
        if diff.returncode != 0:
            continue
        for rel in _decode_z_paths(diff.stdout):
            if not rel.startswith("specs/"):
                units.append(f"{rev[:12]}:{_safe_display(rel)}")
    return units


def net_changed_paths(root: Path, base_sha: str, head_sha: str) -> list[str]:
    merge_base = _git(root, "merge-base", base_sha, head_sha)
    diff_base = merge_base.stdout.strip() if merge_base.returncode == 0 and merge_base.stdout.strip() else base_sha
    ok, paths = _git_paths.git_net_changed_paths(root, diff_base, head_sha)
    return paths if ok else []


def recommended_change_class(root: Path, base_sha: str, head_sha: str) -> str:
    for path in net_changed_paths(root, base_sha, head_sha):
        if _git_paths.is_high_risk_path(path):
            return "high-risk"
    return "small (or feature/hotfix matching spec risk)"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("."))
    parser.add_argument("--base", default=None)
    parser.add_argument("--head", default="HEAD")
    args = parser.parse_args()

    root = args.root.resolve()
    head_res = _git(root, "rev-parse", "--verify", "-q", f"{args.head}^{{commit}}")
    if head_res.returncode != 0:
        return 0
    head_sha = head_res.stdout.strip()
    base_sha = resolve_base(root, args.base)
    if not base_sha:
        return 0

    units = collect_topic_units(root, base_sha, head_sha)
    if not units:
        return 0

    print(f"K-08 PR metadata preflight (base {base_sha[:12]}..{head_sha[:12]}):")
    print(f"  - Suggested Change class: {recommended_change_class(root, base_sha, head_sha)}")
    print("  - Required metadata lines: 'Change class: <class>' and 'Spec: <SPEC-ID | N/A>'")
    print("  - For hotfix/small/content: require non-empty '## Problem', '## Expected behavior', '## Scope', '## Verification'")
    print("  - For feature/high-risk: require approved Spec + '## Requirement coverage' with 'implementation=<sha12>:<path>'")
    for unit in units:
        print(f"      {unit}")
    print(f"  - Joined: implementation={','.join(units)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
