"""Item 1335 — when a push runs the advisory PostgreSQL 17 suite.

The decision runs here against invented GitHub replies: the run list of the
workflow and the comparison between two commits.
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest
import yaml

BACKEND = Path(__file__).resolve().parent.parent

_spec = importlib.util.spec_from_file_location(
    "ci_pg17_decision", BACKEND / "scripts/ci_pg17_decision.py")
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)

ME = 900
NOON = "2026-12-30T05:00:00Z"  # 12:00 in Vietnam


def _run(number, conclusion="success", created=NOON, **extra):
    return {"id": number, "run_number": number, "head_sha": f"sha{number}", "created_at": created,
            "status": "completed" if conclusion else "in_progress", "conclusion": conclusion, **extra}


@pytest.fixture
def decide(tmp_path, monkeypatch):
    """Runs the script's `main` and returns what it wrote for the workflow."""
    def call(runs=(), files=(), *, branch="staging", now=NOON, status="ahead", fail=None,
             compared=None, workflow=gate.WORKFLOW):
        output = tmp_path / "output"
        output.write_text("")
        monkeypatch.setenv("GITHUB_REPOSITORY", "o/r")
        monkeypatch.setenv("GITHUB_REF_NAME", branch)
        monkeypatch.setenv("GITHUB_RUN_ID", str(ME))
        monkeypatch.setenv("GITHUB_OUTPUT", str(output))

        def fetch(path):
            if fail and fail in path:
                raise OSError("HTTP 502")
            if "/compare/" in path:
                if compared is not None:
                    compared.append(path.rsplit("/", 1)[1])
                return {"status": status, "files": [
                    f if isinstance(f, dict) else {"filename": f} for f in files]}
            assert f"branch={branch}" in path and "event=push" in path
            return {"workflow_runs": [_run(ME, None, now), *runs]}

        assert gate.main(fetch, workflow) == 0
        return output.read_text()
    return call


RUN, SKIP = "run_pg17=true\n", "run_pg17=false\n"


def test_a_push_without_a_listed_path_skips_the_suite(decide):
    assert decide([_run(899)], ["frontend/app/page.tsx", "backend/routers/sessions.py"]) == SKIP


@pytest.mark.parametrize("path", [
    "backend/migrations/999_invented.sql",
    "backend/tests/test_invented_postgres.py",
    ".github/workflows/backend-tests.yml",
])
def test_a_listed_path_runs_the_suite(decide, path):
    assert decide([_run(899)], ["frontend/app/page.tsx", path]) == RUN


def test_a_migration_moved_out_of_the_folder_runs_the_suite(decide):
    moved = {"filename": "docs/old.sql", "previous_filename": "backend/migrations/999_invented.sql"}
    assert decide([_run(899)], [moved]) == RUN


@pytest.mark.parametrize("dropped", ["cancelled", "skipped", "startup_failure", "timed_out", None])
def test_the_comparison_starts_before_a_push_that_never_finished(decide, dropped):
    """The dropped push may hold a migration, so its commit is not the starting point."""
    compared = []
    runs = [_run(899, dropped), _run(898, "failure"), _run(897)]
    assert decide(runs, ["backend/migrations/999_invented.sql"], compared=compared) == RUN
    assert compared == ["sha898...sha900"]


def test_a_newer_run_is_never_the_starting_point_of_a_rerun(decide):
    compared = []
    decide([_run(901), _run(899)], [], compared=compared)
    assert compared == ["sha899...sha900"]


def test_the_first_staging_run_of_a_vietnam_day_runs_the_suite(decide):
    before, after = "2026-12-29T16:59:00Z", "2026-12-29T17:01:00Z"  # 23:59, 00:01
    page = ["frontend/app/page.tsx"]
    assert decide([_run(899, created=before)], page, now=after) == RUN
    # Same day in Vietnam although the UTC date changed.
    assert decide([_run(899, created="2026-12-29T18:00:00Z")], page, now="2026-12-30T10:00:00Z") == SKIP
    # The daily run is for staging only.
    assert decide([_run(899, created=before)], page, now=after, branch="main") == SKIP


@pytest.mark.parametrize("case", [
    {"fail": "/runs"},
    {"fail": "/compare/"},
    {"runs": []},
    {"runs": [_run(899, "cancelled")]},
    {"status": "diverged"},
    {"status": "behind"},
    {"files": [f"frontend/{i}.ts" for i in range(300)]},
    {"workflow": Path("/nonexistent/backend-tests.yml")},
])
def test_any_doubt_runs_the_suite(decide, case):
    assert decide(**{"runs": [_run(899)], "files": ["frontend/app/page.tsx"], **case}) == RUN


def test_299_files_are_still_a_whole_list(decide):
    assert decide([_run(899)], [f"frontend/{i}.ts" for i in range(299)]) == SKIP


def test_the_script_reads_the_same_list_that_pull_requests_use():
    text = gate.WORKFLOW.read_text(encoding="utf-8")
    steps = yaml.safe_load(text)["jobs"]["changes"]["steps"]
    filters = yaml.safe_load(next(s for s in steps if s.get("id") == "filter")["with"]["filters"])
    assert gate.pg17_patterns(text) == filters["run_pg17"]
    for pattern in filters["run_pg17"]:  # every glob is one the script understands
        assert gate.matches(pattern.replace("**", "a/b").replace("*", "x"), pattern)


def test_star_stays_inside_one_folder_and_unknown_syntax_is_refused():
    assert not gate.matches("backend/tests/deep/x_postgres.py", "backend/tests/*_postgres.py")
    assert gate.matches("backend/migrations/a/b.sql", "backend/migrations/**")
    with pytest.raises(ValueError):
        gate.matches("a", "{a,b}")


def test_the_decision_can_never_hold_up_the_required_checks():
    changes = yaml.safe_load(gate.WORKFLOW.read_text(encoding="utf-8"))["jobs"]["changes"]
    steps = [s for s in changes["steps"] if s.get("if") == "github.event_name == 'push'"]
    assert len(steps) == 2
    assert all(s["continue-on-error"] is True for s in steps)
    assert sum(s["timeout-minutes"] for s in steps) < changes["timeout-minutes"]
    assert changes["permissions"] == {
        "contents": "read", "pull-requests": "read", "actions": "read"}
    assert json.dumps(steps[1]["run"]).count("ci_pg17_decision.py") == 1
