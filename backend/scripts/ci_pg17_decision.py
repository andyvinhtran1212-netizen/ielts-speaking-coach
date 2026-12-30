"""Decide whether a push runs the advisory PostgreSQL 17 suite (item 1335).

Pull requests use the `run_pg17` filter of `.github/workflows/backend-tests.yml`
directly. A push used to run the suite every time, about a fifth of the staging
runner minutes. The `changes` job now calls this script on a push, and the suite
runs when

* a file matching that same `run_pg17` list changed since the last push run of
  this workflow that finished on the branch, or
* on staging, that run belongs to another day in Vietnam (one run a day), or
* anything is missing, unreadable or in doubt.

The comparison starts at the last FINISHED run, not at the push event's
`before`: a waiting run is dropped when a newer push arrives, and `before` would
then miss the migrations of the dropped push.

Standard library only: the job runs it before any dependency is installed.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/backend-tests.yml"
WORKFLOW_FILE = WORKFLOW.name
VIETNAM = timezone(timedelta(hours=7))
# The compare API lists at most 300 files and does not say that it cut the list.
MAX_FILES = 300


def pg17_patterns(workflow_text: str) -> list[str]:
    """The `run_pg17` filter list, read from the workflow so it exists only once."""
    block = re.search(r"^ +run_pg17:\n((?:^ +(?:- .*|#.*)\n)+)", workflow_text, re.MULTILINE)
    if not block:
        raise ValueError("run_pg17 filter not found")
    items = [line.strip() for line in block.group(1).splitlines()]
    patterns = []
    for item in items:
        if item.startswith("#"):
            continue
        quoted = re.fullmatch(r"- '([^']+)'", item)
        if not quoted:
            raise ValueError(f"unexpected filter line: {item}")
        patterns.append(quoted.group(1))
    return patterns


def matches(path: str, pattern: str) -> bool:
    """The part of the filter's glob syntax that the list uses: `*` and `/**`."""
    if re.search(r"[!?{}()\[\]+@]", pattern):
        raise ValueError(f"unsupported pattern: {pattern}")
    expression = ""
    for part in re.split(r"(\*\*|\*)", pattern):
        expression += {"**": ".*", "*": "[^/]*"}.get(part, re.escape(part))
    return re.fullmatch(expression, path) is not None


def _vietnam_day(run: dict):
    return datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")).astimezone(VIETNAM).date()


def last_finished_run(runs: list[dict], current: dict) -> dict | None:
    """The newest earlier push run that ran to an end; dropped runs do not count."""
    finished = [run for run in runs
                if run["run_number"] < current["run_number"]
                and run["status"] == "completed"
                and run["conclusion"] in ("success", "failure")]
    return max(finished, key=lambda run: run["run_number"], default=None)


def decide(fetch, repo: str, branch: str, run_id: int, patterns: list[str]) -> tuple[bool, str]:
    """(run the suite?, reason). `fetch(path)` returns the parsed GitHub API reply."""
    runs = fetch(f"repos/{repo}/actions/workflows/{WORKFLOW_FILE}/runs"
                 f"?branch={branch}&event=push&per_page=100")["workflow_runs"]
    current = next((run for run in runs if run["id"] == run_id), None)
    if current is None:
        return True, "this run is not in the run list"
    base = last_finished_run(runs, current)
    if base is None:
        return True, "no earlier finished run to compare with"
    if branch == "staging" and _vietnam_day(base) != _vietnam_day(current):
        return True, "first run of the day on staging"
    comparison = fetch(f"repos/{repo}/compare/{base['head_sha']}...{current['head_sha']}")
    if comparison["status"] != "ahead":
        return True, f"{base['head_sha'][:9]} is not an ancestor ({comparison['status']})"
    files = comparison["files"]
    if len(files) >= MAX_FILES:
        return True, f"{MAX_FILES} files or more changed, the list may be cut"
    for entry in files:
        for path in (entry["filename"], entry.get("previous_filename")):
            if path and any(matches(path, pattern) for pattern in patterns):
                return True, f"{path} changed since {base['head_sha'][:9]}"
    return False, f"no run_pg17 path in {len(files)} files changed since {base['head_sha'][:9]}"


def _github(path: str) -> dict:
    request = urllib.request.Request(
        f"{os.environ.get('GITHUB_API_URL', 'https://api.github.com')}/{path}",
        headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}",
                 "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=20) as reply:
        return json.load(reply)


def main(fetch=_github, workflow: Path = WORKFLOW) -> int:
    try:
        run, reason = decide(
            fetch, os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_REF_NAME"],
            int(os.environ["GITHUB_RUN_ID"]),
            pg17_patterns(workflow.read_text(encoding="utf-8")))
    except Exception as error:  # in doubt, run the suite
        run, reason = True, f"could not decide: {type(error).__name__}"
    print(f"PostgreSQL 17 suite: {'run' if run else 'skip'} ({reason})")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        output.write(f"run_pg17={'true' if run else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
